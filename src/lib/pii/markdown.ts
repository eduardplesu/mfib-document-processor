import { createHmac, randomBytes } from "node:crypto";
import type { DocumentLayout } from "./layout";
import { polygonBounds, type NormalizedBounds } from "./geometry";
import type { PiiDetection } from "./types";

const categoryMarkers: Record<string, string> = {
  Person: "PERSON",
  CNP: "CNP",
  Address: "ADDRESS",
  PhoneNumber: "PHONE",
  Email: "EMAIL",
  IBAN: "IBAN",
  DateOfBirth: "DATE_OF_BIRTH",
  DocumentExpiry: "DOCUMENT_EXPIRY",
  IdentityCard: "IDENTITY_CARD",
  Passport: "PASSPORT",
  VehicleRegistration: "VEHICLE",
  Custom: "SENSITIVE"
};

function markerForCategory(category: string): string {
  const configured = categoryMarkers[category];
  if (configured) return configured;
  const normalized = category.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase();
  return normalized || "SENSITIVE";
}

export interface BatchPseudonymState {
  version: 1;
  ownerId: string;
  tenantId: string;
  jobId: string;
  salt: string;
  mappings: Array<[string, string]>;
  counters: Array<[string, number]>;
}

export class BatchPseudonyms {
  private readonly mappings = new Map<string, string>();
  private readonly counters = new Map<string, number>();
  private readonly salt: string;

  constructor(
    private readonly scope: { ownerId: string; tenantId: string; jobId: string },
    state?: BatchPseudonymState
  ) {
    if (!scope.ownerId || !scope.tenantId || !scope.jobId) {
      throw new Error("Pseudonymization requires an authorized batch scope.");
    }
    if (state) {
      if (state.version !== 1 || state.ownerId !== scope.ownerId || state.tenantId !== scope.tenantId ||
          state.jobId !== scope.jobId || !/^[a-f0-9]{64}$/.test(state.salt) ||
          !Array.isArray(state.mappings) || !Array.isArray(state.counters)) {
        throw new Error("Stored pseudonym mapping has an invalid batch scope.");
      }
      const maximums = new Map<string, number>();
      const labels = new Set<string>();
      for (const [key, value] of state.mappings) {
        const label = /^\[([A-Z_]+)_(\d{3,})\]$/.exec(value);
        const index = Number(label?.[2]);
        if (!/^[a-f0-9]{64}$/.test(key) || !label || !/^[A-Z][A-Z0-9_]{0,63}$/.test(label[1]) ||
            !Number.isSafeInteger(index) || index < 1 || this.mappings.has(key) || labels.has(value)) {
          throw new Error("Stored pseudonym mapping is invalid.");
        }
        this.mappings.set(key, value);
        labels.add(value);
        maximums.set(label[1], Math.max(maximums.get(label[1]) ?? 0, index));
      }
      for (const [marker, count] of state.counters) {
        if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(marker) || !Number.isSafeInteger(count) || count < 0 ||
            this.counters.has(marker)) {
          throw new Error("Stored pseudonym counters are invalid.");
        }
        this.counters.set(marker, count);
      }
      if ([...maximums].some(([marker, maximum]) => (this.counters.get(marker) ?? 0) < maximum)) {
        throw new Error("Stored pseudonym counters are inconsistent.");
      }
      this.salt = state.salt;
    } else {
      this.salt = randomBytes(32).toString("hex");
    }
  }

  replacement(category: string, value: string): string {
    const marker = markerForCategory(category);
    const normalized = value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("ro-RO");
    if (!normalized) throw new Error("Cannot pseudonymize an empty value.");
    const key = createHmac("sha256", Buffer.from(this.salt, "hex"))
      .update(`${category}\0${normalized}`).digest("hex");
    let result = this.mappings.get(key);
    if (!result) {
      const index = (this.counters.get(marker) ?? 0) + 1;
      this.counters.set(marker, index);
      result = `[${marker}_${String(index).padStart(3, "0")}]`;
      this.mappings.set(key, result);
    }
    return result;
  }

  clear(): void {
    this.mappings.clear();
    this.counters.clear();
  }

  snapshot(): BatchPseudonymState {
    return {
      version: 1, ...this.scope, salt: this.salt,
      mappings: [...this.mappings], counters: [...this.counters]
    };
  }
}

type Range = { start: number; end: number; category: string };

function intersects(first: NormalizedBounds, second: NormalizedBounds): boolean {
  return first.left < second.right && second.left < first.right &&
    first.top < second.bottom && second.top < first.bottom;
}

export function sanitizeMarkdown(
  layout: DocumentLayout,
  detections: readonly PiiDetection[],
  options: { reviewCompleted: boolean; strategy: "redact" | "pseudonymize"; pseudonyms?: BatchPseudonyms }
): string {
  if (!options.reviewCompleted) throw new Error("Human review must be completed before Markdown export.");
  if (options.strategy !== "redact" && options.strategy !== "pseudonymize") {
    throw new Error("Invalid Markdown replacement strategy.");
  }
  if (options.strategy === "pseudonymize" && !options.pseudonyms) {
    throw new Error("Batch pseudonym mapping is required.");
  }
  const ranges: Range[] = [];
  for (const detection of detections) {
    if (detection.documentId !== layout.documentId ||
        !["approved", "rejected"].includes(detection.status)) {
      throw new Error("Document has unresolved redaction decisions.");
    }
    if (detection.status === "rejected") continue;
    if (detection.mappingStatus !== "mapped" || !detection.polygons.length) {
      throw new Error("Approved detection has no reliable page coordinates.");
    }
    const page = layout.pages.find((item) => item.pageNumber === detection.pageNumber);
    if (!page || !page.reliable) throw new Error("Redaction cannot be mapped reliably to Markdown.");
    const bounds = detection.polygons.map(polygonBounds);
    const words = page.words.filter((word) =>
      word.polygon && bounds.some((region) => intersects(region, polygonBounds(word.polygon!)))
    );
    if (!words.length) throw new Error("Redaction cannot be mapped reliably to Markdown.");
    for (const word of words) {
      ranges.push({ start: word.offset, end: word.offset + word.length, category: detection.category });
    }
    if (!["manual", "validation"].includes(detection.detectionSource)) {
      if (typeof detection.offset !== "number" || !Number.isSafeInteger(detection.offset) || detection.offset < 0 ||
          typeof detection.length !== "number" || !Number.isSafeInteger(detection.length) || detection.length <= 0 ||
          detection.offset + detection.length > layout.content.length) {
        throw new Error("Approved detection has an invalid text span.");
      }
      ranges.push({ start: detection.offset, end: detection.offset + detection.length, category: detection.category });
    }
  }

  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Range[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start < previous.end) {
      previous.end = Math.max(previous.end, range.end);
      if (previous.category !== range.category) previous.category = "Custom";
    } else {
      merged.push({ ...range });
    }
  }
  let result = "";
  let offset = 0;
  const originalValues: string[] = [];
  for (const range of merged) {
    const value = layout.content.slice(range.start, range.end);
    originalValues.push(value);
    result += layout.content.slice(offset, range.start);
    result += options.strategy === "redact"
      ? `[${markerForCategory(range.category)}_REDACTED]`
      : options.pseudonyms!.replacement(range.category, value);
    offset = range.end;
  }
  result += layout.content.slice(offset);
  if (originalValues.some((value) => value && result.includes(value))) {
    throw new Error("Approved sensitive content remains in the Markdown output.");
  }
  return result;
}
