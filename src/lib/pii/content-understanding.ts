const apiVersion = "2026-06-01-preview";
const analyzerId = "prebuilt-layout";

export class OcrSubmissionUncertainError extends Error {
  constructor() {
    super("The OCR submission outcome is uncertain; check the Azure operation before retrying.");
    this.name = "OcrSubmissionUncertainError";
  }
}

export class OcrAnalysisFailedError extends Error {
  constructor() {
    super("Content Understanding analysis did not complete successfully.");
    this.name = "OcrAnalysisFailedError";
  }
}

export class OcrTransientError extends Error {
  constructor() {
    super("Content Understanding is temporarily unavailable.");
    this.name = "OcrTransientError";
  }
}

export interface ContentUnderstandingOptions {
  endpoint: string;
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

function endpointUrl(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Content Understanding requires a valid HTTPS resource endpoint.");
  }
  return url;
}

export function validateOperationLocation(endpoint: string, operationLocation: string): string {
  const resource = endpointUrl(endpoint);
  const operation = new URL(operationLocation);
  if (operation.origin !== resource.origin || operation.username || operation.password || operation.hash ||
      !/^\/contentunderstanding\/analyzerResults\/[A-Za-z0-9_-]{1,128}$/.test(operation.pathname) ||
      operation.searchParams.get("api-version") !== apiVersion ||
      [...operation.searchParams.keys()].some((key) => key !== "api-version") ||
      operation.searchParams.getAll("api-version").length !== 1) {
    throw new Error("Content Understanding returned an invalid operation location.");
  }
  return operation.toString();
}

async function bearer(options: ContentUnderstandingOptions): Promise<string> {
  const token = await options.getAccessToken();
  if (!token) throw new Error("Could not obtain an Azure AI access token.");
  return `Bearer ${token}`;
}

export async function submitLayoutAnalysis(
  bytes: Uint8Array,
  options: ContentUnderstandingOptions
): Promise<string> {
  if (!bytes.length) throw new Error("The document is empty.");
  const url = new URL(`/contentunderstanding/analyzers/${analyzerId}:analyzeBinary`, endpointUrl(options.endpoint));
  url.searchParams.set("api-version", apiVersion);
  url.searchParams.set("stringEncoding", "utf16");
  url.searchParams.set("processingLocation", "geography");
  url.searchParams.set("allowInputTruncation", "false");
  const authorization = await bearer(options);
  options.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { authorization, "content-type": "application/octet-stream" },
      body: Uint8Array.from(bytes),
      signal: options.signal,
      redirect: "error"
    });
  } catch {
    throw new OcrSubmissionUncertainError();
  }
  if (response.status >= 500) throw new OcrSubmissionUncertainError();
  if (response.status !== 202) {
    throw new Error(`Content Understanding rejected the document (HTTP ${response.status}).`);
  }
  const location = response.headers.get("operation-location");
  if (!location) throw new OcrSubmissionUncertainError();
  try {
    return validateOperationLocation(options.endpoint, location);
  } catch {
    throw new OcrSubmissionUncertainError();
  }
}

export type LayoutOperation =
  | { status: "running" }
  | { status: "succeeded"; payload: unknown };

async function operationRequest(
  location: string,
  options: ContentUnderstandingOptions,
  method: "GET" | "DELETE"
): Promise<Response> {
  const authorization = await bearer(options);
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(location, {
      method,
      headers: { authorization },
      signal: options.signal,
      redirect: "error"
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new OcrTransientError();
  }
  if (response.status === 429 || response.status >= 500) throw new OcrTransientError();
  return response;
}

export async function readLayoutAnalysis(
  operationLocation: string,
  options: ContentUnderstandingOptions
): Promise<LayoutOperation> {
  const location = validateOperationLocation(options.endpoint, operationLocation);
  const response = await operationRequest(location, options, "GET");
  if (!response.ok) throw new Error(`Content Understanding polling failed (HTTP ${response.status}).`);
  const payload: unknown = await response.json();
  if (typeof payload !== "object" || payload === null || !("status" in payload) ||
      typeof payload.status !== "string") {
    throw new Error("Content Understanding returned an invalid operation status.");
  }
  switch (payload.status.toLowerCase()) {
    case "notstarted":
    case "running":
      return { status: "running" };
    case "succeeded":
      return { status: "succeeded", payload };
    case "failed":
    case "canceled":
    case "cancelled":
      throw new OcrAnalysisFailedError();
    default:
      throw new Error("Content Understanding returned an unknown operation status.");
  }
}

export async function deleteLayoutAnalysis(
  operationLocation: string,
  options: ContentUnderstandingOptions
): Promise<void> {
  const location = validateOperationLocation(options.endpoint, operationLocation);
  const response = await operationRequest(location, options, "DELETE");
  if (!response.ok && response.status !== 404) {
    throw new Error(`Content Understanding result deletion failed (HTTP ${response.status}).`);
  }
}
