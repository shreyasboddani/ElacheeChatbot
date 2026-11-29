import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import {
  collapseRecurringCalendarOccurrences,
  extractWebsiteSource,
  isAllowedByRobots,
  isCalendarPaginationLink,
  describeError,
  isCrawlableUrl,
  isRetryableStatus,
  parseApprovedRemovalUrls,
  parseRetryAfterMs,
  parseRobotsTxt,
  summarizeFailureReasons,
} from "../scripts/crawl-website";
import { hasConflictingVisitorCenterHours } from "../src/lib/knowledge/schedule-conflicts";
import type { WebsiteSource } from "../src/lib/knowledge/types";
import {
  containsNonElacheePhoneNumber,
  redactNonElacheePhoneNumbers,
} from "@/lib/security/phone-numbers";

function calendarSource(
  overrides: Partial<WebsiteSource> & { canonicalUrl: string; title: string; text: string },
): WebsiteSource {
  return {
    id: `web-${overrides.canonicalUrl}`,
    fetchedAt: "2026-08-23T00:00:00.000Z",
    headings: [],
    links: [],
    sourceType: "official_website",
    ...overrides,
  };
}
import { isValidWidgetUrl } from "@/lib/widget/url-validation";
import { parseEmbedPresentation } from "@/lib/widget/presentation";

describe("widget and crawler boundaries", () => {
  it("detects overlapping open and closed weekdays on the visitor page", () => {
    expect(
      hasConflictingVisitorCenterHours({
        canonicalUrl: "https://elachee.org/visit",
        text: [
          "Hours",
          "Mon-Fri: 12 PM - 3 PM",
          "Sat: 10 AM - 4 PM",
          "Sun, Mon & Tues: CLOSED",
          "Admission",
        ].join("\n"),
      }),
    ).toBe(true);
    expect(
      hasConflictingVisitorCenterHours({
        canonicalUrl: "https://elachee.org/visit",
        text: ["Hours", "Wed-Fri: 12 PM - 3 PM", "Sat: 10 AM - 4 PM", "Admission"].join("\n"),
      }),
    ).toBe(false);
    expect(
      hasConflictingVisitorCenterHours({
        canonicalUrl: "https://elachee.org/resources/hours",
        text: "Hours\nMon-Fri: 12 PM - 3 PM\nSun, Mon & Tues: CLOSED",
      }),
    ).toBe(false);
  });

  it("keeps indexed contact numbers limited to Elachee's official number", () => {
    const outsidePhone = ["1", "800", "366", "2661"].join("-");
    expect(containsNonElacheePhoneNumber("Call Elachee at 770-535-1976.")).toBe(
      false,
    );
    expect(containsNonElacheePhoneNumber(`Wildlife hotline: ${outsidePhone}`)).toBe(
      true,
    );
    expect(redactNonElacheePhoneNumbers(`Wildlife hotline: ${outsidePhone}`)).toBe(
      "Wildlife hotline: [phone number omitted]",
    );
  });

  it("redacts outside phone numbers from the daily crawl before indexing", () => {
    const outsidePhone = ["1", "800", "366", "2661"].join("-");
    const source = extractWebsiteSource(
      `<html><head><title>Wildlife advice</title></head><body><main><h1>Wildlife advice at Elachee</h1><p>For additional help with injured wildlife, contact the hotline at ${outsidePhone}. Elachee can provide confirmed visitor information and conservation guidance.</p></main></body></html>`,
      "https://elachee.org/wildlife-advice",
      "2026-09-22T00:00:00.000Z",
    );

    expect(source?.text).toContain("[phone number omitted]");
    expect(containsNonElacheePhoneNumber(source?.text ?? "")).toBe(false);
  });

  it("validates widget URLs and requires HTTPS outside localhost", () => {
    expect(isValidWidgetUrl("https://elachee-chatbot.vercel.app/embed")).toBe(
      true,
    );
    expect(isValidWidgetUrl("http://localhost:3000/embed")).toBe(true);
    expect(isValidWidgetUrl("http://example.com/embed")).toBe(false);
    expect(isValidWidgetUrl("javascript:alert(1)")).toBe(false);
  });

  it("constrains embed options to an allowlist", () => {
    expect(
      parseEmbedPresentation({
        theme: "url(javascript:bad)",
        launcher: "anything",
        position: "center",
      }),
    ).toEqual({
      theme: "light",
      launcherVisible: false,
      position: "bottom-left",
    });
  });

  it("uses the local Elachee logo in the framework-independent launcher", () => {
    const loader = readFileSync("public/widget-loader.js", "utf8");
    expect(loader).toContain("/branding/elachee-logo.png");
    expect(loader).toContain('logoImage.alt = ""');
    expect(loader).toContain("chatbotUrl.origin !== scriptUrl.origin");
    expect(loader).toContain('resizeButton.addEventListener("pointerdown"');
    expect(loader).toContain('resizeButton.addEventListener("keydown"');
    expect(loader).toContain(".el-resize{display:none}");
    expect(loader).toContain('script.getAttribute("data-prompt")');
    expect(loader).toContain('script.getAttribute("data-prompt-text")');
    expect(loader).toContain('iframe.loading = "eager"');
    expect(loader).toContain("Loading Elachee assistant");
    expect(loader).toContain('panel.setAttribute("data-ready", "true")');
    expect(loader).toContain('"elachee-chatbot:close"');
    expect(loader).toContain("event.source !== iframe.contentWindow");
    expect(loader).toContain("event.origin !== chatbotUrl.origin");
    expect(loader).toContain("elachee-chatbot-nudge-seen");
    expect(loader).toContain("nudgeText.textContent = promptText");
    expect(loader).toContain('nudgeAction.addEventListener("click"');
    expect(loader).toContain('nudgeClose.addEventListener("click"');
  });

  it("keeps the crawler on public Elachee HTML routes", () => {
    expect(
      isCrawlableUrl("https://elachee.org/visit/hiking-trails/?utm_source=x"),
    ).toBe(true);
    expect(isCrawlableUrl("https://elachee.org/wp-admin/")).toBe(false);
    expect(isCrawlableUrl("https://example.com/visit/hiking-trails")).toBe(
      false,
    );
    expect(isCrawlableUrl("https://elachee.org/brochure.pdf")).toBe(false);
  });

  it("honors robots allow rules over shorter disallow rules", () => {
    const rules = parseRobotsTxt(
      "User-agent: *\nDisallow: /private\nAllow: /private/public\n",
    );
    expect(
      isAllowedByRobots("https://elachee.org/private/page", rules),
    ).toBe(false);
    expect(
      isAllowedByRobots("https://elachee.org/private/public/info", rules),
    ).toBe(true);
  });

  it("stops following recurring calendar event Previous/Next chains", () => {
    expect(
      isCalendarPaginationLink(
        "https://elachee.org/calendar/free-ged-classes-dh7mh-hc34f-5s5zj-mrzzh-fty3x-ntp9b",
        "Next\nNext\nOctober 5\nFree GED Classes",
      ),
    ).toBe(true);
    expect(
      isCalendarPaginationLink(
        "https://elachee.org/calendar/free-ged-classes-dh7mh-hc34f-5s5zj-mrzzh-fty3x",
        "Previous\nPrevious\nSeptember 28\nFree GED Classes",
      ),
    ).toBe(true);
    expect(
      isCalendarPaginationLink(
        "https://elachee.org/calendar/red-robin-dine-to-donate",
        "Red Robin Dine to Donate",
      ),
    ).toBe(false);
    expect(
      isCalendarPaginationLink("https://elachee.org/calendar", "Back to All Events"),
    ).toBe(false);
    expect(
      isCalendarPaginationLink(
        "https://elachee.org/next-steps",
        "Next",
      ),
    ).toBe(false);
  });

  it("collapses recurring calendar occurrences to the nearest upcoming date", () => {
    const now = new Date("2026-08-23T00:00:00Z");
    const sources = [
      calendarSource({
        canonicalUrl: "https://elachee.org/calendar/free-ged-classes-a",
        title: "Free GED Classes — Elachee",
        text: "Free GED Classes\nWednesday, August 12, 2026\n6:00 PM",
      }),
      calendarSource({
        canonicalUrl: "https://elachee.org/calendar/free-ged-classes-b",
        title: "Free GED Classes — Elachee",
        text: "Free GED Classes\nWednesday, September 2, 2026\n6:00 PM",
      }),
      calendarSource({
        canonicalUrl: "https://elachee.org/calendar/free-ged-classes-c",
        title: "Free GED Classes — Elachee",
        text: "Free GED Classes\nWednesday, August 26, 2026\n6:00 PM",
      }),
      calendarSource({
        canonicalUrl: "https://elachee.org/calendar/red-robin-dine-to-donate",
        title: "Red Robin Dine to Donate — Elachee",
        text: "Red Robin Dine to Donate\nThursday, October 1, 2026\n5:00 PM",
      }),
      calendarSource({
        canonicalUrl: "https://elachee.org/staff",
        title: "Staff — Elachee",
        text: "Non-calendar page content that should pass through untouched.",
      }),
    ];

    const collapsed = collapseRecurringCalendarOccurrences(sources, now);

    expect(collapsed).toHaveLength(3);
    expect(collapsed.map((source) => source.canonicalUrl).sort()).toEqual(
      [
        "https://elachee.org/calendar/free-ged-classes-c",
        "https://elachee.org/calendar/red-robin-dine-to-donate",
        "https://elachee.org/staff",
      ].sort(),
    );
  });

  it("rejects malformed and duplicate removal approvals", () => {
    expect(() => parseApprovedRemovalUrls({ canonicalUrls: "not-an-array" })).toThrow(
      "canonicalUrls array",
    );
    expect(() =>
      parseApprovedRemovalUrls({
        canonicalUrls: [
          "https://elachee.org/contact-us",
          "https://elachee.org/contact-us/",
        ],
      }),
    ).toThrow("Duplicate approved removal");
  });
});

describe("crawler retry policy", () => {
  it("retries rate limiting, transient blocking, and server errors only", () => {
    for (const status of [403, 408, 429, 500, 502, 503]) {
      expect(isRetryableStatus(status)).toBe(true);
    }
    for (const status of [200, 301, 404, 410]) {
      expect(isRetryableStatus(status)).toBe(false);
    }
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs("5")).toBe(5000);
    expect(parseRetryAfterMs("not a date")).toBeUndefined();
    const future = new Date(Date.now() + 10_000).toUTCString();
    expect(parseRetryAfterMs(future)).toBeGreaterThan(0);
  });
});

describe("crawler failure reporting", () => {
  it("groups failed pages by reason, most common first", () => {
    expect(
      summarizeFailureReasons([
        { url: "https://elachee.org/a/", reason: "HTTP 403" },
        { url: "https://elachee.org/b/", reason: "HTTP 429" },
        { url: "https://elachee.org/c/", reason: "HTTP 403" },
      ]),
    ).toEqual([
      { reason: "HTTP 403", count: 2 },
      { reason: "HTTP 429", count: 1 },
    ]);
  });

  it("includes the network cause behind a failed fetch", () => {
    const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    expect(describeError(new TypeError("fetch failed", { cause }))).toBe(
      "fetch failed (ECONNRESET: socket hang up)",
    );
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(describeError(abort)).toMatch(/^Timed out after/);
  });
});
