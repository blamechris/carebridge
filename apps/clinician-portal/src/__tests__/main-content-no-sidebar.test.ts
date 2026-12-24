/**
 * Static guard: the sidebar is not rendered when signed out, so the content
 * column must drop its sidebar-width left margin then. Without this rule the
 * sign-in card sits off-centre, pushed right by an empty gutter.
 *
 * jsdom does not apply stylesheets or evaluate `:has()`, so, like
 * responsive-breakpoints.test.ts, this checks the rule exists in globals.css.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(__dirname, "../../app/globals.css"), "utf8");
const sidebarSource = readFileSync(resolve(__dirname, "../../app/sidebar.tsx"), "utf8");

describe("clinician-portal content column without a sidebar", () => {
  it("reserves the sidebar width only while a sidebar is present", () => {
    expect(css).toMatch(/\.main-content\s*\{[^}]*margin-left:\s*var\(--sidebar-width\)/);
    expect(css).toMatch(
      /\.app-layout:not\(:has\(\.sidebar\)\)\s*>\s*\.main-content\s*\{[^}]*margin-left:\s*0/,
    );
  });

  it("keys on the class the sidebar actually renders", () => {
    expect(sidebarSource).toMatch(/className=\{`sidebar /);
  });
});
