import { polygonBounds } from "./geometry";
import type { RedactionSummary } from "./pdf-redaction";
import type { PiiDetection } from "./types";

type Surface = { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D };
type CanvasFactory = { create(width: number, height: number): Surface; destroy(surface: Surface): void };

function isCanvasFactory(value: object): value is CanvasFactory {
  return "create" in value && typeof value.create === "function" &&
    "destroy" in value && typeof value.destroy === "function";
}

export async function validateRedactedPdf(
  bytes: Uint8Array,
  summary: RedactionSummary,
  detections: readonly PiiDetection[],
  options: { dpi: number; maxPagePixels?: number; signal?: AbortSignal }
): Promise<{ pageCount: number; redactionRegions: number }> {
  const maxPagePixels = options.maxPagePixels ?? 40_000_000;
  if (!bytes.length || !Number.isInteger(options.dpi) || options.dpi < 72 || options.dpi > 600 ||
      !Number.isSafeInteger(maxPagePixels) || maxPagePixels < 1 ||
      summary.pageCount !== summary.pageSizes.length || summary.outputBytes !== bytes.length) {
    throw new Error("Invalid redacted PDF validation input.");
  }
  const approved = detections.filter((detection) => detection.status === "approved");
  if (detections.some((detection) => detection.status === "pending") ||
      approved.some((detection) => detection.mappingStatus !== "mapped" || !detection.polygons.length ||
        !Number.isSafeInteger(detection.pageNumber) || detection.pageNumber < 1 ||
        detection.pageNumber > summary.pageCount)) {
    throw new Error("Cannot validate unresolved redaction decisions.");
  }
  const regions = approved.reduce((count, detection) => count + detection.polygons.length, 0);
  if (regions !== summary.redactionRegions) throw new Error("Redaction region count does not match the output.");

  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: Uint8Array.from(bytes), enableXfa: false,
    disableFontFace: true, useSystemFonts: true, stopAtErrors: true, verbosity: 0
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages !== summary.pageCount || await pdf.getAttachments() ||
        await pdf.getFieldObjects() || await pdf.getJSActions()) {
      throw new Error("Redacted PDF contains unexpected pages or embedded content.");
    }
    const metadata = await pdf.getMetadata();
    const info = metadata.info as Record<string, unknown>;
    if (info.Title || info.Author || info.Subject || info.Keywords) {
      throw new Error("Redacted PDF contains unexpected document metadata.");
    }
    const factory = pdf.canvasFactory;
    if (!isCanvasFactory(factory)) throw new Error("PDF validation rendering is unavailable.");
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      options.signal?.throwIfAborted();
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: options.dpi / 72 });
      const expected = summary.pageSizes[pageNumber - 1];
      if (Math.abs(viewport.width * 72 / options.dpi - expected.width) > 0.1 ||
          Math.abs(viewport.height * 72 / options.dpi - expected.height) > 0.1 ||
          (await page.getTextContent()).items.length !== 0 ||
          (await page.getAnnotations()).length !== 0) {
        throw new Error("Redacted PDF failed page structure validation.");
      }
      const polygons = approved.filter((item) => item.pageNumber === pageNumber)
        .flatMap((item) => item.polygons);
      if (polygons.length) {
        const width = Math.ceil(viewport.width);
        const height = Math.ceil(viewport.height);
        if (width * height > maxPagePixels) throw new Error("Redacted PDF page exceeds the validation pixel limit.");
        const surface = factory.create(width, height);
        try {
          await page.render({ canvas: surface.canvas, viewport, background: "rgb(255,255,255)" }).promise;
          for (const polygon of polygons) {
            const bounds = polygonBounds(polygon);
            const left = Math.min(width - 1, Math.max(0, Math.ceil(bounds.left * width)));
            const top = Math.min(height - 1, Math.max(0, Math.ceil(bounds.top * height)));
            const right = Math.max(left + 1, Math.min(width, Math.floor(bounds.right * width)));
            const bottom = Math.max(top + 1, Math.min(height, Math.floor(bounds.bottom * height)));
            const pixels = surface.context.getImageData(left, top, right - left, bottom - top).data;
            for (let index = 0; index < pixels.length; index += 4) {
              if (pixels[index] !== 0 || pixels[index + 1] !== 0 ||
                  pixels[index + 2] !== 0 || pixels[index + 3] !== 255) {
                throw new Error("A redaction region is not fully opaque.");
              }
            }
          }
        } finally {
          factory.destroy(surface);
        }
      }
      page.cleanup();
    }
    return { pageCount: pdf.numPages, redactionRegions: regions };
  } finally {
    await task.destroy();
  }
}
