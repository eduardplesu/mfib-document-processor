import { describe, expect, it, vi } from "vitest";
import { detectCustomPii, isValidCnp, isValidIban } from "../../src/lib/pii/custom-rules";
import { detectLanguagePii, splitPiiText } from "../../src/lib/pii/language";
import { deduplicateSpans, type PiiSpan } from "../../src/lib/pii/types";

function fictionalCnp(): string {
  const firstTwelve = "500010101000";
  const sum = Array.from("279146358279").reduce(
    (total, weight, index) => total + Number(weight) * Number(firstTwelve[index]), 0
  );
  const remainder = sum % 11;
  return firstTwelve + String(remainder === 10 ? 1 : remainder);
}

describe("Romanian PII detection", () => {
  it("uses identity-card field labels as an Azure fallback for names", () => {
    const text = "Nume/Name POPESCU RAZVAN\nPrenume/Given names ANDREI MIHAI\nTotal 1250";
    const spans = detectCustomPii(text, ["Person"]);
    expect(spans.map((span) => text.slice(span.offset, span.offset + span.length))).toEqual([
      "POPESCU RAZVAN", "ANDREI MIHAI"
    ]);
    expect(spans.every((span) => span.reviewRequired)).toBe(true);
  });

  it("validates CNP checksums while retaining uncertain labelled or plausible matches", () => {
    const valid = fictionalCnp();
    const invalid = valid.slice(0, -1) + String((Number(valid.at(-1)) + 1) % 10);
    expect(isValidCnp(valid)).toBe(true);
    expect(isValidCnp(invalid)).toBe(false);
    const text = `CNP: ${valid}; alt CNP: ${invalid}; factură 9999999999999`;
    const spans = detectCustomPii(text, ["CNP"]);
    expect(spans.map((span) => text.slice(span.offset, span.offset + span.length))).toEqual([valid, invalid]);
    expect(spans.map((span) => span.reviewRequired)).toEqual([false, true]);
  });

  it("checks IBANs and flags an invalid Romanian checksum for review", () => {
    const valid = "RO49 AAAA 1B31 0075 9384 0000";
    const invalid = "RO48 AAAA 1B31 0075 9384 0000";
    expect(isValidIban(valid)).toBe(true);
    expect(isValidIban(invalid)).toBe(false);
    const text = `IBAN ${valid}; IBAN ${invalid}; suma 1234567890123`;
    const spans = detectCustomPii(text, ["IBAN"]);
    expect(spans.map((span) => text.slice(span.offset, span.offset + span.length))).toEqual([valid, invalid]);
    expect(spans.map((span) => span.reviewRequired)).toEqual([false, true]);
  });

  it("requires context for identity and passport numbers and treats custom terms literally", () => {
    const text = "Factură AB123456; CI: CD123456; pașaport nr. 12345678; proiect A+B.";
    const spans = detectCustomPii(text, ["IdentityCard", "Passport", "Custom"], ["A+B"]);
    expect(spans.map((span) => text.slice(span.offset, span.offset + span.length))).toEqual([
      "CD123456", "12345678", "A+B"
    ]);
    expect(spans.every((span) => span.reviewRequired)).toBe(true);
    expect(() => detectCustomPii(text, ["Custom"], ["x".repeat(129)])).toThrow();
  });

  it("detects contact and vehicle identifiers without treating financial amounts as phones", () => {
    const text = "Telefon +40 722 000 111, e-mail test@example.invalid, auto B 12 ABC, total 125000.00.";
    const spans = detectCustomPii(text, ["PhoneNumber", "Email", "VehicleRegistration"]);
    expect(spans.map((span) => text.slice(span.offset, span.offset + span.length))).toEqual([
      "+40 722 000 111", "test@example.invalid", "B 12 ABC"
    ]);
  });
});

describe("Azure Language PII", () => {
  it("splits UTF-16 text without breaking surrogate pairs and preserves source offsets", () => {
    const text = "Ă😀e\u0301, București 😀 și text";
    const chunks = splitPiiText(text, 8, 3);
    for (const chunk of chunks) {
      expect(chunk.text).toBe(text.slice(chunk.offset, chunk.offset + chunk.text.length));
      expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(chunk.text)).toBe(false);
    }
    expect(chunks.at(-1)!.offset + chunks.at(-1)!.text.length).toBe(text.length);
  });

  it("batches chunks, preserves UTF-16 offsets, and deduplicates overlapping results", async () => {
    const address = "test@example.invalid";
    const text = "Ș😀" + "x".repeat(3900) + address + " ".repeat(600);
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as {
        parameters: { stringIndexType: string; piiCategories: string[] };
        analysisInput: { documents: Array<{ id: string; text: string; language: string }> };
      };
      expect(request.parameters.stringIndexType).toBe("Utf16CodeUnit");
      expect(request.parameters.piiCategories).toEqual(["All"]);
      expect(request.analysisInput.documents.length).toBeLessThanOrEqual(5);
      return Response.json({
        kind: "PiiEntityRecognitionResults",
        results: {
          documents: request.analysisInput.documents.map((document) => {
            const offset = document.text.indexOf(address);
            return {
              id: document.id,
              entities: offset < 0 ? [] : [{
                category: "Email", text: address, offset, length: address.length, confidenceScore: 0.6
              }]
            };
          }),
          errors: []
        }
      });
    });
    const onChunkComplete = vi.fn().mockResolvedValue(undefined);
    const onBatchStart = vi.fn().mockResolvedValue(undefined);
    const onBatchComplete = vi.fn().mockResolvedValue(undefined);
    const cacheScope = {
      ownerId: "owner-1", tenantId: "tenant-1", documentId: "document-1",
      sourceSha256: "a".repeat(64), analyzerVersion: "layout-v1"
    };
    const spans = await detectLanguagePii({
      endpoint: "https://example.cognitiveservices.azure.com", text, language: "ro",
      getAccessToken: async () => "fake-token", fetchImpl, onChunkComplete, onBatchStart, onBatchComplete, cacheScope
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onChunkComplete).toHaveBeenCalledTimes(2);
    expect(onBatchStart).toHaveBeenCalledOnce();
    expect(onBatchComplete).toHaveBeenCalledOnce();
    expect(spans).toEqual([expect.objectContaining({
      category: "Email", offset: text.indexOf(address), length: address.length, reviewRequired: true
    })]);
    const cachedChunks = new Map(onChunkComplete.mock.calls.map(([key, , value]) => [key, value]));
    fetchImpl.mockClear();
    await detectLanguagePii({
      endpoint: "https://example.cognitiveservices.azure.com", text, language: "ro",
      getAccessToken: async () => "fake-token", fetchImpl, cachedChunks, cacheScope
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    await detectLanguagePii({
      endpoint: "https://example.cognitiveservices.azure.com", text, language: "ro",
      getAccessToken: async () => "fake-token", fetchImpl, cachedChunks,
      cacheScope: { ...cacheScope, tenantId: "tenant-2" }
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("fails closed on per-document service errors or invalid UTF-16 offsets", async () => {
    const base = {
      endpoint: "https://example.cognitiveservices.azure.com",
      text: "😀 test@example.invalid",
      language: "ro",
      getAccessToken: async () => "fake-token"
    };
    const incomplete = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      kind: "PiiEntityRecognitionResults",
      results: { documents: [], errors: [{ code: "InvalidDocument" }] }
    }));
    await expect(detectLanguagePii({ ...base, fetchImpl: incomplete })).rejects.toThrow("incomplete or invalid");

    const wrongOffset = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      kind: "PiiEntityRecognitionResults",
      results: {
        documents: [{ id: "0", entities: [{
          category: "Email", text: "test@example.invalid", offset: 2, length: 20, confidenceScore: 0.9
        }] }],
        errors: []
      }
    }));
    await expect(detectLanguagePii({ ...base, fetchImpl: wrongOffset })).rejects.toThrow("invalid UTF-16");
  });

  it("uses Azure entity types for Romanian document expiry and passport categories", async () => {
    const text = "Pașaport YB4729105, valabil până la 21.06.2029.";
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as { parameters: { piiCategories: string[] } };
      expect(request.parameters.piiCategories).toEqual(["All"]);
      return Response.json({
        kind: "PiiEntityRecognitionResults",
        results: {
          documents: [{
            id: "0",
            entities: [
              { category: "PassportNumber", type: "PassportNumber", text: "YB4729105",
                offset: 9, length: 9, confidenceScore: 0.99 },
              { category: "DateTime", type: "ExpirationDate", text: "21.06.2029",
                offset: text.indexOf("21.06.2029"), length: 10, confidenceScore: 0.98 }
            ]
          }],
          errors: []
        }
      });
    });
    const spans = await detectLanguagePii({
      endpoint: "https://example.cognitiveservices.azure.com", text, language: "ro",
      getAccessToken: async () => "fake-token", fetchImpl
    });
    expect(spans.map((span) => [span.category, text.slice(span.offset, span.offset + span.length)])).toEqual([
      ["PassportNumber", "YB4729105"], ["ExpirationDate", "21.06.2029"]
    ]);
  });

  it("detects the language before requesting all PII categories and preserves new entity types", async () => {
    const text = "Ministerul Fericirii și Ideilor Bune";
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as {
        kind: string; parameters: { piiCategories?: string[] };
        analysisInput: { documents: Array<{ id: string; language?: string }> };
      };
      if (request.kind === "LanguageDetection") {
        return Response.json({
          kind: "LanguageDetectionResults",
          results: {
            documents: request.analysisInput.documents.map(({ id }) => ({
              id, detectedLanguage: { iso6391Name: "ro", confidenceScore: 0.99 }
            })),
            errors: []
          }
        });
      }
      expect(request.parameters.piiCategories).toEqual(["All"]);
      expect(request.analysisInput.documents[0].language).toBe("ro");
      return Response.json({
        kind: "PiiEntityRecognitionResults",
        results: {
          documents: [{
            id: "0",
            entities: [{
              category: "Organization", type: "Organization", text,
              offset: 0, length: text.length, confidenceScore: 0.99
            }]
          }],
          errors: []
        }
      });
    });
    const spans = await detectLanguagePii({
      endpoint: "https://example.cognitiveservices.azure.com", text,
      getAccessToken: async () => "fake-token", fetchImpl
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(spans).toEqual([expect.objectContaining({ category: "Organization", offset: 0, length: text.length })]);
  });

  it("does not automatically repeat an uncertain billable request", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("network error"));
    await expect(detectLanguagePii({
      endpoint: "https://example.cognitiveservices.azure.com", text: "test@example.invalid",
      language: "ro", getAccessToken: async () => "fake-token", fetchImpl
    })).rejects.toThrow("submission outcome is uncertain");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("keeps the union of overlapping detections and requires review", () => {
    const spans: PiiSpan[] = [
      { category: "Email", offset: 3, length: 8, detectionSource: "azure-language", reviewRequired: false },
      { category: "Email", offset: 5, length: 10, detectionSource: "azure-language", reviewRequired: false }
    ];
    expect(deduplicateSpans(spans)).toEqual([expect.objectContaining({
      offset: 3, length: 12, reviewRequired: true
    })]);
  });
});
