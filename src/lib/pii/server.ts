import { getBlobService } from "../azure";
import { config } from "../config";
import type { AuthenticatedUser, DocumentRecord } from "../types";
import { parseReviewArtifact, piiArtifactPrefix, type PiiReviewArtifact } from "./records";

export function reviewBlob(document: DocumentRecord) {
  return getBlobService().getContainerClient(config.resultsContainer).getBlockBlobClient(
    `${piiArtifactPrefix(document.jobId, document.documentId)}review.json`
  );
}

export async function readReviewArtifact(
  document: DocumentRecord,
  user: AuthenticatedUser,
  expectedEtag?: string
): Promise<{ artifact: PiiReviewArtifact; etag: string }> {
  if (document.mode !== "anonymization" || !document.sourceSha256 ||
      document.ownerId !== user.objectId || document.tenantId !== user.tenantId) {
    throw new Error("PII review is outside the authorized document scope.");
  }
  const blob = reviewBlob(document);
  const properties = await blob.getProperties();
  if (!properties.etag || (expectedEtag && properties.etag !== expectedEtag)) {
    throw new Error("PII review version changed.");
  }
  const bytes = await blob.downloadToBuffer(0, undefined, { conditions: { ifMatch: properties.etag } });
  const artifact = parseReviewArtifact(JSON.parse(bytes.toString("utf8")) as unknown, {
    jobId: document.jobId, documentId: document.documentId, ownerId: user.objectId,
    tenantId: user.tenantId, sourceSha256: document.sourceSha256
  });
  return { artifact, etag: properties.etag };
}

export function safePiiError(error: unknown): Response {
  if (error instanceof Error && "statusCode" in error &&
      (error.statusCode === 409 || error.statusCode === 412)) {
    return Response.json({ error: "Documentul a fost modificat simultan. Reîncarcă pagina." }, { status: 409 });
  }
  console.error("PII_REQUEST_FAILED");
  return Response.json({ error: "Operația de anonimizare a eșuat. Încearcă din nou." }, { status: 500 });
}

export async function readLimitedJson(request: Request, maximum = 1_000_000): Promise<unknown> {
  if (!request.body) throw new Error("Request body is missing.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maximum) {
      await reader.cancel();
      throw new Error("Request body is too large.");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}
