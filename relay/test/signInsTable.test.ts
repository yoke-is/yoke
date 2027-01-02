import { describe, expect, it } from "vitest";
import { signInsTable } from "../scripts/sign-ins-table.mjs";

const today = new Date("2026-12-20T15:00:00Z");

describe("the sign-ins table", () => {
  it("says no data for a day with no row at all, and alt 0 only for a day with primary sign-ins", () => {
    const rows = [
      { day: "2026-12-18", instance: "primary", sign_ins: 12 },
      { day: "2026-12-20", instance: "primary", sign_ins: 41.6 },
      { day: "2026-12-20", instance: "alt", sign_ins: 3 },
    ];
    expect(signInsTable(rows, 3, today)).toEqual({
      lines: [
        "day         primary  alt",
        "2026-12-18       12    0",
        "2026-12-19  no data",
        "2026-12-20       42    3",
      ],
    });
  });

  it("shows primary 0 for a day whose sign-ins all came through the second instance", () => {
    expect(signInsTable([{ day: "2026-12-20", instance: "alt", sign_ins: 2 }], 1, today)).toEqual({
      lines: ["day         primary  alt", "2026-12-20        0    2"],
    });
  });

  it("refuses a window with no data points, which a wrong dataset name also gives", () => {
    expect(signInsTable([], 2, today, "yoke_relay_sign_ins")).toEqual({
      error: "no data points at all in yoke_relay_sign_ins for 2 days: check the dataset name and that the relay was deployed with SIGN_INS bound",
    });
  });

  it("refuses rows for an instance it doesn't show", () => {
    expect(signInsTable([{ day: "2026-12-20", instance: "other", sign_ins: 1 }], 1, today)).toEqual({
      error: "rows for instances this table doesn't show: other",
    });
  });

  it("counts whole UTC days back across a month and a year", () => {
    const rows = [{ day: "2025-12-31", instance: "primary", sign_ins: 5 }];
    expect(signInsTable(rows, 4, new Date("2026-01-02T01:00:00Z"))).toEqual({
      lines: [
        "day         primary  alt",
        "2025-12-30  no data",
        "2025-12-31        5    0",
        "2026-01-01  no data",
        "2026-01-02  no data",
      ],
    });
  });

  it("refuses rows for an unknown instance even beside valid ones", () => {
    const rows = [{ day: "2026-12-20", instance: "primary", sign_ins: 4 }, { day: "2026-12-20", instance: "third", sign_ins: 1 }];
    expect(signInsTable(rows, 1, today)).toEqual({ error: "rows for instances this table doesn't show: third" });
  });

  it.each([null, "many", undefined])("refuses a count that isn't a number (%s) instead of printing it", (sign_ins) => {
    expect(signInsTable([{ day: "2026-12-20", instance: "alt", sign_ins }], 1, today)).toEqual({
      error: `a row for 2026-12-20 has a count that isn't a number: ${JSON.stringify(sign_ins)}`,
    });
  });
});
