import { afterEach, describe, expect, it } from "vitest";
import { localDateString, shiftDateString } from "../lib/schedule-date.js";

const originalTz = process.env.TZ;

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe("localDateString", () => {
  it("returns the local calendar date, not the UTC date, in the evening west of UTC", () => {
    process.env.TZ = "America/Los_Angeles";
    // 18:00 on 22 Dec in Los Angeles is already 23 Dec in UTC.
    const evening = new Date(Date.UTC(2026, 11, 23, 2, 0));
    expect(evening.toISOString().slice(0, 10)).toBe("2026-12-23");
    expect(localDateString(evening)).toBe("2026-12-22");
  });

  it("returns the local calendar date early in the morning east of UTC", () => {
    process.env.TZ = "Australia/Sydney";
    // 08:00 on 23 Dec in Sydney is still 22 Dec in UTC.
    const morning = new Date(Date.UTC(2026, 11, 22, 21, 0));
    expect(localDateString(morning)).toBe("2026-12-23");
  });

  it("zero-pads month and day", () => {
    expect(localDateString(new Date(2026, 0, 5, 12))).toBe("2026-01-05");
  });
});

describe("shiftDateString", () => {
  it("moves forward and back by whole days", () => {
    expect(shiftDateString("2026-12-23", 1)).toBe("2026-12-24");
    expect(shiftDateString("2026-12-23", -1)).toBe("2026-12-22");
  });

  it("crosses month and year boundaries", () => {
    expect(shiftDateString("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDateString("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("is unaffected by a daylight-saving change in the local zone", () => {
    process.env.TZ = "America/Los_Angeles";
    // US clocks spring forward on 8 Mar 2026 and fall back on 1 Nov 2026.
    expect(shiftDateString("2026-03-07", 1)).toBe("2026-03-08");
    expect(shiftDateString("2026-03-08", 1)).toBe("2026-03-09");
    expect(shiftDateString("2026-11-01", -1)).toBe("2026-10-31");
  });

  it("shifts from today when the date is empty instead of throwing", () => {
    const today = localDateString();
    expect(shiftDateString("", 0)).toBe(today);
  });
});
