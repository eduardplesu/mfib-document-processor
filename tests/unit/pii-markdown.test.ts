import { describe, expect, it } from "vitest";
import { BatchPseudonyms, sanitizeMarkdown } from "../../src/lib/pii/markdown";
import { buildRedactionReport } from "../../src/lib/pii/report";
import type { DocumentLayout } from "../../src/lib/pii/layout";
import type { PiiDetection } from "../../src/lib/pii/types";

const jobId = "00000000-0000-0000-0000-000000000001";
const documentId = "00000000-0000-0000-0000-000000000002";
const polygon = [0.1, 0.1, 0.3, 0.1, 0.3, 0.2, 0.1, 0.2];
const content = "# Contract\nAna Exemplu | Total: 1.250,00 lei";
const layout: DocumentLayout = {
  documentId, content, pages: [{
    pageNumber: 1, width: 100, height: 100, unit: "pixel", angle: 0,
    spans: [{ offset: 0, length: content.length }], reliable: true,
    words: [
      { content: "Ana", offset: content.indexOf("Ana"), length: 3, polygon },
      { content: "Exemplu", offset: content.indexOf("Exemplu"), length: 7,
        polygon: [0.31, 0.1, 0.6, 0.1, 0.6, 0.2, 0.31, 0.2] }
    ]
  }]
};
const name: PiiDetection = {
  id: "1", documentId, pageNumber: 1, category: "Person",
  offset: content.indexOf("Ana"), length: "Ana Exemplu".length,
  detectionSource: "azure-language", polygons: [polygon], mappingStatus: "mapped",
  reviewRequired: false, status: "approved"
};

describe("sanitized Markdown and reports", () => {
  it("removes approved spans while retaining non-sensitive financial values", () => {
    const result = sanitizeMarkdown(layout, [name], { reviewCompleted: true, strategy: "redact" });
    expect(result).toBe("# Contract\n[PERSON_REDACTED] | Total: 1.250,00 lei");
  });

  it("uses consistent pseudonyms within a batch and does not share mappings across batches", () => {
    const scope = { ownerId: "owner", tenantId: "tenant", jobId };
    const pseudonyms = new BatchPseudonyms(scope);
    const options = { reviewCompleted: true, strategy: "pseudonymize" as const, pseudonyms };
    expect(sanitizeMarkdown(layout, [name], options)).toContain("[PERSON_001]");
    expect(pseudonyms.replacement("Person", "  ANA   EXEMPLU ")).toBe("[PERSON_001]");
    expect(pseudonyms.replacement("Person", "Alt Exemplu")).toBe("[PERSON_002]");
    expect(new BatchPseudonyms(scope).replacement("Person", "Alt Exemplu")).toBe("[PERSON_001]");
    const state = pseudonyms.snapshot();
    expect(JSON.stringify(state)).not.toContain("Ana");
    const resumed = new BatchPseudonyms(scope, state);
    expect(resumed.replacement("Person", "ana exemplu")).toBe("[PERSON_001]");
    expect(resumed.replacement("Person", "Un alt nume")).toBe("[PERSON_003]");
    expect(() => new BatchPseudonyms({ ...scope, tenantId: "other" }, state)).toThrow("scope");
  });

  it("maps manual regions to OCR words and blocks regions that cannot be mapped", () => {
    const manual: PiiDetection = {
      ...name, detectionSource: "manual", category: "Custom", offset: undefined, length: undefined
    };
    expect(sanitizeMarkdown(layout, [manual], { reviewCompleted: true, strategy: "redact" }))
      .toContain("[SENSITIVE_REDACTED] Exemplu");
    const missing = { ...manual, polygons: [[0.7, 0.7, 0.9, 0.7, 0.9, 0.9, 0.7, 0.9]] };
    expect(() => sanitizeMarkdown(layout, [missing], { reviewCompleted: true, strategy: "redact" }))
      .toThrow("cannot be mapped");
  });

  it("removes text covered when a detected region is enlarged during review", () => {
    const enlarged = { ...name, offset: content.indexOf("Ana"), length: 3,
      polygons: [[0.1, 0.1, 0.6, 0.1, 0.6, 0.2, 0.1, 0.2]] };
    const result = sanitizeMarkdown(layout, [enlarged], { reviewCompleted: true, strategy: "redact" });
    expect(result).not.toContain("Ana");
    expect(result).not.toContain("Exemplu");
    expect(result).toContain("1.250,00 lei");
  });

  it("blocks unresolved decisions and residual approved values", () => {
    expect(() => sanitizeMarkdown(layout, [{ ...name, mappingStatus: "unmapped" }], {
      reviewCompleted: true, strategy: "redact"
    })).toThrow("coordinates");
    const repeated = { ...layout, content: `${content} Ana Exemplu` };
    expect(() => sanitizeMarkdown(repeated, [name], { reviewCompleted: true, strategy: "redact" }))
      .toThrow("remains");
  });

  it("reports counts and status without including original content", () => {
    const report = buildRedactionReport({
      jobId, documentId, categories: ["Person"], detections: [name],
      humanReviewCompleted: true, technicalValidationPassed: true, warnings: []
    });
    expect(report).toMatchObject({ detectedCount: 1, approvedCount: 1, pagesWithRedactions: [1] });
    expect(JSON.stringify(report)).not.toContain("Ana");
    expect(JSON.stringify(report)).not.toContain(content);
  });
});
