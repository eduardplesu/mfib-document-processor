import type { ContainerClient } from "@azure/storage-blob";
import { detectLanguagePii, type PiiCacheScope } from "../../src/lib/pii/language";
import type { PiiCategory, PiiSpan } from "../../src/lib/pii/types";

function isConflict(error: unknown): boolean {
  return error instanceof Error && "statusCode" in error && error.statusCode === 412;
}

async function readJson(container: ContainerClient, name: string): Promise<unknown> {
  return JSON.parse((await container.getBlobClient(name).downloadToBuffer()).toString("utf8")) as unknown;
}

function readCachedSpans(value: unknown): PiiSpan[] {
  if (!Array.isArray(value) || value.some((item) =>
    typeof item !== "object" || item === null || item.detectionSource !== "azure-language" ||
    typeof item.category !== "string" || typeof item.offset !== "number" ||
    typeof item.length !== "number" || typeof item.reviewRequired !== "boolean"
  )) throw new Error("Stored PII chunk is invalid.");
  return value as PiiSpan[];
}

export async function detectWithStoredChunks(options: {
  container: ContainerClient;
  prefix: string;
  endpoint: string;
  text: string;
  categories: readonly PiiCategory[];
  confidenceThreshold: number;
  getAccessToken: () => Promise<string>;
  cacheScope: PiiCacheScope;
  checkActive?: () => Promise<void>;
}): Promise<PiiSpan[]> {
  const { container, prefix } = options;
  const cache = new Map<string, readonly PiiSpan[]>();
  const chunkPrefix = `${prefix}chunks/`;
  for await (const blob of container.listBlobsFlat({ prefix: chunkPrefix })) {
    const key = blob.name.slice(chunkPrefix.length).replace(/\.json$/, "");
    if (!/^[a-f0-9]{64}$/.test(key) || blob.name !== `${chunkPrefix}${key}.json`) {
      throw new Error("Stored PII chunk identifier is invalid.");
    }
    cache.set(key, readCachedSpans(await readJson(container, blob.name)));
  }
  const markerName = `${prefix}detection-inflight.json`;
  const marker = container.getBlockBlobClient(markerName);
  if (await marker.exists()) {
    const previous = await readJson(container, markerName);
    if (!Array.isArray(previous) || previous.some((key) => typeof key !== "string" || !cache.has(key))) {
      throw new Error("A previous PII detection request has an uncertain outcome.");
    }
    await marker.deleteIfExists();
  }
  return detectLanguagePii({
    ...options,
    cachedChunks: cache,
    onBatchStart: async (keys) => {
      await options.checkActive?.();
      await marker.uploadData(Buffer.from(JSON.stringify(keys)), {
        blobHTTPHeaders: { blobContentType: "application/json" },
        conditions: { ifNoneMatch: "*" }
      });
    },
    onChunkComplete: async (key, _chunk, values) => {
      const blob = container.getBlockBlobClient(`${chunkPrefix}${key}.json`);
      try {
        await blob.uploadData(Buffer.from(JSON.stringify(values)), {
          blobHTTPHeaders: { blobContentType: "application/json" },
          conditions: { ifNoneMatch: "*" }
        });
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    },
    onBatchComplete: async () => { await marker.deleteIfExists(); }
  });
}
