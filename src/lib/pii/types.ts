export const piiCategories = [
  "Person", "CNP", "Address", "PhoneNumber", "Email", "IBAN",
  "DateOfBirth", "DocumentExpiry", "IdentityCard", "Passport", "VehicleRegistration", "Custom"
] as const;

export type PiiCategory = (typeof piiCategories)[number];
export type DetectionSource = "azure-language" | "custom-rule" | "manual" | "validation";

export interface PiiSpan {
  category: string;
  offset: number;
  length: number;
  detectionSource: Exclude<DetectionSource, "manual">;
  confidenceScore?: number;
  reviewRequired: boolean;
}

export interface PiiDetection {
  id: string;
  documentId: string;
  pageNumber: number;
  category: string;
  offset?: number;
  length?: number;
  confidenceScore?: number;
  detectionSource: DetectionSource;
  polygons: number[][];
  mappingStatus: "mapped" | "unmapped";
  reviewRequired: boolean;
  status: "pending" | "approved" | "rejected";
}

export function deduplicateSpans(spans: PiiSpan[]): PiiSpan[] {
  const sorted = [...spans].sort((a, b) =>
    a.category.localeCompare(b.category) || a.offset - b.offset || b.length - a.length
  );
  const result: PiiSpan[] = [];
  for (const span of sorted) {
    if (!Number.isSafeInteger(span.offset) || span.offset < 0 ||
        !Number.isSafeInteger(span.length) || span.length <= 0) {
      throw new Error("Invalid PII detection span.");
    }
    const previous = result.at(-1);
    if (previous && previous.category === span.category &&
        span.offset < previous.offset + previous.length) {
      const end = Math.max(previous.offset + previous.length, span.offset + span.length);
      const differentBounds = previous.offset !== span.offset || previous.length !== span.length;
      previous.length = end - previous.offset;
      previous.reviewRequired ||= span.reviewRequired || differentBounds;
      if (span.confidenceScore !== undefined) {
        previous.confidenceScore = previous.confidenceScore === undefined
          ? span.confidenceScore : Math.min(previous.confidenceScore, span.confidenceScore);
      }
      continue;
    }
    result.push({ ...span });
  }
  return result.sort((a, b) => a.offset - b.offset || a.length - b.length);
}
