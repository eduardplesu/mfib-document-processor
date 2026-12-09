import { describe, expect, it, vi } from "vitest";
import {
  deleteLayoutAnalysis, OcrSubmissionUncertainError, readLayoutAnalysis,
  submitLayoutAnalysis, validateOperationLocation
} from "../../src/lib/pii/content-understanding";

const endpoint = "https://example.cognitiveservices.azure.com";
const location = `${endpoint}/contentunderstanding/analyzerResults/operation-1?api-version=2026-06-01-preview`;

describe("PII Content Understanding client", () => {
  it("requires geography-bound processing and UTF-16 offsets", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 202, headers: { "operation-location": location }
    }));
    await expect(submitLayoutAnalysis(new Uint8Array([1, 2]), {
      endpoint, getAccessToken: async () => "fake-token", fetchImpl
    })).resolves.toBe(location);
    const [requestUrl, request] = fetchImpl.mock.calls[0];
    const url = new URL(String(requestUrl));
    expect(url.searchParams.get("processingLocation")).toBe("geography");
    expect(url.searchParams.get("stringEncoding")).toBe("utf16");
    expect(url.searchParams.get("allowInputTruncation")).toBe("false");
    expect(request?.redirect).toBe("error");
  });

  it("never follows an untrusted operation location or retries an uncertain submission", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("network error"));
    await expect(submitLayoutAnalysis(new Uint8Array([1]), {
      endpoint, getAccessToken: async () => "fake-token", fetchImpl
    })).rejects.toBeInstanceOf(OcrSubmissionUncertainError);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(() => validateOperationLocation(endpoint,
      "https://attacker.invalid/contentunderstanding/analyzerResults/operation-1?api-version=2026-06-01-preview"))
      .toThrow("invalid operation location");
    expect(() => validateOperationLocation(endpoint, `${location}&extra=value`)).toThrow("invalid operation location");
    expect(() => validateOperationLocation("http://example.invalid", location)).toThrow("HTTPS");
  });

  it("returns only valid operation states and surfaces result deletion failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ status: "Running" }))
      .mockResolvedValueOnce(Response.json({ status: "Succeeded", result: { stringEncoding: "utf16" } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const options = { endpoint, getAccessToken: async () => "fake-token", fetchImpl };
    await expect(readLayoutAnalysis(location, options)).resolves.toEqual({ status: "running" });
    await expect(readLayoutAnalysis(location, options)).resolves.toMatchObject({ status: "succeeded" });
    await expect(deleteLayoutAnalysis(location, options)).rejects.toThrow("HTTP 403");
    expect(fetchImpl.mock.calls[2][1]?.method).toBe("DELETE");
  });
});
