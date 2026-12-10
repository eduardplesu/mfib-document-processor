import { z } from "zod";
import { polygonBounds } from "./geometry";
import type { DocumentLayout } from "./layout";
import type { PiiDetection } from "./types";

export const piiOutputFormats = [
  "redacted.pdf", "redacted.md", "redaction-report.json", "validation-report.json"
] as const;

export type PiiOutputFormat = (typeof piiOutputFormats)[number];
export type ProcessingMode = "digitization" | "anonymization";

export function isPiiOutputFormat(value: string): value is PiiOutputFormat {
  return piiOutputFormats.some((format) => format === value);
}

export interface PiiReviewArtifact {
  version: 1;
  jobId: string;
  ownerId: string;
  tenantId: string;
  sourceSha256: string;
  layout: DocumentLayout;
  detections: PiiDetection[];
  appliedValidationAttempts?: string[];
}

const span = z.object({ offset: z.number().int().nonnegative(), length: z.number().int().nonnegative() });
const polygon = z.array(z.number().finite().min(0).max(1)).length(8);
const reviewSchema = z.object({
  version: z.literal(1),
  jobId: z.guid(),
  ownerId: z.string().min(1).max(256),
  tenantId: z.string().min(1).max(256),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  layout: z.object({
    documentId: z.guid(),
    content: z.string().max(50_000_000),
    hasWarnings: z.boolean().optional(),
    pages: z.array(z.object({
      pageNumber: z.number().int().positive(),
      width: z.number().finite().positive(),
      height: z.number().finite().positive(),
      angle: z.number().finite(),
      unit: z.enum(["inch", "pixel"]),
      spans: z.array(span),
      words: z.array(span.extend({
        content: z.string(),
        polygon: polygon.nullable(),
        confidence: z.number().finite().min(0).max(1).optional()
      })),
      reliable: z.boolean()
    })).min(1).max(2000)
  }),
  detections: z.array(z.object({
    id: z.string().min(1).max(128),
    documentId: z.guid(),
    pageNumber: z.number().int().nonnegative(),
    category: z.string().trim().min(1).max(128),
    offset: z.number().int().nonnegative().optional(),
    length: z.number().int().positive().optional(),
    confidenceScore: z.number().finite().min(0).max(1).optional(),
    detectionSource: z.enum(["azure-language", "custom-rule", "manual", "validation"]),
    polygons: z.array(polygon).max(1000),
    mappingStatus: z.enum(["mapped", "unmapped"]),
    reviewRequired: z.boolean(),
    status: z.enum(["pending", "approved", "rejected"])
  })).max(100_000),
  appliedValidationAttempts: z.array(z.guid()).max(1000).optional()
});

export function parseReviewArtifact(
  value: unknown,
  scope: { jobId: string; documentId: string; ownerId: string; tenantId: string; sourceSha256: string }
): PiiReviewArtifact {
  const result = reviewSchema.parse(value);
  if (result.jobId !== scope.jobId || result.ownerId !== scope.ownerId || result.tenantId !== scope.tenantId ||
      result.sourceSha256 !== scope.sourceSha256 || result.layout.documentId !== scope.documentId ||
      result.layout.pages.some((page, index) => page.pageNumber !== index + 1) ||
      new Set(result.detections.map((detection) => detection.id)).size !== result.detections.length) {
    throw new Error("Stored PII review is outside its authorized document scope.");
  }
  const textLength = result.layout.content.length;
  for (const page of result.layout.pages) {
    if (page.spans.some((item) => item.offset + item.length > textLength) ||
        page.words.some((item) => item.offset + item.length > textLength)) {
      throw new Error("Stored PII layout has an invalid text span.");
    }
    for (const word of page.words) if (word.polygon) polygonBounds(word.polygon);
  }
  for (const item of result.detections) {
    if (item.documentId !== scope.documentId ||
        (!["manual", "validation"].includes(item.detectionSource) &&
          (item.offset === undefined || item.length === undefined || item.offset + item.length > textLength)) ||
        (item.mappingStatus === "mapped" && (item.pageNumber < 1 || item.pageNumber > result.layout.pages.length ||
          item.polygons.length === 0))) {
      throw new Error("Stored PII detection is invalid.");
    }
    for (const area of item.polygons) polygonBounds(area);
  }
  return result;
}

export function piiArtifactPrefix(jobId: string, documentId: string): string {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!guid.test(jobId) || !guid.test(documentId)) throw new Error("Invalid PII artifact identifier.");
  return `${jobId}/${documentId}/pii/`;
}

export function allowedOutputFormats(mode: ProcessingMode): readonly string[] {
  return mode === "anonymization" ? piiOutputFormats : ["content.md"];
}

export function parsePiiOutputEtags(value: unknown): Partial<Record<PiiOutputFormat, string>> | null {
  if (typeof value !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const result: Partial<Record<PiiOutputFormat, string>> = {};
  for (const [key, etag] of Object.entries(parsed)) {
    if (!isPiiOutputFormat(key) ||
        typeof etag !== "string" || etag.length === 0 || etag.length > 256 || etag === "*") return null;
    result[key] = etag;
  }
  return result;
}
