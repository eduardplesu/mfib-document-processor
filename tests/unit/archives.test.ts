import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "../../src/app/api/archives/route";

const mocks = vi.hoisted(() => ({
  getOwnedDocument: vi.fn()
}));

vi.mock("archiver", () => ({ ZipArchive: class {} }));
vi.mock("@/lib/auth", () => ({
  getUser: () => ({ objectId: "user-1", tenantId: "tenant-1" }),
  hasProcessorRole: () => true,
  rejectCrossOrigin: () => null,
  unauthorized: () => new Response(null, { status: 401 }),
  forbidden: () => new Response(null, { status: 403 })
}));
vi.mock("@/lib/azure", () => ({
  ensureStorage: vi.fn().mockResolvedValue(undefined),
  getArchivesTable: () => ({}),
  getArchiveQueue: vi.fn(),
  getBlobService: vi.fn()
}));
vi.mock("@/lib/config", () => ({ config: { outputsContainer: "outputs" } }));
vi.mock("@/lib/ownership", () => ({ getOwnedDocument: mocks.getOwnedDocument }));

function request(documentIds: unknown[]) {
  return new NextRequest("https://example.test/api/archives", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ documentIds })
  });
}

describe("archive request validation", () => {
  beforeEach(() => {
    mocks.getOwnedDocument.mockReset();
    mocks.getOwnedDocument.mockResolvedValue(null);
  });

  it("preserves support for existing GUID-shaped document IDs", async () => {
    const id = "00000000-0000-0000-0000-000000000001";
    const response = await POST(request([id]));

    expect(response.status).toBe(404);
    expect(mocks.getOwnedDocument).toHaveBeenCalledWith(id, "user-1", "tenant-1");
  });

  it("rejects oversized invalid arrays without generating an error per element", async () => {
    const response = await POST(request(Array(2_000).fill("invalid")));
    const body = await response.json() as { error: string };
    const issues: unknown = JSON.parse(body.error);

    expect(response.status).toBe(400);
    expect(issues).toHaveLength(1);
    expect(issues).toEqual([expect.objectContaining({ code: "too_big", maximum: 100 })]);
    expect(mocks.getOwnedDocument).not.toHaveBeenCalled();
  });
});
