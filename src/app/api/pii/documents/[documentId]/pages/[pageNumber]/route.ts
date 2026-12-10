import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { z } from "zod";
import { forbidden, getUser, hasProcessorRole, unauthorized } from "@/lib/auth";
import { ensureStorage, getBlobService } from "@/lib/azure";
import { config } from "@/lib/config";
import { getOwnedDocument } from "@/lib/ownership";
import { renderPagePreview } from "@/lib/pii/preview";
import { piiArtifactPrefix } from "@/lib/pii/records";
import { readReviewArtifact, safePiiError } from "@/lib/pii/server";

export const runtime = "nodejs";
type Context = { params: Promise<{ documentId: string; pageNumber: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  const { documentId, pageNumber: pageValue } = await params;
  const pageNumber = Number(pageValue);
  if (!z.guid().safeParse(documentId).success || !/^[1-9]\d*$/.test(pageValue) || !Number.isSafeInteger(pageNumber)) {
    return Response.json({ error: "Pagina nu a fost găsită." }, { status: 404 });
  }
  try {
    await ensureStorage();
    const document = await getOwnedDocument(documentId, user.objectId, user.tenantId);
    if (!document || document.mode !== "anonymization") return Response.json({ error: "Document inexistent." }, { status: 404 });
    if (!["review", "completed"].includes(document.status)) {
      return Response.json({ error: "Previzualizarea nu este disponibilă." }, { status: 409 });
    }
    const { artifact } = await readReviewArtifact(document, user);
    const page = artifact.layout.pages[pageNumber - 1];
    if (!page) return Response.json({ error: "Pagina nu a fost găsită." }, { status: 404 });
    const sanitized = request.nextUrl.searchParams.get("sanitized") === "1";
    if (!sanitized) {
      const cached = getBlobService().getContainerClient(config.resultsContainer)
        .getBlobClient(`${piiArtifactPrefix(document.jobId, documentId)}preview-${pageNumber}.png`);
      if (await cached.exists()) {
        return new Response(new Uint8Array(await cached.downloadToBuffer()), {
          headers: { "content-type": "image/png", "cache-control": "private, max-age=86400",
            "x-content-type-options": "nosniff" }
        });
      }
    }
    let bytes: Buffer;
    if (sanitized) {
      if (document.status === "review" && document.validationPreviewAvailable && document.exportAttempt) {
        bytes = await getBlobService().getContainerClient(config.resultsContainer)
          .getBlobClient(`${piiArtifactPrefix(document.jobId, documentId)}exports/${document.exportAttempt}/candidate.pdf`)
          .downloadToBuffer();
      } else {
        if (document.status !== "completed" || !document.technicalValidationPassed || !document.outputs?.includes("redacted.pdf")) {
          return Response.json({ error: "Previzualizarea anonimizată nu este disponibilă." }, { status: 409 });
        }
        const etag = document.outputEtags?.["redacted.pdf"];
        if (!etag) return Response.json({ error: "Integritatea rezultatului nu poate fi verificată." }, { status: 409 });
        bytes = await getBlobService().getContainerClient(config.outputsContainer)
          .getBlobClient(`${document.jobId}/${documentId}/document.redacted.pdf`)
          .downloadToBuffer(0, undefined, { conditions: { ifMatch: etag } });
      }
    } else {
      if (!document.blobName.startsWith(`incoming/${document.jobId}/${documentId}/`)) {
        throw new Error("Invalid PII source path.");
      }
      bytes = await getBlobService().getContainerClient(config.documentsContainer)
        .getBlobClient(document.blobName).downloadToBuffer();
      if (bytes.length !== document.size ||
          createHash("sha256").update(bytes).digest("hex") !== document.sourceSha256) {
        throw new Error("PII source document changed.");
      }
    }
    const preview = await renderPagePreview(bytes, pageNumber, sanitized ? undefined : page);
    return new Response(new Uint8Array(preview), {
      headers: { "content-type": "image/png", "cache-control": "private, no-store", "x-content-type-options": "nosniff" }
    });
  } catch (error) {
    return safePiiError(error);
  }
}
