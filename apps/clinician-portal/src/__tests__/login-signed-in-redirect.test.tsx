import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { state, replace, push, loginMutate } = vi.hoisted(() => ({
  state: { isAuthenticated: false, hydrated: true, verifying: false },
  replace: vi.fn(),
  push: vi.fn(),
  loginMutate: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push, back: vi.fn() }),
}));

vi.mock("@carebridge/portal-shared/auth", () => ({
  useAuth: () => ({ ...state, setSession: vi.fn(async () => undefined) }),
}));

vi.mock("@/lib/trpc", () => ({
  trpcVanilla: {
    auth: {
      login: { mutate: (args: unknown) => loginMutate(args) },
      mfaCompleteLogin: { mutate: vi.fn() },
    },
  },
}));

import LoginPage from "../../app/login/page";

describe("clinician login page for an already signed-in clinician", () => {
  beforeEach(() => {
    state.isAuthenticated = false;
    replace.mockClear();
    push.mockClear();
    loginMutate.mockReset();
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

  it("replaces /login in history after a successful sign-in", async () => {
    loginMutate.mockResolvedValueOnce({
      user: { id: "synthetic-clinician", name: "Synthetic Clinician", email: "c@example.invalid", role: "physician" },
      session: { id: "synthetic-session" },
    });
    const { container } = render(<LoginPage />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "c@example.invalid" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "example" } });
    fireEvent.submit(container.querySelector("form")!);

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/"));
    expect(push).not.toHaveBeenCalled();
  });
});
