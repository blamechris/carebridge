import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { state, replace, push } = vi.hoisted(() => ({
  state: { isAuthenticated: false, hydrated: true, verifying: false },
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push, back: vi.fn() }),
}));

vi.mock("@carebridge/portal-shared/auth", () => ({
  useAuth: () => ({ ...state, setSession: vi.fn() }),
}));

vi.mock("@/lib/trpc", () => ({
  trpcVanilla: { auth: { login: { mutate: vi.fn() }, mfaCompleteLogin: { mutate: vi.fn() } } },
}));

import LoginPage from "../../app/login/page";

describe("clinician login page for an already signed-in clinician", () => {
  beforeEach(() => {
    state.isAuthenticated = false;
    replace.mockClear();
    push.mockClear();
  });

  afterEach(() => cleanup());

  it("sends a verified signed-in clinician to the dashboard", () => {
    state.isAuthenticated = true;
    render(<LoginPage />);
    expect(replace).toHaveBeenCalledWith("/");
  });

  it("shows the sign-in form and stays put when not signed in", () => {
    render(<LoginPage />);
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("redirects once the session check completes, not before", () => {
    const { rerender } = render(<LoginPage />);
    expect(replace).not.toHaveBeenCalled();
    state.isAuthenticated = true;
    rerender(<LoginPage />);
    expect(replace).toHaveBeenCalledWith("/");
  });
});
