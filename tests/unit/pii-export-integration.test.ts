import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TableClient } from "@azure/data-tables";
import { BlobServiceClient } from "@azure/storage-blob";
import sharp from "sharp";
import { piiSettingsSchema } from "../../src/lib/pii/settings";

type Entity = Record<string, unknown> & { partitionKey: string; rowKey: string; etag: string };
const mocks = vi.hoisted(() => ({
  document: {} as Entity,
  blobs: new Map<string, { bytes: Buffer; etag: string }>(),
  version: 0,
  submit: vi.fn(),
  read: vi.fn(),
  remove: vi.fn(),
  detect: vi.fn()
}));

vi.mock("@azure/data-tables", () => ({
  TableClient: class {
    async getEntity() { return { ...mocks.document }; }
    async updateEntity(update: Partial<Entity>, _mode: string, options: { etag: string }) {
      if (options.etag !== mocks.document.etag) throw Object.assign(new Error("conflict"), { statusCode: 412 });
      mocks.document = { ...mocks.document, ...update, etag: String(Number(mocks.document.etag) + 1) };
    }
  }
}));
vi.mock("@azure/storage-blob", () => ({
  BlobServiceClient: class {
    getContainerClient(container: string) {
      function blob(name: string) {
        const key = `${container}:${name}`;
        function read(options?: { conditions?: { ifMatch?: string } }) {
          const value = mocks.blobs.get(key);
          if (!value) throw Object.assign(new Error("not found"), { statusCode: 404 });
          if (options?.conditions?.ifMatch && value.etag !== options.conditions.ifMatch) {
            throw Object.assign(new Error("changed"), { statusCode: 412 });
          }
          return value;
        }
        function write(bytes: Buffer) {
          const etag = `"blob-${++mocks.version}"`;
          mocks.blobs.set(key, { bytes: Buffer.from(bytes), etag });
          return { etag };
        }
        return {
          exists: async () => mocks.blobs.has(key),
          getProperties: async () => ({ etag: read().etag }),
          downloadToBuffer: async (_start?: number, _end?: number, options?: { conditions?: { ifMatch?: string } }) =>
            Buffer.from(read(options).bytes),
          download: async (_start?: number, _end?: number, options?: { conditions?: { ifMatch?: string } }) =>
            ({ readableStreamBody: Readable.from([read(options).bytes]) }),
          uploadData: async (bytes: Buffer, options?: { conditions?: { ifMatch?: string } }) => {
            if (options?.conditions?.ifMatch) read(options);
            return write(bytes);
          },
          uploadStream: async (stream: Readable) => {
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(Buffer.from(chunk));
            return write(Buffer.concat(chunks));
          },
          deleteIfExists: async () => { mocks.blobs.delete(key); }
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
vi.mock("../../functions/src/pii-language-cache", () => ({ detectWithStoredChunks: mocks.detect }));

import { beginPiiExport, finishPiiValidation } from "../../functions/src/pii-export";

const jobId = "00000000-0000-4000-8000-000000000001";
const documentId = "00000000-0000-4000-8000-000000000002";
const email = "test@example.invalid";
const content = `Contact ${email}\nTotal 1250.00`;
const offset = content.indexOf(email);
const polygon = [0.1, 0.2, 0.8, 0.2, 0.8, 0.3, 0.1, 0.3];
const job = { partitionKey: "owner", rowKey: `owner-1:${jobId}`, etag: "1",
  JobId: jobId, OwnerId: "owner-1", TenantId: "tenant-1" };
const settings = piiSettingsSchema.parse({
  categories: ["Email"], exportPdf: true, exportMarkdown: true, exportReport: true, requireManualReview: true
});
const deps = {
  documents: new TableClient("https://example.invalid", "Documents"),
  jobs: new TableClient("https://example.invalid", "Jobs"),
  blobs: new BlobServiceClient("https://example.invalid"),
  endpoint: "https://example.invalid",
  getAccessToken: async () => "fake-token"
};
const checkActive = async () => undefined;

function validationResult(text: string, source = "D(1,10,40,80,40,80,60,10,60)") {
  return { result: { stringEncoding: "utf16", contents: [{
    markdown: text, unit: "pixel", pages: [{
      pageNumber: 1, width: 100, height: 200, spans: [{ offset: 0, length: text.length }],
      words: [{ content: text, span: { offset: 0, length: text.length }, source }]
    }]
  }] } };
}
function output(format: string) {
  const item = mocks.blobs.get(`outputs:${jobId}/${documentId}/document.${format}`);
  if (!item) throw new Error(`Missing output ${format}`);
  return item;
}

describe("PII export integration", () => {
  beforeEach(async () => {
    vi.clearAllMocks(); vi.stubEnv("REDACTION_RENDER_DPI", "144");
    mocks.blobs.clear(); mocks.version = 0;
    const image = await sharp({ create: { width: 100, height: 200, channels: 4, background: "#ffffff" } })
      .composite([{ input: Buffer.from(`<svg width="100" height="200"><text x="10" y="52" font-size="7">${email}</text></svg>`) }])
      .png().toBuffer();
    const sourceSha256 = createHash("sha256").update(image).digest("hex");
    const blobName = `incoming/${jobId}/${documentId}/source.png`;
    mocks.blobs.set(`incoming:${blobName}`, { bytes: image, etag: '"original"' });
    mocks.document = {
      partitionKey: jobId, rowKey: documentId, etag: "1", JobId: jobId, DocumentId: documentId,
      OwnerId: "owner-1", TenantId: "tenant-1", Mode: "anonymization", Status: "queued", Stage: "redacting",
      SourceSha256: sourceSha256, BlobName: blobName, Size: image.length, PageCount: 1, HumanReviewCompleted: true
    };
    const artifact = {
      version: 1, jobId, ownerId: "owner-1", tenantId: "tenant-1", sourceSha256,
      layout: { documentId, content, pages: [{
        pageNumber: 1, width: 100, height: 200, unit: "pixel", angle: 0, reliable: true,
        spans: [{ offset: 0, length: content.length }],
        words: [{ content: email, offset, length: email.length, polygon }]
      }] },
      detections: [{
        id: "email-1", documentId, pageNumber: 1, category: "Email", offset, length: email.length,
        detectionSource: "custom-rule", polygons: [polygon], mappingStatus: "mapped", reviewRequired: false,
        status: "approved"
      }]
    };
    mocks.blobs.set(`results:${jobId}/${documentId}/pii/review.json`, {
      bytes: Buffer.from(JSON.stringify(artifact)), etag: '"review"'
    });
    mocks.submit.mockResolvedValue("https://example.invalid/operation");
    mocks.read.mockResolvedValue({ status: "succeeded", payload: validationResult("Total 1250.00") });
    mocks.remove.mockResolvedValue(undefined);
    mocks.detect.mockResolvedValue([]);
  });
  afterAll(() => vi.unstubAllEnvs());

  it("generates sanitized outputs, validates OCR, and publishes versioned artifacts", async () => {
    await beginPiiExport(deps, job, { ...mocks.document }, settings, checkActive);
    expect(mocks.document).toMatchObject({ Status: "processing", Stage: "validating", ValidationOcrState: "submitted" });
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.detect.mock.calls[0][0].text).not.toContain(email);
    await finishPiiValidation(deps, job, { ...mocks.document }, settings, checkActive);
    expect(mocks.document).toMatchObject({ Status: "completed", TechnicalValidationPassed: true });
    const formats = JSON.parse(String(mocks.document.Outputs)) as string[];
    expect(formats).toEqual(["redacted.pdf", "redacted.md", "redaction-report.json", "validation-report.json"]);
    const etags = JSON.parse(String(mocks.document.OutputEtags)) as Record<string, string>;
    for (const format of formats) expect(etags[format]).toBe(output(format).etag);
    expect(output("redacted.md").bytes.toString()).toContain("[EMAIL_REDACTED]");
    expect(output("redacted.md").bytes.toString()).toContain("Total 1250.00");
    for (const format of formats) expect(output(format).bytes.includes(Buffer.from(email))).toBe(false);
    expect(mocks.remove).toHaveBeenCalledOnce();
  }, 30_000);

  it("returns a document to review without publishing if validation finds residual PII", async () => {
    await beginPiiExport(deps, job, { ...mocks.document }, settings, checkActive);
    mocks.read.mockResolvedValue({ status: "succeeded", payload: validationResult(email) });
    mocks.detect.mockResolvedValueOnce([{
      category: "Email", offset: 0, length: email.length, detectionSource: "azure-language",
      confidenceScore: 0.7, reviewRequired: true
    }]);
    await finishPiiValidation(deps, job, { ...mocks.document }, settings, checkActive);
    expect(mocks.document).toMatchObject({ Status: "review", Stage: "awaiting_review", TechnicalValidationPassed: false });
    expect([...mocks.blobs.keys()].some((key) => key.startsWith("outputs:"))).toBe(false);
    const review = JSON.parse(mocks.blobs.get(`results:${jobId}/${documentId}/pii/review.json`)!.bytes.toString()) as {
      detections: Array<{ status: string; detectionSource: string }>;
    };
    expect(review.detections).toContainEqual(expect.objectContaining({ status: "pending", detectionSource: "validation" }));
    expect(mocks.document).toMatchObject({ ValidationPreviewAvailable: true });
  }, 30_000);

  it("extends mapped residual coverage automatically before asking for another review", async () => {
    const automaticSettings = { ...settings, requireManualReview: false };
    await beginPiiExport(deps, job, { ...mocks.document }, automaticSettings, checkActive);
    mocks.read.mockResolvedValue({
      status: "succeeded",
      payload: validationResult(email, "D(1,5,35,85,35,85,65,5,65)")
    });
    mocks.detect.mockResolvedValueOnce([{
      category: "Email", offset: 0, length: email.length, detectionSource: "azure-language",
      confidenceScore: 0.99, reviewRequired: false
    }]);
    await finishPiiValidation(deps, job, { ...mocks.document }, automaticSettings, checkActive);
    expect(mocks.document).toMatchObject({
      Status: "queued", Stage: "redacting", AutomaticExpansionAttempts: 1,
      ValidationPreviewAvailable: false
    });
    const review = JSON.parse(mocks.blobs.get(`results:${jobId}/${documentId}/pii/review.json`)!.bytes.toString()) as {
      detections: Array<{ status: string; detectionSource: string }>;
    };
    expect(review.detections).toContainEqual(expect.objectContaining({
      status: "approved", detectionSource: "validation"
    }));
    expect([...mocks.blobs.keys()].some((key) => key.startsWith("outputs:"))).toBe(false);
  }, 30_000);

  it("does not block export for a residual that is already inside an approved mask", async () => {
    await beginPiiExport(deps, job, { ...mocks.document }, settings, checkActive);
    mocks.read.mockResolvedValue({
      status: "succeeded",
      payload: validationResult(email, "D(1,15,45,75,45,75,55,15,55)")
    });
    mocks.detect.mockResolvedValueOnce([{
      category: "Email", offset: 0, length: email.length, detectionSource: "azure-language",
      confidenceScore: 0.99, reviewRequired: false
    }]);
    await finishPiiValidation(deps, job, { ...mocks.document }, settings, checkActive);
    expect(mocks.document).toMatchObject({
      Status: "completed", TechnicalValidationPassed: true,
      HumanReviewCompleted: true
    });
    expect([...mocks.blobs.keys()].some((key) => key.startsWith("outputs:"))).toBe(true);
  }, 30_000);

  it("honors explicit sign-off on the validation candidate without starting another PII pass", async () => {
    await beginPiiExport(deps, job, { ...mocks.document }, settings, checkActive);
    mocks.document.AllowSignedOffResiduals = true;
    mocks.read.mockResolvedValue({
      status: "succeeded",
      payload: validationResult("Role text")
    });
    mocks.detect.mockClear();
    await finishPiiValidation(deps, job, { ...mocks.document }, settings, checkActive);
    expect(mocks.detect).not.toHaveBeenCalled();
    expect(mocks.document).toMatchObject({
      Status: "completed", TechnicalValidationPassed: true, AllowSignedOffResiduals: false
    });
  }, 30_000);
});
