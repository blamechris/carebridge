import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { DemoBanner } from "./demo-banner";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("DemoBanner", () => {
  it("renders the synthetic-data notice when the flag is set", () => {
    render(<DemoBanner flag="synthetic" />);
    const banner = screen.getByRole("region", { name: "Demo notice" });
    expect(banner.textContent).toContain("Demo: synthetic data");
    expect(banner.hasAttribute("data-demo-banner")).toBe(true);
  });

  it("renders nothing without the flag", () => {
    const { container } = render(<DemoBanner flag={undefined} />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByRole("region", { name: "Demo notice" })).toBeNull();
  });

  it("renders nothing for any other flag value", () => {
    const { container } = render(<DemoBanner flag="true" />);
    expect(container.innerHTML).toBe("");
  });

  it("reads NEXT_PUBLIC_CAREBRIDGE_DEMO by default", () => {
    vi.stubEnv("NEXT_PUBLIC_CAREBRIDGE_DEMO", "synthetic");
    render(<DemoBanner />);
    expect(screen.getByRole("region", { name: "Demo notice" })).toBeTruthy();
    cleanup();
    vi.stubEnv("NEXT_PUBLIC_CAREBRIDGE_DEMO", "");
    const { container } = render(<DemoBanner />);
    expect(container.innerHTML).toBe("");
  });

  it("cannot be dismissed: no buttons or links inside", () => {
    render(<DemoBanner flag="synthetic" />);
    const banner = screen.getByRole("region", { name: "Demo notice" });
    expect(banner.querySelector("button, a, [tabindex]")).toBeNull();
  });
});
