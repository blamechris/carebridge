/**
 * Static guard: signed-out pages have no sidebar, so the content column must
 * drop its sidebar-width left margin there. Without this rule the sign-in card
 * sits off-centre, pushed right by an empty gutter. The rule keys on a class
 * the sign-in page renders, not on the sidebar's absence, so signed-in pages
 * keep a stable gutter while the session is restored.
 *
 * jsdom does not apply stylesheets or evaluate `:has()`, so, like
 * responsive-breakpoints.test.ts, this checks the rule and the class exist.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(__dirname, path), "utf8");
const css = read("../../app/globals.css");
const loginSource = read("../../app/login/page.tsx");

/** Body of the first rule whose selector is exactly `selector`. */
function ruleBody(selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*");
  // The selector starts the file, follows a closing brace, or follows a comment.
  const match = css.match(new RegExp(`(^|\\}|\\*/)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[2] : null;
}

describe("clinician-portal content column on signed-out pages", () => {
  it("keeps the sidebar gutter by default", () => {
    expect(ruleBody(".main-content")).toMatch(/margin-left:\s*var\(--sidebar-width\)/);
  });

  it("drops the gutter on a signed-out page", () => {
    expect(ruleBody(".app-layout:has(.signed-out-page) > .main-content")).toMatch(
      /margin-left:\s*0\s*;/,
    );
  });

  it("does not key the gutter on the sidebar's absence", () => {
    expect(css).not.toMatch(/:not\(:has\(\.sidebar\)\)/);
  });

  it("marks the sign-in page as signed out", () => {
    expect(loginSource).toMatch(/className="signed-out-page"/);
  });
});
