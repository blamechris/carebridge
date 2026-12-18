/**
 * @vitest-environment jsdom
 *
 * Structural checks for the skip link and its programmatically focusable
 * main landmark. Issue #916 tracks keyboard activation in a real browser.
 *
 * The RootLayout renders <html>/<body>, which React Testing Library cannot
 * mount inside a jsdom document directly, so we import the layout module
 * and invoke its exported default against a minimal child, then walk the
 * resulting element tree.
 */
import React from "react";
import { describe, it, expect, vi } from "vitest";

// Mock Providers so we don't pull tRPC / auth context during a pure
// structural test of the layout tree.
vi.mock("../../app/providers", () => ({
  Providers: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// Mock Sidebar so we don't pull next/navigation hooks during this render.
vi.mock("../../app/sidebar", () => ({
  Sidebar: () => <nav data-testid="sidebar">sidebar</nav>,
}));

import { DemoBanner } from "@carebridge/portal-shared/demo-banner";
import RootLayout from "../../app/layout";

type LayoutElement = React.ReactElement<{
  children?: React.ReactNode;
  href?: string;
  id?: string;
  tabIndex?: number;
}>;

/**
 * Recursively collect every React element in the tree into a flat array so
 * we can reason about ordering and attributes without mounting a full DOM.
 */
function flatten(node: React.ReactNode): LayoutElement[] {
  const out: LayoutElement[] = [];
  const visit = (n: React.ReactNode) => {
    if (n == null || typeof n === "boolean") return;
    if (Array.isArray(n)) {
      n.forEach(visit);
      return;
    }
    if (typeof n === "object" && "type" in n) {
      const element = n as LayoutElement;
      out.push(element);
      const children = element.props?.children;
      if (children !== undefined) visit(children);
    }
  };
  visit(node);
  return out;
}

describe("clinician-portal RootLayout skip navigation", () => {
  const tree = RootLayout({ children: <div data-testid="page-children" /> });
  const elements = flatten(tree);

  it("renders a skip link whose href targets #main-content", () => {
    const skipLink = elements.find(
      (el) => el.type === "a" && el.props?.href === "#main-content",
    );
    expect(skipLink).toBeDefined();
    expect(String(skipLink?.props?.children)).toMatch(/skip to main content/i);
  });

  it("renders the main-content target with programmatic focus enabled", () => {
    const mainEl = elements.find(
      (el) => el.type === "main" && el.props?.id === "main-content",
    );
    expect(mainEl).toBeDefined();
    expect(mainEl?.props?.tabIndex).toBe(-1);
  });

  it("places the skip link before the <main> element in source order", () => {
    const skipIdx = elements.findIndex(
      (el) => el.type === "a" && el.props?.href === "#main-content",
    );
    const mainIdx = elements.findIndex(
      (el) => el.type === "main" && el.props?.id === "main-content",
    );
    expect(skipIdx).toBeGreaterThanOrEqual(0);
    expect(mainIdx).toBeGreaterThan(skipIdx);
  });

  it("mounts the demo banner after the skip link so the skip link stays first", () => {
    const skipIdx = elements.findIndex(
      (el) => el.type === "a" && el.props?.href === "#main-content",
    );
    const bannerIdx = elements.findIndex((el) => el.type === DemoBanner);
    expect(bannerIdx).toBeGreaterThan(skipIdx);
  });
});
