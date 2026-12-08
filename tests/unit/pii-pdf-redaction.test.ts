import { Writable } from "node:stream";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { redactDocumentToPdf } from "../../src/lib/pii/pdf-redaction";
import { inspectSourceDocument } from "../../src/lib/pii/inspect-source";
import { renderPagePreview } from "../../src/lib/pii/preview";
import { validateRedactedPdf } from "../../src/lib/pii/validate-pdf";
import type { DocumentLayout } from "../../src/lib/pii/layout";
import type { PiiDetection } from "../../src/lib/pii/types";

function collector() {
  const chunks: Buffer[] = [];
  return {
    stream: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      }
    }),
    bytes: () => Buffer.concat(chunks)
  };
}

async function sourcePdf(): Promise<Buffer> {
  const output = collector();
  const pdf = new PDFDocument({ size: [300, 400], info: { Title: "SYNTHETIC SECRET METADATA" } });
  pdf.pipe(output.stream);
  pdf.fontSize(18).text("SYNTHETIC SECRET VALUE", 60, 60);
  pdf.end();
  await new Promise<void>((resolve, reject) => {
    output.stream.on("finish", resolve);
    output.stream.on("error", reject);
  });
  return output.bytes();
}

const pdfLayout: DocumentLayout = {
  documentId: "doc-1", content: "", pages: [{
    pageNumber: 1, width: 300 / 72, height: 400 / 72, unit: "inch",
    angle: 0, spans: [], words: [], reliable: true
  }]
};
const approved: PiiDetection = {
  id: "redaction-1", documentId: "doc-1", pageNumber: 1, category: "Custom",
  detectionSource: "manual", polygons: [[0.18, 0.13, 0.9, 0.13, 0.9, 0.25, 0.18, 0.25]],
  mappingStatus: "mapped", reviewRequired: false, status: "approved"
};

describe("irreversible raster PDF redaction", () => {
  it("creates a fresh PDF with opaque pixels and without the original text or metadata", async () => {
    const original = await sourcePdf();
    const output = collector();
    const summary = await redactDocumentToPdf(original, pdfLayout, [approved], output.stream, {
      dpi: 144, reviewCompleted: true
    });
    const result = output.bytes();
    expect(summary).toMatchObject({ pageCount: 1, redactionRegions: 1, outputBytes: result.length });
    await expect(validateRedactedPdf(result, summary, [approved], { dpi: 144 }))
      .resolves.toEqual({ pageCount: 1, redactionRegions: 1 });
    expect(result.includes(Buffer.from("SYNTHETIC SECRET"))).toBe(false);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({ data: Uint8Array.from(result) });
    try {
      const pdf = await loadingTask.promise;
      const page = await pdf.getPage(1);
      expect((await page.getTextContent()).items).toHaveLength(0);
      expect(await page.getAnnotations()).toHaveLength(0);
      expect(await pdf.getAttachments()).toBeNull();
      expect(JSON.stringify(await pdf.getMetadata())).not.toContain("SYNTHETIC SECRET");
      const viewport = page.getViewport({ scale: 1 });
      expect(viewport.width).toBeCloseTo(300, 1);
      expect(viewport.height).toBeCloseTo(400, 1);
      const factory = pdf.canvasFactory;
      if (!("create" in factory) || typeof factory.create !== "function" ||
          !("destroy" in factory) || typeof factory.destroy !== "function") {
        throw new Error("PDF rendering is unavailable.");
      }
      const surface = factory.create(300, 400);
      try {
        await page.render({ canvas: surface.canvas, viewport }).promise;
        expect(Array.from(surface.context.getImageData(80, 80, 1, 1).data)).toEqual([0, 0, 0, 255]);
      } finally {
        factory.destroy(surface);
      }
    } finally {
      await loadingTask.destroy();
    }
  }, 20_000);

  it("supports image input and refuses unfinished or unmapped review decisions", async () => {
    const image = await sharp({
      create: { width: 100, height: 200, channels: 4, background: "#ffffff" }
    }).png().toBuffer();
    const layout: DocumentLayout = {
      documentId: "doc-1", content: "", pages: [{
        pageNumber: 1, width: 100, height: 200, unit: "pixel",
        angle: 0, spans: [], words: [], reliable: true
      }]
    };
    const output = collector();
    await expect(redactDocumentToPdf(image, layout, [approved], output.stream, {
      dpi: 144, reviewCompleted: true
    })).resolves.toMatchObject({ pageCount: 1, redactionRegions: 1 });
    await expect(redactDocumentToPdf(image, layout, [{ ...approved, status: "pending" }], collector().stream, {
      reviewCompleted: true
    })).rejects.toThrow("unresolved");
    await expect(redactDocumentToPdf(image, layout, [{ ...approved, polygons: [] }], collector().stream, {
      reviewCompleted: true
    })).rejects.toThrow("coordinates");
    await expect(redactDocumentToPdf(image, layout, [{ ...approved, mappingStatus: "unmapped" }], collector().stream, {
      reviewCompleted: true
    })).rejects.toThrow("coordinates");
    await expect(redactDocumentToPdf(image, layout, [approved], collector().stream, {
      reviewCompleted: false
    })).rejects.toThrow("review");
  });

  it("redacts the requested page of a multipage TIFF", async () => {
    const image = await sharp({
      create: { width: 100, height: 400, pageHeight: 200, channels: 4, background: "#ffffff" }
    }).tiff().toBuffer();
    const layout: DocumentLayout = {
      documentId: "doc-1", content: "", pages: [1, 2].map((pageNumber) => ({
        pageNumber, width: 100, height: 200, unit: "pixel" as const, angle: 0,
        spans: [], words: [], reliable: true
      }))
    };
    const detection = { ...approved, pageNumber: 2 };
    await expect(inspectSourceDocument(image, {
      maxPages: 2, maxInputBytes: image.length, maxPagePixels: 100_000, dpi: 144
    })).resolves.toEqual({ pageCount: 2 });
    const output = collector();
    const summary = await redactDocumentToPdf(image, layout, [detection], output.stream, {
      dpi: 144, reviewCompleted: true
    });
    expect(summary).toMatchObject({ pageCount: 2, redactionRegions: 1 });
    await expect(validateRedactedPdf(output.bytes(), summary, [detection], { dpi: 144 }))
      .resolves.toEqual({ pageCount: 2, redactionRegions: 1 });
    expect(await sharp(await renderPagePreview(image, 2, layout.pages[1])).metadata())
      .toMatchObject({ width: 100, height: 200 });
  }, 20_000);

  it("preserves the displayed geometry of a rotated PDF page", async () => {
    const source = collector();
    const pdf = new PDFDocument({ size: [300, 400] });
    Object.assign(pdf.page.dictionary.data, { Rotate: 90 });
    pdf.pipe(source.stream);
    pdf.text("SYNTHETIC CONTENT", 50, 50);
    pdf.end();
    await new Promise<void>((resolve, reject) => {
      source.stream.on("finish", resolve);
      source.stream.on("error", reject);
    });
    const layout: DocumentLayout = {
      ...pdfLayout, pages: [{ ...pdfLayout.pages[0], width: 400 / 72, height: 300 / 72, angle: 90 }]
    };
    const output = collector();
    const summary = await redactDocumentToPdf(source.bytes(), layout, [approved], output.stream, {
      dpi: 144, reviewCompleted: true
    });
    expect(summary.pageSizes[0]).toEqual({ width: 400, height: 300 });
    await expect(validateRedactedPdf(output.bytes(), summary, [approved], { dpi: 144 }))
      .resolves.toEqual({ pageCount: 1, redactionRegions: 1 });
  }, 20_000);

  it("fails closed when source geometry does not match OCR coordinates", async () => {
    const image = await sharp({
      create: { width: 100, height: 200, channels: 4, background: "#ffffff" }
    }).png().toBuffer();
    const mismatch = { ...pdfLayout, pages: [{ ...pdfLayout.pages[0], unit: "pixel" as const, width: 200, height: 100 }] };
    await expect(redactDocumentToPdf(image, mismatch, [approved], collector().stream, {
      reviewCompleted: true
    })).rejects.toThrow("geometry");
  });

  it("checks page and pixel limits before a billable OCR request", async () => {
    const input = await sourcePdf();
    await expect(inspectSourceDocument(input, {
      maxPages: 1, maxInputBytes: input.length, maxPagePixels: 1_000_000, dpi: 144
    })).resolves.toEqual({ pageCount: 1 });
    await expect(inspectSourceDocument(input, {
      maxPages: 1, maxInputBytes: input.length, maxPagePixels: 100, dpi: 144
    })).rejects.toThrow("pixel limit");
    await expect(inspectSourceDocument(new Uint8Array([0, 1, 2]), {
      maxPages: 1, maxInputBytes: 100, maxPagePixels: 1_000_000, dpi: 144
    })).rejects.toThrow();
  });

  it("renders a single page for review and rejects mismatched geometry", async () => {
    const input = await sourcePdf();
    const preview = await renderPagePreview(input, 1, pdfLayout.pages[0]);
    expect(await sharp(preview).metadata()).toMatchObject({ format: "png", width: 600, height: 800 });
    await expect(renderPagePreview(input, 1, { ...pdfLayout.pages[0], width: 1 }))
      .rejects.toThrow("geometry");
    await expect(renderPagePreview(input, 2)).rejects.toThrow("does not exist");
  });

  it("fails validation when a claimed redaction area contains visible pixels", async () => {
    const output = collector();
    const summary = await redactDocumentToPdf(await sourcePdf(), pdfLayout, [approved], output.stream, {
      dpi: 144, reviewCompleted: true
    });
    const wider = { ...approved, polygons: [[0.01, 0.01, 0.9, 0.01, 0.9, 0.3, 0.01, 0.3]] };
    await expect(validateRedactedPdf(output.bytes(), summary, [wider], { dpi: 144 }))
      .rejects.toThrow("not fully opaque");
  });
});
