import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SupportPage from "../app/support/page";

describe("support page", () => {
  const html = renderToStaticMarkup(createElement(SupportPage));

  it("renders every required deep-link target and navigation link", () => {
    for (const anchor of [
      "setup",
      "troubleshooting",
      "manage",
      "privacy",
      "contact",
    ]) {
      expect(html).toContain(`<section id="${anchor}"`);
      expect(html).toContain(`href="#${anchor}"`);
    }
  });

  it("publishes a real support email rather than a placeholder", () => {
    const emails = [...html.matchAll(/href="mailto:([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(emails).toEqual(["support@ardabot.ai"]);
    for (const email of emails) {
      expect(email).not.toMatch(/PLACEHOLDER|TODO/i);
    }
    expect(html).toContain("within 2 business days");
  });

  it("uses native disclosure controls and includes policy information and omits version", () => {
    expect(html.match(/<details>/g)).toHaveLength(5);
    expect(html.match(/<summary>/g)).toHaveLength(5);
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/terms"');
    expect(html).not.toContain("Version ");
    expect(html).toContain('dateTime="2026-10-14"');
    expect(html).toContain("Muse: coming soon");
  });
});
