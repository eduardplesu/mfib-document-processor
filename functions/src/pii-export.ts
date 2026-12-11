import { createHash, randomUUID } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import type { ContainerClient } from "@azure/storage-blob";
import { deleteLayoutAnalysis, readLayoutAnalysis, submitLayoutAnalysis } from "../../src/lib/pii/content-understanding";
import { detectCustomPii } from "../../src/lib/pii/custom-rules";
import { polygonBounds } from "../../src/lib/pii/geometry";
import { mapPiiToLayout, normalizeContentUnderstandingLayout, type DocumentLayout } from "../../src/lib/pii/layout";
import { BatchPseudonyms, sanitizeMarkdown, type BatchPseudonymState } from "../../src/lib/pii/markdown";
import { redactDocumentToPdf, type RedactionSummary } from "../../src/lib/pii/pdf-redaction";
import { parseReviewArtifact, piiArtifactPrefix, type PiiReviewArtifact } from "../../src/lib/pii/records";
import { buildRedactionReport } from "../../src/lib/pii/report";
import { assertReviewComplete } from "../../src/lib/pii/review";
import type { PiiSettings } from "../../src/lib/pii/settings";
import { deduplicateSpans } from "../../src/lib/pii/types";
import { validateRedactedPdf } from "../../src/lib/pii/validate-pdf";
import { detectWithStoredChunks } from "./pii-language-cache";
import type { PiiWorkerDependencies } from "./pii-worker";

type Entity = Record<string, unknown> & { partitionKey?: string; rowKey?: string; etag?: string };

export class PiiNeedsReviewError extends Error {
  constructor(readonly warning: string) {
    super("The document requires further review.");
    this.name = "PiiNeedsReviewError";
  }
}

function keys(entity: Entity): { partitionKey: string; rowKey: string } {
  if (!entity.partitionKey || !entity.rowKey || !entity.etag) throw new Error("PII record has no concurrency token.");
  return { partitionKey: entity.partitionKey, rowKey: entity.rowKey };
}

function scope(job: Entity, doc: Entity) {
  return {
    jobId: String(job.JobId), documentId: String(doc.DocumentId), ownerId: String(job.OwnerId),
    tenantId: String(job.TenantId), sourceSha256: String(doc.SourceSha256)
  };
}

async function readJson(container: ContainerClient, name: string): Promise<unknown> {
  return JSON.parse((await container.getBlobClient(name).downloadToBuffer()).toString("utf8")) as unknown;
}

async function writeJson(container: ContainerClient, name: string, value: unknown): Promise<string> {
  const result = await container.getBlockBlobClient(name).uploadData(Buffer.from(JSON.stringify(value)), {
    blobHTTPHeaders: { blobContentType: "application/json" }
  });
  if (!result.etag) throw new Error("Stored PII artifact has no concurrency token.");
  return result.etag;
}

async function readReview(container: ContainerClient, job: Entity, doc: Entity): Promise<PiiReviewArtifact> {
  const identity = scope(job, doc);
  return parseReviewArtifact(await readJson(container,
    `${piiArtifactPrefix(identity.jobId, identity.documentId)}review.json`), identity);
}

function attemptPrefix(job: Entity, doc: Entity): string {
  const identity = scope(job, doc);
  const attempt = String(doc.ExportAttempt ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attempt)) {
    throw new Error("Invalid PII export attempt.");
  }
  return `${piiArtifactPrefix(identity.jobId, identity.documentId)}exports/${attempt}/`;
}

async function sourceBytes(deps: PiiWorkerDependencies, job: Entity, doc: Entity): Promise<Buffer> {
  const identity = scope(job, doc);
  const name = String(doc.BlobName ?? "");
  if (!name.startsWith(`incoming/${identity.jobId}/${identity.documentId}/`)) throw new Error("Invalid PII source path.");
  const bytes = await deps.blobs.getContainerClient(process.env.DOCUMENTS_CONTAINER ?? "incoming")
    .getBlobClient(name).downloadToBuffer();
  if (bytes.length !== Number(doc.Size) || createHash("sha256").update(bytes).digest("hex") !== identity.sourceSha256) {
    throw new Error("The PII source document changed after analysis.");
  }
  return bytes;
}

async function validateText(
  deps: PiiWorkerDependencies,
  container: ContainerClient,
  prefix: string,
  job: Entity,
  doc: Entity,
  settings: PiiSettings,
  text: string,
  label: string,
  checkActive: () => Promise<void>
) {
  const identity = scope(job, doc);
  const serviceSpans = await detectWithStoredChunks({
    container, prefix, endpoint: deps.endpoint, text,
    confidenceThreshold: settings.confidenceThreshold, getAccessToken: deps.getAccessToken, checkActive,
    cacheScope: {
      ownerId: identity.ownerId, tenantId: identity.tenantId, documentId: identity.documentId,
      sourceSha256: identity.sourceSha256,
      analyzerVersion: `${label}:2026-06-01-preview:utf16:geography:${String(doc.ExportAttempt)}`
    }
  });
  return deduplicateSpans([
    ...serviceSpans,
    ...detectCustomPii(text, settings.customIdentifiers.length ? ["Custom"] : [], settings.customIdentifiers)
  ]);
}

async function generateMarkdown(
  deps: PiiWorkerDependencies,
  container: ContainerClient,
  job: Entity,
  doc: Entity,
  settings: PiiSettings,
  artifact: PiiReviewArtifact,
  checkActive: () => Promise<void>
): Promise<string> {
  const identity = scope(job, doc);
  let pseudonyms: BatchPseudonyms | undefined;
  const mappingName = `${identity.jobId}/pii-pseudonyms.json`;
  if (settings.replacementStrategy === "pseudonymize") {
    const mappingBlob = container.getBlobClient(mappingName);
    const state = await mappingBlob.exists() ? await readJson(container, mappingName) as BatchPseudonymState : undefined;
    pseudonyms = new BatchPseudonyms({
      ownerId: identity.ownerId, tenantId: identity.tenantId, jobId: identity.jobId
    }, state);
  }
  let markdown: string;
  try {
    markdown = sanitizeMarkdown(artifact.layout, artifact.detections, {
      reviewCompleted: true, strategy: settings.replacementStrategy, pseudonyms
    });
  } catch {
    throw new PiiNeedsReviewError("REDACTION_TEXT_MAPPING");
  }
  if (pseudonyms) {
    await writeJson(container, mappingName, pseudonyms.snapshot());
    pseudonyms.clear();
  }
  const residual = await validateText(deps, container, `${attemptPrefix(job, doc)}markdown-validation/`,
    job, doc, settings, markdown, "markdown-validation", checkActive);
  if (residual.length) throw new PiiNeedsReviewError("RESIDUAL_MARKDOWN_PII");
  return markdown;
}

export async function beginPiiExport(
  deps: PiiWorkerDependencies,
  job: Entity,
  doc: Entity,
  settings: PiiSettings,
  checkActive: () => Promise<void>
): Promise<void> {
  await checkActive();
  const identity = scope(job, doc);
  if (doc.Status === "queued") {
    await deps.documents.updateEntity({
      ...keys(doc), Status: "processing", Stage: "redacting", ExportAttempt: randomUUID(),
      ExportStartedAt: new Date().toISOString(), TechnicalValidationPassed: false
    }, "Merge", { etag: doc.etag });
    doc = await deps.documents.getEntity(identity.jobId, identity.documentId);
  }
  const container = deps.blobs.getContainerClient(process.env.RESULTS_CONTAINER ?? "results");
  const artifact = await readReview(container, job, doc);
  assertReviewComplete(artifact.layout, artifact.detections);
  if ((settings.requireManualReview || artifact.detections.some((item) => item.reviewRequired)) &&
      doc.HumanReviewCompleted !== true) {
    throw new PiiNeedsReviewError("HUMAN_REVIEW_REQUIRED");
  }
  const prefix = attemptPrefix(job, doc);
  let markdownSha256 = "";
  if (settings.exportMarkdown) {
    const markdown = await generateMarkdown(deps, container, job, doc, settings, artifact, checkActive);
    markdownSha256 = createHash("sha256").update(markdown).digest("hex");
    await container.getBlockBlobClient(`${prefix}candidate.md`).uploadData(Buffer.from(markdown), {
      blobHTTPHeaders: { blobContentType: "text/markdown; charset=utf-8" }
    });
  }
  await checkActive();
  const bytes = await sourceBytes(deps, job, doc);
  const candidate = container.getBlockBlobClient(`${prefix}candidate.pdf`);
  const stream = new PassThrough();
  const uploading = candidate.uploadStream(stream, 4 * 1024 * 1024, 1, {
    blobHTTPHeaders: { blobContentType: "application/pdf" }
  });
  void uploading.catch(() => stream.destroy(new Error("Candidate upload failed.")));
  const dpi = Number(process.env.REDACTION_RENDER_DPI ?? 300);
  let summary: RedactionSummary;
  try {
    summary = await redactDocumentToPdf(bytes, artifact.layout, artifact.detections, stream, {
      dpi, maxPages: Number(process.env.PII_MAX_PAGES ?? 10), reviewCompleted: true
    });
    await uploading;
  } catch (error) {
    stream.destroy();
    await uploading.catch(() => undefined);
    await candidate.deleteIfExists();
    throw error;
  }
  const pdf = await candidate.downloadToBuffer();
  await validateRedactedPdf(pdf, summary, artifact.detections, { dpi });
  await writeJson(container, `${prefix}summary.json`, summary);
  await checkActive();
  const current = await deps.documents.getEntity(identity.jobId, identity.documentId);
  if (current.Status !== "processing" || current.Stage !== "redacting" ||
      current.ExportAttempt !== doc.ExportAttempt) throw new Error("PII export state changed.");
  await deps.documents.updateEntity({
    ...keys(current), Stage: "validating", ValidationOcrState: "submitting",
    ValidationOcrStartedAt: new Date().toISOString(),
    CandidatePdfSha256: createHash("sha256").update(pdf).digest("hex"),
    ValidationPreviewAvailable: false,
    CandidateMarkdownSha256: markdownSha256
  }, "Merge", { etag: current.etag });
  try {
    const operation = await submitLayoutAnalysis(pdf, {
      endpoint: deps.endpoint, getAccessToken: deps.getAccessToken
    });
    const updated = await deps.documents.getEntity(identity.jobId, identity.documentId);
    if (updated.Status !== "processing" || updated.ValidationOcrState !== "submitting" ||
        updated.ExportAttempt !== doc.ExportAttempt) throw new Error("PII validation state changed.");
    await deps.documents.updateEntity({
      ...keys(updated), ValidationOcrState: "submitted", ValidationOcrOperation: operation
    }, "Merge", { etag: updated.etag });
  } catch {
    const updated = await deps.documents.getEntity(identity.jobId, identity.documentId);
    if (updated.Status === "processing" && updated.ValidationOcrState === "submitting") {
      await deps.documents.updateEntity({
        ...keys(updated), Status: "failed", Stage: "failed",
        Warning: "Validarea OCR are un rezultat incert; verificați operațiile Azure înainte de reluare."
      }, "Merge", { etag: updated.etag });
    }
  }
}

function readValidationLayout(value: unknown, documentId: string): DocumentLayout {
  if (typeof value !== "object" || value === null || !("documentId" in value) ||
      value.documentId !== documentId || !("content" in value) || typeof value.content !== "string" ||
      !("pages" in value) || !Array.isArray(value.pages) || value.pages.length === 0) {
    throw new Error("Stored validation layout is invalid.");
  }
  return value as DocumentLayout;
}

async function returnForReview(
  deps: PiiWorkerDependencies,
  container: ContainerClient,
  job: Entity,
  doc: Entity,
  additions: PiiReviewArtifact["detections"],
  warning: string,
  continueProcessing = false
): Promise<void> {
  const identity = scope(job, doc);
  const name = `${piiArtifactPrefix(identity.jobId, identity.documentId)}review.json`;
  const blob = container.getBlockBlobClient(name);
  const properties = await blob.getProperties();
  if (!properties.etag) throw new Error("PII review has no concurrency token.");
  const original = JSON.parse((await blob.downloadToBuffer(0, undefined, {
    conditions: { ifMatch: properties.etag }
  })).toString("utf8")) as unknown;
  const review = parseReviewArtifact(original, identity);
  const attempt = String(doc.ExportAttempt);
  if (!review.appliedValidationAttempts?.includes(attempt)) {
    review.detections.push(...additions);
    review.appliedValidationAttempts = [...(review.appliedValidationAttempts ?? []), attempt];
    await blob.uploadData(Buffer.from(JSON.stringify(review)), {
      blobHTTPHeaders: { blobContentType: "application/json" },
      conditions: { ifMatch: properties.etag }
    });
  }
  const current = await deps.documents.getEntity(identity.jobId, identity.documentId);
  if (current.Status !== "processing" || current.ExportAttempt !== doc.ExportAttempt) {
    throw new Error("PII review state changed.");
  }
  await deps.documents.updateEntity({
    ...keys(current),
    Status: continueProcessing ? "queued" : "review",
    Stage: continueProcessing ? "redacting" : "awaiting_review",
    HumanReviewCompleted: false,
    TechnicalValidationPassed: false, DetectionCount: review.detections.length,
    Warning: warning, ValidationOcrOperation: "", LastActivityAt: new Date().toISOString(),
    ValidationPreviewAvailable: !continueProcessing,
    AllowSignedOffResiduals: false,
    AutomaticExpansionAttempts: continueProcessing
      ? Number(current.AutomaticExpansionAttempts ?? 0) + 1
      : Number(current.AutomaticExpansionAttempts ?? 0)
  }, "Merge", { etag: current.etag });
}

function detectionCoverageStatus(
  current: ReadonlyArray<PiiReviewArtifact["detections"][number]>,
  candidate: PiiReviewArtifact["detections"][number]
): "covered" | "extends" | "unmapped" {
  if (candidate.mappingStatus !== "mapped") return "unmapped";
  const additions = candidate.polygons.map(polygonBounds);
  const approved = current.filter((item) =>
    item.status === "approved" && item.pageNumber === candidate.pageNumber
  );
  const covered = additions.every((addition) => approved.some((item) =>
    item.polygons.some((polygon) => {
      const existing = polygonBounds(polygon);
      return existing.left <= addition.left && existing.top <= addition.top &&
        existing.right >= addition.right && existing.bottom >= addition.bottom;
    })
  ));
  if (covered) return "covered";
  return additions.some((addition) => !approved.some((item) =>
    item.status === "approved" && item.pageNumber === candidate.pageNumber &&
    item.polygons.some((polygon) => {
      const existing = polygonBounds(polygon);
      return existing.left <= addition.left && existing.top <= addition.top &&
        existing.right >= addition.right && existing.bottom >= addition.bottom;
    })
  )) ? "extends" : "unmapped";
}

export async function finishPiiValidation(
  deps: PiiWorkerDependencies,
  job: Entity,
  doc: Entity,
  settings: PiiSettings,
  checkActive: () => Promise<void>
): Promise<void> {
  await checkActive();
  const identity = scope(job, doc);
  const started = Date.parse(String(doc.ValidationOcrStartedAt ?? ""));
  if (doc.ValidationOcrState === "submitting") {
    if (Number.isFinite(started) && Date.now() - started > 12 * 60_000) {
      throw new Error("PII validation OCR submission outcome is uncertain.");
    }
    return;
  }
  if (doc.ValidationOcrState !== "submitted" || typeof doc.ValidationOcrOperation !== "string") {
    throw new Error("PII validation OCR operation is missing.");
  }
  const results = deps.blobs.getContainerClient(process.env.RESULTS_CONTAINER ?? "results");
  const prefix = attemptPrefix(job, doc);
  const layoutName = `${prefix}validation-layout.json`;
  let validationLayout: DocumentLayout;
  if (await results.getBlobClient(layoutName).exists()) {
    validationLayout = readValidationLayout(await readJson(results, layoutName), identity.documentId);
  } else {
    const operation = await readLayoutAnalysis(doc.ValidationOcrOperation, {
      endpoint: deps.endpoint, getAccessToken: deps.getAccessToken
    });
    if (operation.status === "running") return;
    validationLayout = normalizeContentUnderstandingLayout(operation.payload, identity.documentId);
    await writeJson(results, layoutName, validationLayout);
  }
  if (validationLayout.pages.length !== Number(doc.PageCount)) {
    throw new Error("PII validation OCR returned the wrong page count.");
  }
  await deleteLayoutAnalysis(doc.ValidationOcrOperation, {
    endpoint: deps.endpoint, getAccessToken: deps.getAccessToken
  });
  const residual = doc.AllowSignedOffResiduals === true
    ? []
    : await validateText(deps, results, `${prefix}pdf-validation/`,
      job, doc, settings, validationLayout.content, "pdf-validation", checkActive);
  await checkActive();
  const review = await readReview(results, job, doc);
  const qualityWarning = validationLayout.hasWarnings || validationLayout.pages.some((page) => !page.reliable);
  if (residual.length || qualityWarning) {
    const mappedResidual = mapPiiToLayout(validationLayout, residual).map((item) => ({
      ...item, detectionSource: "validation" as const, offset: undefined, length: undefined,
      reviewRequired: item.reviewRequired || item.mappingStatus !== "mapped",
      status: !item.reviewRequired && item.mappingStatus === "mapped" ? "approved" as const : "pending" as const
    }));
    const additions = mappedResidual.filter((item) =>
      detectionCoverageStatus(review.detections, item) !== "covered"
    );
    const coveredResidual = mappedResidual.length - additions.length;
    const canExpandAutomatically = additions.length > 0 &&
      additions.every((item) => item.status === "approved") &&
      additions.some((item) => detectionCoverageStatus(review.detections, item) === "extends") &&
      Number(doc.AutomaticExpansionAttempts ?? 0) < 2;
    if (additions.length > 0 || qualityWarning) {
      await returnForReview(deps, results, job, doc, additions,
        additions.length ? "Validarea a găsit posibile date sensibile în afara măștilor; verificați din nou." :
          "Calitatea OCR a rezultatului necesită o nouă verificare.",
        canExpandAutomatically);
      return;
    }
    void coveredResidual;
  }
  assertReviewComplete(review.layout, review.detections);
  const pdfEtag = await verifiedBlobEtag(results, `${prefix}candidate.pdf`, String(doc.CandidatePdfSha256));
  const markdownEtag = settings.exportMarkdown
    ? await verifiedBlobEtag(results, `${prefix}candidate.md`, String(doc.CandidateMarkdownSha256)) : undefined;
  await checkActive();
  const output = deps.blobs.getContainerClient(process.env.OUTPUTS_CONTAINER ?? "outputs");
  const outputPrefix = `${identity.jobId}/${identity.documentId}/document.`;
  const formats: string[] = [];
  const outputEtags: Record<string, string> = {};
  if (settings.exportPdf) {
    outputEtags["redacted.pdf"] = await copyBetweenContainers(results, `${prefix}candidate.pdf`,
      output, `${outputPrefix}redacted.pdf`, "application/pdf", pdfEtag);
    formats.push("redacted.pdf");
  }
  if (settings.exportMarkdown) {
    outputEtags["redacted.md"] = await copyBetweenContainers(results, `${prefix}candidate.md`, output, `${outputPrefix}redacted.md`,
      "text/markdown; charset=utf-8", markdownEtag!);
    formats.push("redacted.md");
  }
  if (settings.exportReport) {
    const report = buildRedactionReport({
      jobId: identity.jobId, documentId: identity.documentId,
      categories: [...new Set(review.detections.map((detection) => detection.category))],
      detections: review.detections, humanReviewCompleted: doc.HumanReviewCompleted === true,
      technicalValidationPassed: true, warnings: []
    });
    const validationReport = {
      documentId: identity.documentId, pageCount: validationLayout.pages.length,
      technicalValidationPassed: true, humanReviewCompleted: doc.HumanReviewCompleted === true,
      residualDetections: 0, note: "Validarea automată nu garantează absența tuturor datelor personale."
    };
    outputEtags["redaction-report.json"] = await writeJson(output, `${outputPrefix}redaction-report.json`, report);
    outputEtags["validation-report.json"] = await writeJson(output, `${outputPrefix}validation-report.json`, validationReport);
    formats.push("redaction-report.json", "validation-report.json");
  }
  await checkActive();
  const current = await deps.documents.getEntity(identity.jobId, identity.documentId);
  if (current.Status !== "processing" || current.ExportAttempt !== doc.ExportAttempt) {
    throw new Error("PII completion state changed.");
  }
  await deps.documents.updateEntity({
    ...keys(current), Status: "completed", Stage: "completed", Outputs: JSON.stringify(formats),
    OutputEtags: JSON.stringify(outputEtags),
    TechnicalValidationPassed: true, ValidationOcrState: "completed", ValidationOcrOperation: "",
    AllowSignedOffResiduals: false, CompletedAt: new Date().toISOString(), Warning: ""
  }, "Merge", { etag: current.etag });
}

async function verifiedBlobEtag(container: ContainerClient, name: string, expectedHash: string): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error("Validated PII output hash is missing.");
  const blob = container.getBlobClient(name);
  const properties = await blob.getProperties();
  if (!properties.etag) throw new Error("Validated PII output has no concurrency token.");
  const bytes = await blob.downloadToBuffer(0, undefined, { conditions: { ifMatch: properties.etag } });
  if (createHash("sha256").update(bytes).digest("hex") !== expectedHash) {
    throw new Error("Validated PII output changed before publication.");
  }
  return properties.etag;
}

async function copyBetweenContainers(
  sourceContainer: ContainerClient,
  sourceName: string,
  destinationContainer: ContainerClient,
  destinationName: string,
  mime: string,
  etag: string
): Promise<string> {
  const source = await sourceContainer.getBlobClient(sourceName).download(0, undefined, { conditions: { ifMatch: etag } });
  if (!source.readableStreamBody) throw new Error("Validated PII output is missing.");
  const result = await destinationContainer.getBlockBlobClient(destinationName).uploadStream(
    Readable.from(source.readableStreamBody as AsyncIterable<Uint8Array>), 4 * 1024 * 1024, 1,
    { blobHTTPHeaders: { blobContentType: mime } }
  );
  if (!result.etag) throw new Error("Published PII output has no concurrency token.");
  return result.etag;
}
