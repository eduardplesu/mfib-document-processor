import { randomUUID } from "node:crypto";
import type { PiiDetection, PiiSpan } from "./types";

export interface LayoutWord {
  content: string;
  offset: number;
  length: number;
  polygon: number[] | null;
  confidence?: number;
}

export interface LayoutPage {
  pageNumber: number;
  width: number;
  height: number;
  angle: number;
  unit: "inch" | "pixel";
  spans: Array<{ offset: number; length: number }>;
  words: LayoutWord[];
  reliable: boolean;
}

export interface DocumentLayout {
  documentId: string;
  content: string;
  pages: LayoutPage[];
  hasWarnings?: boolean;
}

function polygonRectangle(polygon: number[]): number[] {
  const xs = polygon.filter((_, index) => index % 2 === 0);
  const ys = polygon.filter((_, index) => index % 2 === 1);
  const left = Math.max(0, Math.min(...xs) - 0.002);
  const top = Math.max(0, Math.min(...ys) - 0.003);
  const right = Math.min(1, Math.max(...xs) + 0.002);
  const bottom = Math.min(1, Math.max(...ys) + 0.003);
  return [left, top, right, top, right, bottom, left, bottom];
}

function mergeLinePolygons(polygons: number[][]): number[][] {
  const lines: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  for (const polygon of polygons.map(polygonRectangle).sort((a, b) => a[1] - b[1] || a[0] - b[0])) {
    const candidate = { left: polygon[0], top: polygon[1], right: polygon[2], bottom: polygon[5] };
    const line = lines.find((item) => {
      const overlap = Math.min(item.bottom, candidate.bottom) - Math.max(item.top, candidate.top);
      const height = Math.max(item.bottom - item.top, candidate.bottom - candidate.top);
      return height > 0 && overlap >= height * 0.35;
    });
    if (line) {
      line.left = Math.min(line.left, candidate.left);
      line.top = Math.min(line.top, candidate.top);
      line.right = Math.max(line.right, candidate.right);
      line.bottom = Math.max(line.bottom, candidate.bottom);
    } else {
      lines.push(candidate);
    }
  }
  return lines.map(({ left, top, right, bottom }) =>
    [left, top, right, top, right, bottom, left, bottom]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSpan(value: unknown, base: number, contentLength: number): { offset: number; length: number } | null {
  if (!isRecord(value)) return null;
  const offset = value.offset ?? 0;
  const length = value.length;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 ||
      offset + length > contentLength) return null;
  return { offset: base + offset, length };
}

function readPolygon(source: unknown, pageNumber: number, width: number, height: number): number[] | null {
  if (typeof source !== "string") return null;
  const match = /^D\(([^()]*)\)$/.exec(source);
  if (!match) return null;
  const pieces = match[1].split(",").map((part) => part.trim());
  if (pieces.length !== 9 || pieces.some((part) => part === "")) return null;
  const values = pieces.map(Number);
  if (values.some((value) => !Number.isFinite(value)) || values[0] !== pageNumber) return null;
  const polygon = values.slice(1);
  if (polygon.some((value, index) => value < 0 || value > (index % 2 === 0 ? width : height))) return null;
  const xs = polygon.filter((_, index) => index % 2 === 0);
  const ys = polygon.filter((_, index) => index % 2 === 1);
  if (Math.max(...xs) <= Math.min(...xs) || Math.max(...ys) <= Math.min(...ys)) return null;
  return polygon.map((value, index) => value / (index % 2 === 0 ? width : height));
}

export function normalizeContentUnderstandingLayout(payload: unknown, documentId: string): DocumentLayout {
  if (!isRecord(payload) || !isRecord(payload.result) || payload.result.stringEncoding !== "utf16" ||
      !Array.isArray(payload.result.contents) || !documentId) {
    throw new Error("Content Understanding returned an invalid layout.");
  }
  if (payload.result.warnings !== undefined && !Array.isArray(payload.result.warnings)) {
    throw new Error("Content Understanding returned invalid quality warnings.");
  }
  const hasWarnings = Array.isArray(payload.result.warnings) && payload.result.warnings.length > 0;
  let content = "";
  const pages: LayoutPage[] = [];
  const pageNumbers = new Set<number>();
  for (const item of payload.result.contents) {
    if (!isRecord(item) || typeof item.markdown !== "string" ||
        !Array.isArray(item.pages) || (item.unit !== "inch" && item.unit !== "pixel")) {
      throw new Error("Content Understanding layout lacks text, pages, or coordinate units.");
    }
    if (content) content += "\n\n";
    const base = content.length;
    content += item.markdown;
    for (const page of item.pages) {
      if (!isRecord(page) || typeof page.pageNumber !== "number" || !Number.isSafeInteger(page.pageNumber) ||
          page.pageNumber < 1 || pageNumbers.has(page.pageNumber) ||
          typeof page.width !== "number" || !Number.isFinite(page.width) || page.width <= 0 ||
          typeof page.height !== "number" || !Number.isFinite(page.height) || page.height <= 0) {
        throw new Error("Content Understanding returned invalid page geometry.");
      }
      pageNumbers.add(page.pageNumber);
      let reliable = true;
      const spans: LayoutPage["spans"] = [];
      if (Array.isArray(page.spans)) {
        for (const value of page.spans) {
          const span = readSpan(value, base, item.markdown.length);
          if (span) spans.push(span);
          else reliable = false;
        }
      } else {
        reliable = false;
      }
      const words: LayoutWord[] = [];
      if (Array.isArray(page.words)) {
        for (const value of page.words) {
          if (!isRecord(value) || typeof value.content !== "string") {
            reliable = false;
            continue;
          }
          const span = readSpan(value.span, base, item.markdown.length);
          if (!span || span.length === 0) {
            reliable = false;
            continue;
          }
          const polygon = readPolygon(value.source, page.pageNumber, page.width, page.height);
          if (!polygon || content.slice(span.offset, span.offset + span.length) !== value.content) reliable = false;
          const confidence = typeof value.confidence === "number" && Number.isFinite(value.confidence) &&
            value.confidence >= 0 && value.confidence <= 1 ? value.confidence : undefined;
          words.push({ content: value.content, ...span, polygon, confidence });
        }
      } else {
        reliable = false;
      }
      const angle = typeof page.angle === "number" && Number.isFinite(page.angle) ? page.angle : 0;
      pages.push({
        pageNumber: page.pageNumber, width: page.width, height: page.height,
        angle, unit: item.unit, spans, words, reliable
      });
    }
  }
  if (!pages.length) throw new Error("Content Understanding returned no document pages.");
  pages.sort((a, b) => a.pageNumber - b.pageNumber);
  return { documentId, content, pages, hasWarnings };
}

export function mapPiiToLayout(layout: DocumentLayout, spans: readonly PiiSpan[]): PiiDetection[] {
  const detections: PiiDetection[] = [];
  for (const span of spans) {
    const end = span.offset + span.length;
    if (!Number.isSafeInteger(span.offset) || span.offset < 0 ||
        !Number.isSafeInteger(span.length) || span.length <= 0 || end > layout.content.length) {
      throw new Error("PII detection is outside the extracted text.");
    }
    const byPage = layout.pages.map((page) => ({
      page,
      words: page.words.filter((word) => word.offset < end && word.offset + word.length > span.offset)
    })).filter(({ words }) => words.length > 0);
    const coverage = new Uint8Array(span.length);
    for (const { words } of byPage) {
      for (const word of words) {
        if (!word.polygon) continue;
        const from = Math.max(word.offset, span.offset) - span.offset;
        const to = Math.min(word.offset + word.length, end) - span.offset;
        coverage.fill(1, from, to);
      }
    }
    let uncovered = false;
    let index = 0;
    for (const character of layout.content.slice(span.offset, end)) {
      if (/[\p{L}\p{N}]/u.test(character) &&
          coverage.subarray(index, index + character.length).some((covered) => !covered)) uncovered = true;
      index += character.length;
    }
    if (byPage.length === 0) {
      const inferred = layout.pages.find((page) =>
        page.spans.some((pageSpan) => pageSpan.offset < end && pageSpan.offset + pageSpan.length > span.offset)
      );
      detections.push({
        id: randomUUID(), documentId: layout.documentId, pageNumber: inferred?.pageNumber ?? 0,
        ...span, polygons: [], mappingStatus: "unmapped", reviewRequired: true, status: "pending"
      });
      continue;
    }
    for (const { page, words } of byPage) {
      const wordPolygons = words.flatMap((word) => word.polygon ? [word.polygon] : []);
      const polygons = mergeLinePolygons(wordPolygons);
      const hasLowConfidenceWords = words.some((word) =>
        word.confidence !== undefined && word.confidence < 0.75);
      detections.push({
        id: randomUUID(), documentId: layout.documentId, pageNumber: page.pageNumber,
        ...span, polygons,
        mappingStatus: uncovered || !page.reliable || wordPolygons.length !== words.length ? "unmapped" : "mapped",
        reviewRequired: span.reviewRequired || hasLowConfidenceWords || uncovered || !page.reliable ||
          wordPolygons.length !== words.length || !!layout.hasWarnings,
        status: "pending"
      });
    }
  }
  return detections;
}
