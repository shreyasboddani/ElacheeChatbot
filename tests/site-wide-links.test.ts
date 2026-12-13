import { describe, expect, it } from "vitest";

import {
  siteWideLinkUrls,
  websiteMarkdown,
} from "../scripts/prepare-knowledge";
import type { WebsiteSource } from "../src/lib/knowledge/types";

const menu = [
  { label: "Visit", url: "https://elachee.org/visit" },
  { label: "Floating Classroom", url: "https://elachee.org/field-trips-archive/floating-classroom" },
];

function page(slug: string, extraLinks: WebsiteSource["links"] = []): WebsiteSource {
  return {
    id: `web-${slug || "home"}`,
    title: slug || "Home",
    canonicalUrl: `https://elachee.org/${slug}`,
    fetchedAt: "2026-12-01T00:00:00.000Z",
    text: `Content for ${slug || "home"}.`,
    headings: [],
    links: [...menu, ...extraLinks],
    sourceType: "official_website",
  } as WebsiteSource;
}

const pageSpecific = { label: "Book a trip", url: "https://elachee.org/book-trip" };
const sources = [
  page(""),
  page("a", [pageSpecific]),
  page("b"),
  page("c"),
  page("d"),
  page("e"),
];

describe("site-wide menu links", () => {
  it("detects links that appear on most pages", () => {
    expect([...siteWideLinkUrls(sources)].sort()).toEqual(menu.map((l) => l.url).sort());
  });

  it("keeps only page-specific links on regular pages", () => {
    const markdown = websiteMarkdown(sources[1], siteWideLinkUrls(sources));
    expect(markdown).toContain(pageSpecific.url);
    expect(markdown).not.toContain("floating-classroom");
  });

  it("keeps the menu links once, on the homepage", () => {
    const markdown = websiteMarkdown(sources[0], siteWideLinkUrls(sources));
    for (const link of menu) expect(markdown).toContain(`- ${link.label}: ${link.url}`);
  });

  it("does not treat links as site-wide on a tiny crawl", () => {
    expect(siteWideLinkUrls(sources.slice(0, 3)).size).toBe(0);
  });
});
