import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { load } from "cheerio";

import {
  canonicalizeElacheeUrl,
  ELACHEE,
} from "../src/lib/config";
import { redactNonElacheePhoneNumbers } from "../src/lib/security/phone-numbers";
import type { WebsiteSource } from "../src/lib/knowledge/types";

const USER_AGENT =
  "LearnAI-ElacheeKnowledgeBot/1.0 (+https://www.elachee.org; offline knowledge sync)";
const DEFAULT_MAX_PAGES = 150;
const MINIMUM_FULL_CRAWL_PAGES = 50;
const MAXIMUM_FAILURE_RATIO = 0.25;
const REQUEST_TIMEOUT_MS = 15_000;
const REQUEST_DELAY_MS = 300;
const REQUEST_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 30_000;

export type CrawlRequestNote = { url: string; result: string };

/**
 * Diagnostics that are not part of the committed crawl report: discovery
 * results (robots.txt, sitemaps) and every retried request. They are printed,
 * added to the GitHub job summary, and written to CRAWL_DIAGNOSTICS_PATH so a
 * failed CI run explains itself.
 */
const diagnostics = {
  discovery: [] as CrawlRequestNote[],
  retries: [] as CrawlRequestNote[],
};

const SEED_URLS = [
  "https://elachee.org/",
  "https://elachee.org/visit/",
  "https://elachee.org/visit/hiking-trails/",
  "https://elachee.org/camps-programs/",
  "https://elachee.org/field-trips/",
  "https://elachee.org/resources/hours/",
  "https://elachee.org/resources/contact-us/",
  "https://elachee.org/events-parties/",
  "https://elachee.org/memberships/",
];

const BLOCKED_PATH =
  /\/(?:wp-admin|wp-login|admin|login|logout|checkout|cart|account|search|feed|xmlrpc|wp-json|calendar)(?:\/|$)/i;
const BLOCKED_EXTENSION =
  /\.(?:avif|bmp|css|csv|docx?|eot|gif|ico|jpe?g|js|json|mp3|mp4|pdf|png|pptx?|svg|tiff?|txt|webm|webp|woff2?|xlsx?|xml)$/i;

interface RobotsRules {
  allows: string[];
  disallows: string[];
  sitemaps: string[];
}

export interface CrawlPageNote {
  url: string;
  reason: string;
}

export interface CrawlReportForHealth {
  maxPages: number;
  failedPages: CrawlPageNote[];
  duplicatePages: Array<{ url: string; duplicateOf: string }>;
  blockedPages: string[];
  retainedPages: CrawlPageNote[];
  approvedRemovedPages: string[];
  totalIndexed: number;
}

export function assertSafeCrawlSnapshot(
  sources: WebsiteSource[],
  report: CrawlReportForHealth,
): void {
  if (report.totalIndexed !== sources.length) {
    throw new Error("Crawl report count does not match the indexed page count.");
  }
  if (
    report.maxPages >= MINIMUM_FULL_CRAWL_PAGES &&
    sources.length < MINIMUM_FULL_CRAWL_PAGES
  ) {
    throw new Error(
      `Refusing to replace the last-known-good crawl with only ${sources.length} pages.`,
    );
  }
  const attemptedPages = sources.length + report.failedPages.length;
  if (
    attemptedPages > 0 &&
    report.failedPages.length / attemptedPages > MAXIMUM_FAILURE_RATIO
  ) {
    throw new Error(
      "Refusing to replace the last-known-good crawl because more than 25% of attempted pages failed.",
    );
  }
}

export function crawlHealthSnapshot(report: CrawlReportForHealth) {
  return {
    maxPages: report.maxPages,
    totalIndexed: report.totalIndexed,
    retainedPages: [...report.retainedPages].sort((a, b) =>
      `${a.url}\u0000${a.reason}`.localeCompare(`${b.url}\u0000${b.reason}`),
    ),
    approvedRemovedPages: [...report.approvedRemovedPages].sort(),
  };
}

function isWebsiteSource(value: unknown): value is WebsiteSource {
  if (!value || typeof value !== "object") return false;
  const source = value as Record<string, unknown>;
  return (
    typeof source.id === "string" &&
    typeof source.title === "string" &&
    typeof source.canonicalUrl === "string" &&
    typeof source.fetchedAt === "string" &&
    typeof source.text === "string" &&
    Array.isArray(source.headings) &&
    Array.isArray(source.links) &&
    source.sourceType === "official_website"
  );
}

export function websiteContentFingerprint(source: WebsiteSource): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: source.id,
        title: source.title,
        canonicalUrl: source.canonicalUrl,
        text: source.text,
        headings: source.headings,
        links: source.links,
        sourceType: source.sourceType,
      }),
    )
    .digest("hex");
}

export function preserveUnchangedFetchedAt(
  source: WebsiteSource,
  previous: WebsiteSource | undefined,
): WebsiteSource {
  if (
    previous &&
    previous.canonicalUrl === source.canonicalUrl &&
    websiteContentFingerprint(previous) === websiteContentFingerprint(source)
  ) {
    return { ...source, fetchedAt: previous.fetchedAt };
  }
  return source;
}

export function parseApprovedRemovalUrls(value: unknown): Set<string> {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as Record<string, unknown>).canonicalUrls)
  ) {
    throw new Error(
      "knowledge/source/approved-removals.json must contain a canonicalUrls array.",
    );
  }

  const canonicalUrls = (value as { canonicalUrls: unknown[] }).canonicalUrls;
  const approved = new Set<string>();
  for (const candidate of canonicalUrls) {
    if (typeof candidate !== "string") {
      throw new Error("Every approved removal must be a string URL.");
    }
    const canonical = canonicalizeElacheeUrl(candidate);
    if (!canonical || !isCrawlableUrl(canonical)) {
      throw new Error(`Approved removal is not a public Elachee page: ${candidate}`);
    }
    if (approved.has(canonical)) {
      throw new Error(`Duplicate approved removal: ${canonical}`);
    }
    approved.add(canonical);
  }
  return approved;
}

export function hasSuspiciousContentLoss(
  previous: WebsiteSource | undefined,
  current: WebsiteSource,
): boolean {
  if (!previous) return false;
  const looksLikeErrorPage = /\b(?:404|page not found|access denied|temporarily unavailable)\b/i.test(
    `${current.title}\n${current.text.slice(0, 500)}`,
  );
  if (looksLikeErrorPage) return true;
  return previous.text.length >= 500 && current.text.length < previous.text.length * 0.6;
}

export function mergePreviouslyApprovedSources(values: {
  currentSources: WebsiteSource[];
  previousSources: WebsiteSource[];
  failedPages: CrawlPageNote[];
  blockedPages: string[];
  approvedRemovalUrls: ReadonlySet<string>;
  maxPages: number;
}): { sources: WebsiteSource[]; retainedPages: CrawlPageNote[] } {
  const sources = [...values.currentSources];
  const currentUrls = new Set(sources.map((source) => source.canonicalUrl));
  const failedByUrl = new Map(
    values.failedPages.map((failure) => [failure.url, failure.reason]),
  );
  const blocked = new Set(values.blockedPages);
  const retainedPages: CrawlPageNote[] = [];

  for (const previous of values.previousSources) {
    if (
      currentUrls.has(previous.canonicalUrl) ||
      values.approvedRemovalUrls.has(previous.canonicalUrl)
    ) {
      continue;
    }
    if (sources.length >= values.maxPages) {
      throw new Error(
        "Refusing to drop previously approved pages because the crawl capacity was exhausted.",
      );
    }
    const reason =
      failedByUrl.get(previous.canonicalUrl) ||
      (blocked.has(previous.canonicalUrl)
        ? "Robots policy blocked revalidation; previous approved content was retained pending review."
        : undefined) ||
      "The page was not successfully revalidated; previous approved content was retained.";
    sources.push(previous);
    currentUrls.add(previous.canonicalUrl);
    retainedPages.push({ url: previous.canonicalUrl, reason });
  }

  const previousOrder = new Map(
    values.previousSources.map((source, index) => [source.canonicalUrl, index]),
  );
  sources.sort((left, right) => {
    const leftOrder = previousOrder.get(left.canonicalUrl);
    const rightOrder = previousOrder.get(right.canonicalUrl);
    if (leftOrder !== undefined && rightOrder !== undefined) {
      return leftOrder - rightOrder;
    }
    if (leftOrder !== undefined) return -1;
    if (rightOrder !== undefined) return 1;
    return left.canonicalUrl.localeCompare(right.canonicalUrl);
  });

  return { sources, retainedPages };
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function requireElacheeFetchUrl(value: string): string {
  const canonical = canonicalizeElacheeUrl(value);
  if (!canonical) {
    throw new Error("Refusing to fetch or follow a URL outside Elachee website.");
  }
  return canonical;
}

export function isCrawlableUrl(value: string): boolean {
  const canonical = canonicalizeElacheeUrl(value);
  if (!canonical) return false;
  const url = new URL(canonical);
  return (
    !BLOCKED_PATH.test(url.pathname) &&
    !BLOCKED_EXTENSION.test(url.pathname) &&
    !/%20/i.test(url.pathname)
  );
}

const CALENDAR_EVENT_PATH = /^\/calendar\//;
const CALENDAR_PAGINATION_LABEL = /^(?:previous|next)\b/i;

// The calendar widget links each recurring-event occurrence to the next and
// previous occurrence with a freshly generated slug, so following those
// specific links walks an effectively unbounded chain of near-duplicate
// per-date pages and starves the crawl budget for real site content.
// Discovering calendar pages from the listing page (or elsewhere) is fine;
// only this same-event Previous/Next chain is excluded.
export function isCalendarPaginationLink(url: string, label: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  return CALENDAR_EVENT_PATH.test(pathname) && CALENDAR_PAGINATION_LABEL.test(label.trim());
}

const CALENDAR_EVENT_DATE_PATTERN = /\b[A-Z][a-z]+day, ([A-Z][a-z]+ \d{1,2}, \d{4})\b/;

export function parseCalendarEventDate(text: string): Date | undefined {
  const match = text.match(CALENDAR_EVENT_DATE_PATTERN);
  if (!match) return undefined;
  const parsed = new Date(`${match[1]} UTC`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

// The calendar's own listing page links directly to every individual
// occurrence of a recurring event (e.g. dozens of separately-slugged "Free
// GED Classes" dates), not only through Previous/Next pagination. Indexing
// every date of a routine recurring activity adds no retrieval value and
// crowds out the crawl budget for real site content, so only the occurrence
// closest to the crawl date (preferring the nearest upcoming one) is kept
// per distinct recurring-event title.
export function collapseRecurringCalendarOccurrences(
  sources: WebsiteSource[],
  now = new Date(),
): WebsiteSource[] {
  const groups = new Map<string, WebsiteSource[]>();
  const other: WebsiteSource[] = [];
  for (const source of sources) {
    let pathname: string;
    try {
      pathname = new URL(source.canonicalUrl).pathname;
    } catch {
      other.push(source);
      continue;
    }
    if (!CALENDAR_EVENT_PATH.test(pathname)) {
      other.push(source);
      continue;
    }
    const group = groups.get(source.title);
    if (group) group.push(source);
    else groups.set(source.title, [source]);
  }

  const collapsed: WebsiteSource[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      collapsed.push(group[0]);
      continue;
    }
    const dated = group
      .map((source) => ({ source, date: parseCalendarEventDate(source.text) }))
      .filter(
        (item): item is { source: WebsiteSource; date: Date } => item.date !== undefined,
      );
    if (dated.length === 0) {
      collapsed.push(group[0]);
      continue;
    }
    const future = dated
      .filter((item) => item.date.getTime() >= now.getTime())
      .sort((a, b) => a.date.getTime() - b.date.getTime());
    const past = dated
      .filter((item) => item.date.getTime() < now.getTime())
      .sort((a, b) => b.date.getTime() - a.date.getTime());
    collapsed.push((future[0] ?? past[0]).source);
  }

  return [...other, ...collapsed];
}

export function parseRobotsTxt(value: string): RobotsRules {
  const rules: RobotsRules = { allows: [], disallows: [], sitemaps: [] };
  let applies = false;
  for (const rawLine of value.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const content = line.slice(separator + 1).trim();
    if (key === "user-agent") {
      const agent = content.toLowerCase();
      applies = agent === "*" || USER_AGENT.toLowerCase().includes(agent);
    } else if (key === "allow" && applies && content) {
      rules.allows.push(content);
    } else if (key === "disallow" && applies && content) {
      rules.disallows.push(content);
    } else if (key === "sitemap" && content) {
      rules.sitemaps.push(content);
    }
  }
  return rules;
}

export function isAllowedByRobots(url: string, rules: RobotsRules): boolean {
  const pathname = new URL(url).pathname;
  const matchingAllow = rules.allows
    .filter((rule) => pathname.startsWith(rule))
    .sort((a, b) => b.length - a.length)[0];
  const matchingDisallow = rules.disallows
    .filter((rule) => pathname.startsWith(rule))
    .sort((a, b) => b.length - a.length)[0];
  if (!matchingDisallow) return true;
  return Boolean(matchingAllow && matchingAllow.length >= matchingDisallow.length);
}

export function sourceIdForUrl(url: string): string {
  const parsed = new URL(url);
  const rawSlug =
    parsed.pathname
      .split("/")
      .filter(Boolean)
      .join("-")
      .replace(/[^a-z0-9-]+/gi, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "home";
  const suffix = createHash("sha256").update(url).digest("hex").slice(0, 8);
  // The verifier permits source IDs up to 121 characters. Keep the readable
  // portion bounded while retaining a URL-derived hash so long recurring-event
  // paths remain deterministic and distinct.
  const maxSlugLength = 121 - "web--".length - suffix.length;
  const slug = rawSlug.slice(0, maxSlugLength).replace(/-+$/g, "") || "page";
  return `web-${slug}-${suffix}`;
}

function normalizedText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractWebsiteSource(
  html: string,
  requestedUrl: string,
  fetchedAt: string,
): WebsiteSource | undefined {
  const $ = load(html);
  const requestedCanonical = canonicalizeElacheeUrl(requestedUrl);
  if (!requestedCanonical) return undefined;
  const declaredCanonical = $("link[rel='canonical']").attr("href");
  const canonicalUrl =
    (declaredCanonical && canonicalizeElacheeUrl(declaredCanonical)) ||
    requestedCanonical;

  $(
    "script, style, noscript, template, iframe, svg, canvas, nav, footer, header, form, [aria-hidden='true'], .cookie, .cookies, .newsletter, .social-share",
  ).remove();

  const root = $("main").first().length
    ? $("main").first()
    : $("article").first().length
      ? $("article").first()
      : $("body").first();
  const title = redactNonElacheePhoneNumbers(
    normalizedText(
      $("meta[property='og:title']").attr("content") ||
        $("title").text() ||
        root.find("h1").first().text() ||
        "Elachee",
    ),
  );
  const headings = root
    .find("h1, h2, h3")
    .toArray()
    .map((element) =>
      redactNonElacheePhoneNumbers(normalizedText($(element).text())),
    )
    .filter(Boolean)
    .slice(0, 40);

  const links = root
    .find("a[href]")
    .toArray()
    .flatMap((anchor) => {
      const href = $(anchor).attr("href");
      if (!href) return [];
      let absolute: string;
      try {
        absolute = new URL(href, canonicalUrl).toString();
      } catch {
        return [];
      }
      const url = canonicalizeElacheeUrl(absolute);
      if (!url) return [];
      const label = redactNonElacheePhoneNumbers(
        normalizedText($(anchor).text()),
      );
      return [{ label: label || url, url }];
    })
    .filter(
      (link, index, values) =>
        values.findIndex(
          (candidate) => candidate.url === link.url && candidate.label === link.label,
        ) === index,
    )
    .slice(0, 100);

  const blocks = root
    .find("h1, h2, h3, h4, p, li, dt, dd, address")
    .toArray()
    .map((element) => normalizedText($(element).text()))
    .filter((text) => text.length > 1);
  const text = redactNonElacheePhoneNumbers(normalizedText(blocks.join("\n")));
  if (text.length < 80) return undefined;

  return {
    id: sourceIdForUrl(canonicalUrl),
    title,
    canonicalUrl,
    fetchedAt,
    text,
    headings,
    links,
    sourceType: "official_website",
  };
}

async function fetchWithRetry(url: string): Promise<Response> {
  const requestUrl = requireElacheeFetchUrl(url);
  let lastError: unknown;
  let lastResponse: Response | undefined;
  for (let attempt = 0; attempt < REQUEST_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let retryAfterMs: number | undefined;
    try {
      const response = await fetch(requestUrl, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.5",
        },
        redirect: "follow",
        signal: controller.signal,
      });
      requireElacheeFetchUrl(response.url);
      if (!isRetryableStatus(response.status)) return response;
      // Rate limiting / transient blocking (429, 403 from a WAF, 5xx):
      // back off and try again instead of counting the page as failed.
      lastResponse = response;
      lastError = new Error(`HTTP ${response.status}`);
      retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      await response.body?.cancel().catch(() => undefined);
    } catch (error: unknown) {
      lastError = error;
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < REQUEST_ATTEMPTS - 1) {
      const backoffMs = RETRY_BASE_DELAY_MS * 2 ** attempt;
      const delayMs = Math.min(
        Math.max(retryAfterMs ?? 0, backoffMs),
        MAX_RETRY_DELAY_MS,
      );
      const reason = lastError instanceof Error ? describeError(lastError) : "Request failed";
      diagnostics.retries.push({
        url,
        result: `attempt ${attempt + 1}/${REQUEST_ATTEMPTS}: ${reason}; retrying in ${Math.round(delayMs / 1000)}s`,
      });
      process.stderr.write(`Retrying ${url} (${reason}) in ${Math.round(delayMs / 1000)}s\n`);
      await sleep(delayMs);
    }
  }
  // A final non-OK HTTP response is returned so the caller records its status.
  if (lastResponse) return lastResponse;
  throw lastError instanceof Error ? lastError : new Error("Request failed");
}

/** Includes the underlying network cause (e.g. ECONNRESET, ENOTFOUND, timeout). */
export function describeError(error: Error): string {
  if (error.name === "AbortError") return `Timed out after ${REQUEST_TIMEOUT_MS / 1000}s`;
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as Error & { code?: string }).code;
    return `${error.message} (${code ? `${code}: ` : ""}${cause.message})`;
  }
  return error.message;
}

export function isRetryableStatus(status: number): boolean {
  return status === 403 || status === 408 || status === 429 || status >= 500;
}

export function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function discoverSitemapUrls(
  initialSitemaps: string[],
  maxCandidates: number,
): Promise<string[]> {
  const sitemapQueue = initialSitemaps;
  const visitedSitemaps = new Set<string>();
  const pageUrls = new Set<string>();

  while (
    sitemapQueue.length > 0 &&
    visitedSitemaps.size < 12 &&
    pageUrls.size < maxCandidates
  ) {
    const sitemapUrl = sitemapQueue.shift();
    if (!sitemapUrl || visitedSitemaps.has(sitemapUrl)) continue;
    visitedSitemaps.add(sitemapUrl);
    try {
      const response = await fetchWithRetry(sitemapUrl);
      if (!response.ok) {
        diagnostics.discovery.push({ url: sitemapUrl, result: `HTTP ${response.status}` });
        continue;
      }
      const xml = await response.text();
      const $ = load(xml, { xmlMode: true });
      const locations = $("loc")
        .toArray()
        .map((element) => $(element).text().trim())
        .filter(Boolean);
      diagnostics.discovery.push({
        url: sitemapUrl,
        result: `HTTP ${response.status}, ${locations.length} <loc> entries`,
      });
      if ($("sitemapindex").length > 0) {
        sitemapQueue.push(
          ...locations.filter((url) => canonicalizeElacheeUrl(url) !== undefined),
        );
      } else {
        for (const url of locations) {
          const canonical = canonicalizeElacheeUrl(url);
          if (canonical && isCrawlableUrl(canonical)) pageUrls.add(canonical);
          if (pageUrls.size >= maxCandidates) break;
        }
      }
    } catch (error: unknown) {
      // Sitemap discovery is optional; the same-origin link crawl continues.
      diagnostics.discovery.push({
        url: sitemapUrl,
        result: error instanceof Error ? describeError(error) : "Request failed",
      });
    } finally {
      await sleep(REQUEST_DELAY_MS);
    }
  }
  return [...pageUrls];
}

function pageMarkdown(source: WebsiteSource): string {
  const links = source.links
    .map((link) => `- ${link.label}: ${link.url}`)
    .join("\n");
  return [
    `# ${source.title}`,
    "",
    `Source ID: ${source.id}`,
    `Source type: ${source.sourceType}`,
    `Canonical URL: ${source.canonicalUrl}`,
    `Fetched at: ${source.fetchedAt}`,
    "",
    "## Page content",
    "",
    source.text,
    ...(links ? ["", "## Relevant links", "", links] : []),
    "",
  ].join("\n");
}

export async function crawlWebsite(
  maxPages = DEFAULT_MAX_PAGES,
  previousSources: WebsiteSource[] = [],
  approvedRemovalUrls: ReadonlySet<string> = new Set(),
) {
  const robotsUrl = `${ELACHEE.canonicalOrigin}/robots.txt`;
  let robots: RobotsRules = { allows: [], disallows: [], sitemaps: [] };
  try {
    const robotsResponse = await fetchWithRetry(robotsUrl);
    if (robotsResponse.ok) robots = parseRobotsTxt(await robotsResponse.text());
    diagnostics.discovery.push({
      url: robotsUrl,
      result: `HTTP ${robotsResponse.status}${
        robotsResponse.ok
          ? `, ${robots.disallows.length} disallow rule(s): ${robots.disallows.join(" ") || "none"}`
          : ""
      }`,
    });
  } catch (error: unknown) {
    // An unavailable robots file is treated as allowing public pages.
    diagnostics.discovery.push({
      url: robotsUrl,
      result: error instanceof Error ? describeError(error) : "Request failed",
    });
  }

  const sitemapSeeds = [
    ...robots.sitemaps,
    `${ELACHEE.canonicalOrigin}/sitemap.xml`,
    `${ELACHEE.canonicalOrigin}/wp-sitemap.xml`,
    `${ELACHEE.canonicalOrigin}/sitemap_index.xml`,
  ].filter((value, index, values) => values.indexOf(value) === index);
  const sitemapUrls = await discoverSitemapUrls(sitemapSeeds, maxPages * 3);
  const previousUrls = previousSources.map((source) => source.canonicalUrl);
  const queue = [
    ...new Set(
      [...previousUrls, ...SEED_URLS, ...sitemapUrls]
        .map(canonicalizeElacheeUrl)
        .filter(
          (url): url is string =>
            Boolean(url) && !approvedRemovalUrls.has(String(url)),
        ),
    ),
  ];
  const visited = new Set<string>();
  const queued = new Set(queue);
  const contentHashes = new Map<string, string>();
  const previousByUrl = new Map(
    previousSources.map((source) => [source.canonicalUrl, source]),
  );
  const sources: WebsiteSource[] = [];
  const failedPages: CrawlPageNote[] = [];
  const duplicatePages: Array<{ url: string; duplicateOf: string }> = [];
  const blockedPages: string[] = [];

  while (queue.length > 0 && sources.length < maxPages) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    if (!isCrawlableUrl(current) || !isAllowedByRobots(current, robots)) {
      blockedPages.push(current);
      continue;
    }

    try {
      const response = await fetchWithRetry(current);
      if (!response.ok) {
        failedPages.push({ url: current, reason: `HTTP ${response.status}` });
        continue;
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() || "";
      if (!contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
        failedPages.push({ url: current, reason: `Unsupported content type: ${contentType || "unknown"}` });
        continue;
      }
      const finalUrl = canonicalizeElacheeUrl(response.url) || current;
      const extractedSource = extractWebsiteSource(
        await response.text(),
        finalUrl,
        new Date().toISOString(),
      );
      if (!extractedSource) {
        failedPages.push({ url: current, reason: "No meaningful public page content found" });
        continue;
      }
      const source = preserveUnchangedFetchedAt(
        extractedSource,
        previousByUrl.get(extractedSource.canonicalUrl),
      );
      if (
        hasSuspiciousContentLoss(
          previousByUrl.get(extractedSource.canonicalUrl),
          source,
        )
      ) {
        failedPages.push({
          url: current,
          reason:
            "Extracted content looked incomplete; previous approved content was retained.",
        });
        continue;
      }

      const hash = createHash("sha256").update(source.text).digest("hex");
      const duplicateOf = contentHashes.get(hash);
      if (duplicateOf) {
        duplicatePages.push({ url: current, duplicateOf });
        if (
          previousByUrl.has(source.canonicalUrl) &&
          !sources.some(
            (candidate) => candidate.canonicalUrl === source.canonicalUrl,
          )
        ) {
          sources.push(source);
        }
      } else {
        contentHashes.set(hash, source.canonicalUrl);
        if (
          !sources.some(
            (candidate) => candidate.canonicalUrl === source.canonicalUrl,
          )
        ) {
          sources.push(source);
        }
      }

      for (const link of source.links) {
        if (
          !queued.has(link.url) &&
          !visited.has(link.url) &&
          !approvedRemovalUrls.has(link.url) &&
          isCrawlableUrl(link.url) &&
          !isCalendarPaginationLink(link.url, link.label)
        ) {
          queued.add(link.url);
          queue.push(link.url);
        }
      }
    } catch (error: unknown) {
      failedPages.push({
        url: current,
        reason: error instanceof Error ? describeError(error) : "Request failed",
      });
    } finally {
      // Runs even when a branch above `continue`s, so failed pages are
      // throttled too instead of being fetched back to back.
      await sleep(REQUEST_DELAY_MS);
    }
  }

  const merged = mergePreviouslyApprovedSources({
    currentSources: sources,
    previousSources,
    failedPages,
    blockedPages,
    approvedRemovalUrls,
    maxPages,
  });
  // Collapse after merging retained pages too, so recurring-event bloat that
  // was already carried over from a previous run (before this rule existed,
  // or simply not re-fetched this run) is trimmed down just as much as
  // freshly discovered occurrences.
  const collapsedSources = collapseRecurringCalendarOccurrences(merged.sources);
  const approvedRemovedPages = previousSources
    .map((source) => source.canonicalUrl)
    .filter((url) => approvedRemovalUrls.has(url));

  return {
    sources: collapsedSources,
    report: {
      startedFrom: ELACHEE.canonicalOrigin,
      crawledAt: new Date().toISOString(),
      maxPages,
      indexedPages: collapsedSources.map((source) => ({
        id: source.id,
        title: source.title,
        url: source.canonicalUrl,
        fetchedAt: source.fetchedAt,
      })),
      failedPages,
      duplicatePages,
      blockedPages,
      retainedPages: merged.retainedPages,
      approvedRemovedPages,
      totalIndexed: collapsedSources.length,
    },
  };
}

export function summarizeFailureReasons(
  failedPages: CrawlPageNote[],
): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const failure of failedPages) {
    counts.set(failure.reason, (counts.get(failure.reason) ?? 0) + 1);
  }
  return [...counts]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

async function reportCrawlDiagnostics(
  report: Awaited<ReturnType<typeof crawlWebsite>>["report"],
  error?: unknown,
): Promise<void> {
  const fetched = report.totalIndexed - report.retainedPages.length;
  const reasons = summarizeFailureReasons(report.failedPages);
  const outcome = error
    ? `FAILED: ${error instanceof Error ? error.message : String(error)}`
    : "OK";
  const lines = [
    `Crawl result: ${outcome}`,
    `Pages fetched: ${fetched}, failed: ${report.failedPages.length}, retained from last crawl: ${report.retainedPages.length}, robots-blocked: ${report.blockedPages.length}, retried requests: ${diagnostics.retries.length}`,
    "Discovery:",
    ...diagnostics.discovery.map((note) => `  ${note.url} — ${note.result}`),
  ];
  if (reasons.length > 0) {
    lines.push(
      "Failures by reason:",
      ...reasons.map(({ reason, count }) => `  ${count} × ${reason}`),
      "Failed pages:",
      ...report.failedPages.map((failure) => `  ${failure.url} — ${failure.reason}`),
    );
  }
  if (error || report.failedPages.length > 0 || diagnostics.retries.length > 0) {
    process.stderr.write(`${lines.join("\n")}\n`);
  }

  const diagnosticsPath = process.env.CRAWL_DIAGNOSTICS_PATH;
  if (diagnosticsPath) {
    await mkdir(path.dirname(diagnosticsPath), { recursive: true });
    await writeFile(
      diagnosticsPath,
      `${JSON.stringify(
        {
          outcome,
          crawledAt: report.crawledAt,
          counts: {
            fetched,
            failed: report.failedPages.length,
            retained: report.retainedPages.length,
            blocked: report.blockedPages.length,
            retries: diagnostics.retries.length,
          },
          failuresByReason: reasons,
          discovery: diagnostics.discovery,
          failedPages: report.failedPages,
          retries: diagnostics.retries,
          retainedPages: report.retainedPages,
          blockedPages: report.blockedPages,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath && (error || report.failedPages.length > 0)) {
    const cell = (value: string) => value.replace(/\|/g, "\\|");
    const summary = [
      `### Website crawl ${error ? "failed" : "completed with page failures"}`,
      "",
      `**${cell(outcome)}**`,
      "",
      `Fetched ${fetched} · failed ${report.failedPages.length} · retained ${report.retainedPages.length} · robots-blocked ${report.blockedPages.length} · retried requests ${diagnostics.retries.length}`,
      "",
      "| Discovery URL | Result |",
      "| --- | --- |",
      ...diagnostics.discovery.map((note) => `| ${cell(note.url)} | ${cell(note.result)} |`),
      "",
      ...(reasons.length > 0
        ? [
            "| Failure reason | Pages |",
            "| --- | --- |",
            ...reasons.map(({ reason, count }) => `| ${cell(reason)} | ${count} |`),
            "",
            "<details><summary>Failed pages</summary>",
            "",
            ...report.failedPages.map(
              (failure) => `- ${failure.url} — ${cell(failure.reason)}`,
            ),
            "",
            "</details>",
            "",
          ]
        : []),
    ];
    await appendFile(summaryPath, `${summary.join("\n")}\n`, "utf8");
  }
}

async function main() {
  const maxArgument = process.argv.find((argument) => argument.startsWith("--max-pages="));
  const requestedMax = maxArgument
    ? Number(maxArgument.slice("--max-pages=".length))
    : DEFAULT_MAX_PAGES;
  const maxPages = Number.isFinite(requestedMax)
    ? Math.min(150, Math.max(1, Math.floor(requestedMax)))
    : DEFAULT_MAX_PAGES;
  const root = process.cwd();
  const outputDir = path.resolve(root, "knowledge/generated");
  const websiteDir = path.join(outputDir, "website");
  let previousSources: WebsiteSource[] = [];
  let approvedRemovalUrls = new Set<string>();
  try {
    const previousValue: unknown = JSON.parse(
      await readFile(path.join(outputDir, "crawl-data.json"), "utf8"),
    );
    if (Array.isArray(previousValue)) {
      previousSources = previousValue.filter(isWebsiteSource);
    }
  } catch (error: unknown) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      (error as Error & { code?: string }).code !== "ENOENT"
    ) {
      throw error;
    }
  }
  try {
    const removalValue: unknown = JSON.parse(
      await readFile(
        path.resolve(root, "knowledge/source/approved-removals.json"),
        "utf8",
      ),
    );
    approvedRemovalUrls = parseApprovedRemovalUrls(removalValue);
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as Error & { code?: string }).code === "ENOENT"
    ) {
      throw new Error(
        "knowledge/source/approved-removals.json is missing; refusing to infer removals.",
      );
    }
    throw error;
  }
  const { sources, report } = await crawlWebsite(
    maxPages,
    previousSources,
    approvedRemovalUrls,
  );
  try {
    assertSafeCrawlSnapshot(sources, report);
  } catch (error: unknown) {
    await reportCrawlDiagnostics(report, error);
    throw error;
  }
  await reportCrawlDiagnostics(report);

  await rm(websiteDir, { recursive: true, force: true });
  await mkdir(websiteDir, { recursive: true });
  await Promise.all(
    sources.map((source) =>
      writeFile(
        path.join(websiteDir, `${source.id}.md`),
        pageMarkdown(source),
        "utf8",
      ),
    ),
  );
  await Promise.all([
    writeFile(
      path.join(outputDir, "crawl-data.json"),
      `${JSON.stringify(sources, null, 2)}\n`,
      "utf8",
    ),
    writeFile(
      path.join(outputDir, "crawl-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    ),
    writeFile(
      path.join(outputDir, "crawl-health.json"),
      `${JSON.stringify(crawlHealthSnapshot(report), null, 2)}\n`,
      "utf8",
    ),
  ]);
  process.stdout.write(
    `Indexed ${sources.length} public HTML pages from ${ELACHEE.canonicalOrigin}.\n`,
  );
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedPath) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown crawl error";
    process.stderr.write(`Website crawl failed: ${message}\n`);
    process.exitCode = 1;
  });
}

