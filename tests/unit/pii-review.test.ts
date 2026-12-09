import { describe, expect, it } from "vitest";
import { assertReviewComplete, updateReview } from "../../src/lib/pii/review";
import { piiSettingsSchema } from "../../src/lib/pii/settings";
import type { DocumentLayout } from "../../src/lib/pii/layout";
import type { PiiDetection } from "../../src/lib/pii/types";

const polygon = [0.1, 0.1, 0.4, 0.1, 0.4, 0.2, 0.1, 0.2];
const layout: DocumentLayout = {
  documentId: "doc", content: "", pages: [{
    pageNumber: 1, width: 100, height: 100, angle: 0, unit: "pixel", spans: [], words: [], reliable: true
  }]
};
const detection: PiiDetection = {
  id: "one", documentId: "doc", pageNumber: 1, category: "Person",
  offset: 0, length: 1, detectionSource: "azure-language", polygons: [polygon],
  mappingStatus: "mapped", reviewRequired: false, status: "pending"
};

describe("PII review", () => {
  it("approves detections and supports manually adding and removing regions", () => {
    const next = updateReview(layout, [detection], {
      decisions: [{ id: "one", status: "approved" }],
      manualRegions: [{ pageNumber: 1, category: "Custom", polygon }]
    });
    expect(next).toHaveLength(2);
    expect(next[1]).toMatchObject({ detectionSource: "manual", status: "approved" });
    expect(() => assertReviewComplete(layout, next)).not.toThrow();
    expect(updateReview(layout, next, { removeManualIds: [next[1].id] })).toHaveLength(1);
  });

  it("rejects unknown edits, unresolved approvals, and shrinking detected regions", () => {
    expect(() => updateReview(layout, [detection], {
      decisions: [{ id: "unknown", status: "approved" }]
    })).toThrow("unknown or duplicate");
    expect(() => updateReview(layout, [detection], {
      decisions: [{ id: "one", status: "approved", polygons: [[0.2, 0.1, 0.4, 0.1, 0.4, 0.2, 0.2, 0.2]] }]
    })).toThrow("cover the original");
    expect(() => updateReview(layout, [detection], { removeManualIds: ["one"] }))
      .toThrow("not deleted");
    expect(() => assertReviewComplete(layout, [detection])).toThrow("reviewed");
    expect(() => updateReview(layout, [{ ...detection, mappingStatus: "unmapped" }], {
      decisions: [{ id: "one", status: "approved" }]
    })).toThrow("valid page coordinates");
  });

  it("requires a real document output and bounds custom identifiers", () => {
    expect(piiSettingsSchema.safeParse({
      categories: ["Person"], exportPdf: false, exportMarkdown: false, exportReport: true
    }).success).toBe(false);
    expect(piiSettingsSchema.safeParse({
      categories: ["Custom"], exportPdf: true, customIdentifiers: ["x".repeat(129)]
    }).success).toBe(false);
    expect(piiSettingsSchema.parse({ categories: ["Person"] }))
      .toMatchObject({ exportPdf: true, exportMarkdown: false, exportReport: true, requireManualReview: false });
  });
});
