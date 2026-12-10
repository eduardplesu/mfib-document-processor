import { NextRequest } from "next/server";
import { z } from "zod";
import { forbidden, getUser, hasProcessorRole, rejectCrossOrigin, unauthorized } from "@/lib/auth";
import { ensureStorage } from "@/lib/azure";
import { getOwnedDocument } from "@/lib/ownership";
import { updateReview } from "@/lib/pii/review";
import { readLimitedJson, readReviewArtifact, reviewBlob, safePiiError } from "@/lib/pii/server";

export const runtime = "nodejs";
type Context = { params: Promise<{ documentId: string }> };
const headers = { "cache-control": "private, no-store" };

export async function GET(request: NextRequest, { params }: Context) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  const { documentId } = await params;
  if (!z.guid().safeParse(documentId).success) return Response.json({ error: "Document inexistent." }, { status: 404 });
  try {
    await ensureStorage();
    const document = await getOwnedDocument(documentId, user.objectId, user.tenantId);
    if (!document || document.mode !== "anonymization") return Response.json({ error: "Document inexistent." }, { status: 404 });
    if (!["review", "completed"].includes(document.status)) {
      return Response.json({ error: "Documentul nu este pregătit pentru verificare." }, { status: 409 });
    }
    const { artifact, etag } = await readReviewArtifact(document, user);
    return Response.json({
      document: {
        documentId, jobId: document.jobId, originalName: document.originalName, status: document.status,
        stage: document.stage, warning: document.warning, outputs: document.outputs,
        humanReviewCompleted: document.humanReviewCompleted,
        technicalValidationPassed: document.technicalValidationPassed,
        hasValidationPreview: document.validationPreviewAvailable === true
      },
      pages: artifact.layout.pages.map(({ pageNumber, width, height, angle, unit, reliable }) =>
        ({ pageNumber, width, height, angle, unit, reliable })),
      hasOcrWarnings: document.ocrQualityWarning === true ||
        artifact.layout.hasWarnings === true || artifact.layout.pages.some((page) => !page.reliable),
      detections: artifact.detections.map(({ id, pageNumber, category, confidenceScore, detectionSource,
        polygons, mappingStatus, reviewRequired, status }) =>
        ({ id, pageNumber, category, confidenceScore, detectionSource, polygons, mappingStatus, reviewRequired, status })),
      etag
    }, { headers });
  } catch (error) {
    return safePiiError(error);
  }
}

export async function PATCH(request: NextRequest, { params }: Context) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  const { documentId } = await params;
  if (!z.guid().safeParse(documentId).success) return Response.json({ error: "Document inexistent." }, { status: 404 });
  const etag = request.headers.get("if-match");
  if (!etag || etag === "*") return Response.json({ error: "Versiunea verificării este necesară." }, { status: 428 });
  let changes: unknown;
  try {
    changes = await readLimitedJson(request);
  } catch {
    return Response.json({ error: "Cererea de verificare este invalidă sau prea mare." }, { status: 400 });
  }
  try {
    await ensureStorage();
    const first = await getOwnedDocument(documentId, user.objectId, user.tenantId);
    if (!first || first.mode !== "anonymization") return Response.json({ error: "Document inexistent." }, { status: 404 });
    const blob = reviewBlob(first);
    const lease = blob.getBlobLeaseClient();
    await lease.acquireLease(15);
    try {
      const document = await getOwnedDocument(documentId, user.objectId, user.tenantId);
      if (!document || document.mode !== "anonymization") return Response.json({ error: "Document inexistent." }, { status: 404 });
      if (document.status !== "review" || document.stage !== "awaiting_review") {
        return Response.json({ error: "Documentul nu poate fi modificat în această stare." }, { status: 409 });
      }
      const { artifact, etag: currentEtag } = await readReviewArtifact(document, user);
      if (currentEtag !== etag) return Response.json({ error: "Documentul a fost modificat. Reîncarcă pagina." }, { status: 409 });
      try {
        artifact.detections = updateReview(artifact.layout, artifact.detections, changes);
      } catch {
        return Response.json({ error: "Modificările nu sunt valide sau nu acoperă zona detectată." }, { status: 400 });
      }
      const saved = await blob.uploadData(Buffer.from(JSON.stringify(artifact)), {
        blobHTTPHeaders: { blobContentType: "application/json" },
        conditions: { ifMatch: currentEtag, leaseId: lease.leaseId }
      });
      return Response.json({ etag: saved.etag }, { headers });
    } finally {
      await lease.releaseLease();
    }
  } catch (error) {
    return safePiiError(error);
  }
}
