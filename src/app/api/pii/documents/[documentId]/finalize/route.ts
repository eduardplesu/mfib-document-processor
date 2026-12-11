import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { forbidden, getUser, hasProcessorRole, rejectCrossOrigin, unauthorized } from "@/lib/auth";
import { ensureStorage, getDocumentsTable, getJobQueue, getJobsTable } from "@/lib/azure";
import { getOwnedDocument } from "@/lib/ownership";
import { assertReviewComplete } from "@/lib/pii/review";
import { hasActivePiiLease, piiLeaseDurationMs, releasePiiLease } from "@/lib/pii/lease";
import { readReviewArtifact, reviewBlob, safePiiError } from "@/lib/pii/server";

export const runtime = "nodejs";
type Context = { params: Promise<{ documentId: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  const { documentId } = await params;
  if (!z.guid().safeParse(documentId).success) return Response.json({ error: "Document inexistent." }, { status: 404 });
  const etag = request.headers.get("if-match");
  if (!etag || etag === "*") return Response.json({ error: "Versiunea verificării este necesară." }, { status: 428 });
  try {
    await ensureStorage();
    const first = await getOwnedDocument(documentId, user.objectId, user.tenantId);
    if (!first || first.mode !== "anonymization") return Response.json({ error: "Document inexistent." }, { status: 404 });
    const lease = reviewBlob(first).getBlobLeaseClient();
    await lease.acquireLease(15);
    try {
      const document = await getOwnedDocument(documentId, user.objectId, user.tenantId);
      if (!document || document.mode !== "anonymization") return Response.json({ error: "Document inexistent." }, { status: 404 });
      if (document.status !== "review" || document.stage !== "awaiting_review" || !document.etag) {
        return Response.json({ error: "Documentul nu poate fi finalizat în această stare." }, { status: 409 });
      }
      const { artifact, etag: currentEtag } = await readReviewArtifact(document, user);
      if (currentEtag !== etag) return Response.json({ error: "Documentul a fost modificat. Reîncarcă pagina." }, { status: 409 });
      try {
        assertReviewComplete(artifact.layout, artifact.detections);
      } catch {
        return Response.json({ error: "Rezolvă toate detecțiile și coordonatele înainte de export." }, { status: 409 });
      }
      const jobs = getJobsTable();
      const job = await jobs.getEntity("owner", `${user.objectId}:${document.jobId}`);
      if (job.OwnerId !== user.objectId || job.TenantId !== user.tenantId || job.Mode !== "anonymization" || !job.etag) {
        return Response.json({ error: "Document inexistent." }, { status: 404 });
      }
      if (!["queued", "processing", "review"].includes(String(job.Status))) {
        return Response.json({ error: "Lotul nu mai poate fi finalizat." }, { status: 409 });
      }
      if (hasActivePiiLease(job)) {
        return Response.json({ error: "Lotul este procesat; încearcă din nou." }, { status: 409 });
      }
      const leaseId = randomUUID();
      await jobs.updateEntity({
        partitionKey: "owner", rowKey: `${user.objectId}:${document.jobId}`,
        PiiLeaseId: leaseId, PiiLeaseUntil: new Date(Date.now() + piiLeaseDurationMs).toISOString()
      }, "Merge", { etag: job.etag });
      try {
        let current = await jobs.getEntity("owner", `${user.objectId}:${document.jobId}`);
        if (current.PiiLeaseId !== leaseId || current.Status === "cancelling") {
          return Response.json({ error: "Lotul este în curs de anulare." }, { status: 409 });
        }
        await getDocumentsTable().updateEntity({
          partitionKey: document.jobId, rowKey: documentId, Status: "queued", Stage: "redacting",
          HumanReviewCompleted: true, TechnicalValidationPassed: false,
          OcrQualityWarning: false, Warning: "",
          AllowSignedOffResiduals: document.validationPreviewAvailable === true
        }, "Merge", { etag: document.etag });
        current = await jobs.getEntity("owner", `${user.objectId}:${document.jobId}`);
        if (current.PiiLeaseId !== leaseId) throw new Error("PII review lost its job lease.");
        if (current.Status === "cancelling") {
          return Response.json({ status: "cancelling" }, { status: 202, headers: { "cache-control": "private, no-store" } });
        }
        await jobs.updateEntity({
          partitionKey: "owner", rowKey: `${user.objectId}:${document.jobId}`, Status: "queued",
          PiiLeaseId: "", PiiLeaseUntil: ""
        }, "Merge", { etag: current.etag });
        await getJobQueue().sendMessage(JSON.stringify({
          jobId: document.jobId, ownerId: user.objectId, tenantId: user.tenantId
        }));
        return Response.json({ status: "queued" }, { status: 202, headers: { "cache-control": "private, no-store" } });
      } finally {
        await releasePiiLease(jobs, user.objectId, document.jobId, leaseId);
      }
    } finally {
      await lease.releaseLease();
    }
  } catch (error) {
    return safePiiError(error);
  }
}
