import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Entity = Record<string, unknown> & { partitionKey: string; rowKey: string; etag: string };
const mocks = vi.hoisted(() => ({
  user: { objectId: "owner-1", tenantId: "tenant-1" } as { objectId: string; tenantId: string } | null,
  document: {} as Entity,
  job: {} as Entity,
  artifact: {} as Record<string, unknown>,
  blobEtag: '"review-1"',
  leaseId: "",
  releaseCount: 0,
  reads: 0,
  sent: [] as string[]
}));
vi.mock("@/lib/auth", () => ({
  getUser: () => mocks.user,
  hasProcessorRole: () => true,
  rejectCrossOrigin: () => null,
  unauthorized: () => new Response(null, { status: 401 }),
  forbidden: () => new Response(null, { status: 403 })
}));
vi.mock("@/lib/config", () => ({ config: { resultsContainer: "results" } }));
vi.mock("@/lib/azure", () => ({
  ensureStorage: vi.fn().mockResolvedValue(undefined),
  getDocumentsTable: () => ({
    listEntities: async function* () { yield { ...mocks.document }; },
    updateEntity: async (update: Partial<Entity>, _mode: string, options: { etag: string }) => {
      if (options.etag !== mocks.document.etag) throw Object.assign(new Error("conflict"), { statusCode: 412 });
      mocks.document = { ...mocks.document, ...update, etag: String(Number(mocks.document.etag) + 1) };
    }
  }),
  getJobsTable: () => ({
    getEntity: async () => ({ ...mocks.job }),
    updateEntity: async (update: Partial<Entity>, _mode: string, options: { etag: string }) => {
      if (options.etag !== mocks.job.etag) throw Object.assign(new Error("conflict"), { statusCode: 412 });
      mocks.job = { ...mocks.job, ...update, etag: String(Number(mocks.job.etag) + 1) };
    }
  }),
  getJobQueue: () => ({ sendMessage: async (message: string) => { mocks.sent.push(message); } }),
  getBlobService: () => ({
    getContainerClient: () => ({
      getBlockBlobClient: () => ({
        getProperties: async () => { mocks.reads++; return { etag: mocks.blobEtag }; },
        downloadToBuffer: async (_start: number, _end: unknown, options: { conditions: { ifMatch: string } }) => {
          if (options.conditions.ifMatch !== mocks.blobEtag) throw Object.assign(new Error("conflict"), { statusCode: 412 });
          return Buffer.from(JSON.stringify(mocks.artifact));
        },
        uploadData: async (bytes: Buffer, options: { conditions: { ifMatch: string; leaseId: string } }) => {
          if (options.conditions.ifMatch !== mocks.blobEtag || options.conditions.leaseId !== mocks.leaseId) {
            throw Object.assign(new Error("conflict"), { statusCode: 412 });
          }
          mocks.artifact = JSON.parse(bytes.toString()) as Record<string, unknown>;
          mocks.blobEtag = '"review-2"';
          return { etag: mocks.blobEtag };
        },
        getBlobLeaseClient: () => ({
          leaseId: "lease-1",
          acquireLease: async () => {
            if (mocks.leaseId) throw Object.assign(new Error("leased"), { statusCode: 409 });
            mocks.leaseId = "lease-1";
          },
          releaseLease: async () => { mocks.leaseId = ""; mocks.releaseCount++; }
        })
      })
    })
  })
}));

import { GET, PATCH } from "../../src/app/api/pii/documents/[documentId]/route";
import { POST as finalizeReview } from "../../src/app/api/pii/documents/[documentId]/finalize/route";

const jobId = "00000000-0000-4000-8000-000000000001";
const documentId = "00000000-0000-4000-8000-000000000002";
const polygon = [0.1, 0.1, 0.5, 0.1, 0.5, 0.2, 0.1, 0.2];
const context = { params: Promise.resolve({ documentId }) };

function patch(etag?: string) {
  return new NextRequest(`https://example.test/api/pii/documents/${documentId}`, {
    method: "PATCH", headers: { "content-type": "application/json", ...(etag ? { "if-match": etag } : {}) },
    body: JSON.stringify({ decisions: [{ id: "detection-1", status: "approved" }] })
  });
}

describe("PII review API authorization and concurrency", () => {
  beforeEach(() => {
    mocks.user = { objectId: "owner-1", tenantId: "tenant-1" };
    mocks.document = {
      partitionKey: jobId, rowKey: documentId, etag: "1", JobId: jobId, DocumentId: documentId,
      OwnerId: "owner-1", TenantId: "tenant-1", Mode: "anonymization", Status: "review", Stage: "awaiting_review",
      OriginalName: "synthetic.pdf", BlobName: `incoming/${jobId}/${documentId}/source.pdf`, Size: 1,
      SourceSha256: "a".repeat(64), CreatedAt: "2026-01-01"
    };
    mocks.job = {
      partitionKey: "owner", rowKey: `owner-1:${jobId}`, etag: "1", JobId: jobId,
      OwnerId: "owner-1", TenantId: "tenant-1", Mode: "anonymization", Status: "review"
    };
    mocks.artifact = {
      version: 1, jobId, ownerId: "owner-1", tenantId: "tenant-1", sourceSha256: "a".repeat(64),
      layout: { documentId, content: "private", pages: [{
        pageNumber: 1, width: 100, height: 100, angle: 0, unit: "pixel", reliable: true,
        spans: [{ offset: 0, length: 7 }],
        words: [{ content: "private", offset: 0, length: 7, polygon }]
      }] },
      detections: [{
        id: "detection-1", documentId, pageNumber: 1, category: "Custom", offset: 0, length: 7,
        detectionSource: "custom-rule", polygons: [polygon], mappingStatus: "mapped", reviewRequired: false,
        status: "pending"
      }]
    };
    mocks.blobEtag = '"review-1"'; mocks.leaseId = ""; mocks.releaseCount = 0; mocks.reads = 0; mocks.sent.length = 0;
  });

  it("denies unauthenticated, cross-user and cross-tenant access before reading review data", async () => {
    const request = new NextRequest(`https://example.test/api/pii/documents/${documentId}`);
    mocks.user = null;
    expect((await GET(request, context)).status).toBe(401);
    mocks.user = { objectId: "other-owner", tenantId: "tenant-1" };
    expect((await GET(request, context)).status).toBe(404);
    expect((await PATCH(patch('"review-1"'), context)).status).toBe(404);
    mocks.user = { objectId: "owner-1", tenantId: "other-tenant" };
    expect((await GET(request, context)).status).toBe(404);
    expect((await finalizeReview(new NextRequest(request.url, { method: "POST",
      headers: { "if-match": '"review-1"' } }), context)).status).toBe(404);
    expect(mocks.reads).toBe(0);
    expect(mocks.sent).toHaveLength(0);
  });

  it("serves service-native Azure entity categories without dropping them", async () => {
    (mocks.artifact.detections as Array<{ category: string }>)[0].category = "Organization";
    const response = await GET(new NextRequest(`https://example.test/api/pii/documents/${documentId}`), context);
    expect(response.status).toBe(200);
    const payload = await response.json() as { detections: Array<{ category: string }> };
    expect(payload.detections[0].category).toBe("Organization");
  });

  it("requires a current ETag and releases the blob lease after conflicts", async () => {
    expect((await PATCH(patch(), context)).status).toBe(428);
    expect((await PATCH(patch("*"), context)).status).toBe(428);
    expect((await PATCH(patch('"stale"'), context)).status).toBe(409);
    expect(mocks.leaseId).toBe("");
    expect(mocks.releaseCount).toBe(1);
    expect((mocks.artifact.detections as Array<{ status: string }>)[0].status).toBe("pending");
  });

  it("persists an approved review before queuing the validated export", async () => {
    const changed = await PATCH(patch('"review-1"'), context);
    expect(changed.status).toBe(200);
    expect((mocks.artifact.detections as Array<{ status: string }>)[0].status).toBe("approved");
    const response = await finalizeReview(new NextRequest(
      `https://example.test/api/pii/documents/${documentId}/finalize`,
      { method: "POST", headers: { "if-match": '"review-2"' } }
    ), context);
    expect(response.status).toBe(202);
    expect(mocks.document).toMatchObject({
      Status: "queued", Stage: "redacting", HumanReviewCompleted: true, OcrQualityWarning: false
    });
    expect(mocks.job).toMatchObject({ Status: "queued", PiiLeaseId: "" });
    expect(JSON.parse(mocks.sent[0])).toEqual({ jobId, ownerId: "owner-1", tenantId: "tenant-1" });
    expect(mocks.leaseId).toBe("");
    expect(mocks.releaseCount).toBe(2);
  });

  it("marks finalization from a validation candidate as signed off", async () => {
    mocks.document.ValidationPreviewAvailable = true;
    await PATCH(patch('"review-1"'), context);
    const response = await finalizeReview(new NextRequest(
      `https://example.test/api/pii/documents/${documentId}/finalize`,
      { method: "POST", headers: { "if-match": '"review-2"' } }
    ), context);
    expect(response.status).toBe(202);
    expect(mocks.document).toMatchObject({
      Status: "queued", HumanReviewCompleted: true, AllowSignedOffResiduals: true
    });
  });
});
