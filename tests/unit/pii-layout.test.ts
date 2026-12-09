import { describe, expect, it } from "vitest";
import { mapPiiToLayout, normalizeContentUnderstandingLayout } from "../../src/lib/pii/layout";
import type { PiiSpan } from "../../src/lib/pii/types";

function source(page: number, left: number, top: number, right: number, bottom: number) {
  return `D(${page},${left},${top},${right},${top},${right},${bottom},${left},${bottom})`;
}

describe("PII layout mapping", () => {
  it("maps multi-word UTF-16 spans to normalized page polygons", () => {
    const content = "😀 Ana Popescu\nAdresă";
    const offset = content.indexOf("Ana");
    const layout = normalizeContentUnderstandingLayout({
      result: { stringEncoding: "utf16", contents: [{
        markdown: content, unit: "inch", pages: [{
          pageNumber: 1, width: 10, height: 20, angle: 90,
          spans: [{ offset: 0, length: content.length }],
          words: [
            { content: "Ana", span: { offset, length: 3 }, source: source(1, 1, 2, 2, 3) },
            { content: "Popescu", span: { offset: offset + 4, length: 7 }, source: source(1, 2.2, 2, 4, 3) }
          ]
        }]
      }] }
    }, "document-1");
    const span: PiiSpan = {
      category: "Person", offset, length: "Ana Popescu".length,
      detectionSource: "azure-language", reviewRequired: false
    };
    const [detection] = mapPiiToLayout(layout, [span]);
    expect(detection).toMatchObject({
      documentId: "document-1", pageNumber: 1, offset, status: "pending", reviewRequired: false, mappingStatus: "mapped"
    });
    expect(detection.polygons[0]).toEqual([0.1, 0.1, 0.2, 0.1, 0.2, 0.15, 0.1, 0.15]);
    expect(detection.polygons).toHaveLength(2);
  });

  it("does not discard an entity when coordinates or text coverage are missing", () => {
    const layout = normalizeContentUnderstandingLayout({
      result: { stringEncoding: "utf16", contents: [{
        markdown: "Ana Exemplu", unit: "pixel", pages: [{
          pageNumber: 1, width: 100, height: 100, spans: [{ length: 11 }],
          words: [{ content: "Ana", span: { length: 3 }, source: "invalid" }]
        }]
      }] }
    }, "document-1");
    const [detection] = mapPiiToLayout(layout, [{
      category: "Person", offset: 0, length: 11, detectionSource: "azure-language", reviewRequired: false
    }]);
    expect(detection.reviewRequired).toBe(true);
    expect(detection.mappingStatus).toBe("unmapped");
    expect(detection.polygons).toEqual([]);
    expect(detection.status).toBe("pending");
  });

  it("adjusts offsets for multiple contents and refuses invalid geometry", () => {
    const makeItem = (text: string, pageNumber: number) => ({
      markdown: text, unit: "pixel", pages: [{
        pageNumber, width: 100, height: 100, spans: [{ length: text.length }],
        words: [{ content: text, span: { length: text.length }, source: source(pageNumber, 10, 10, 30, 20) }]
      }]
    });
    const payload = { result: { stringEncoding: "utf16", contents: [makeItem("Prima", 1), makeItem("A doua", 2)] } };
    const layout = normalizeContentUnderstandingLayout(payload, "doc");
    expect(layout.content).toBe("Prima\n\nA doua");
    expect(layout.pages[1].words[0].offset).toBe(7);
    expect(() => normalizeContentUnderstandingLayout({
      result: { stringEncoding: "utf16", contents: [makeItem("Prima", 1), makeItem("Duplicat", 1)] }
    }, "doc")).toThrow("page geometry");
  });

  it("rejects layouts without confirmed UTF-16 offsets and flags OCR warnings", () => {
    expect(() => normalizeContentUnderstandingLayout({
      result: { stringEncoding: "unicodeCodePoint", contents: [] }
    }, "doc")).toThrow("invalid layout");
    const layout = normalizeContentUnderstandingLayout({
      result: { stringEncoding: "utf16", warnings: [{ code: "warning" }], contents: [{
        markdown: "Ana", unit: "pixel", pages: [{
          pageNumber: 1, width: 100, height: 100, spans: [{ length: 3 }],
          words: [{ content: "Ana", span: { length: 3 }, source: source(1, 10, 10, 30, 20) }]
        }]
      }] }
    }, "doc");
    expect(mapPiiToLayout(layout, [{
      category: "Person", offset: 0, length: 3, detectionSource: "azure-language", reviewRequired: false
    }])[0].reviewRequired).toBe(true);
  });
});
