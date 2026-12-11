import type { PiiOutputFormat, ProcessingMode } from "./pii/records";

export type DocumentStatus = "uploading" | "queued" | "processing" | "completed" | "review" | "failed" | "cancelled";
export type OutputFormat = "content.md";

export interface DocumentRecord {
  documentId: string;
  jobId: string;
  ownerId: string;
  tenantId: string;
  originalName: string;
  blobName: string;
  size: number;
  contentType: string;
  status: DocumentStatus;
  createdAt: string;
  pageCount?: number;
  tableCount?: number;
  warning?: string;
  operationId?: string;
  outputs?: string[];
  outputEtags?: Partial<Record<PiiOutputFormat, string>> | null;
  sourceSha256?: string;
  mode: ProcessingMode;
  stage?: string;
  technicalValidationPassed?: boolean;
  humanReviewCompleted?: boolean;
  ocrQualityWarning?: boolean;
  exportAttempt?: string;
  validationPreviewAvailable?: boolean;
  allowSignedOffResiduals?: boolean;
  etag?: string;
}

export interface AuthenticatedUser {
  objectId: string;
  tenantId: string;
  name: string;
  roles: string[];
}
