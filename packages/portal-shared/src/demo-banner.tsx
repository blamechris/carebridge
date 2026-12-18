import type { CSSProperties } from "react";

/**
 * Value of NEXT_PUBLIC_CAREBRIDGE_DEMO that turns the banner on. The demo
 * launcher (`pnpm demo`) sets it when it builds the portals; nothing else does.
 */
export const DEMO_FLAG_VALUE = "synthetic";

// Solid dark amber behind white text: contrast ratio is above 8:1 (WCAG AA
// requires 4.5:1). Plain in-flow block, not fixed or sticky, so it never
// covers the skip link, focused controls or page content.
const bannerStyle: CSSProperties = {
  backgroundColor: "#7a3e00",
  color: "#ffffff",
  borderBottom: "1px solid #ffb86b",
  padding: "0.5rem 1rem",
  fontSize: "0.875rem",
  lineHeight: 1.4,
  textAlign: "center",
};

export interface DemoBannerProps {
  /**
   * Defaults to the build-time NEXT_PUBLIC_CAREBRIDGE_DEMO flag. Exposed so
   * tests (and any caller) can state the mode explicitly.
   */
  flag?: string | undefined;
  /** Layout-specific spacing (for example a bottom margin); merged over the defaults. */
  style?: CSSProperties;
}

/**
 * Visible, non-dismissible "Demo: synthetic data" marker for both portals.
 * Renders nothing unless the demo flag is set. A real <section> with an
 * accessible name is exposed as a region landmark, so screen reader users
 * can find it; it carries no close control by design.
 */
export function DemoBanner({
  flag = process.env.NEXT_PUBLIC_CAREBRIDGE_DEMO,
  style,
}: DemoBannerProps = {}) {
  if (flag !== DEMO_FLAG_VALUE) return null;
  return (
    <section aria-label="Demo notice" data-demo-banner style={{ ...bannerStyle, ...style }}>
      <strong>Demo: synthetic data.</strong> Every patient, clinician and
      record here is made up. Do not enter real information.
    </section>
  );
}
