import { Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import { assertPageGeometry, polygonBounds } from "./geometry";
import type { DocumentLayout } from "./layout";
import type { PiiDetection } from "./types";

type Surface = { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D };
type CanvasFactory = {
  create(width: number, height: number): Surface;
  destroy(surface: Surface): void;
};
type Rectangle = { left: number; top: number; right: number; bottom: number };

export interface RedactionOptions {
  dpi?: number;
  maxPages?: number;
  maxPagePixels?: number;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  reviewCompleted: boolean;
  signal?: AbortSignal;
}

export interface RedactionSummary {
  pageCount: number;
  pageSizes: Array<{ width: number; height: number }>;
  redactionRegions: number;
  outputBytes: number;
}

function isCanvasFactory(value: object): value is CanvasFactory {
  return "create" in value && typeof value.create === "function" &&
    "destroy" in value && typeof value.destroy === "function";
}

function rectangles(polygons: number[][], width: number, height: number, margin: number): Rectangle[] {
  return polygons.map((polygon) => {
    const bounds = polygonBounds(polygon);
    return {
      left: Math.max(0, Math.floor(bounds.left * width) - margin),
      top: Math.max(0, Math.floor(bounds.top * height) - margin),
      right: Math.min(width, Math.ceil(bounds.right * width) + margin),
      bottom: Math.min(height, Math.ceil(bounds.bottom * height) + margin)
    };
  });
}

function erasePixels(rgba: Buffer, width: number, regions: readonly Rectangle[]): void {
  for (const region of regions) {
    for (let y = region.top; y < region.bottom; y++) {
      for (let x = region.left; x < region.right; x++) {
        const index = (y * width + x) * 4;
        rgba[index] = 0;
        rgba[index + 1] = 0;
        rgba[index + 2] = 0;
        rgba[index + 3] = 255;
      }
    }
  }
}

function validateOptions(options: RedactionOptions) {
  const dpi = options.dpi ?? 300;
  const maxPages = options.maxPages ?? 500;
  const maxPagePixels = options.maxPagePixels ?? 40_000_000;
  const maxInputBytes = options.maxInputBytes ?? 100 * 1024 * 1024;
  const maxOutputBytes = options.maxOutputBytes ?? 512 * 1024 * 1024;
  if (!Number.isInteger(dpi) || dpi < 72 || dpi > 600 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 2000 ||
      !Number.isSafeInteger(maxPagePixels) || maxPagePixels < 1 || maxPagePixels > 100_000_000 ||
      !Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || maxInputBytes > 500 * 1024 * 1024 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 1024 * 1024 * 1024) {
    throw new Error("Invalid PDF redaction limits.");
  }
  if (!options.reviewCompleted) throw new Error("Human review must be completed before redaction.");
  return { dpi, maxPages, maxPagePixels, maxInputBytes, maxOutputBytes };
}

export async function redactDocumentToPdf(
  input: Uint8Array,
  layout: DocumentLayout,
  detections: readonly PiiDetection[],
  output: Writable,
  options: RedactionOptions
): Promise<RedactionSummary> {
  const limits = validateOptions(options);
  if (!input.length || input.length > limits.maxInputBytes) throw new Error("Document input size exceeds the allowed limit.");
  if (!layout.pages.length || layout.pages.length > limits.maxPages ||
      layout.pages.some((page, index) => page.pageNumber !== index + 1)) {
    throw new Error("Document page count or page numbering is invalid.");
  }
  const polygonsByPage = new Map<number, number[][]>();
  for (const detection of detections) {
    if (detection.documentId !== layout.documentId ||
        !["approved", "rejected"].includes(detection.status)) {
      throw new Error("Document has unresolved redaction decisions.");
    }
    if (detection.status === "rejected") continue;
    if (!Number.isSafeInteger(detection.pageNumber) || detection.pageNumber < 1 ||
        detection.pageNumber > layout.pages.length || detection.mappingStatus !== "mapped" || !detection.polygons.length) {
      throw new Error("Approved detection has no reliable page coordinates.");
    }
    const current = polygonsByPage.get(detection.pageNumber) ?? [];
    current.push(...detection.polygons);
    polygonsByPage.set(detection.pageNumber, current);
  }

  const pdf = new PDFDocument({
    autoFirstPage: false, compress: true,
    info: { Producer: "MFIB Document Processor", Creator: "MFIB Document Processor" }
  });
  let outputBytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      outputBytes += chunk.length;
      if (outputBytes > limits.maxOutputBytes) callback(new Error("Redacted output exceeds the allowed size."));
      else callback(null, chunk);
    }
  });
  const completion = pipeline(pdf, counter, output, { signal: options.signal });
  void completion.catch(() => undefined);
  let redactionRegions = 0;
  const pageSizes: RedactionSummary["pageSizes"] = [];

  async function addPage(rgba: Buffer, width: number, height: number, pageWidth: number, pageHeight: number, pageNumber: number) {
    options.signal?.throwIfAborted();
    if (pdf.destroyed) throw new Error("Redacted PDF output stream failed.");
    if (width < 1 || height < 1 || width * height > limits.maxPagePixels || rgba.length !== width * height * 4) {
      throw new Error("Document page exceeds the allowed pixel limit.");
    }
    const regions = rectangles(polygonsByPage.get(pageNumber) ?? [], width, height, Math.max(2, Math.ceil(limits.dpi / 48)));
    erasePixels(rgba, width, regions);
    const png = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
    pdf.addPage({ size: [pageWidth, pageHeight], margin: 0 });
    pdf.image(png, 0, 0, { width: pageWidth, height: pageHeight });
    pageSizes.push({ width: pageWidth, height: pageHeight });
    redactionRegions += regions.length;
  }

  try {
    const bytes = Buffer.from(input);
    if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const loadingTask = pdfjs.getDocument({
        data: Uint8Array.from(bytes), enableXfa: false,
        disableFontFace: true, useSystemFonts: true, stopAtErrors: true, verbosity: 0
      });
      try {
        const source = await loadingTask.promise;
        if (source.numPages !== layout.pages.length || source.numPages > limits.maxPages) {
          throw new Error("PDF page count does not match the extracted layout.");
        }
        const factory = source.canvasFactory;
        if (!isCanvasFactory(factory)) throw new Error("PDF rendering is unavailable.");
        for (let pageNumber = 1; pageNumber <= source.numPages; pageNumber++) {
          options.signal?.throwIfAborted();
          const page = await source.getPage(pageNumber);
          const viewport = page.getViewport({ scale: limits.dpi / 72 });
          const pageWidth = viewport.width * 72 / limits.dpi;
          const pageHeight = viewport.height * 72 / limits.dpi;
          const width = Math.ceil(viewport.width);
          const height = Math.ceil(viewport.height);
          if (width * height > limits.maxPagePixels) throw new Error("PDF page exceeds the allowed pixel limit.");
          assertPageGeometry(layout.pages[pageNumber - 1], pageWidth / 72, pageHeight / 72, "inch");
          const surface = factory.create(width, height);
          try {
            await page.render({ canvas: surface.canvas, viewport, background: "rgb(255,255,255)" }).promise;
            const rgba = Buffer.from(surface.context.getImageData(0, 0, width, height).data);
            await addPage(rgba, width, height, pageWidth, pageHeight, pageNumber);
          } finally {
            factory.destroy(surface);
            page.cleanup();
          }
        }
      } finally {
        await loadingTask.destroy();
      }
    } else {
      const metadata = await sharp(bytes, { limitInputPixels: limits.maxPagePixels, failOn: "error" }).metadata();
      if (!metadata.format || !["jpeg", "png", "tiff"].includes(metadata.format)) {
        throw new Error("Unsupported image format.");
      }
      const pageCount = metadata.pages ?? 1;
      if (pageCount !== layout.pages.length || pageCount > limits.maxPages ||
          (pageCount > 1 && metadata.format !== "tiff")) {
        throw new Error("Image page count does not match the extracted layout.");
      }
      const density = metadata.density && metadata.density >= 1 && metadata.density <= 1200 ? metadata.density : limits.dpi;
      for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
        options.signal?.throwIfAborted();
        const { data, info } = await sharp(bytes, {
          page: pageNumber - 1, pages: 1, limitInputPixels: limits.maxPagePixels, failOn: "error"
        }).rotate().toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        if (info.channels !== 4) throw new Error("Unsupported image pixel format.");
        assertPageGeometry(layout.pages[pageNumber - 1], info.width, info.height, "pixel");
        await addPage(data, info.width, info.height, info.width * 72 / density, info.height * 72 / density, pageNumber);
      }
    }
    pdf.end();
    await completion;
    return { pageCount: layout.pages.length, pageSizes, redactionRegions, outputBytes };
  } catch (error) {
    pdf.destroy();
    output.destroy();
    await completion.catch(() => undefined);
    throw error;
  }
}
