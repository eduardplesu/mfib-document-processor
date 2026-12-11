import {
  buildSystemPromptForPageType,
  detectPageDocumentType,
  isLlmPageOutputComplete,
  repairPageMarkdownDeterministic,
  stripRepeatedRunningHeaders
} from "./page-types";

export async function refineMarkdownWithLlm(
  endpoint: string,
  rawMarkdown: string,
  sourceBytes?: Buffer,
  contentType?: string,
  originalName?: string,
  accessToken?: string
): Promise<string> {
  if (!rawMarkdown.trim()) return rawMarkdown;
  const deployment = process.env.OPENAI_DEPLOYMENT_NAME;
  const splitPages = rawMarkdown
    .split(/<!--\s*PageBreak\s*-->/i)
    .map((page) => page.trim())
    .filter(Boolean);
  const rawPages = stripRepeatedRunningHeaders(splitPages);

  if (!deployment || !accessToken) {
    return rawPages
      .map((page) => repairPageMarkdownDeterministic(page))
      .filter(Boolean)
      .join("\n\n---\n\n");
  }

  const imageMime = resolveVisionMimeType(contentType ?? "", originalName ?? "");
  const includeVision = Boolean(
    rawPages.length === 1 &&
    imageMime &&
    sourceBytes &&
    sourceBytes.byteLength > 0 &&
    sourceBytes.byteLength <= 15 * 1024 * 1024
  );
  const refinedPages = new Array<string>(rawPages.length);
  const concurrency = 4;

  for (let offset = 0; offset < rawPages.length; offset += concurrency) {
    const indexes = Array.from(
      { length: Math.min(concurrency, rawPages.length - offset) },
      (_, index) => offset + index
    );
    await Promise.all(indexes.map(async (pageIndex) => {
      refinedPages[pageIndex] = await refineSinglePageWithLlm(
        endpoint,
        deployment,
        rawPages[pageIndex],
        pageIndex + 1,
        rawPages.length,
        includeVision ? { mime: imageMime!, bytes: sourceBytes! } : undefined,
        accessToken
      );
    }));
  }

  return refinedPages.filter((page) => page.trim()).join("\n\n---\n\n");
}

async function refineSinglePageWithLlm(
  endpoint: string,
  deployment: string,
  rawPage: string,
  pageNumber: number,
  totalPages: number,
  visionImage: { mime: string; bytes: Buffer } | undefined,
  accessToken: string
): Promise<string> {
  const pageType = detectPageDocumentType(rawPage);
  const deterministicPage = repairPageMarkdownDeterministic(rawPage);
  if (!deterministicPage) return "";

  const shouldCallLlm =
    Boolean(visionImage) ||
    (pageType !== "complex_merged_table" &&
      deterministicPage.length <= 3500 &&
      (totalPages <= 6 || (pageType === "entity_and_table_form" && pageNumber <= 3)));
  if (!shouldCallLlm) return deterministicPage;

  const systemPrompt = buildSystemPromptForPageType(pageType, pageNumber, totalPages, Boolean(visionImage));
  const url = new URL(
    `${endpoint.replace(/\/$/, "")}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions`
  );
  url.searchParams.set("api-version", process.env.OPENAI_API_VERSION ?? "2024-10-21");
  const userContent = visionImage
    ? [
        {
          type: "image_url",
          image_url: {
            url: `data:${visionImage.mime};base64,${visionImage.bytes.toString("base64")}`,
            detail: "high"
          }
        },
        { type: "text", text: deterministicPage }
      ]
    : deterministicPage;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent }
        ]
      }),
      signal: AbortSignal.timeout(45_000)
    });
    if (!response.ok) return deterministicPage;
    const data = await response.json() as {
      choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
    };
    const choice = data.choices?.[0];
    if (choice?.finish_reason === "length") return deterministicPage;
    const cleaned = choice?.message?.content?.trim();
    if (!cleaned) return deterministicPage;
    const normalized = cleanRawPageMarkdown(
      cleaned
        .replace(/^```(?:markdown|md|html)?\r?\n/i, "")
        .replace(/\r?\n```$/i, "")
    );
    if (!visionImage && !isLlmPageOutputComplete(deterministicPage, normalized)) {
      return deterministicPage;
    }
    return normalized;
  } catch {
    return deterministicPage;
  }
}

export function cleanRawPageMarkdown(pageMarkdown: string): string {
  return repairPageMarkdownDeterministic(pageMarkdown);
}

function resolveVisionMimeType(contentType: string, filename: string): string | null {
  if (contentType === "image/png" || filename.toLowerCase().endsWith(".png")) return "image/png";
  if (contentType === "image/jpeg" || /\.jpe?g$/i.test(filename)) return "image/jpeg";
  return null;
}
