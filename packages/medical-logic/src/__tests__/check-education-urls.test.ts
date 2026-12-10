/**
 * Unit tests for the URL-rot detector (issue #1151). The HTTP layer is
 * exercised with a stubbed fetch so the suite never touches the network.
 * The cron workflow drives the real-network run on its own schedule.
 */

import { describe, it, expect } from "vitest";
import {
  classifyStatus,
  checkUrl,
  formatReport,
  collectCuratedUrls,
  type Report,
  type UrlCheckResult,
} from "../../scripts/check-education-urls.js";

describe("classifyStatus", () => {
  it("treats 200, 204, 299 as pass", () => {
    expect(classifyStatus(200)).toBe("pass");
    expect(classifyStatus(204)).toBe("pass");
    expect(classifyStatus(299)).toBe("pass");
  });

  it("treats 405 as the HEAD-not-supported sentinel", () => {
    expect(classifyStatus(405)).toBe("retry-with-get");
  });

  it("treats 404 / 500 / leftover 3xx as fail", () => {
    expect(classifyStatus(404)).toBe("fail");
    expect(classifyStatus(500)).toBe("fail");
    expect(classifyStatus(301)).toBe("fail");
  });
});

describe("checkUrl 405 → GET fallback", () => {
  /** Build a fake `fetch` that returns scripted responses, one per call. */
  function scriptedFetch(statuses: number[]): typeof fetch {
    let i = 0;
    return (async () => {
      const status = statuses[i++] ?? 500;
      return new Response(null, { status }) as unknown as Response;
    }) as unknown as typeof fetch;
  }

  it("returns pass on a HEAD 200 without a GET retry", async () => {
    let calls = 0;
    const stub = (async () => {
      calls += 1;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const result = await checkUrl("https://example.test/a", stub);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.method).toBe("HEAD");
    expect(calls).toBe(1);
  });

  it("retries with GET when HEAD returns 405 and succeeds on GET", async () => {
    const stub = scriptedFetch([405, 200]);
    const result = await checkUrl("https://www.heart.org/example", stub);
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.method).toBe("GET");
  });

  it("retries with GET when HEAD returns 405 and still fails on GET", async () => {
    const stub = scriptedFetch([405, 404]);
    const result = await checkUrl("https://example.test/missing", stub);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.method).toBe("GET");
  });

  it.each([403, 404])("does not retry a HEAD %i response", async (status) => {
    let calls = 0;
    const stub = (async () => {
      calls += 1;
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const result = await checkUrl("https://example.test/resource", stub);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(status);
    expect(result.method).toBe("HEAD");
    expect(calls).toBe(1);
  });

  it("surfaces fetch errors (network down, DNS failure) as failures", async () => {
    const stub = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const result = await checkUrl("https://example.invalid/", stub);
    expect(result.ok).toBe(false);
    expect(result.status).toBeNull();
    expect(result.reason).toMatch(/fetch failed/);
  });

  it("reports a timeout when fetch is aborted", async () => {
    const stub = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        // Honour the abort signal so the test doesn't hang.
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      })) as unknown as typeof fetch;
    const result = await checkUrl("https://slow.test/", stub, 5);
    expect(result.ok).toBe(false);
    expect(result.status).toBeNull();
    expect(result.reason).toMatch(/timeout/);
  });
});

describe("checkUrl 403 diagnostics", () => {
  it.each([
    [
      "a challenge and Ray ID",
      new Headers({ "cf-mitigated": "challenge", "cf-ray": "0123456789abcdef-SJC" }),
      "cf-mitigated=challenge, cf-ray=0123456789abcdef-SJC",
    ],
    [
      "a Ray ID without a challenge marker",
      new Headers({ "cf-ray": "fedcba9876543210-IAD" }),
      "cf-mitigated=absent, cf-ray=fedcba9876543210-IAD",
    ],
    [
      "no Cloudflare headers",
      new Headers(),
      "cf-mitigated=absent, cf-ray=absent",
    ],
    [
      "unrecognized header values",
      new Headers({ "cf-mitigated": "challenge, other", "cf-ray": "malformed | data" }),
      "cf-mitigated=unrecognized, cf-ray=unrecognized",
    ],
  ] as const)("reports %s", async (_label, headers, diagnostic) => {
    const stub: typeof fetch = async () => new Response(null, { status: 403, headers });

    const result = await checkUrl("https://example.test/denied", stub);
    expect(result.reason).toBe(`HTTP 403 (${diagnostic})`);
  });
});

describe("formatReport", () => {
  it("reports a clean all-pass run", () => {
    const report: Report = { total: 5, passed: 5, failed: [] };
    const md = formatReport(report);
    expect(md).toMatch(/Total URLs checked.*5/);
    expect(md).toMatch(/Passed.*5/);
    expect(md).toMatch(/Failed.*0/);
    expect(md).toMatch(/All curated patient-education URLs/);
  });

  it("reports missing URLs separately from unverified probes", () => {
    const failed: UrlCheckResult[] = ([
      { path: "denied", status: 403, reason: "HTTP 403", method: "HEAD" },
      { path: "missing", status: 404, reason: "HTTP 404", method: "HEAD" },
      { path: "gone", status: 410, reason: "HTTP 410", method: "GET" },
      { path: "unreachable", status: null, reason: "fetch failed", method: "HEAD" },
    ] as const).map(({ path, ...result }) => ({
      ...result,
      url: `https://example.test/${path}`,
      ok: false,
    }));
    const [summary, missing, unverified] = formatReport({ total: 7, passed: 3, failed }).split("\n## ");
    expect(summary).toContain("- Failed: **4**");
    expect(missing).toMatch(/^URLs reported missing\n/);
    expect(missing).toContain("| https://example.test/missing | 404 | HEAD | HTTP 404 |");
    expect(missing).toContain("| https://example.test/gone | 410 | GET | HTTP 410 |");
    expect(missing).not.toContain("/denied");
    expect(unverified).toMatch(/^URLs that could not be verified\n/);
    expect(unverified).toContain("| https://example.test/denied | 403 | HEAD | HTTP 403 |");
    expect(unverified).toContain("| https://example.test/unreachable | — | HEAD | fetch failed |");
    expect(unverified).not.toContain("/missing");
  });

  it("omits the missing section when requests are denied", () => {
    const md = formatReport({
      total: 1,
      passed: 0,
      failed: [{ url: "https://example.test/denied", ok: false, status: 403, reason: "HTTP 403", method: "HEAD" }],
    });
    expect(md).toContain("- Failed: **1**");
    expect(md).toContain("## URLs that could not be verified");
    expect(md).not.toContain("## URLs reported missing");
  });

  it("escapes pipe characters in reason text", () => {
    const md = formatReport({
      total: 1,
      passed: 0,
      failed: [
        {
          url: "https://example.test/",
          ok: false,
          status: 500,
          reason: "weird | reason",
          method: "HEAD",
        },
      ],
    });
    expect(md).toMatch(/weird \\\| reason/);
  });
});

describe("collectCuratedUrls", () => {
  it("dedupes URLs that appear in multiple education entries", () => {
    const diag = {
      X1: {
        title: "X1",
        summary: "",
        self_care: [],
        when_to_contact_provider: [],
        links: [
          { label: "a", url: "https://medlineplus.gov/a" },
          { label: "b", url: "https://medlineplus.gov/b" },
        ],
      },
      X2: {
        title: "X2",
        summary: "",
        self_care: [],
        when_to_contact_provider: [],
        links: [{ label: "a-again", url: "https://medlineplus.gov/a" }],
      },
    };
    const meds = {
      M1: {
        title: "M1",
        summary: "",
        self_care: [],
        when_to_contact_provider: [],
        links: [{ label: "c", url: "https://medlineplus.gov/c" }],
      },
    };
    const urls = collectCuratedUrls(diag, meds);
    expect(urls).toEqual([
      "https://medlineplus.gov/a",
      "https://medlineplus.gov/b",
      "https://medlineplus.gov/c",
    ]);
  });

  it("handles entries without links", () => {
    const diag = {
      X1: {
        title: "X1",
        summary: "",
        self_care: [],
        when_to_contact_provider: [],
      },
    };
    const urls = collectCuratedUrls(diag, {});
    expect(urls).toEqual([]);
  });
});
