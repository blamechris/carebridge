/**
 * Walks the 10-minute demo script (docs/demo/README.md, "Demo script") on both
 * portals, asserts what each screen is meant to prove, and saves one numbered
 * screenshot per step to docs/demo/screenshots/.
 *
 * It expects a running demo stack. `pnpm demo:verify` starts one, passes the
 * URLs and password through the environment, and tears it down afterwards.
 * Nothing here is hardcoded: DEMO_PATIENT_URL, DEMO_CLINICIAN_URL, DEMO_PASSWORD.
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SHOTS = join(here, "..", "..", "..", "docs", "demo", "screenshots");

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run this through \`pnpm demo:verify\``);
  return value.replace(/\/$/, "");
}

const PATIENT = env("DEMO_PATIENT_URL");
const CLINICIAN = env("DEMO_CLINICIAN_URL");
const PASSWORD = env("DEMO_PASSWORD");
const DOMAIN = "demo.carebridge.test";

test.describe.configure({ mode: "serial" });
const runStart = Date.now();
test.beforeAll(() => mkdirSync(SHOTS, { recursive: true }));

/** Assert the synthetic-data banner is visible, then save the numbered screenshot. */
async function shot(page: Page, name: string) {
  await expect(page.getByText("Demo: synthetic data.").first()).toBeVisible();
  await page.waitForTimeout(400); // let transitions settle
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

/**
 * Sign in. The gateway allows 100 requests/minute per IP and a fast scripted
 * run can exceed that, which surfaces as a sign-in error. Wait out the window
 * and retry instead of failing the walk-through.
 */
async function login(page: Page, base: string, user: string, landing: RegExp) {
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) {
      // An earlier attempt may have signed in without the landing text showing
      // in time. A signed-in visitor is sent from /login to the dashboard, so
      // clear the session first to get the form back.
      await page.context().clearCookies();
      await page.evaluate("window.localStorage.clear()");
    }
    await page.goto(`${base}/login`);
    await page.fill("#email", `${user}@${DOMAIN}`);
    await page.fill("#password", PASSWORD);
    await page.click("button[type=submit]");
    const landed = page.getByText(landing).first();
    const failed = page.getByRole("alert").filter({ hasText: /\S/ }).first();
    const outcome = await Promise.race([
      landed.waitFor({ timeout: 15_000 }).then(() => "ok"),
      failed.waitFor({ timeout: 15_000 }).then(() => "error"),
    ]).catch(() => "timeout");
    if (outcome === "ok") return;
    if (attempt >= 4) throw new Error(`sign-in as ${user} failed after ${attempt} attempts`);
    await page.waitForTimeout(20_000);
  }
}

/** Local calendar date as YYYY-MM-DD (the date the schedule's date box should start on). */
function localDate(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

test("patient portal: Juniper checks in", async ({ page }) => {
  // 01 login page with the banner
  await page.goto(`${PATIENT}/login`);
  await expect(page.getByRole("heading", { name: /Sign In to Patient Portal/i })).toBeVisible();
  await shot(page, "01-patient-login");

  // 02 dashboard
  await login(page, PATIENT, "juniper.sample", /Welcome back, Juniper Sample/);
  await expect(page.getByText("DEMO-0001")).toBeVisible();
  await expect(page.getByText("Enoxaparin")).toBeVisible();
  await expect(page.getByText("Capecitabine")).toBeVisible();
  await shot(page, "02-patient-dashboard");

  // 03 appointments (dashboard button; direct URLs for some pages bounce to login)
  await page.getByText("Open Appointments").click();
  await expect(page.getByText("Upcoming (", { exact: false })).toBeVisible();
  await expect(page.getByText("Meadowlark Demo Clinic").first()).toBeVisible();
  await shot(page, "03-patient-appointments");

  // 04 lab results with the high D-dimer
  await page.goto(`${PATIENT}/`);
  await page.getByText("View Lab Results").click();
  const dDimer = page.getByRole("row", { name: /D-Dimer/ });
  await expect(dDimer).toContainText("720");
  await expect(dDimer).toContainText("H");
  await shot(page, "04-patient-labs");

  // 05 messages: the thread about the new headache
  await page.goto(`${PATIENT}/`);
  await page.getByText("Open Messages").click();
  await page.getByText("New headache").first().click();
  await expect(page.getByText(/ibuprofen has not helped/)).toBeVisible();
  await expect(page.getByText(/call 911/)).toBeVisible();
  await shot(page, "05-patient-message-thread");

  // 06 report a symptom
  await page.goto(`${PATIENT}/symptoms`);
  await page.selectOption("#symptom-type", { label: "Neurological (headache, dizziness, numbness)" });
  await page.fill("#symptom-duration", "since Monday");
  await page.fill("#symptom-description", "The headache is worse this morning and I feel a little dizzy.");
  await page.getByRole("button", { name: "Submit Observation" }).click();
  await expect(page.getByText(/Observation recorded/)).toBeVisible();
  await shot(page, "06-patient-symptom-reported");
});

test("clinician portal: Dr. Placeholder reviews Juniper", async ({ page }) => {
  // 07 login
  await page.goto(`${CLINICIAN}/login`);
  await expect(page.getByText(/sign in to carebridge/i)).toBeVisible();
  await shot(page, "07-clinician-login");

  // 08 dashboard and patient list
  await login(page, CLINICIAN, "avery.placeholder", /Good (morning|afternoon|evening), Dr\. Avery Placeholder/);
  await page.goto(`${CLINICIAN}/patients`);
  for (const name of ["Juniper Sample", "Thistle Exemplar", "Basil Mockingbird", "Wren Fabricated"]) {
    await expect(page.getByText(name)).toBeVisible();
  }
  await shot(page, "08-clinician-patients");

  // 09 today's schedule: the date box starts on the local date
  await page.goto(`${CLINICIAN}/schedule`);
  await expect(page.locator("input[type=date]")).toHaveValue(localDate());
  await expect(page.getByText("Evaluate new headache")).toBeVisible();
  await expect(page.getByText("Pemetrexed cycle review")).toBeVisible();
  await page.getByRole("heading", { name: "My Schedule" }).click(); // take focus off the date box
  await shot(page, "09-clinician-schedule");

  // 10 Juniper's chart
  await page.goto(`${CLINICIAN}/patients`);
  await page.getByText("Juniper Sample").first().click();
  await expect(page.getByText("Acute deep vein thrombosis, left lower extremity")).toBeVisible();
  await expect(page.getByText(/Malignant neoplasm of colon/)).toBeVisible();
  await shot(page, "10-clinician-juniper-overview");

  // 11 labs tab
  await page.getByText("Labs", { exact: true }).first().click();
  await expect(page.getByRole("row", { name: /D-Dimer/ })).toContainText("720");
  await shot(page, "11-clinician-juniper-labs");

  // 12 AI flags tab: the critical flag
  await page.getByText("AI Flags", { exact: true }).last().click();
  await expect(page.getByText(/elevated stroke risk/)).toBeVisible();
  await expect(page.getByText("critical severity").first()).toBeVisible();
  await expect(page.getByText(/CT head \/ CT angiography/)).toBeVisible();
  await shot(page, "12-clinician-juniper-critical-flag");

  // 13 inbox
  await page.goto(`${CLINICIAN}/inbox`);
  await expect(page.getByText(/open flags? requiring your attention/)).toBeVisible();
  await expect(page.getByText(/elevated stroke risk/)).toBeVisible();
  await shot(page, "13-clinician-inbox");
});

test("live: a new headache note for Thistle raises the critical flag", async ({ page }) => {
  // The gateway allows 100 requests/minute per IP. The two walk-throughs above
  // run far faster than a person would, so let the window clear before the live step.
  const spare = 65_000 - (Date.now() - runStart);
  if (spare > 0) await page.waitForTimeout(spare);

  await login(page, CLINICIAN, "avery.placeholder", /Good (morning|afternoon|evening), Dr\. Avery Placeholder/);

  // Thistle starts with no critical flag.
  await page.goto(`${CLINICIAN}/patients`);
  await page.getByText("Thistle Exemplar").first().click();
  await page.getByText("AI Flags", { exact: true }).last().click();
  await expect(page.getByText("critical severity")).toHaveCount(0);
  const chartUrl = page.url();

  // 14 write the note
  await page.goto(`${CLINICIAN}/notes/new`);
  await page.locator("select").first().selectOption({ label: "Thistle Exemplar (DEMO-0002)" });
  const chiefComplaint = page
    .locator("div.detail-row", { has: page.locator("label", { hasText: /^Chief Complaint$/ }) })
    .locator("input, textarea")
    .first();
  await chiefComplaint.fill("New persistent headache");
  await expect(chiefComplaint).toHaveValue("New persistent headache");
  await shot(page, "14-clinician-thistle-note");

  // 15 save; the draft is stored
  await page.getByRole("button", { name: "Save Draft" }).click();
  await page.waitForURL(/\/notes\/[0-9a-f-]+$/);
  await expect(page.getByText("New persistent headache")).toBeVisible();
  await expect(page.getByText("Thistle Exemplar (DEMO-0002)")).toBeVisible();
  await shot(page, "15-clinician-thistle-note-saved");

  // 16 the rule fires. Re-open the flags tab to refetch; this is far lighter
  // than reloading the page (the gateway allows 100 requests/min).
  await page.goto(chartUrl);
  await expect
    .poll(
      async () => {
        await page.getByText("Overview", { exact: true }).first().click();
        await page.getByText("AI Flags", { exact: true }).last().click();
        await page.waitForTimeout(1_000);
        return page.getByText("critical severity").count();
      },
      { timeout: 60_000, intervals: [2_000, 3_000] },
    )
    .toBeGreaterThan(0);
  await expect(page.getByText(/elevated stroke risk/)).toBeVisible();
  await shot(page, "16-clinician-thistle-flag-raised");

  // 17 inbox now holds both patients' critical flags
  await page.goto(`${CLINICIAN}/inbox`);
  await expect(page.getByRole("button", { name: /Critical \(2\)/ })).toBeVisible();
  await shot(page, "17-clinician-inbox-two-critical");
});
