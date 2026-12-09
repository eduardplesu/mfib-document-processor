import { NextRequest } from "next/server";
import { z } from "zod";
import { forbidden, getUser, hasProcessorRole, rejectCrossOrigin, unauthorized } from "@/lib/auth";
import { ensureStorage, getJobsTable } from "@/lib/azure";
import { safePiiError } from "@/lib/pii/server";

export const runtime = "nodejs";
type Context = { params: Promise<{ jobId: string }> };
const headers = { "cache-control": "private, no-store" };

export async function POST(request: NextRequest, { params }: Context) {
  const user = getUser(request);
  if (!user) return unauthorized();
  if (!hasProcessorRole(user)) return forbidden();
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  const { jobId } = await params;
  if (!z.guid().safeParse(jobId).success) return Response.json({ error: "Lot inexistent." }, { status: 404, headers });
  try {
    await ensureStorage();
    const jobs = getJobsTable();
    let job;
    try {
      job = await jobs.getEntity("owner", `${user.objectId}:${jobId}`);
    } catch (error) {
      if (error instanceof Error && "statusCode" in error && error.statusCode === 404) {
        return Response.json({ error: "Lot inexistent." }, { status: 404, headers });
      }
      throw error;
    }
    if (job.OwnerId !== user.objectId || job.TenantId !== user.tenantId || job.Mode !== "anonymization") {
      return Response.json({ error: "Lot inexistent." }, { status: 404, headers });
    }
    if (job.Status === "cancelled") return Response.json({ status: "cancelled" }, { headers });
    if (job.Status === "cancelling") return Response.json({ status: "cancelling" }, { status: 202, headers });
    if (!["uploading", "finalizing", "queued", "processing", "review"].includes(String(job.Status))) {
      return Response.json({ error: "Lotul nu mai poate fi anulat." }, { status: 409, headers });
    }
    if (!job.etag) throw new Error("PII job has no concurrency token.");
    await jobs.updateEntity({
      partitionKey: "owner", rowKey: `${user.objectId}:${jobId}`,
      Status: "cancelling", CancelRequestedAt: new Date().toISOString()
    }, "Merge", { etag: job.etag });
    return Response.json({ status: "cancelling" }, { status: 202, headers });
  } catch (error) {
    return safePiiError(error);
  }
}
