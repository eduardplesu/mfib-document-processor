import { NextRequest } from "next/server";
import { forbidden, getUser, hasProcessorRole, unauthorized } from "@/lib/auth";
import { ensureStorage, getBlobService } from "@/lib/azure";
import { config } from "@/lib/config";
import { getOwnedDocument } from "@/lib/ownership";
import { allowedOutputFormats, isPiiOutputFormat } from "@/lib/pii/records";

export const runtime = "nodejs";
type Context = { params: Promise<{ documentId: string }> };
const contentTypes: Record<string, string> = {
  "content.md": "text/markdown; charset=utf-8",
  "redacted.md": "text/markdown; charset=utf-8",
  "redacted.pdf": "application/pdf",
  "redaction-report.json": "application/json",
  "validation-report.json": "application/json"
};

export async function GET(request: NextRequest, { params }: Context) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  await ensureStorage();
  const { documentId } = await params;
  const document = await getOwnedDocument(documentId, user.objectId, user.tenantId);
  if (!document) return Response.json({ error: "Documentul nu a fost găsit." }, { status: 404 });
  if (document.mode === "anonymization"
    ? document.status !== "completed" || !document.technicalValidationPassed
    : document.status !== "completed" && document.status !== "review") {
    return Response.json({ error: "Rezultatul nu este disponibil." }, { status: 409 });
  }
  const format = request.nextUrl.searchParams.get("format") ?? "";
  if (!allowedOutputFormats(document.mode).includes(format) || !document.outputs?.includes(format)) {
    return Response.json({ error: "Format indisponibil." }, { status: 404 });
  }
  const blob = getBlobService().getContainerClient(config.outputsContainer).getBlobClient(`${document.jobId}/${document.documentId}/document.${format}`);
  const baseName = document.mode === "anonymization" ? document.documentId
    : document.originalName.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9._-]/g, "_") || document.documentId;
  if (document.mode === "anonymization") {
    const etag = isPiiOutputFormat(format) ? document.outputEtags?.[format] : undefined;
    if (!etag) return Response.json({ error: "Integritatea rezultatului nu poate fi verificată." }, { status: 409 });
    let download;
    try {
      download = await blob.download(0, undefined, { conditions: { ifMatch: etag } });
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && [404, 412].includes(Number(error.statusCode))) {
        return Response.json({ error: "Rezultatul validat nu mai este disponibil sau a fost modificat." }, { status: 409 });
      }
      throw error;
    }
    if (!download.readableStreamBody) throw new Error("Rezultatul anonimizat nu poate fi citit.");
    const iterator = (download.readableStreamBody as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch {
          controller.error(new Error("Descărcarea rezultatului anonimizat a eșuat."));
        }
      },
      async cancel() {
        await iterator.return?.();
      }
    });
    const headers = new Headers({
      "content-type": contentTypes[format],
      "content-disposition": `attachment; filename="${baseName}.${format}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff"
    });
    if (download.contentLength !== undefined) headers.set("content-length", String(download.contentLength));
    return new Response(stream, { headers });
  }
  const buffer = await blob.downloadToBuffer();
  const headers = new Headers({
    "content-type": contentTypes[format] ?? "application/octet-stream",
    "content-length": String(buffer.byteLength),
    "content-disposition": `attachment; filename="${baseName}.${format.replaceAll('"', "")}"`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff"
  });
  return new Response(new Uint8Array(buffer), { headers });
}
