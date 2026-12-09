import { createHash } from "node:crypto";
import { deduplicateSpans, type PiiSpan } from "./types";

const maxChunkLength = 4000;
const overlapLength = 200;
const maxBatchSize = 5;
const piiApiVersion = "2026-05-01";

export interface TextChunk {
  offset: number;
  text: string;
}

export interface PiiCacheScope {
  ownerId: string;
  tenantId: string;
  documentId: string;
  sourceSha256: string;
  analyzerVersion: string;
}

export function splitPiiText(text: string, size = maxChunkLength, overlap = overlapLength): TextChunk[] {
  if (!Number.isSafeInteger(size) || size < 2 || size > maxChunkLength ||
      !Number.isSafeInteger(overlap) || overlap < 0 || overlap >= size - 1) {
    throw new Error("Invalid PII text chunk configuration.");
  }
  const chunks: TextChunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + size, text.length);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) end--;
    if (end <= start) throw new Error("Could not split PII text safely.");
    chunks.push({ offset: start, text: text.slice(start, end) });
    if (end === text.length) break;
    let next = end - overlap;
    if (next <= start) next = end;
    if (next > 0 && isHighSurrogate(text.charCodeAt(next - 1)) && isLowSurrogate(text.charCodeAt(next))) next--;
    if (next <= start) next = end;
    start = next;
  }
  return chunks;
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}

type AzureEntity = {
  category?: unknown; type?: unknown; offset?: unknown; length?: unknown;
  text?: unknown; confidenceScore?: unknown
};
type AzureDocument = { id?: unknown; entities?: unknown; detectedLanguage?: unknown };
type AzureResponse = { kind?: unknown; results?: { documents?: unknown; errors?: unknown } };

export interface DetectLanguageOptions {
  endpoint: string;
  text: string;
  getAccessToken: () => Promise<string>;
  confidenceThreshold?: number;
  language?: string;
  signal?: AbortSignal;
  cacheScope?: PiiCacheScope;
  onChunkComplete?: (key: string, chunk: TextChunk, spans: PiiSpan[]) => Promise<void>;
  onBatchStart?: (keys: readonly string[]) => Promise<void>;
  onBatchComplete?: () => Promise<void>;
  cachedChunks?: ReadonlyMap<string, readonly PiiSpan[]>;
  fetchImpl?: typeof fetch;
}

export async function detectLanguagePii(options: DetectLanguageOptions): Promise<PiiSpan[]> {
  const threshold = options.confidenceThreshold ?? 0.8;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error("PII confidence threshold must be between 0 and 1.");
  }
  const url = new URL("/language/:analyze-text", options.endpoint);
  if (url.protocol !== "https:") throw new Error("Azure Language requires an HTTPS endpoint.");
  url.searchParams.set("api-version", piiApiVersion);
  if (!options.text.trim()) return [];
  if ((options.cachedChunks || options.onChunkComplete || options.onBatchStart || options.onBatchComplete) &&
      (!options.cacheScope || !options.cacheScope.ownerId || !options.cacheScope.tenantId ||
       !options.cacheScope.documentId || !options.cacheScope.analyzerVersion ||
       !/^[a-f0-9]{64}$/i.test(options.cacheScope.sourceSha256))) {
    throw new Error("PII chunk caching requires an owner, tenant, document, source hash, and analyzer version.");
  }

  const chunks = splitPiiText(options.text);
  const spans: PiiSpan[] = [];
  const pending: Array<TextChunk & { id: string; cacheKey?: string }> = [];
  for (const [index, chunk] of chunks.entries()) {
    const cacheKey = options.cacheScope ? createHash("sha256").update(JSON.stringify({
      scope: options.cacheScope, offset: chunk.offset, text: chunk.text,
      piiCategories: ["All"], threshold, language: options.language ?? "auto",
      apiVersion: piiApiVersion, stringIndexType: "Utf16CodeUnit"
    })).digest("hex") : undefined;
    const cached = cacheKey ? options.cachedChunks?.get(cacheKey) : undefined;
    if (cached) {
      for (const span of cached) {
        if (typeof span.category !== "string" || !span.category.trim() || span.detectionSource !== "azure-language" ||
            !Number.isSafeInteger(span.offset) || !Number.isSafeInteger(span.length) || span.length <= 0 ||
            span.offset < chunk.offset || span.offset + span.length > chunk.offset + chunk.text.length ||
            typeof span.confidenceScore !== "number" || !Number.isFinite(span.confidenceScore) ||
            span.confidenceScore < 0 || span.confidenceScore > 1) {
          throw new Error("Cached PII detection is outside its source chunk.");
        }
        spans.push({ ...span, reviewRequired: span.reviewRequired || span.confidenceScore < threshold });
      }
    } else if (chunk.text.trim()) {
      pending.push({ ...chunk, id: String(index), cacheKey });
    }
  }

  for (let offset = 0; offset < pending.length; offset += maxBatchSize) {
    options.signal?.throwIfAborted();
    const batch = pending.slice(offset, offset + maxBatchSize);
    const token = await options.getAccessToken();
    if (!token) throw new Error("Could not obtain an Azure Language access token.");
    if (options.onBatchStart) {
      await options.onBatchStart(batch.map((chunk) => {
        if (!chunk.cacheKey) throw new Error("PII batch tracking requires scoped chunk keys.");
        return chunk.cacheKey;
      }));
    }
    const languageById = options.language
      ? new Map(batch.map((chunk) => [chunk.id, options.language!]))
      : await detectLanguages(url, batch, options.fetchImpl ?? fetch, options.getAccessToken, options.signal);
    const response = await fetchWithRetry(options.fetchImpl ?? fetch, url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "PiiEntityRecognition",
        parameters: { modelVersion: "latest", stringIndexType: "Utf16CodeUnit", piiCategories: ["All"] },
        analysisInput: {
          documents: batch.map((chunk) => ({
            id: chunk.id, language: languageById.get(chunk.id) ?? "ro", text: chunk.text
          }))
        }
      }),
      signal: options.signal,
      redirect: "error"
    });
    const payload = await response.json() as AzureResponse;
    if (payload.kind !== "PiiEntityRecognitionResults" || !payload.results ||
        !Array.isArray(payload.results.documents) || !Array.isArray(payload.results.errors) ||
        payload.results.errors.length !== 0 || payload.results.documents.length !== batch.length) {
      throw new Error("Azure Language returned an incomplete or invalid PII result.");
    }
    const documents = payload.results.documents as AzureDocument[];
    for (const chunk of batch) {
      const matches = documents.filter((document) => document.id === chunk.id);
      if (matches.length !== 1 || !Array.isArray(matches[0].entities)) {
        throw new Error("Azure Language returned an incomplete PII document.");
      }
      const chunkSpans: PiiSpan[] = [];
      for (const entity of matches[0].entities as AzureEntity[]) {
        const category = typeof entity.type === "string" && entity.type.trim()
          ? entity.type
          : typeof entity.category === "string" ? entity.category : "";
        if (!category) throw new Error("Azure Language returned an entity without a category.");
        if (!Number.isSafeInteger(entity.offset) || !Number.isSafeInteger(entity.length) ||
            typeof entity.offset !== "number" || entity.offset < 0 ||
            typeof entity.length !== "number" || entity.length <= 0 ||
            entity.offset + entity.length > chunk.text.length ||
            typeof entity.text !== "string" ||
            chunk.text.slice(entity.offset, entity.offset + entity.length) !== entity.text ||
            typeof entity.confidenceScore !== "number" ||
            !Number.isFinite(entity.confidenceScore) || entity.confidenceScore < 0 || entity.confidenceScore > 1) {
          throw new Error("Azure Language returned an invalid UTF-16 PII span.");
        }
        chunkSpans.push({
          category, offset: chunk.offset + entity.offset, length: entity.length,
          confidenceScore: entity.confidenceScore, detectionSource: "azure-language",
          reviewRequired: entity.confidenceScore < threshold
        });
      }
      spans.push(...chunkSpans);
      if (options.onChunkComplete && chunk.cacheKey) {
        await options.onChunkComplete(chunk.cacheKey, chunk, chunkSpans);
      }
    }
    if (options.onBatchComplete) await options.onBatchComplete();
  }
  return deduplicateSpans(spans);
}

async function detectLanguages(
  url: URL,
  chunks: readonly (TextChunk & { id: string })[],
  fetchImpl: typeof fetch,
  getAccessToken: () => Promise<string>,
  signal?: AbortSignal
): Promise<Map<string, string>> {
  const token = await getAccessToken();
  if (!token) throw new Error("Could not obtain an Azure Language access token.");
  const response = await fetchWithRetry(fetchImpl, url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      kind: "LanguageDetection",
      parameters: { modelVersion: "latest" },
      analysisInput: {
        documents: chunks.map((chunk) => ({ id: chunk.id, text: chunk.text }))
      }
    }),
    signal,
    redirect: "error"
  });
  const payload = await response.json() as AzureResponse;
  if (payload.kind !== "LanguageDetectionResults" || !payload.results ||
      !Array.isArray(payload.results.documents) || !Array.isArray(payload.results.errors) ||
      payload.results.errors.length !== 0 || payload.results.documents.length !== chunks.length) {
    throw new Error("Azure Language returned an incomplete language-detection result.");
  }
  const languages = new Map<string, string>();
  for (const document of payload.results.documents as AzureDocument[]) {
    if (typeof document.id !== "string" || typeof document.detectedLanguage !== "object" ||
        document.detectedLanguage === null || !("iso6391Name" in document.detectedLanguage) ||
        typeof document.detectedLanguage.iso6391Name !== "string") {
      throw new Error("Azure Language returned an invalid detected language.");
    }
    languages.set(document.id, document.detectedLanguage.iso6391Name);
  }
  return languages;
}

async function fetchWithRetry(fetchImpl: typeof fetch, url: URL, init: RequestInit): Promise<Response> {
  for (let attempt = 0; attempt < 5; attempt++) {
    init.signal?.throwIfAborted();
    let response: Response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new Error("Azure Language submission outcome is uncertain; retry requires investigation.");
    }
    if (response.ok) return response;
    if (response.status >= 500) {
      throw new Error("Azure Language submission outcome is uncertain; retry requires investigation.");
    }
    if (response.status !== 429 || attempt === 4) {
      throw new Error(`Azure Language request failed (HTTP ${response.status}).`);
    }
    const retrySeconds = Number(response.headers.get("retry-after"));
    const delay = Number.isFinite(retrySeconds) && retrySeconds > 0
      ? Math.min(retrySeconds * 1000, 60_000) : 500 * 2 ** attempt;
    await wait(delay, init.signal);
  }
  throw new Error("Azure Language request failed.");
}

async function wait(milliseconds: number, signal?: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("PII detection cancelled."));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
