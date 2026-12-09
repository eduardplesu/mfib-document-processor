import { createHash, randomUUID } from "node:crypto";
import type { TableClient } from "@azure/data-tables";
import type { BlobServiceClient, ContainerClient } from "@azure/storage-blob";
import {
  deleteLayoutAnalysis, OcrTransientError, readLayoutAnalysis, submitLayoutAnalysis
} from "../../src/lib/pii/content-understanding";
import { detectCustomPii } from "../../src/lib/pii/custom-rules";
import { inspectSourceDocument } from "../../src/lib/pii/inspect-source";
import { mapPiiToLayout, normalizeContentUnderstandingLayout, type DocumentLayout } from "../../src/lib/pii/layout";
import { hasActivePiiLease, piiLeaseDurationMs, PiiWorkStoppedError } from "../../src/lib/pii/lease";
import { renderPagePreview } from "../../src/lib/pii/preview";
import { piiArtifactPrefix, type PiiReviewArtifact } from "../../src/lib/pii/records";
import { piiSettingsSchema, type PiiSettings } from "../../src/lib/pii/settings";
import { deduplicateSpans } from "../../src/lib/pii/types";
import { detectWithStoredChunks } from "./pii-language-cache";
import { beginPiiExport, finishPiiValidation, PiiNeedsReviewError } from "./pii-export";

type Entity = Record<string, unknown> & { partitionKey?: string; rowKey?: string; etag?: string };
type WorkerContext = { log: (...args: unknown[]) => void; error: (...args: unknown[]) => void };

export interface PiiWorkerDependencies {
  jobs: TableClient;
  documents: TableClient;
  blobs: BlobServiceClient;
  endpoint: string;
  getAccessToken: () => Promise<string>;
}

function keys(entity: Entity): { partitionKey: string; rowKey: string } {
  if (!entity.partitionKey || !entity.rowKey || !entity.etag) throw new Error("PII record has no concurrency token.");
  return { partitionKey: entity.partitionKey, rowKey: entity.rowKey };
}

function isConflict(error: unknown): boolean {
  return error instanceof Error && "statusCode" in error && error.statusCode === 412;
}

function parseSettings(job: Entity): PiiSettings {
  return piiSettingsSchema.parse(JSON.parse(String(job.PiiSettings ?? "")));
}

function isOwnedDocument(doc: Entity, job: Entity): boolean {
  return doc.JobId === job.JobId && doc.OwnerId === job.OwnerId &&
    doc.TenantId === job.TenantId && doc.Mode === "anonymization";
}

function resultContainer(deps: PiiWorkerDependencies): ContainerClient {
  return deps.blobs.getContainerClient(process.env.RESULTS_CONTAINER ?? "results");
}

async function writeOnce(container: ContainerClient, name: string, value: unknown): Promise<void> {
  const blob = container.getBlockBlobClient(name);
  try {
    await blob.uploadData(Buffer.from(JSON.stringify(value)), {
      blobHTTPHeaders: { blobContentType: "application/json" },
      conditions: { ifNoneMatch: "*" }
    });
  } catch (error) {
    if (!isConflict(error)) throw error;
  }
}

async function writePreviewOnce(container: ContainerClient, name: string, bytes: Buffer): Promise<void> {
  const blob = container.getBlockBlobClient(name);
  try {
    await blob.uploadData(bytes, {
      blobHTTPHeaders: { blobContentType: "image/png" },
      conditions: { ifNoneMatch: "*" }
    });
  } catch (error) {
    if (!isConflict(error)) throw error;
  }
}

async function readJson(container: ContainerClient, name: string): Promise<unknown> {
  return JSON.parse((await container.getBlobClient(name).downloadToBuffer()).toString("utf8")) as unknown;
}

function readStoredLayout(value: unknown, documentId: string): DocumentLayout {
  if (typeof value !== "object" || value === null || !("documentId" in value) ||
      value.documentId !== documentId || !("content" in value) || typeof value.content !== "string" ||
      !("pages" in value) || !Array.isArray(value.pages) || value.pages.length === 0) {
    throw new Error("Stored PII layout is invalid.");
  }
  return value as DocumentLayout;
}

async function failDocument(deps: PiiWorkerDependencies, doc: Entity, warning: string): Promise<void> {
  await deps.documents.updateEntity({
    ...keys(doc), Status: "failed", Stage: "failed", Warning: warning, LastActivityAt: new Date().toISOString()
  }, "Merge", { etag: doc.etag });
}

async function startExtraction(
  deps: PiiWorkerDependencies,
  job: Entity,
  doc: Entity,
  checkActive: () => Promise<void>
): Promise<void> {
  const jobId = String(job.JobId);
  const documentId = String(doc.DocumentId);
  const prefix = piiArtifactPrefix(jobId, documentId);
  const blobName = String(doc.BlobName ?? "");
  if (!blobName.startsWith(`incoming/${jobId}/${documentId}/`) || !Number.isSafeInteger(Number(doc.Size))) {
    throw new Error("PII source metadata is invalid.");
  }
  const bytes = await deps.blobs.getContainerClient(process.env.DOCUMENTS_CONTAINER ?? "incoming")
    .getBlobClient(blobName).downloadToBuffer();
  if (bytes.length !== Number(doc.Size)) throw new Error("PII source size changed.");
  const dpi = Number(process.env.REDACTION_RENDER_DPI ?? 300);
  const maxPages = Number(process.env.PII_MAX_PAGES ?? 10);
  const inspected = await inspectSourceDocument(bytes, {
    maxPages, dpi, maxInputBytes: 100 * 1024 * 1024, maxPagePixels: 40_000_000
  });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await deps.documents.updateEntity({
    ...keys(doc), Status: "processing", Stage: "extracting", OcrState: "submitting",
    SourceSha256: sha256, PageCount: inspected.pageCount,
    OcrStartedAt: new Date().toISOString(), ArtifactPrefix: prefix
  }, "Merge", { etag: doc.etag });
  const previews = resultContainer(deps);
  for (let pageNumber = 1; pageNumber <= inspected.pageCount; pageNumber++) {
    await checkActive();
    const name = `${prefix}preview-${pageNumber}.png`;
    if (await previews.getBlobClient(name).exists()) continue;
    await writePreviewOnce(previews, name, await renderPagePreview(bytes, pageNumber));
  }
  try {
    const operation = await submitLayoutAnalysis(bytes, {
      endpoint: deps.endpoint, getAccessToken: deps.getAccessToken
    });
    const current = await deps.documents.getEntity(jobId, documentId);
    if (current.Status !== "processing" || current.OcrState !== "submitting" || !current.etag) {
      throw new Error("PII OCR submission state changed unexpectedly.");
    }
    await deps.documents.updateEntity({
      partitionKey: jobId, rowKey: documentId, OcrState: "submitted", OcrOperation: operation
    }, "Merge", { etag: current.etag });
  } catch {
    const current = await deps.documents.getEntity(jobId, documentId);
    if (current.Status === "processing" && current.OcrState === "submitting" && current.etag) {
      await failDocument(deps, current,
        "Trimiterea OCR a eșuat sau are rezultat incert; verificați operațiile Azure înainte de reluare.");
    }
  }
}

async function finishExtraction(deps: PiiWorkerDependencies, job: Entity, doc: Entity): Promise<void> {
  const started = Date.parse(String(doc.OcrStartedAt ?? ""));
  if (doc.OcrState === "submitting") {
    if (Number.isFinite(started) && Date.now() - started > piiLeaseDurationMs) {
      await failDocument(deps, doc, "Starea trimiterii OCR este incertă; verificarea manuală este necesară.");
    }
    return;
  }
  if (doc.OcrState !== "submitted" || typeof doc.OcrOperation !== "string") {
    throw new Error("PII OCR operation is missing.");
  }
  const jobId = String(job.JobId);
  const documentId = String(doc.DocumentId);
  const container = resultContainer(deps);
  const layoutName = `${piiArtifactPrefix(jobId, documentId)}layout.json`;
  const layoutBlob = container.getBlobClient(layoutName);
  let layout: DocumentLayout;
  if (await layoutBlob.exists()) {
    layout = readStoredLayout(await readJson(container, layoutName), documentId);
  } else {
    const operation = await readLayoutAnalysis(doc.OcrOperation, {
      endpoint: deps.endpoint, getAccessToken: deps.getAccessToken
    });
    if (operation.status === "running") return;
    layout = normalizeContentUnderstandingLayout(operation.payload, documentId);
    if (layout.pages.length !== Number(doc.PageCount)) throw new Error("OCR page count differs from the original.");
    await writeOnce(container, layoutName, layout);
  }
  if (layout.pages.length !== Number(doc.PageCount)) throw new Error("Stored OCR page count is invalid.");
  await deleteLayoutAnalysis(doc.OcrOperation, { endpoint: deps.endpoint, getAccessToken: deps.getAccessToken });
  await deps.documents.updateEntity({
    ...keys(doc), Stage: "detecting", OcrState: "completed", OcrOperation: "",
    LastActivityAt: new Date().toISOString()
  }, "Merge", { etag: doc.etag });
}

async function detect(
  deps: PiiWorkerDependencies, job: Entity, doc: Entity, settings: PiiSettings, checkActive: () => Promise<void>
): Promise<void> {
  const jobId = String(job.JobId);
  const documentId = String(doc.DocumentId);
  const container = resultContainer(deps);
  const prefix = piiArtifactPrefix(jobId, documentId);
  const layout = readStoredLayout(await readJson(container, `${prefix}layout.json`), documentId);
  const spans = await detectWithStoredChunks({
    container, prefix, endpoint: deps.endpoint, text: layout.content,
    confidenceThreshold: settings.confidenceThreshold, getAccessToken: deps.getAccessToken, checkActive,
    cacheScope: {
      ownerId: String(job.OwnerId), tenantId: String(job.TenantId), documentId,
      sourceSha256: String(doc.SourceSha256), analyzerVersion: "prebuilt-layout:2026-06-01-preview:utf16:geography"
    },
  });
  const combined = deduplicateSpans([
    ...spans,
    ...detectCustomPii(layout.content, settings.customIdentifiers.length ? ["Custom"] : [], settings.customIdentifiers)
  ]);
  let detections = mapPiiToLayout(layout, combined);
  const hasQualityWarnings = layout.hasWarnings || !layout.content.trim() || layout.pages.some((page) =>
    !page.reliable || page.words.length === 0 || page.words.some((word) => word.confidence !== undefined && word.confidence < 0.75)
  );
  detections = detections.map((item) => ({
    ...item,
    status: settings.requireManualReview || item.reviewRequired || item.mappingStatus !== "mapped"
      ? "pending" : "approved"
  }));
  const requiresReview = detections.some((item) => item.status === "pending") ||
    (hasQualityWarnings && detections.length === 0);
  await checkActive();
  const artifact: PiiReviewArtifact = {
    version: 1, jobId, ownerId: String(job.OwnerId), tenantId: String(job.TenantId),
    sourceSha256: String(doc.SourceSha256), layout, detections
  };
  await writeOnce(container, `${prefix}review.json`, artifact);
  await deps.documents.updateEntity({
    ...keys(doc), Status: requiresReview ? "review" : "queued",
    Stage: requiresReview ? "awaiting_review" : "redacting",
    DetectionCount: detections.length, HumanReviewCompleted: false,
    OcrQualityWarning: !!hasQualityWarnings, LastActivityAt: new Date().toISOString()
  }, "Merge", { etag: doc.etag });
}

async function listJobDocuments(deps: PiiWorkerDependencies, job: Entity): Promise<Entity[]> {
  const jobId = String(job.JobId).replaceAll("'", "''");
  const results: Entity[] = [];
  for await (const doc of deps.documents.listEntities({
    queryOptions: { filter: `PartitionKey eq '${jobId}'` }
  })) {
    if (!isOwnedDocument(doc, job)) throw new Error("PII job contains a document outside its owner scope.");
    results.push(doc);
  }
  return results;
}

async function cancelPiiJob(deps: PiiWorkerDependencies, documents: Entity[]): Promise<void> {
  for (const doc of documents) {
    if (doc.Status === "completed" || doc.Status === "cancelled") continue;
    for (const operation of [doc.OcrOperation, doc.ValidationOcrOperation]) {
      if (typeof operation === "string" && operation) {
        await deleteLayoutAnalysis(operation, { endpoint: deps.endpoint, getAccessToken: deps.getAccessToken });
      }
    }
    const uncertain = doc.OcrState === "submitting" || doc.ValidationOcrState === "submitting";
    await deps.documents.updateEntity({
      ...keys(doc), Status: "cancelled", Stage: "cancelled", TechnicalValidationPassed: false,
      OcrOperation: "", ValidationOcrOperation: "",
      Warning: uncertain
        ? "O cerere OCR deja trimisă poate continua în Azure; rezultatul ei nu este disponibil pentru ștergere imediată."
        : "Procesarea a fost anulată. O cerere OCR deja trimisă poate continua în Azure.",
      LastActivityAt: new Date().toISOString()
    }, "Merge", { etag: doc.etag });
  }
}

export async function processPiiJob(deps: PiiWorkerDependencies, candidate: Entity, context: WorkerContext): Promise<void> {
  if (candidate.Mode !== "anonymization" ||
      (process.env.ENABLE_PII_REDACTION !== "true" && candidate.Status !== "cancelling")) return;
  const ownerId = String(candidate.OwnerId ?? "");
  const jobId = String(candidate.JobId ?? "");
  const job = await deps.jobs.getEntity("owner", `${ownerId}:${jobId}`);
  if (job.Mode !== "anonymization" || job.OwnerId !== candidate.OwnerId || job.TenantId !== candidate.TenantId ||
      !["queued", "processing", "review", "cancelling"].includes(String(job.Status))) return;
  if (hasActivePiiLease(job)) return;
  const leaseId = randomUUID();
  try {
    await deps.jobs.updateEntity({
      ...keys(job), Status: job.Status === "queued" ? "processing" : job.Status,
      PiiLeaseId: leaseId, PiiLeaseUntil: new Date(Date.now() + piiLeaseDurationMs).toISOString()
    }, "Merge", { etag: job.etag });
  } catch (error) {
    if (isConflict(error)) return;
    throw error;
  }
  try {
    if (job.Status === "cancelling") {
      await cancelPiiJob(deps, await listJobDocuments(deps, job));
      const current = await deps.jobs.getEntity("owner", `${ownerId}:${jobId}`);
      if (current.PiiLeaseId === leaseId && current.Status === "cancelling") {
        await deps.jobs.updateEntity({
          ...keys(current), Status: "cancelled", PiiLeaseId: "", PiiLeaseUntil: "",
          CancelledAt: new Date().toISOString(), LastActivityAt: new Date().toISOString()
        }, "Merge", { etag: current.etag });
      }
      return;
    }
    const settings = parseSettings(job);
    const documents = await listJobDocuments(deps, job);
    const checkActive = async () => {
      const current = await deps.jobs.getEntity("owner", `${ownerId}:${jobId}`);
      if (current.PiiLeaseId !== leaseId || current.Status === "cancelling") throw new PiiWorkStoppedError();
    };
    for (const doc of documents) {
      try {
        await checkActive();
        if (doc.Status === "queued" && !doc.Stage) await startExtraction(deps, job, doc, checkActive);
        else if (doc.Status === "processing" && doc.Stage === "extracting") await finishExtraction(deps, job, doc);
        else if (doc.Status === "processing" && doc.Stage === "detecting") await detect(deps, job, doc, settings, checkActive);
        else if (["queued", "processing"].includes(String(doc.Status)) && doc.Stage === "redacting") {
          await beginPiiExport(deps, job, doc, settings, checkActive);
        } else if (doc.Status === "processing" && doc.Stage === "validating") {
          await finishPiiValidation(deps, job, doc, settings, checkActive);
        }
      } catch (error) {
        if (error instanceof PiiWorkStoppedError) break;
        if (isConflict(error)) continue;
        if (["extracting", "validating"].includes(String(doc.Stage)) && error instanceof OcrTransientError) {
          context.error(`PII_OCR_POLL_OR_STORAGE_ERROR document=${String(doc.DocumentId)}`);
          continue;
        }
        try {
          const current = await deps.documents.getEntity(jobId, String(doc.DocumentId));
          if (current.Status === "queued" || current.Status === "processing") {
            if (error instanceof PiiNeedsReviewError) {
              await deps.documents.updateEntity({
                ...keys(current), Status: "review", Stage: "awaiting_review",
                HumanReviewCompleted: false, TechnicalValidationPassed: false,
                Warning: "Rezultatul necesită o nouă verificare înainte de export."
              }, "Merge", { etag: current.etag });
            } else {
              await failDocument(deps, current, "Procesarea de anonimizare a eșuat; verificați documentul și configurația.");
            }
          }
        } catch (failure) {
          if (!isConflict(failure)) throw failure;
        }
        context.error(`PII_PROCESSING_FAILED document=${String(doc.DocumentId)}`);
      }
    }
    const updated = await listJobDocuments(deps, job);
    const active = updated.some((doc) => ["uploading", "queued", "processing"].includes(String(doc.Status)));
    const complete = updated.filter((doc) => doc.Status === "completed").length;
    const failed = updated.filter((doc) => doc.Status === "failed").length;
    const awaitingReview = updated.some((doc) => doc.Status === "review");
    const current = await deps.jobs.getEntity("owner", `${ownerId}:${jobId}`);
    if (current.PiiLeaseId === leaseId) {
      await deps.jobs.updateEntity({
        ...keys(current),
        Status: current.Status === "cancelling" ? "cancelling" :
          active ? "processing" : awaitingReview || (complete > 0 && failed > 0) ? "review" : failed ? "failed" : "completed",
        CompletedCount: complete, FailedCount: failed, PiiLeaseId: "", PiiLeaseUntil: "",
        LastActivityAt: new Date().toISOString()
      }, "Merge", { etag: current.etag });
    }
  } catch {
    context.error(`PII_JOB_PROCESSING_FAILED job=${jobId}`);
    const current = await deps.jobs.getEntity("owner", `${ownerId}:${jobId}`);
    if (current.PiiLeaseId === leaseId) {
      await deps.jobs.updateEntity({
        ...keys(current), Status: current.Status === "cancelling" ? "cancelling" : "processing",
        PiiLeaseId: "", PiiLeaseUntil: "",
        SubmissionError: current.Status === "cancelling"
          ? "Anularea așteaptă disponibilitatea serviciului OCR."
          : "Procesarea de anonimizare necesită verificarea serviciului."
      }, "Merge", { etag: current.etag });
    }
    throw new Error("PII job processing failed.");
  }
}
