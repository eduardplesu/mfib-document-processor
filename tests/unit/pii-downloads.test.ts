import { Readable } from "node:stream";
import { inflateRawSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getOwnedDocument: vi.fn(),
  outputs: new Map<string, { bytes: Buffer; etag: string }>(),
  downloads: [] as Array<{ name: string; etag?: string }>,
  archives: new Map<string, Record<string, unknown>>(),
  deletedArchives: [] as string[],
  uploadFailure: false,
  sourceFailure: false
}));

vi.mock("@/lib/auth", () => ({
  getUser: () => ({ objectId: "user-1", tenantId: "tenant-1", roles: ["Processor.User"] }),
  hasProcessorRole: () => true,
  rejectCrossOrigin: () => null,
  unauthorized: () => new Response(null, { status: 401 }),
  forbidden: () => new Response(null, { status: 403 })
}));
vi.mock("@/lib/config", () => ({ config: { outputsContainer: "outputs" } }));
vi.mock("@/lib/ownership", () => ({ getOwnedDocument: mocks.getOwnedDocument }));
vi.mock("@/lib/azure", () => ({
  ensureStorage: vi.fn().mockResolvedValue(undefined),
  getArchiveQueue: () => ({ sendMessage: vi.fn() }),
  getArchivesTable: () => ({
    createEntity: async (entity: Record<string, unknown>) => {
      mocks.archives.set(String(entity.ArchiveId), entity);
    },
    getEntity: async (_owner: string, id: string) => {
      const archive = mocks.archives.get(id);
      if (!archive) throw Object.assign(new Error("not found"), { statusCode: 404 });
      return archive;
    }
  }),
  getBlobService: () => ({
    getContainerClient: () => ({
      getBlobClient: (name: string) => {
        function read(options?: { conditions?: { ifMatch?: string } }) {
          const item = mocks.outputs.get(name);
          if (!item) throw Object.assign(new Error("not found"), { statusCode: 404 });
          const etag = options?.conditions?.ifMatch;
          mocks.downloads.push({ name, etag });
          if (etag && item.etag !== etag) throw Object.assign(new Error("changed"), { statusCode: 412 });
          return item;
        }
        return {
          download: async (_offset?: number, _count?: number, options?: { conditions?: { ifMatch?: string } }) => {
            const item = read(options);
            if (mocks.sourceFailure) {
              return { readableStreamBody: Readable.from((async function* () {
                throw new Error("PRIVATE_CONTENT source failed");
              })()), contentLength: item.bytes.length };
            }
            return { readableStreamBody: Readable.from([item.bytes]), contentLength: item.bytes.length };
          },
          downloadToBuffer: async (_offset?: number, _count?: number, options?: { conditions?: { ifMatch?: string } }) =>
            read(options).bytes
        };
      },
      getBlockBlobClient: (name: string) => ({
        uploadStream: async (stream: Readable) => {
          if (mocks.uploadFailure) throw new Error("PRIVATE_CONTENT upload failed");
          const chunks: Buffer[] = [];
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
          mocks.outputs.set(name, { bytes: Buffer.concat(chunks), etag: '"archive-v1"' });
          return { etag: '"archive-v1"' };
        },
        deleteIfExists: async () => { mocks.deletedArchives.push(name); mocks.outputs.delete(name); }
      })
    })
  })
}));

import { GET as downloadDocument } from "../../src/app/api/documents/[documentId]/download/route";
import { POST as createArchive } from "../../src/app/api/archives/route";
import { GET as downloadArchive } from "../../src/app/api/archives/[archiveId]/download/route";
import { parsePiiOutputEtags } from "../../src/lib/pii/records";

const documentId = "00000000-0000-4000-8000-000000000001";
const jobId = "00000000-0000-4000-8000-000000000002";
const formats = ["redacted.pdf", "redacted.md", "redaction-report.json", "validation-report.json"] as const;
const outputEtags = Object.fromEntries(formats.map((format) => [format, `"${format}-v1"`]));

function document() {
  return {
    documentId, jobId, ownerId: "user-1", tenantId: "tenant-1",
    originalName: "PRIVATE_FILENAME.pdf", mode: "anonymization", status: "completed",
    technicalValidationPassed: true, outputs: [...formats, "content.md", "raw.json"], outputEtags
  };
}
function zipEntries(buffer: Buffer): Record<string, string> {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("ZIP directory is missing");
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  const entries: Record<string, string> = {};
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error("Invalid ZIP directory");
    const method = buffer.readUInt16LE(cursor + 10);
    const size = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString();
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const bytes = buffer.subarray(start, start + size);
    entries[name] = (method === 8 ? inflateRawSync(bytes) : bytes).toString();
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

describe("validated PII downloads", () => {
  beforeEach(() => {
    mocks.getOwnedDocument.mockReset().mockResolvedValue(document());
    mocks.outputs.clear(); mocks.downloads.length = 0; mocks.archives.clear(); mocks.deletedArchives.length = 0;
    mocks.uploadFailure = false; mocks.sourceFailure = false;
    for (const format of formats) {
      mocks.outputs.set(`${jobId}/${documentId}/document.${format}`, {
        bytes: Buffer.from(`SANITIZED ${format}`), etag: outputEtags[format]
      });
    }
  });

  it("downloads only an unchanged validated artifact with a non-sensitive filename", async () => {
    const response = await downloadDocument(
      new NextRequest(`https://example.test/api/documents/${documentId}/download?format=redacted.pdf`),
      { params: Promise.resolve({ documentId }) }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain(documentId);
    expect(response.headers.get("content-disposition")).not.toContain("PRIVATE_FILENAME");
    expect(await response.text()).toBe("SANITIZED redacted.pdf");
    expect(mocks.downloads[0].etag).toBe(outputEtags["redacted.pdf"]);
  });

  it("blocks missing integrity metadata, changed output, and inaccessible documents", async () => {
    const req = new NextRequest(`https://example.test/api/documents/${documentId}/download?format=redacted.pdf`);
    const ctx = { params: Promise.resolve({ documentId }) };
    mocks.getOwnedDocument.mockResolvedValueOnce({ ...document(), outputEtags: null });
    expect((await downloadDocument(req, ctx)).status).toBe(409);
    mocks.outputs.get(`${jobId}/${documentId}/document.redacted.pdf`)!.etag = '"modified"';
    expect((await downloadDocument(req, ctx)).status).toBe(409);
    mocks.getOwnedDocument.mockResolvedValueOnce(null);
    expect((await downloadDocument(req, ctx)).status).toBe(404);
    expect(mocks.getOwnedDocument).toHaveBeenLastCalledWith(documentId, "user-1", "tenant-1");
    expect(parsePiiOutputEtags('{"redacted.pdf":"*"}')).toBeNull();
    expect(parsePiiOutputEtags('{"unexpected":"etag"}')).toBeNull();
  });

  it("creates an archive with only validated outputs and detects later archive modification", async () => {
    const response = await createArchive(new NextRequest("https://example.test/api/archives", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentIds: [documentId] })
    }));
    expect(response.status).toBe(201);
    const { archiveId } = await response.json() as { archiveId: string };
    const archive = mocks.outputs.get(`archives/${archiveId}.zip`)!;
    const entries = zipEntries(archive.bytes);
    expect(Object.keys(entries).sort()).toEqual(formats.map((format) => `${documentId}/document.${format}`).sort());
    expect(JSON.stringify(entries)).not.toContain("PRIVATE_FILENAME");
    expect(Object.values(entries).every((value) => value.startsWith("SANITIZED"))).toBe(true);
    expect(mocks.downloads.map((item) => item.etag).sort()).toEqual(Object.values(outputEtags).sort());

    archive.etag = '"modified"';
    const download = await downloadArchive(new NextRequest(`https://example.test/api/archives/${archiveId}/download`),
      { params: Promise.resolve({ archiveId }) });
    expect(download.status).toBe(409);
  });

  it("does not create an archive if a validated output was changed", async () => {
    mocks.outputs.get(`${jobId}/${documentId}/document.redacted.pdf`)!.etag = '"modified"';
    const response = await createArchive(new NextRequest("https://example.test/api/archives", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentIds: [documentId] })
    }));
    expect(response.status).toBe(409);
    expect(mocks.archives.size).toBe(0);
    expect(mocks.deletedArchives).toHaveLength(1);
  });

  it("fails and cleans up if archive upload fails", async () => {
    mocks.uploadFailure = true;
    const response = await Promise.race([
      createArchive(new NextRequest("https://example.test/api/archives", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentIds: [documentId] })
      })),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("archive creation did not stop")), 3000))
    ]);
    expect(response.ok).toBe(false);
    expect(await response.text()).not.toContain("PRIVATE_CONTENT");
    expect(mocks.archives.size).toBe(0);
    expect(mocks.deletedArchives).toHaveLength(1);
  });

  it("fails and cleans up if a source stream fails during archive creation", async () => {
    mocks.sourceFailure = true;
    const response = await Promise.race([
      createArchive(new NextRequest("https://example.test/api/archives", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentIds: [documentId] })
      })),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("archive creation did not stop")), 3000))
    ]);
    expect(response.ok).toBe(false);
    expect(await response.text()).not.toContain("PRIVATE_CONTENT");
    expect(mocks.archives.size).toBe(0);
    expect(mocks.deletedArchives).toHaveLength(1);
  });
});
