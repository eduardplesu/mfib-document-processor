export interface NormalizedBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function polygonBounds(polygon: readonly number[]): NormalizedBounds {
  if (polygon.length !== 8 || polygon.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
    throw new Error("Invalid redaction polygon.");
  }

  const xs = polygon.filter((_, index) => index % 2 === 0);
  const ys = polygon.filter((_, index) => index % 2 === 1);
  const result = {
    left: Math.min(...xs), top: Math.min(...ys),
    right: Math.max(...xs), bottom: Math.max(...ys)
  };
  if (result.right <= result.left || result.bottom <= result.top) {
    throw new Error("Redaction polygon has no area.");
  }
  return result;
}

export function assertPageGeometry(
  page: { width: number; height: number; unit: "inch" | "pixel" },
  width: number,
  height: number,
  unit: "inch" | "pixel"
): void {
  if (page.unit !== unit ||
      Math.abs(page.width / page.height - width / height) / (width / height) > 0.02 ||
      Math.abs(page.width - width) / width > 0.02 ||
      Math.abs(page.height - height) / height > 0.02) {
    throw new Error("Page geometry does not match the extracted layout; manual investigation is required.");
  }
}
