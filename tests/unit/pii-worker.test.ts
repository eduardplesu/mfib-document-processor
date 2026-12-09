import { beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { TableClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import { piiSettingsSchema } from "../../src/lib/pii/settings";
import type { PiiSpan } from "../../src/lib/pii/types";

type Entity = Record<string, unknown> & { partitionKey: string; rowKey: string; etag: string };
const mocks = vi.hoisted(() => ({
  jobs: new Map<string, Entity>(),
  documents: new Map<string, Entity>(),
  blobs: new Map<string, Buffer>(),
  submit: vi.fn(),
  read: vi.fn(),
  remove: vi.fn(),
  inspect: vi.fn(),
  detect: vi.fn(),
  renderPreview: vi.fn(),
  beginExport: vi.fn(),
  finishValidation: vi.fn()
}));

vi.mock("@azure/data-tables", () => ({
  TableClient: class {
    private rows: Map<string, Entity>;
    constructor(_url: string, name: string) {
      this.rows = name === "Jobs" ? mocks.jobs : mocks.documents;
    }
    async getEntity(partitionKey: string, rowKey: string) {
      const row = this.rows.get(`${partitionKey}:${rowKey}`);
      if (!row) throw Object.assign(new Error("not found"), { statusCode: 404 });
      return { ...row };
    }
    async updateEntity(update: Record<string, unknown>, _mode: string, options?: { etag?: string }) {
      const key = `${String(update.partitionKey)}:${String(update.rowKey)}`;
      const row = this.rows.get(key);
      if (!row) throw Object.assign(new Error("not found"), { statusCode: 404 });
      if (options?.etag && options.etag !== row.etag) throw Object.assign(new Error("conflict"), { statusCode: 412 });
      this.rows.set(key, { ...row, ...update, etag: String(Number(row.etag) + 1) });
    }
    async *listEntities() {
      for (const row of this.rows.values()) yield { ...row };
    }
  }
}));

vi.mock("@azure/storage-blob", () => ({
  BlobServiceClient: class {
    getContainerClient(container: string) {
      function blob(name: string) {
        const key = `${container}:${name}`;
        return {
          exists: async () => mocks.blobs.has(key),
          downloadToBuffer: async () => {
            const value = mocks.blobs.get(key);
            if (!value) throw Object.assign(new Error("not found"), { statusCode: 404 });
            return Buffer.from(value);
          },
          uploadData: async (bytes: Buffer, options?: { conditions?: { ifNoneMatch?: string } }) => {
            if (options?.conditions?.ifNoneMatch && mocks.blobs.has(key)) {
              throw Object.assign(new Error("conflict"), { statusCode: 412 });
            }
            mocks.blobs.set(key, Buffer.from(bytes));
          }
        };
      }
      return { getBlobClient: blob, getBlockBlobClient: blob };
    }
  }
}));

vi.mock("../../src/lib/pii/content-understanding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/pii/content-understanding")>();
  return { ...actual, submitLayoutAnalysis: mocks.submit, readLayoutAnalysis: mocks.read, deleteLayoutAnalysis: mocks.remove };
});
vi.mock("../../src/lib/pii/inspect-source", () => ({ inspectSourceDocument: mocks.inspect }));
vi.mock("../../functions/src/pii-language-cache", () => ({ detectWithStoredChunks: mocks.detect }));
vi.mock("../../src/lib/pii/preview", () => ({ renderPagePreview: mocks.renderPreview }));
vi.mock("../../functions/src/pii-export", () => ({
  beginPiiExport: mocks.beginExport,
  finishPiiValidation: mocks.finishValidation,
  PiiNeedsReviewError: class extends Error {}
}));

import { processPiiJob } from "../../functions/src/pii-worker";

const jobId = "00000000-0000-4000-8000-000000000001";
const documentId = "00000000-0000-4000-8000-000000000002";
const operation = "https://example.invalid/contentunderstanding/analyzerResults/id?api-version=2026-06-01-preview";
const text = "test@example.invalid";
const context = { log: vi.fn(), error: vi.fn() };
const deps = {
  jobs: new TableClient("https://example.invalid", "Jobs"),
  documents: new TableClient("https://example.invalid", "Documents"),
  blobs: new BlobServiceClient("https://example.invalid"),
  endpoint: "https://example.invalid",
  getAccessToken: async () => "fake-token"
};
const jobKey = `owner:user-1:${jobId}`;
const docKey = `${jobId}:${documentId}`;
const layoutResult = {
  result: {
    stringEncoding: "utf16",
    contents: [{
      markdown: text, unit: "pixel",
      pages: [{
        pageNumber: 1, width: 100, height: 100, spans: [{ offset: 0, length: text.length }],
        words: [{ content: text, span: { offset: 0, length: text.length },
          source: "D(1,10,10,90,10,90,20,10,20)", confidence: 0.99 }]
      }]
    }]
  }
};

function job(): Entity {
  const entity = mocks.jobs.get(jobKey);
  if (!entity) throw new Error("Missing test job");
  return { ...entity };
}
function doc(): Entity {
  const entity = mocks.documents.get(docKey);
  if (!entity) throw new Error("Missing test document");
  return { ...entity };
}

describe("PII worker coordination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("ENABLE_PII_REDACTION", "true");
    mocks.jobs.clear(); mocks.documents.clear(); mocks.blobs.clear();
    mocks.jobs.set(jobKey, {
      partitionKey: "owner", rowKey: `user-1:${jobId}`, etag: "1",
      JobId: jobId, OwnerId: "user-1", TenantId: "tenant-1", Mode: "anonymization", Status: "queued",
      PiiSettings: JSON.stringify(piiSettingsSchema.parse({ categories: ["Email"], requireManualReview: true }))
    });
    const source = Buffer.from("synthetic-document");
    const blobName = `incoming/${jobId}/${documentId}/source.pdf`;
    mocks.documents.set(docKey, {
      partitionKey: jobId, rowKey: documentId, etag: "1",
      JobId: jobId, DocumentId: documentId, OwnerId: "user-1", TenantId: "tenant-1",
      Mode: "anonymization", Status: "queued", BlobName: blobName, Size: source.length
    });
    mocks.blobs.set(`incoming:${blobName}`, source);
    mocks.inspect.mockResolvedValue({ pageCount: 1 });
    mocks.renderPreview.mockResolvedValue(Buffer.from("preview"));
    mocks.submit.mockResolvedValue(operation);
    mocks.remove.mockResolvedValue(undefined);
    mocks.read.mockResolvedValue({ status: "running" });
    const spans: PiiSpan[] = [{
      category: "Email", offset: 0, length: text.length, confidenceScore: 0.99,
      detectionSource: "azure-language", reviewRequired: false
    }];
    mocks.detect.mockResolvedValue(spans);
  });
  afterAll(() => vi.unstubAllEnvs());

  it("resumes OCR without resubmitting and persists a review artifact", async () => {
    await processPiiJob(deps, job(), context);
    expect(doc()).toMatchObject({ Status: "processing", Stage: "extracting", OcrState: "submitted" });
    await processPiiJob(deps, job(), context);
    expect(mocks.submit).toHaveBeenCalledOnce();
    mocks.read.mockResolvedValueOnce({ status: "succeeded", payload: layoutResult });
    await processPiiJob(deps, job(), context);
    expect(doc().Stage).toBe("detecting");
    await processPiiJob(deps, job(), context);
    expect(doc()).toMatchObject({ Status: "review", Stage: "awaiting_review", DetectionCount: 1 });
    const artifact = mocks.blobs.get(`results:${jobId}/${documentId}/pii/review.json`);
    expect(artifact).toBeDefined();
    expect(JSON.parse(artifact!.toString()).detections[0]).toMatchObject({ category: "Email", status: "pending" });
    expect(mocks.remove).toHaveBeenCalledOnce();
    expect(mocks.blobs.get(`results:${jobId}/${documentId}/pii/preview-1.png`)?.toString()).toBe("preview");
  });

  it("auto-approves reliable Azure detections and sends only exceptions to review", async () => {
    mocks.jobs.set(jobKey, {
      ...job(),
      PiiSettings: JSON.stringify(piiSettingsSchema.parse({ categories: ["Email"], requireManualReview: false }))
    });
    await processPiiJob(deps, job(), context);
    await processPiiJob(deps, job(), context);
    mocks.read.mockResolvedValueOnce({ status: "succeeded", payload: layoutResult });
    await processPiiJob(deps, job(), context);
    await processPiiJob(deps, job(), context);
    expect(doc()).toMatchObject({ Status: "queued", Stage: "redacting", DetectionCount: 1 });
    const artifact = mocks.blobs.get(`results:${jobId}/${documentId}/pii/review.json`);
    expect(JSON.parse(artifact!.toString()).detections[0].status).toBe("approved");
  });

  it("waits for an in-flight OCR submission before cancelling and deletes its recorded result", async () => {
    let submitted!: () => void;
    let finish!: (value: string) => void;
    const started = new Promise<void>((resolve) => { submitted = resolve; });
    mocks.submit.mockImplementationOnce(() => {
      submitted();
      return new Promise<string>((resolve) => { finish = resolve; });
    });
    const running = processPiiJob(deps, job(), context);
    await started;
    const current = job();
    mocks.jobs.set(jobKey, { ...current, Status: "cancelling", etag: String(Number(current.etag) + 1) });
    finish(operation);
    await running;
    expect(job()).toMatchObject({ Status: "cancelling", PiiLeaseId: "" });
    expect(doc()).toMatchObject({ OcrState: "submitted", OcrOperation: operation });
    await processPiiJob(deps, job(), context);
    expect(job().Status).toBe("cancelled");
    expect(doc()).toMatchObject({ Status: "cancelled", OcrOperation: "" });
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.remove).toHaveBeenCalledOnce();
    expect(mocks.detect).not.toHaveBeenCalled();
  });

  it("does not cancel while another operation holds the job lease", async () => {
    mocks.jobs.set(jobKey, { ...job(), Status: "cancelling", PiiLeaseId: "busy",
      PiiLeaseUntil: new Date(Date.now() + 60_000).toISOString() });
    await processPiiJob(deps, job(), context);
    expect(job().Status).toBe("cancelling");
    expect(doc().Status).toBe("queued");
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("does not process a document from another tenant", async () => {
    mocks.documents.set(docKey, { ...doc(), TenantId: "other-tenant" });
    await expect(processPiiJob(deps, job(), context)).rejects.toThrow("PII job processing failed");
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});
