import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  user: { objectId: "user-1", tenantId: "tenant-1", name: "User", roles: ["Processor.User"] },
  getUser: vi.fn(),
  hasProcessorRole: vi.fn(),
  rejectCrossOrigin: vi.fn(),
  jobs: { getEntity: vi.fn(), updateEntity: vi.fn() },
  ensureStorage: vi.fn()
}));

vi.mock("../../src/lib/auth", () => ({
  getUser: mocks.getUser,
  hasProcessorRole: mocks.hasProcessorRole,
  rejectCrossOrigin: mocks.rejectCrossOrigin,
  unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 }),
  forbidden: () => Response.json({ error: "forbidden" }, { status: 403 })
}));
vi.mock("../../src/lib/azure", () => ({
  ensureStorage: mocks.ensureStorage,
  getJobsTable: () => mocks.jobs
}));

import { POST } from "../../src/app/api/jobs/[jobId]/cancel/route";

const jobId = "00000000-0000-4000-8000-000000000001";
const request = () => new NextRequest(`https://example.invalid/api/jobs/${jobId}/cancel`, { method: "POST" });
const context = { params: Promise.resolve({ jobId }) };

describe("PII job cancellation API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUser.mockReturnValue(mocks.user);
    mocks.hasProcessorRole.mockReturnValue(true);
    mocks.rejectCrossOrigin.mockReturnValue(null);
    mocks.ensureStorage.mockResolvedValue(undefined);
    mocks.jobs.getEntity.mockResolvedValue({
      OwnerId: "user-1", TenantId: "tenant-1", Mode: "anonymization", Status: "processing",
      PiiLeaseId: "active-worker", etag: "v1"
    });
    mocks.jobs.updateEntity.mockResolvedValue(undefined);
  });

  it("requires authentication and rejects another tenant's job", async () => {
    mocks.getUser.mockReturnValueOnce(null);
    expect((await POST(request(), context)).status).toBe(401);
    expect(mocks.jobs.getEntity).not.toHaveBeenCalled();
    mocks.jobs.getEntity.mockResolvedValueOnce({
      OwnerId: "user-1", TenantId: "other-tenant", Mode: "anonymization", Status: "processing", etag: "v1"
    });
    expect((await POST(request(), context)).status).toBe(404);
    expect(mocks.jobs.updateEntity).not.toHaveBeenCalled();
  });

  it("requests cancellation using the job ETag without releasing an active worker lease", async () => {
    const response = await POST(request(), context);
    expect(response.status).toBe(202);
    expect(mocks.jobs.updateEntity).toHaveBeenCalledWith(
      expect.objectContaining({ Status: "cancelling", rowKey: `user-1:${jobId}` }),
      "Merge", { etag: "v1" }
    );
    expect(mocks.jobs.updateEntity.mock.calls[0][0]).not.toHaveProperty("PiiLeaseId");
  });

  it("is idempotent and reports concurrent changes instead of overwriting them", async () => {
    mocks.jobs.getEntity.mockResolvedValueOnce({
      OwnerId: "user-1", TenantId: "tenant-1", Mode: "anonymization", Status: "cancelling", etag: "v2"
    });
    expect((await POST(request(), context)).status).toBe(202);
    expect(mocks.jobs.updateEntity).not.toHaveBeenCalled();
    mocks.jobs.updateEntity.mockRejectedValueOnce(Object.assign(new Error("conflict"), { statusCode: 412 }));
    expect((await POST(request(), context)).status).toBe(409);
  });
});
