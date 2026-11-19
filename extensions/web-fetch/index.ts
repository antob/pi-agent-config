import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { fetch as wreqFetch } from "wreq-js";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// wreq-js impersonates the browser TLS/HTTP2 fingerprint and sends that
// browser's own headers, so no User-Agent or Sec-Fetch headers are set here.
const BROWSER = "chrome";
const BROWSER_OS = "windows";
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RESPONSE_SIZE = 5 * 1024 * 1024;
const MAX_PDF_SIZE = 20 * 1024 * 1024;
const MIN_USEFUL_CONTENT = 500;
const JINA_READER_BASE = "https://r.jina.ai/";
const JINA_TIMEOUT_MS = 30000;
// Output cap. The full page is saved to a temp file so it stays reachable.
const DEFAULT_MAX_CHARS = 20000;
const HARD_MAX_CHARS = 100000;
const SAVE_DIR = join(tmpdir(), "pi-web-fetch");
const SAVE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

// ── Types ────────────────────────────────────────────────────────────

interface FetchResult {
  url: string;
  title: string;
  content: string;
  error: string | null;
  /** The request failed before any HTTP response (network or TLS error). */
  transport?: boolean;
}

// ── Output Capping ───────────────────────────────────────────────────

interface Window {
  text: string;
  total: number;
  start: number;
  end: number;
  /** True when the window does not cover the whole content. */
  partial: boolean;
}

// Take at most maxChars from offset, ending on a line break when one is
// reasonably close to the limit.
export function sliceContent(
  content: string,
  offset: number,
  maxChars: number,
): Window {
  const total = content.length;
  const start = Math.min(Math.max(0, Math.floor(offset)), total);
  let end = Math.min(start + maxChars, total);
  if (end < total) {
    const nl = content.lastIndexOf("\n", end);
    if (nl > start + maxChars * 0.8) end = nl + 1;
  }
  return {
    text: content.slice(start, end),
    total,
    start,
    end,
    partial: start > 0 || end < total,
  };
}

export function clampMaxChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_CHARS;
  return Math.min(Math.max(1, Math.floor(value)), HARD_MAX_CHARS);
}

// Best effort: failure to save must not fail the fetch.
function saveFullContent(content: string): string | null {
  try {
    mkdirSync(SAVE_DIR, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (const name of readdirSync(SAVE_DIR)) {
      const file = join(SAVE_DIR, name);
      try {
        if (now - statSync(file).mtimeMs > SAVE_MAX_AGE_MS) unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
    const path = join(SAVE_DIR, `${randomUUID()}.md`);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  } catch {
    return null;
  }
}

function truncationNotice(w: Window, path: string | null): string {
  const shown = `characters ${w.start} to ${w.end} of ${w.total}`;
  const parts = [`[Showing ${shown}.`];
  if (w.end < w.total) {
    parts.push(`Call web_fetch again with offset=${w.end} for the next part.`);
  }
  if (path) {
    parts.push(
      `The full extracted markdown is saved at ${path}; use rg on it to search, or read it with a line offset and limit (the offset parameter above counts characters, read's counts lines).`,
    );
  }
  return parts.join(" ") + "]";
}

// ── PDF Extraction ───────────────────────────────────────────────────

function isPDF(url: string, contentType?: string): boolean {
  if (contentType?.includes("application/pdf")) return true;
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return false;
  }
}

async function extractPDF(
  buffer: ArrayBuffer,
  url: string,
): Promise<FetchResult> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(buffer));

  const metadata = await pdf.getMetadata();
  const metadataInfo =
    metadata.info && typeof metadata.info === "object"
      ? (metadata.info as Record<string, unknown>)
      : null;

  const metaTitle =
    typeof metadataInfo?.Title === "string" ? metadataInfo.Title.trim() : "";
  const metaAuthor =
    typeof metadataInfo?.Author === "string" ? metadataInfo.Author.trim() : "";

  let urlTitle = "document";
  try {
    const { basename } = await import("node:path");
    urlTitle =
      basename(new URL(url).pathname, ".pdf").replace(/[_-]+/g, " ").trim() ||
      "document";
  } catch {
    /* ignore */
  }
  const title = metaTitle || urlTitle;

  const maxPages = Math.min(pdf.numPages, 100);
  const pages: string[] = [];
  for (let i = 1; i <= maxPages; i++) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    const pageText = textContent.items
      .map((item: unknown) => (item as { str?: string }).str || "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (pageText) pages.push(pageText);
  }

  const lines: string[] = [
    `# ${title}`,
    "",
    `> Source: ${url}`,
    `> Pages: ${pdf.numPages}${pdf.numPages > maxPages ? ` (extracted first ${maxPages})` : ""}`,
  ];
  if (metaAuthor) lines.push(`> Author: ${metaAuthor}`);
  lines.push("", "---", "");
  lines.push(pages.join("\n\n"));

  if (pdf.numPages > maxPages) {
    lines.push(
      "",
      "---",
      "",
      `*[Truncated: Only first ${maxPages} of ${pdf.numPages} pages extracted]*`,
    );
  }

  return { url, title, content: lines.join("\n"), error: null };
}

// ── RSC Content Extraction (Next.js) ─────────────────────────────────

function extractRSCContent(
  html: string,
): { title: string; content: string } | null {
  if (!html.includes("self.__next_f.push")) return null;

  const chunkMap = new Map<string, string>();
  const scriptRegex =
    /<script>self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)<\/script>/g;

  for (const match of html.matchAll(scriptRegex)) {
    let content: string;
    try {
      content = JSON.parse('"' + match[1] + '"');
    } catch {
      continue;
    }
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      const colonIdx = line.indexOf(":");
      if (colonIdx <= 0 || colonIdx > 4) continue;
      const id = line.slice(0, colonIdx);
      if (!/^[0-9a-f]+$/i.test(id)) continue;
      const payload = line.slice(colonIdx + 1);
      if (!payload) continue;
      const existing = chunkMap.get(id);
      if (!existing || payload.length > existing.length) {
        chunkMap.set(id, payload);
      }
    }
  }

  if (chunkMap.size === 0) return null;

  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/);
  const title = titleMatch?.[1]?.split("|")[0]?.trim() || "";

  const parsedCache = new Map<string, unknown>();
  function getParsedChunk(id: string): unknown | null {
    if (parsedCache.has(id)) return parsedCache.get(id);
    const chunk = chunkMap.get(id);
    if (!chunk || !chunk.startsWith("[")) {
      parsedCache.set(id, null);
      return null;
    }
    try {
      const parsed = JSON.parse(chunk);
      parsedCache.set(id, parsed);
      return parsed;
    } catch {
      parsedCache.set(id, null);
      return null;
    }
  }

  type Node = unknown;
  const visitedRefs = new Set<string>();

  function extractNode(node: Node, ctx = { inCode: false }): string {
    if (node === null || node === undefined) return "";
    if (typeof node === "string") {
      const refMatch = node.match(/^\$L([0-9a-f]+)$/i);
      if (refMatch) {
        const refId = refMatch[1];
        if (visitedRefs.has(refId)) return "";
        visitedRefs.add(refId);
        const refNode = getParsedChunk(refId);
        const result = refNode ? extractNode(refNode, ctx) : "";
        visitedRefs.delete(refId);
        return result;
      }
      if (
        !ctx.inCode &&
        (node === "$undefined" || node === "$" || /^\$[A-Z]/.test(node))
      )
        return "";
      return node.trim() ? node : "";
    }
    if (typeof node === "number") return String(node);
    if (typeof node === "boolean") return "";
    if (!Array.isArray(node)) return "";

    if (node[0] === "$" && typeof node[1] === "string") {
      const tag = node[1] as string;
      const props = (node[3] || {}) as Record<string, unknown>;
      const skipTags = [
        "script",
        "style",
        "svg",
        "path",
        "circle",
        "link",
        "meta",
        "template",
        "button",
        "input",
        "nav",
        "footer",
        "aside",
      ];
      if (skipTags.includes(tag)) return "";

      if (tag.startsWith("$L")) {
        const refId = tag.slice(2);
        if (visitedRefs.has(refId)) return "";
        if (props.baseId && props.children)
          return `## ${String(props.children)}\n\n`;
        visitedRefs.add(refId);
        const refNode = getParsedChunk(refId);
        let result = "";
        if (refNode) result = extractNode(refNode, ctx);
        else if (props.children)
          result = extractNode(props.children as Node, ctx);
        visitedRefs.delete(refId);
        return result;
      }

      const children = props.children;
      const content = children ? extractNode(children as Node, ctx) : "";

      switch (tag) {
        case "h1":
          return `# ${content.trim()}\n\n`;
        case "h2":
          return `## ${content.trim()}\n\n`;
        case "h3":
          return `### ${content.trim()}\n\n`;
        case "h4":
          return `#### ${content.trim()}\n\n`;
        case "h5":
          return `##### ${content.trim()}\n\n`;
        case "h6":
          return `###### ${content.trim()}\n\n`;
        case "p":
          return `${content.trim()}\n\n`;
        case "code": {
          const cc = children
            ? extractNode(children as Node, { inCode: true })
            : "";
          return ctx.inCode ? cc : `\`${cc}\``;
        }
        case "pre": {
          const pc = children
            ? extractNode(children as Node, { inCode: true })
            : "";
          return "```\n" + pc + "\n```\n\n";
        }
        case "strong":
        case "b":
          return `**${content}**`;
        case "em":
        case "i":
          return `*${content}*`;
        case "li":
          return `- ${content.trim()}\n`;
        case "ul":
        case "ol":
          return content + "\n";
        case "blockquote":
          return `> ${content.trim()}\n\n`;
        case "a": {
          const href = props.href as string | undefined;
          return href && !href.startsWith("#")
            ? `[${content}](${href})`
            : content;
        }
        default:
          return content;
      }
    }

    return (node as Node[]).map((n) => extractNode(n, ctx)).join("");
  }

  const mainChunk = getParsedChunk("23");
  if (mainChunk) {
    const content = extractNode(mainChunk);
    if (content.trim().length > 100) {
      return {
        title,
        content: content.replace(/\n{3,}/g, "\n\n").trim(),
      };
    }
  }

  const contentParts: { order: number; text: string }[] = [];
  for (const [id] of chunkMap) {
    if (id === "23") continue;
    const parsed = getParsedChunk(id);
    if (!parsed) continue;
    visitedRefs.clear();
    const text = extractNode(parsed);
    if (
      text.trim().length > 50 &&
      !text.includes("page was not found") &&
      !text.includes("404")
    ) {
      contentParts.push({
        order: parseInt(id, 16),
        text: text.trim(),
      });
    }
  }

  if (contentParts.length === 0) return null;
  contentParts.sort((a, b) => a.order - b.order);

  const seen = new Set<string>();
  const uniqueParts: string[] = [];
  for (const part of contentParts) {
    const key = part.text.slice(0, 150);
    if (!seen.has(key)) {
      seen.add(key);
      uniqueParts.push(part.text);
    }
  }

  const content = uniqueParts
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return content.length > 100 ? { title, content } : null;
}

// ── Helpers ──────────────────────────────────────────────────────────

function isLikelyJSRendered(html: string): boolean {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (!bodyMatch) return false;
  const textContent = bodyMatch[1]
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const scriptCount = (html.match(/<script/gi) || []).length;
  return textContent.length < 500 && scriptCount > 3;
}

const BOT_BLOCK_STATUSES = new Set([403, 429, 503]);

// Only called for non-2xx responses. DataDome sets x-datadome on its pages.
function isBotBlockResponse(status: number, headers: { get(name: string): string | null }): boolean {
  return (
    headers.get("cf-mitigated") === "challenge" ||
    headers.get("x-datadome") !== null ||
    BOT_BLOCK_STATUSES.has(status)
  );
}

// Challenge and block pages are often served with HTTP 200, or come back
// through the Jina fallback. Only short pages are checked, so a long article
// that mentions one of these phrases is not misclassified.
const CHALLENGE_PAGE_MAX_CHARS = 3000;
const CHALLENGE_PAGE_PATTERNS = [
  /just a moment\.\.\./i,
  /performing security verification/i,
  /prove your humanity/i,
  /blocked by network security/i,
  /additional verification required/i,
  /verify (that )?you are (a )?human/i,
  /are you a (human|robot)/i,
  /checking your browser/i,
  /attention required/i,
  /access denied/i,
  /security check/i,
  /unusual traffic/i,
  /enable javascript and cookies to continue/i,
];

function looksLikeChallengePage(title: string, content: string): boolean {
  if (content.length > CHALLENGE_PAGE_MAX_CHARS) return false;
  const text = `${title}\n${content}`;
  return CHALLENGE_PAGE_PATTERNS.some((re) => re.test(text));
}

// Cloudflare interstitial served with HTTP 200.
function isCloudflareChallengePage(html: string): boolean {
  return (
    /<title>\s*Just a moment\.\.\.\s*<\/title>/i.test(html) &&
    html.includes("_cf_chl_opt") &&
    html.includes("/cdn-cgi/challenge-platform/")
  );
}

function extractHeadingTitle(text: string): string | null {
  const match = text.match(/^#{1,2}\s+(.+)/m);
  if (!match) return null;
  const cleaned = match[1].replace(/\*+/g, "").trim();
  return cleaned || null;
}

// ── Jina Reader Fallback ─────────────────────────────────────────────

async function extractWithJinaReader(
  url: string,
  signal?: AbortSignal,
): Promise<FetchResult | null> {
  try {
    const res = await fetch(JINA_READER_BASE + url, {
      headers: { Accept: "text/markdown", "X-No-Cache": "true" },
      signal: AbortSignal.any([
        AbortSignal.timeout(JINA_TIMEOUT_MS),
        ...(signal ? [signal] : []),
      ]),
    });
    if (!res.ok) return null;

    const content = await res.text();
    const contentStart = content.indexOf("Markdown Content:");
    if (contentStart < 0) return null;

    const markdownPart = content.slice(contentStart + 17).trim();
    if (
      markdownPart.length < 100 ||
      markdownPart.startsWith("Loading...") ||
      markdownPart.startsWith("Please enable JavaScript") ||
      looksLikeChallengePage(
        content.match(/^Title:\s*(.*)$/m)?.[1] ?? "",
        markdownPart,
      )
    ) {
      return null;
    }

    const title =
      extractHeadingTitle(markdownPart) ??
      new URL(url).pathname.split("/").pop() ??
      url;
    return { url, title, content: markdownPart, error: null };
  } catch {
    return null;
  }
}

// ── Main HTTP Extraction ─────────────────────────────────────────────

async function extractViaHttp(
  url: string,
  signal?: AbortSignal,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);

  try {
    const response = await wreqFetch(url, {
      signal: controller.signal,
      timeout: DEFAULT_TIMEOUT_MS,
      browser: BROWSER,
      os: BROWSER_OS,
    });

    if (!response.ok) {
      const blocked = isBotBlockResponse(response.status, response.headers);
      return {
        url,
        title: "",
        content: "",
        error: `HTTP ${response.status}: ${response.statusText}${blocked ? " (blocked, likely bot protection)" : ""}`,
      };
    }

    const contentType = response.headers.get("content-type") || "";
    const contentLengthHeader = response.headers.get("content-length");
    const isPDFContent = isPDF(url, contentType);
    const maxSize = isPDFContent ? MAX_PDF_SIZE : MAX_RESPONSE_SIZE;

    if (contentLengthHeader) {
      const contentLength = parseInt(contentLengthHeader, 10);
      if (contentLength > maxSize) {
        return {
          url,
          title: "",
          content: "",
          error: `Response too large (${Math.round(contentLength / 1024 / 1024)}MB)`,
        };
      }
    }

    if (isPDFContent) {
      const buffer = await response.arrayBuffer();
      return await extractPDF(buffer, url);
    }

    if (
      contentType.includes("application/octet-stream") ||
      contentType.includes("image/") ||
      contentType.includes("audio/") ||
      contentType.includes("video/") ||
      contentType.includes("application/zip")
    ) {
      return {
        url,
        title: "",
        content: "",
        error: `Unsupported content type: ${contentType.split(";")[0]}`,
      };
    }

    const text = await response.text();
    const isHTML =
      contentType.includes("text/html") ||
      contentType.includes("application/xhtml+xml");

    if (!isHTML) {
      const title =
        extractHeadingTitle(text) ??
        new URL(url).pathname.split("/").pop() ??
        url;
      return { url, title, content: text, error: null };
    }

    if (
      response.headers.get("cf-mitigated") === "challenge" ||
      isCloudflareChallengePage(text)
    ) {
      return {
        url,
        title: "",
        content: "",
        error: "Blocked by a Cloudflare challenge (bot protection)",
      };
    }

    const { document } = parseHTML(text);
    // linkedom's document stands in for the DOM Document Readability expects.
    const reader = new Readability(
      document as unknown as ConstructorParameters<typeof Readability>[0],
    );
    const article = reader.parse();

    if (!article) {
      const rscResult = extractRSCContent(text);
      if (rscResult) {
        return {
          url,
          title: rscResult.title,
          content: rscResult.content,
          error: null,
        };
      }

      const jsRendered = isLikelyJSRendered(text);
      return {
        url,
        title: "",
        content: "",
        error: jsRendered
          ? "Page appears to be JavaScript-rendered (content loads dynamically)"
          : "Could not extract readable content from HTML structure",
      };
    }

    const markdown = turndown.turndown(article.content);

    if (looksLikeChallengePage(article.title || "", markdown)) {
      return {
        url,
        title: "",
        content: "",
        error: "Blocked by a bot-check page (bot protection)",
      };
    }

    if (markdown.length < MIN_USEFUL_CONTENT) {
      return {
        url,
        title: article.title || "",
        content: markdown,
        error: isLikelyJSRendered(text)
          ? "Page appears to be JavaScript-rendered (content loads dynamically)"
          : "Extracted content appears incomplete",
      };
    }

    return {
      url,
      title: article.title || "",
      content: markdown,
      error: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { url, title: "", content: "", error: message, transport: true };
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onAbort);
  }
}

// ── Public Fetch Function ────────────────────────────────────────────

async function fetchAndExtract(
  url: string,
  signal?: AbortSignal,
): Promise<FetchResult> {
  if (signal?.aborted) {
    return { url, title: "", content: "", error: "Aborted" };
  }

  try {
    new URL(url);
  } catch {
    return { url, title: "", content: "", error: "Invalid URL" };
  }

  const httpResult = await extractViaHttp(url, signal);
  if (signal?.aborted) return { url, title: "", content: "", error: "Aborted" };
  if (!httpResult.error) return httpResult;

  if (
    httpResult.error.startsWith("Unsupported content type") ||
    httpResult.error.startsWith("Response too large")
  ) {
    return httpResult;
  }

  const jinaResult = await extractWithJinaReader(url, signal);
  if (jinaResult) return jinaResult;
  if (signal?.aborted) return { url, title: "", content: "", error: "Aborted" };

  const reason = httpResult.error.includes("bot protection")
    ? "The site blocks automated access and the Jina Reader fallback also failed."
    : httpResult.transport
      ? "The request failed before a response was received (network or TLS error) and the Jina Reader fallback also failed."
      : "The page may be JavaScript-rendered.";
  return {
    ...httpResult,
    error: `${httpResult.error}\n\n${reason} Try:\n  • A different URL for the same content\n  • web_search to find cached/alternative versions`,
  };
}

// ── Extension Registration ───────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      `Fetch a web page and extract readable content as clean markdown. Uses Readability + Turndown for high-quality HTML→markdown conversion. Handles PDFs, plain text, and falls back to Jina Reader for JS-rendered pages. Output is capped at ${DEFAULT_MAX_CHARS} characters. When a page is longer, the result ends with a notice giving the total size and the path of a temp file holding the full markdown. Prefer rg, or read with a line offset and limit, on that file over refetching. Keep the default cap: raise maxChars (up to ${HARD_MAX_CHARS}) only when rg on the saved file cannot answer the question, because every returned character is re-read on every later turn. Use offset only to page through the page directly.`,
    promptSnippet:
      "Fetch a URL and extract readable content as markdown. Supports HTML pages, PDFs, and plain text. Long pages are capped at the default; do not raise maxChars unless rg on the saved temp file cannot answer.",

    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch" }),
      maxChars: Type.Optional(
        Type.Number({
          description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS}, maximum ${HARD_MAX_CHARS}). Leave at the default; raise only when rg on the saved file cannot answer the question.`,
        }),
      ),
      offset: Type.Optional(
        Type.Number({
          description:
            "Character position in the extracted markdown to start from (default 0)",
        }),
      ),
    }),

    async execute(_toolCallId, params, signal) {
      const result = await fetchAndExtract(params.url, signal);

      if (result.error) {
        throw new Error(`${params.url}: ${result.error}`);
      }

      const header = result.title
        ? `# ${result.title}\n\nSource: ${result.url}\n\n---\n\n`
        : "";
      const w = sliceContent(
        result.content,
        params.offset ?? 0,
        clampMaxChars(params.maxChars),
      );
      const path = w.partial ? saveFullContent(result.content) : null;
      const body =
        w.start >= w.total && w.total > 0
          ? `[Offset ${w.start} is past the end of the content (${w.total} characters).]`
          : w.text;
      const notice = w.partial ? "\n\n" + truncationNotice(w, path) : "";
      return {
        content: [
          {
            type: "text" as const,
            text: header + body + notice,
          },
        ],
        details: {
          url: result.url,
          title: result.title,
          chars: w.text.length,
          totalChars: w.total,
          truncated: w.partial,
          fullPath: path,
        },
      };
    },

    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const { url } = args as { url?: string };
      if (!url) {
        text.setText(
          theme.fg("toolTitle", theme.bold("fetch ")) +
            theme.fg("error", "(no URL)"),
        );
        return text;
      }
      const display = url.length > 70 ? url.slice(0, 67) + "..." : url;
      text.setText(
        theme.fg("toolTitle", theme.bold("fetch ")) +
          theme.fg("accent", display),
      );
      return text;
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);

      if (isPartial) {
        text.setText(theme.fg("warning", "Fetching…"));
        return text;
      }

      if (context.isError) {
        const msg =
          result.content.find((c) => c.type === "text")?.text || "Error";
        text.setText(theme.fg("error", msg));
        return text;
      }

      const details = result.details as {
        title?: string;
        chars?: number;
        totalChars?: number;
        truncated?: boolean;
      };

      const title = details?.title || "Untitled";
      const chars = details?.chars ?? 0;
      const sizeInfo = details?.truncated
        ? `${chars} of ${details.totalChars ?? chars} chars`
        : `${chars} chars`;
      const status =
        theme.fg("success", title) + theme.fg("muted", ` (${sizeInfo})`);

      if (!expanded) {
        text.setText(status);
        return text;
      }

      const content = result.content.find((c) => c.type === "text")?.text || "";
      const preview =
        content.length > 500 ? content.slice(0, 500) + "..." : content;
      text.setText(status + "\n" + theme.fg("dim", preview));
      return text;
    },
  });
}
