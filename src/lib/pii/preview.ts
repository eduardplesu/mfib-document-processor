import sharp from "sharp";
import { assertPageGeometry } from "./geometry";
import type { LayoutPage } from "./layout";

type Surface = { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D };
type CanvasFactory = { create(width: number, height: number): Surface; destroy(surface: Surface): void };

function isCanvasFactory(value: object): value is CanvasFactory {
  return "create" in value && typeof value.create === "function" &&
    "destroy" in value && typeof value.destroy === "function";
}

export async function renderPagePreview(
  input: Uint8Array,
  pageNumber: number,
  expectedPage?: LayoutPage
): Promise<Buffer> {
  if (!input.length || input.length > 100 * 1024 * 1024 ||
      !Number.isSafeInteger(pageNumber) || pageNumber < 1 ||
      (expectedPage && expectedPage.pageNumber !== pageNumber)) {
    throw new Error("Invalid page preview request.");
  }
  const bytes = Buffer.from(input);
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: Uint8Array.from(bytes), enableXfa: false,
      disableFontFace: true, useSystemFonts: true, stopAtErrors: true, verbosity: 0
    });
    try {
      const pdf = await task.promise;
      if (pageNumber > pdf.numPages) throw new Error("Page does not exist.");
      const page = await pdf.getPage(pageNumber);
      const base = page.getViewport({ scale: 1 });
      if (!Number.isFinite(base.width) || !Number.isFinite(base.height) || base.width <= 0 || base.height <= 0) {
        throw new Error("Page preview has invalid geometry.");
      }
      if (expectedPage) assertPageGeometry(expectedPage, base.width / 72, base.height / 72, "inch");
      const scale = Math.min(2, 1600 / base.width, Math.sqrt(8_000_000 / (base.width * base.height)));
      const viewport = page.getViewport({ scale });
      const width = Math.ceil(viewport.width);
      const height = Math.ceil(viewport.height);
      if (width < 1 || height < 1 || width * height > 8_100_000) throw new Error("Page preview is too large.");
      const factory = pdf.canvasFactory;
      if (!isCanvasFactory(factory)) throw new Error("PDF preview rendering is unavailable.");
      const surface = factory.create(width, height);
      try {
        await page.render({ canvas: surface.canvas, viewport, background: "rgb(255,255,255)" }).promise;
        const rgba = Buffer.from(surface.context.getImageData(0, 0, width, height).data);
        return await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
      } finally {
        factory.destroy(surface);
        page.cleanup();
      }
    } finally {
      await task.destroy();
    }
  }
  const metadata = await sharp(bytes, { limitInputPixels: 40_000_000, failOn: "error" }).metadata();
  if (!metadata.format || !["jpeg", "png", "tiff"].includes(metadata.format) ||
      pageNumber > (metadata.pages ?? 1)) throw new Error("Page does not exist in a supported image.");
  const image = sharp(bytes, { page: pageNumber - 1, pages: 1, limitInputPixels: 40_000_000, failOn: "error" }).rotate();
  const { data, info } = await image.toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error("Unsupported image pixel format.");
  if (expectedPage) assertPageGeometry(expectedPage, info.width, info.height, "pixel");
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
    .resize({ width: 1600, height: 3000, fit: "inside", withoutEnlargement: true }).png().toBuffer();
}
