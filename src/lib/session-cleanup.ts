import type { ContainerClient } from "@azure/storage-blob";
import type { TableClient } from "@azure/data-tables";
import { randomUUID } from "node:crypto";
import { getArchivesTable, getBlobService, getDocumentsTable, getJobsTable } from "./azure";
import { config } from "./config";
import { hasActivePiiLease } from "./pii/lease";
import type { AuthenticatedUser } from "./types";

export class SessionBusyError extends Error {
  constructor(
    message = "Nu se poate curăța sesiunea cât timp există documente sau arhive în curs de procesare.",
    readonly retryAfterSeconds = 0
  ) {
    super(message);
    this.name = "SessionBusyError";
  }
}

type StoredEntity = Record<string, unknown> & {
  partitionKey?: string;
  rowKey?: string;
};

const UPLOAD_STATUSES = new Set(["uploading", "finalizing"]);
const ACTIVE_JOB_STATUSES = new Set(["queued", "processing", "cancelling"]);
const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const UPLOAD_EXPIRY_BUFFER_MS = 2 * 60_000;
const DEFAULT_UPLOAD_VALIDITY_MS = 15 * 60_000;

export async function clearUserSession(user: AuthenticatedUser): Promise<{
  deletedDocuments: number;
  deletedJobs: number;
  deletedArchives: number;
}> {
  const ownerId = user.objectId.trim();
  const tenantId = user.tenantId.trim();
  if (!ownerId || !tenantId) {
    throw new Error("Identitatea utilizatorului este incompletă.");
  }

  const jobsTable = getJobsTable();
  const documentsTable = getDocumentsTable();
  const archivesTable = getArchivesTable();
  const blobService = getBlobService();

  const safeOwner = escapeOData(ownerId);
  const safeTenant = escapeOData(tenantId);

  const ownedJobs: StoredEntity[] = [];
  for await (const job of jobsTable.listEntities<StoredEntity>({
    queryOptions: { filter: `PartitionKey eq 'owner' and OwnerId eq '${safeOwner}' and TenantId eq '${safeTenant}'` }
  })) {
    if (String(job.OwnerId) === ownerId && String(job.TenantId) === tenantId) {
      ownedJobs.push(job);
    }
  }

  const ownedDocuments: StoredEntity[] = [];
  for await (const doc of documentsTable.listEntities<StoredEntity>({
    queryOptions: { filter: `OwnerId eq '${safeOwner}' and TenantId eq '${safeTenant}'` }
  })) {
    if (String(doc.OwnerId) === ownerId && String(doc.TenantId) === tenantId) {
      ownedDocuments.push(doc);
    }
  }

  const ownedArchives: StoredEntity[] = [];
  for await (const archive of archivesTable.listEntities<StoredEntity>({
    queryOptions: { filter: `PartitionKey eq '${safeOwner}' and OwnerId eq '${safeOwner}' and TenantId eq '${safeTenant}'` }
  })) {
    if (String(archive.OwnerId) === ownerId && String(archive.TenantId) === tenantId) {
      ownedArchives.push(archive);
    }
  }

  const now = Date.now();
  const jobsById = new Map(ownedJobs.map((job) => [String(job.JobId ?? ""), job]));
  const uploadIsExpired = (entity: StoredEntity) => {
    const expires = Date.parse(String(entity.UploadSasExpiresAt ?? ""));
    const created = Date.parse(String(entity.CreatedAt ?? ""));
    const safeAfter = Number.isFinite(expires)
      ? expires + UPLOAD_EXPIRY_BUFFER_MS
      : Number.isFinite(created)
        ? created + DEFAULT_UPLOAD_VALIDITY_MS + UPLOAD_EXPIRY_BUFFER_MS
        : NaN;
    return Number.isFinite(safeAfter) && safeAfter <= now;
  };
  const documentHasPendingUpload = (doc: StoredEntity) => {
    const job = jobsById.get(String(doc.JobId ?? ""));
    const docState = String(doc.Status ?? "").toLowerCase();
    if (!UPLOAD_STATUSES.has(docState) && !(job && UPLOAD_STATUSES.has(String(job.Status ?? "").toLowerCase()))) {
      return false;
    }
    return !uploadIsExpired(job ?? doc);
  };
  const hasPendingUpload = ownedDocuments.some(documentHasPendingUpload) ||
    ownedJobs.some((job) => {
      const expires = Date.parse(String(job.UploadSasExpiresAt ?? ""));
      return Number.isFinite(expires) && expires + UPLOAD_EXPIRY_BUFFER_MS > now;
    });
  const hasActiveDocument = ownedDocuments.some((doc) =>
    ["queued", "processing"].includes(String(doc.Status ?? "").toLowerCase()) &&
    String(jobsById.get(String(doc.JobId ?? ""))?.Status ?? "").toLowerCase() !== "cleaning");
  const hasActiveJob = ownedJobs.some((job) =>
    ACTIVE_JOB_STATUSES.has(String(job.Status ?? "").toLowerCase()) || hasActivePiiLease(job, now));
  const hasActiveArchive = ownedArchives.some((archive) => ["queued", "processing"].includes(String(archive.Status ?? "").toLowerCase()));
  if (hasPendingUpload || hasActiveDocument || hasActiveJob || hasActiveArchive) {
    if (hasPendingUpload && !hasActiveDocument && !hasActiveJob && !hasActiveArchive) {
      const retryAfter = Math.max(1, ...ownedJobs.map((job) => {
        const expires = Date.parse(String(job.UploadSasExpiresAt ?? ""));
        return Number.isFinite(expires)
          ? Math.ceil((expires + UPLOAD_EXPIRY_BUFFER_MS - now) / 1000)
          : 0;
      }));
      throw new SessionBusyError(
        "Un token de încărcare este încă valid. Curățarea devine disponibilă automat când expiră.",
        retryAfter
      );
    }
    throw new SessionBusyError();
  }

  const cleanupId = randomUUID();
  for (const job of ownedJobs) {
    if (String(job.Status ?? "").toLowerCase() === "cleaning" &&
        typeof job.CleanupId === "string" && job.CleanupId) continue;
    const partitionKey = typeof job.partitionKey === "string" ? job.partitionKey : "owner";
    const rowKey = typeof job.rowKey === "string" ? job.rowKey : `${ownerId}:${String(job.JobId ?? "")}`;
    if (!job.etag) throw new SessionBusyError("Starea lotului nu poate fi blocată pentru curățare. Reîncearcă.");
    try {
      await jobsTable.updateEntity({
        partitionKey, rowKey, Status: "cleaning", CleanupId: cleanupId,
        PiiLeaseId: "", PiiLeaseUntil: "", CleanupStartedAt: new Date(now).toISOString()
      }, "Merge", { etag: String(job.etag) });
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && error.statusCode === 412) {
        throw new SessionBusyError("Starea lotului s-a schimbat; reîncearcă curățarea.");
      }
      throw error;
    }
  }

  const uploadsContainer = blobService.getContainerClient(config.uploadsContainer);
  const documentsContainer = blobService.getContainerClient(config.documentsContainer);
  const resultsContainer = blobService.getContainerClient(config.resultsContainer);
  const outputsContainer = blobService.getContainerClient(config.outputsContainer);

  const jobIds = new Set<string>();
  for (const job of ownedJobs) {
    const id = String(job.JobId ?? "");
    if (SAFE_ID_PATTERN.test(id)) jobIds.add(id);
  }
  for (const doc of ownedDocuments) {
    const id = String(doc.JobId ?? "");
    if (SAFE_ID_PATTERN.test(id)) jobIds.add(id);
  }

  for (const doc of ownedDocuments) {
    const jobId = String(doc.JobId ?? "");
    const documentId = String(doc.DocumentId ?? doc.rowKey ?? "");
    const uploadBlobName = String(doc.UploadBlobName ?? "");
    if (uploadBlobName && SAFE_ID_PATTERN.test(jobId) && uploadBlobName.startsWith(`uploads/${jobId}/`)) {
      await uploadsContainer.getBlobClient(uploadBlobName).deleteIfExists();
    }
    const blobName = String(doc.BlobName ?? "");
    if (blobName && SAFE_ID_PATTERN.test(jobId) && blobName.startsWith(`incoming/${jobId}/`)) {
      await documentsContainer.getBlobClient(blobName).deleteIfExists();
    }
    if (SAFE_ID_PATTERN.test(jobId) && SAFE_ID_PATTERN.test(documentId)) {
      for (const format of ["layout.json", "tables.xlsx", "content.md", "manifest.json"]) {
        await outputsContainer.getBlobClient(`${jobId}/${documentId}/document.${format}`).deleteIfExists();
      }
    }
  }

  for (const jobId of jobIds) {
    await Promise.all([
      deleteBlobsByPrefix(uploadsContainer, `uploads/${jobId}/`),
      deleteBlobsByPrefix(documentsContainer, `incoming/${jobId}/`),
      deleteBlobsByPrefix(resultsContainer, `${jobId}/`),
      deleteBlobsByPrefix(outputsContainer, `${jobId}/`)
    ]);
  }

  for (const archive of ownedArchives) {
    const archiveId = String(archive.ArchiveId ?? archive.rowKey ?? "");
    if (SAFE_ID_PATTERN.test(archiveId)) {
      await outputsContainer.getBlobClient(`archives/${archiveId}.zip`).deleteIfExists();
    }
    const blobName = String(archive.BlobName ?? "");
    if (blobName.startsWith("archives/") && !blobName.includes("..")) {
      await outputsContainer.getBlobClient(blobName).deleteIfExists();
    }
  }

  for (const doc of ownedDocuments) {
    const partitionKey = typeof doc.partitionKey === "string" ? doc.partitionKey : String(doc.JobId ?? "");
    const rowKey = typeof doc.rowKey === "string" ? doc.rowKey : String(doc.DocumentId ?? "");
    if (partitionKey && rowKey) {
      await deleteEntityIfExists(documentsTable, partitionKey, rowKey);
    }
  }

  for (const job of ownedJobs) {
    const partitionKey = typeof job.partitionKey === "string" ? job.partitionKey : "owner";
    const rowKey = typeof job.rowKey === "string" ? job.rowKey : `${ownerId}:${String(job.JobId ?? "")}`;
    if (partitionKey && rowKey) {
      await deleteEntityIfExists(jobsTable, partitionKey, rowKey);
    }
  }

  for (const archive of ownedArchives) {
    const partitionKey = typeof archive.partitionKey === "string" ? archive.partitionKey : ownerId;
    const rowKey = typeof archive.rowKey === "string" ? archive.rowKey : String(archive.ArchiveId ?? "");
    if (partitionKey && rowKey) {
      await deleteEntityIfExists(archivesTable, partitionKey, rowKey);
    }
  }

  return {
    deletedDocuments: ownedDocuments.length,
    deletedJobs: ownedJobs.length,
    deletedArchives: ownedArchives.length
  };
}

function escapeOData(value: string): string {
  return value.replaceAll("'", "''");
}

async function deleteBlobsByPrefix(container: ContainerClient, prefix: string): Promise<void> {
  if (!prefix || prefix.includes("..")) return;
  for await (const blob of container.listBlobsFlat({ prefix })) {
    if (blob.name.startsWith(prefix)) {
      await container.getBlobClient(blob.name).deleteIfExists();
    }
  }
}

async function deleteEntityIfExists(table: TableClient, partitionKey: string, rowKey: string): Promise<void> {
  try {
    await table.deleteEntity(partitionKey, rowKey);
  } catch (error) {
    if (error instanceof Error && "statusCode" in error && error.statusCode === 404) return;
    throw error;
  }
}
