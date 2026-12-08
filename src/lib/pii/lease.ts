import type { TableClient } from "@azure/data-tables";

export const piiLeaseDurationMs = 12 * 60_000;

export class PiiWorkStoppedError extends Error {
  constructor() {
    super("PII processing has been stopped.");
    this.name = "PiiWorkStoppedError";
  }
}

export function hasActivePiiLease(job: Record<string, unknown>, now = Date.now()): boolean {
  const until = Date.parse(String(job.PiiLeaseUntil ?? ""));
  return typeof job.PiiLeaseId === "string" && job.PiiLeaseId.length > 0 &&
    Number.isFinite(until) && until > now;
}

export async function releasePiiLease(
  jobs: TableClient,
  ownerId: string,
  jobId: string,
  leaseId: string,
  restoreUploading = false
): Promise<void> {
  const rowKey = `${ownerId}:${jobId}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await jobs.getEntity("owner", rowKey);
    if (current.PiiLeaseId !== leaseId) return;
    if (!current.etag) throw new Error("PII job has no concurrency token.");
    try {
      await jobs.updateEntity({
        partitionKey: "owner", rowKey,
        Status: restoreUploading && current.Status === "finalizing" ? "uploading" : current.Status,
        PiiLeaseId: "", PiiLeaseUntil: ""
      }, "Merge", { etag: current.etag });
      return;
    } catch (error) {
      if (!(error instanceof Error && "statusCode" in error && error.statusCode === 412) || attempt === 2) throw error;
    }
  }
}
