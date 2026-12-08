import { piiCategories, type PiiCategory, type PiiDetection } from "./types";

const warningCodes = [
  "LOW_OCR_CONFIDENCE", "UNMAPPED_DETECTION", "HUMAN_REVIEW_REQUIRED",
  "RESIDUAL_PII", "STRUCTURAL_VALIDATION_FAILED"
] as const;
export type RedactionWarning = (typeof warningCodes)[number];

export function buildRedactionReport(input: {
  jobId: string;
  documentId: string;
  categories: readonly PiiCategory[];
  detections: readonly PiiDetection[];
  humanReviewCompleted: boolean;
  technicalValidationPassed: boolean;
  warnings: readonly RedactionWarning[];
}) {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!guid.test(input.jobId) || !guid.test(input.documentId) ||
      input.categories.some((category) => !piiCategories.includes(category)) ||
      input.warnings.some((warning) => !warningCodes.includes(warning)) ||
      input.detections.some((detection) => detection.documentId !== input.documentId)) {
    throw new Error("Invalid redaction report metadata.");
  }
  const bySource: Record<string, number> = {};
  for (const detection of input.detections) {
    if (!["azure-language", "custom-rule", "manual"].includes(detection.detectionSource)) {
      throw new Error("Invalid redaction detection source.");
    }
    bySource[detection.detectionSource] = (bySource[detection.detectionSource] ?? 0) + 1;
  }
  return {
    jobId: input.jobId,
    documentId: input.documentId,
    createdAt: new Date().toISOString(),
    categories: [...new Set(input.categories)],
    detectedCount: input.detections.length,
    approvedCount: input.detections.filter((item) => item.status === "approved").length,
    rejectedCount: input.detections.filter((item) => item.status === "rejected").length,
    manualCount: input.detections.filter((item) => item.detectionSource === "manual").length,
    pagesWithRedactions: [...new Set(input.detections
      .filter((item) => item.status === "approved" && item.pageNumber > 0)
      .map((item) => item.pageNumber))].sort((a, b) => a - b),
    bySource,
    humanReviewCompleted: input.humanReviewCompleted,
    technicalValidationPassed: input.technicalValidationPassed,
    warnings: [...new Set(input.warnings)]
  };
}
