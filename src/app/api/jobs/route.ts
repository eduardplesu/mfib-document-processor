import { randomUUID } from "node:crypto";
import { generateBlobSASQueryParameters, BlobSASPermissions, SASProtocol, StorageSharedKeyCredential } from "@azure/storage-blob";
import { NextRequest } from "next/server";
import { z } from "zod";
import { forbidden, getUser, hasProcessorRole, rejectCrossOrigin, unauthorized } from "@/lib/auth";
import { ensureStorage, getBlobService, getDocumentsTable, getJobsTable } from "@/lib/azure";
import { config } from "@/lib/config";
import { validateFileMetadata } from "@/lib/files";
import { clearUserSession, SessionBusyError } from "@/lib/session-cleanup";
import { allowedOutputFormats, type ProcessingMode } from "@/lib/pii/records";
import { piiSettingsSchema } from "@/lib/pii/settings";

export const runtime = "nodejs";
const requestSchema = z.object({
  files: z.array(z.unknown()).min(1).max(100),
  mode: z.enum(["digitization", "anonymization"]).default("digitization"),
  pii: piiSettingsSchema.optional()
}).refine((value) => value.mode !== "anonymization" || value.pii !== undefined, {
  message: "Anonymization settings are required."
}).refine((value) => value.mode === "anonymization" || value.pii === undefined, {
  message: "Anonymization settings require an anonymization job."
});

export async function GET(request: NextRequest) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  await ensureStorage();
  const safeOwner = user.objectId.replaceAll("'", "''");
  const safeTenant = user.tenantId.replaceAll("'", "''");
  const jobs = getJobsTable().listEntities({
    queryOptions: { filter: `PartitionKey eq 'owner' and OwnerId eq '${safeOwner}' and TenantId eq '${safeTenant}'` }
  });
  const jobIds: Array<{ jobId: string; status: string; uploadExpiresAt?: string }> = [];
  for await (const job of jobs) {
    if (String(job.OwnerId) === user.objectId && String(job.TenantId) === user.tenantId) {
      jobIds.push({
        jobId: String(job.JobId), status: String(job.Status),
        uploadExpiresAt: typeof job.UploadSasExpiresAt === "string" ? job.UploadSasExpiresAt : undefined
      });
    }
  }
  const documents: Record<string, unknown>[] = [];
  for (const { jobId, status: jobStatus, uploadExpiresAt } of jobIds) {
    const safeJobId = jobId.replaceAll("'", "''");
    const results = getDocumentsTable().listEntities({
      queryOptions: { filter: `PartitionKey eq '${safeJobId}' and OwnerId eq '${safeOwner}' and TenantId eq '${safeTenant}'` }
    });
    for await (const item of results) {
      if (String(item.OwnerId) !== user.objectId || String(item.TenantId) !== user.tenantId) continue;
      const mode: ProcessingMode = item.Mode === "anonymization" ? "anonymization" : "digitization";
      let outputs: string[] = [];
      try {
        const parsed: unknown = JSON.parse(String(item.Outputs ?? "[]"));
        if (Array.isArray(parsed)) {
          outputs = parsed.filter((format): format is string =>
            typeof format === "string" && allowedOutputFormats(mode).includes(format));
        }
      } catch {
        outputs = [];
      }
      documents.push({
        documentId: item.DocumentId, jobId: item.JobId, originalName: item.OriginalName, size: item.Size,
        status: item.Status, jobStatus, uploadExpiresAt, createdAt: item.CreatedAt, outputs, mode,
        stage: item.Stage, pageCount: item.PageCount, detectionCount: item.DetectionCount,
        warning: item.Warning,
        humanReviewCompleted: item.HumanReviewCompleted === true,
        technicalValidationPassed: item.TechnicalValidationPassed === true
      });
    }
  }
  return Response.json({ documents }, { headers: { "cache-control": "private, no-store" } });
}

export async function DELETE(request: NextRequest) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  try {
    await ensureStorage();
    const summary = await clearUserSession(user);
    return Response.json(summary, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    if (error instanceof SessionBusyError) {
      return Response.json({
        error: error.message,
        ...(error.retryAfterSeconds > 0 ? { retryAfterSeconds: error.retryAfterSeconds } : {})
      }, {
        status: 409,
        headers: {
          "cache-control": "private, no-store",
          ...(error.retryAfterSeconds > 0 ? { "retry-after": String(error.retryAfterSeconds) } : {})
        }
      });
    }
    console.error("SESSION_CLEANUP_FAILED");
    return Response.json({ error: "Nu s-a putut curăța sesiunea. Reîncearcă după câteva secunde." },
      { status: 500, headers: { "cache-control": "private, no-store" } });
  }
}

export async function POST(request: NextRequest) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  try {
    await ensureStorage();
    const jobsTable = getJobsTable();
    const documentsTable = getDocumentsTable();
    const blobService = getBlobService();
    const { files, mode, pii } = requestSchema.parse(await request.json());
    if (mode === "anonymization" && process.env.ENABLE_PII_REDACTION !== "true") {
      return Response.json({ error: "Modulul de anonimizare nu este activat." }, { status: 503 });
    }
    if (files.length > Number(process.env.MAX_BATCH_DOCUMENTS ?? 100)) {
      return Response.json({ error: "Lotul depășește numărul maxim de documente configurat." }, { status: 400 });
    }
    const maxSizeMb = Number(process.env.MAX_UPLOAD_SIZE_MB ?? 100);
    const validated = files.map((file) => validateFileMetadata(file, maxSizeMb));
    const jobId = randomUUID();
    const now = new Date();
    const uploadExpiresAt = new Date(now.getTime() + 15 * 60_000);
    const uploads: Array<{ documentId: string; url: string }> = [];
    for (const file of validated) {
      const blobName = `incoming/${jobId}/${file.documentId}/${file.name}`;
      const uploadBlobName = `uploads/${jobId}/${file.documentId}/${file.name}`;
      const blob = blobService.getContainerClient(config.uploadsContainer).getBlobClient(uploadBlobName);
      const sas = await createUploadSas(uploadBlobName, uploadExpiresAt);
      uploads.push({ documentId: file.documentId, url: `${blob.url}?${sas}` });
      await documentsTable.createEntity({
        partitionKey: jobId, rowKey: file.documentId, DocumentId: file.documentId, JobId: jobId,
        OwnerId: user.objectId, TenantId: user.tenantId, OriginalName: file.name, BlobName: blobName, UploadBlobName: uploadBlobName,
        Size: file.size, ContentType: file.contentType, Status: "uploading", CreatedAt: now.toISOString(),
        UploadSasExpiresAt: uploadExpiresAt.toISOString(),
        Mode: mode
      });
    }
    await jobsTable.createEntity({
      partitionKey: "owner", rowKey: `${user.objectId}:${jobId}`, JobId: jobId, OwnerId: user.objectId,
      TenantId: user.tenantId, Status: "uploading", CreatedAt: now.toISOString(), DocumentCount: validated.length,
      CompletedCount: 0, FailedCount: 0, Mode: mode,
      UploadSasExpiresAt: uploadExpiresAt.toISOString(),
      ...(pii ? { PiiSettings: JSON.stringify(pii) } : {})
    });
    return Response.json({ jobId, uploads, uploadExpiresAt: uploadExpiresAt.toISOString() }, { status: 201 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Cerere invalidă.";
    return Response.json({ error: message }, { status: 400 });
  }
}

async function createUploadSas(blobName: string, expiresAt: Date): Promise<string> {
  const accountName = process.env.AZURE_STORAGE_ACCOUNT_NAME;
  const accountKey = process.env.AZURE_STORAGE_ACCOUNT_KEY;
  if (accountName && accountKey) {
    const credential = new StorageSharedKeyCredential(accountName, accountKey);
    return generateBlobSASQueryParameters({
      containerName: config.uploadsContainer, blobName, permissions: BlobSASPermissions.parse("cw"),
      startsOn: new Date(Date.now() - 2 * 60_000), expiresOn: expiresAt,
      protocol: SASProtocol.Https
    }, credential).toString();
  }
  const resolvedAccountName = accountName ?? new URL(config.storageUrl).hostname.split(".")[0];
  const delegationKey = await getBlobService().getUserDelegationKey(new Date(Date.now() - 2 * 60_000), expiresAt);
  return generateBlobSASQueryParameters({
    containerName: config.uploadsContainer, blobName, permissions: BlobSASPermissions.parse("cw"),
    startsOn: new Date(Date.now() - 2 * 60_000), expiresOn: expiresAt,
    protocol: SASProtocol.Https
  }, delegationKey, resolvedAccountName).toString();
}
