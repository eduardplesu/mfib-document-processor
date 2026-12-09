import sharp from "sharp";

export async function inspectSourceDocument(
  input: Uint8Array,
  limits: { maxPages: number; maxInputBytes: number; maxPagePixels: number; dpi: number }
): Promise<{ pageCount: number }> {
  if (!input.length || input.length > limits.maxInputBytes ||
      !Number.isSafeInteger(limits.maxPages) || limits.maxPages < 1 ||
      !Number.isSafeInteger(limits.maxPagePixels) || limits.maxPagePixels < 1 ||
      !Number.isInteger(limits.dpi) || limits.dpi < 72 || limits.dpi > 600) {
    throw new Error("Document input or processing limits are invalid.");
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
      if (pdf.numPages < 1 || pdf.numPages > limits.maxPages) throw new Error("Document page limit exceeded.");
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        const page = await pdf.getPage(pageNumber);
        const viewport = page.getViewport({ scale: limits.dpi / 72 });
        const width = Math.ceil(viewport.width);
        const height = Math.ceil(viewport.height);
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
            width < 1 || height < 1 || width * height > limits.maxPagePixels) {
          throw new Error("Document page exceeds the allowed pixel limit.");
        }
        page.cleanup();
      }
      return { pageCount: pdf.numPages };
    } finally {
      await task.destroy();
    }
  }

  const metadata = await sharp(bytes, { limitInputPixels: limits.maxPagePixels, failOn: "error" }).metadata();
  const pageCount = metadata.pages ?? 1;
  const pageHeight = metadata.pageHeight ?? metadata.height ?? 0;
  if (!metadata.format || !["jpeg", "png", "tiff"].includes(metadata.format) ||
      !metadata.width || pageHeight < 1 || metadata.width * pageHeight > limits.maxPagePixels ||
      pageCount < 1 || pageCount > limits.maxPages || (pageCount > 1 && metadata.format !== "tiff")) {
    throw new Error("Unsupported image or document page limit exceeded.");
  }
  return { pageCount };
}
