import { getDocumentsTable } from "./azure";
import { allowedOutputFormats, parsePiiOutputEtags, type ProcessingMode } from "./pii/records";
import type { DocumentRecord, DocumentStatus } from "./types";

export async function getOwnedDocument(documentId: string, ownerId: string, tenantId?: string): Promise<DocumentRecord | null> {
  const tenantFilter = tenantId ? ` and TenantId eq '${tenantId.replaceAll("'", "''")}'` : "";
  const results = getDocumentsTable().listEntities({
    queryOptions: { filter: `RowKey eq '${documentId.replaceAll("'", "''")}' and OwnerId eq '${ownerId.replaceAll("'", "''")}'${tenantFilter}` }
  });
  for await (const entity of results) {
    if (String(entity.OwnerId) !== ownerId) continue;
    if (tenantId && String(entity.TenantId) !== tenantId) continue;
    const mode: ProcessingMode = entity.Mode === "anonymization" ? "anonymization" : "digitization";
    let outputs: string[] = [];
    try {
      const value: unknown = JSON.parse(String(entity.Outputs ?? "[]"));
      if (Array.isArray(value)) {
        outputs = value.filter((item): item is string => typeof item === "string" && allowedOutputFormats(mode).includes(item));
      }
    } catch {
      outputs = [];
    }
    return {
      documentId: String(entity.DocumentId),
      jobId: String(entity.JobId),
      ownerId: String(entity.OwnerId),
      tenantId: String(entity.TenantId),
      originalName: String(entity.OriginalName),
      blobName: String(entity.BlobName),
      size: Number(entity.Size),
      contentType: String(entity.ContentType),
      status: String(entity.Status) as DocumentStatus,
      createdAt: String(entity.CreatedAt),
      pageCount: entity.PageCount === undefined ? undefined : Number(entity.PageCount),
      tableCount: entity.TableCount === undefined ? undefined : Number(entity.TableCount),
      warning: entity.Warning === undefined ? undefined : String(entity.Warning),
      operationId: entity.OperationId === undefined ? undefined : String(entity.OperationId),
      outputs,
      outputEtags: mode === "anonymization" ? parsePiiOutputEtags(entity.OutputEtags) : undefined,
      sourceSha256: entity.SourceSha256 === undefined ? undefined : String(entity.SourceSha256),
      mode,
      stage: entity.Stage === undefined ? undefined : String(entity.Stage),
      technicalValidationPassed: entity.TechnicalValidationPassed === true,
      humanReviewCompleted: entity.HumanReviewCompleted === true,
      ocrQualityWarning: entity.OcrQualityWarning === true,
      exportAttempt: entity.ExportAttempt === undefined ? undefined : String(entity.ExportAttempt),
      validationPreviewAvailable: entity.ValidationPreviewAvailable === true ||
        (entity.Status === "review" && typeof entity.ExportAttempt === "string" &&
          entity.ExportAttempt.length > 0),
      allowSignedOffResiduals: entity.AllowSignedOffResiduals === true,
      etag: entity.etag
    } satisfies DocumentRecord;
  }
  return null;
}
