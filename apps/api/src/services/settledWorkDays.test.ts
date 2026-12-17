import assert from "node:assert/strict";
import test from "node:test";
import { chooseSettledCoverage, firstExpectedDay } from "./settledWorkDays";

const range = ["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25", "2026-09-26", "2026-09-27"];

test("the flag being off keeps every calendar day for every man", () => {
  const coverage = chooseSettledCoverage({ mode: "CALENDAR", employeeIds: [1, 2], rangeDays: range, settled: [] });
  assert.equal(coverage.mode, "CALENDAR");
  assert.equal(coverage.pairs, null);
  assert.equal(coverage.pairCount, 14);
});

test("two men with different weekly offs each owe only their own days", () => {
  // This is the case a yard-wide calendar cannot express: A rests on Sunday, B rests on Friday.
  const settled = [
    ...[range[0], range[1], range[2], range[3], range[4], range[5]].map((date) => ({
      employeeId: 1, date, attendanceClass: "WORKED",
    })),
    { employeeId: 1, date: range[6], attendanceClass: "OFF" }, // A's Sunday
    ...[range[0], range[1], range[2], range[3], range[6]].map((date) => ({
      employeeId: 2, date, attendanceClass: "WORKED",
    })),
    { employeeId: 2, date: range[4], attendanceClass: "OFF" }, // B's Friday
    { employeeId: 2, date: range[5], attendanceClass: "ABSENT" },
  ];

  const coverage = chooseSettledCoverage({ mode: "SETTLED", employeeIds: [1, 2], rangeDays: range, settled });
  assert.equal(coverage.mode, "SETTLED");
  assert.equal(coverage.pairCount, 11, "6 days for A plus 5 for B");
  assert.equal(coverage.pairs?.has("1:2026-09-27"), false, "A's weekly off is not a day he owed");
  assert.equal(coverage.pairs?.has("2:2026-09-25"), false, "B's weekly off is not a day he owed");
  assert.equal(coverage.pairs?.has("2:2026-09-26"), false, "an absence is not a day he owed either");
  assert.equal(coverage.pairs?.has("1:2026-09-25"), true, "A worked the day B rested");
});

test("a man with no settled attendance keeps his calendar days and is named", () => {
  const settled = [{ employeeId: 1, date: range[0], attendanceClass: "WORKED" }];
  const coverage = chooseSettledCoverage({ mode: "SETTLED", employeeIds: [1, 2], rangeDays: range, settled });
  assert.deepEqual(coverage.employeesOnCalendarDays, [2]);
  assert.equal(coverage.pairs?.has("2:2026-09-27"), true);
  assert.equal(coverage.daysByEmployee?.get(2)?.length, 7);
});

test("if nobody has settled attendance the report behaves exactly as before", () => {
  const coverage = chooseSettledCoverage({ mode: "SETTLED", employeeIds: [1, 2], rangeDays: range, settled: [] });
  assert.equal(coverage.mode, "CALENDAR");
  assert.equal(coverage.pairs, null);
  assert.deepEqual(coverage.employeesOnCalendarDays, [1, 2]);
});

/* ---- a new joiner is not back-dated to the start of the window ------------------------------- */

/**
 * The reported defect: a man who joined four days ago was listed "Not Filled" for the whole range, so
 * his Section Head's coverage was charged with forty days he could not possibly have filled. The floor
 * is the first day the man EXISTED here, and it binds calendar mode too — which is where the phantom
 * days were most numerous.
 */
test("the floor is the EARLIEST evidence: a settled day, a sheet, or the app's own created_at", () => {
  assert.equal(firstExpectedDay({ createdAt: "2026-09-25" }), "2026-09-25");
  // The register is the strongest evidence, and it usually lands a day BEFORE the sync created the row.
  assert.equal(
    firstExpectedDay({ createdAt: "2026-09-25", firstAttendanceDay: "2026-09-24" }),
    "2026-09-24"
  );
  // A sheet can never make the floor later, only earlier: a recreated Employee row must not hide history.
  assert.equal(
    firstExpectedDay({ createdAt: "2026-09-25", firstAttendanceDay: "2026-09-24", firstSheetDay: "2026-09-20" }),
    "2026-09-20"
  );
  // Junk on an optional field is ignored rather than propagated as a NaN-ish date.
  assert.equal(firstExpectedDay({ createdAt: "2026-09-25", firstAttendanceDay: "", firstSheetDay: null }), "2026-09-25");
});

test("calendar mode still honours the floor — this is where the phantom days came from", () => {
  const expectedFrom = new Map([[1, "2026-09-21"], [2, "2026-09-25"]]); // 2 joined inside the range
  const coverage = chooseSettledCoverage({ mode: "CALENDAR", employeeIds: [1, 2], rangeDays: range, settled: [], expectedFrom });
  assert.equal(coverage.mode, "CALENDAR");
  // 7 days for the man who was there all along, 3 for the man who joined on the 25th.
  assert.equal(coverage.pairCount, 10);
  assert.deepEqual(coverage.employeesStartedInRange, [2]);
});

test("a man with no settled rows owes days from his first day, not the whole window", () => {
  const settled = [{ employeeId: 1, date: range[0], attendanceClass: "WORKED" }];
  const expectedFrom = new Map([[2, "2026-09-25"]]);
  const coverage = chooseSettledCoverage({
    mode: "SETTLED",
    employeeIds: [1, 2],
    rangeDays: range,
    settled,
    expectedFrom,
  });
  assert.equal(coverage.mode, "SETTLED");
  // Employee 2 has no attendance yet (the sync saw him first), so he keeps calendar days — from the 25th.
  assert.deepEqual(coverage.daysByEmployee?.get(2), ["2026-09-25", "2026-09-26", "2026-09-27"]);
  assert.equal(coverage.pairs?.has("2:2026-09-24"), false, "a day before he existed is not one he owed");
  assert.equal(coverage.pairs?.has("2:2026-09-27"), true);
});

test("a man who joined AFTER the range owes nothing and gets no rows", () => {
  const settled = [{ employeeId: 1, date: range[0], attendanceClass: "WORKED" }];
  const expectedFrom = new Map([[2, "2026-10-05"]]);
  const coverage = chooseSettledCoverage({
    mode: "SETTLED",
    employeeIds: [1, 2],
    rangeDays: range,
    settled,
    expectedFrom,
  });
  assert.deepEqual(coverage.daysByEmployee?.get(2), []);
  assert.equal(coverage.pairs?.has("2:2026-09-21"), false);
  assert.deepEqual(coverage.employeesOnCalendarDays, [], "he is not named as a calendar-days fallback: he owes nothing");
});

test("the floor can only ever REMOVE days, never hide real work", () => {
  // A settled day earlier than the floor is impossible in production (the floor is the minimum of the
  // evidence), and if it ever happened the row must still be filtered rather than double-counted.
  const settled = [...range.map((date) => ({ employeeId: 1, date, attendanceClass: "WORKED" }))];
  const expectedFrom = new Map([[1, "2026-09-23"]]);
  const coverage = chooseSettledCoverage({ mode: "SETTLED", employeeIds: [1], rangeDays: range, settled, expectedFrom });
  assert.deepEqual(coverage.daysByEmployee?.get(1), ["2026-09-23", "2026-09-24", "2026-09-25", "2026-09-26", "2026-09-27"]);
  assert.equal(coverage.pairCount, 5);
});
