/**
 * The assembly's invariants, pinned without a database.
 *
 * These are the failures that make this report plausible and wrong: Non-Project hours counted twice
 * (once as project rows, once as `Overheads`), a month block whose figures do not add up to its own
 * detail rows, an `ALL` block on a single-month run, and `n/a` rendering as a zero.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  assembleProjectWbsJoReport,
  monthWindowsFor,
  type AssembleInput,
  type MonthInput,
} from "./projectWbsJoReport";
import { formatCell, projectWbsJoFilename, projectWbsJoCsv } from "./projectWbsJoExport";

const baseInput = (months: MonthInput[]): AssembleInput => ({
  departments: [
    { id: 1, name: "Civil - EOU" },
    { id: 2, name: "Yardservice - EOU" },
  ],
  projects: [
    { id: 10, code: "ISN.001", name: "Hopper Barge", isNonProject: false, sortOrder: 1 },
    { id: 11, code: "NON-PROJECT", name: "Non-Project", isNonProject: true, sortOrder: 2 },
  ],
  wbs: [{ id: 100, projectId: 10, code: "ISN.001.001", name: "Hull", sortOrder: 1 }],
  jobOrders: [{ id: 1000, code: "H0001", name: "Hull Erection" }],
  months,
  registerMax: "2026-10-31",
  entriesMax: "2026-10-31",
});

const month = (overrides: Partial<MonthInput> = {}): MonthInput => ({
  window: {
    label: "2026-09",
    start: "2026-09-23",
    endExclusive: "2026-10-01",
    attendanceEnd: "2026-10-01",
    startAdjustedFrom: null,
  },
  hours: [
    { projectId: 10, wbsId: 100, jobOrderId: 1000, departmentId: 1, regular: 10, overtime: 4 },
    { projectId: 11, wbsId: null, jobOrderId: null, departmentId: 2, regular: 16, overtime: 0 },
  ],
  overheadDays: { 2: 2 },
  notAllocatedDays: { 1: 3 },
  excluded: { rows: 2, regular: 6, overtime: 0 },
  ...overrides,
});

const rowFor = (rows: (string | number | null)[][], project: string, band: string) =>
  rows.find((row) => row[1] === project && row[3] === band);

test("a month window is clipped to the request and never crosses a month", () => {
  const windows = monthWindowsFor("2026-09-23", "2026-11-30");
  assert.deepEqual(
    windows.map((entry) => [entry.label, entry.start, entry.endExclusive]),
    [
      ["2026-09", "2026-09-23", "2026-10-01"],
      ["2026-10", "2026-10-01", "2026-11-01"],
      ["2026-11", "2026-11-01", "2026-12-01"],
    ]
  );
  // A single day still lands in exactly one month block.
  assert.deepEqual(monthWindowsFor("2026-10-05", "2026-10-05"), [
    { label: "2026-10", start: "2026-10-05", endExclusive: "2026-10-06" },
  ]);
});

test("the month's Sub total excludes the Non-Project project, which is reported as Overheads in DAYS", () => {
  const report = assembleProjectWbsJoReport(baseInput([month()]));

  // Detail row: 10 regular + 4 OT for Civil, nothing for Yardservice.
  const detail = rowFor(report.rows, "ISN.001", "ISN.001.001 - Hull");
  assert.ok(detail, "the WBS × Job Order detail row exists");
  assert.deepEqual(detail!.slice(0, 5), ["2026-09", "ISN.001", "Hopper Barge", "ISN.001.001 - Hull", "H0001 - Hull Erection"]);
  assert.deepEqual(detail!.slice(5), [10, 4, null, null, 10, 4]);

  const subTotal = rowFor(report.rows, "ISN.001", "Sub total Hrs");
  assert.deepEqual(subTotal!.slice(5), [10, 4, null, null, 10, 4], "the project's rows add up to its Sub total");

  // 16 h booked to Non-Project stay OUT of the month's Sub total Hrs (they are the overhead rows' source).
  const monthSubTotal = rowFor(report.rows, "TOTAL", "Sub total Hrs");
  assert.deepEqual(monthSubTotal!.slice(5), [10, 4, null, null, 10, 4]);

  const monthSubTotalMd = rowFor(report.rows, "TOTAL", "Sub total (Mandays)");
  assert.deepEqual(monthSubTotalMd!.slice(5), [10 / 8, 4 / 8, null, null, 10 / 8, 4 / 8]);

  const overheads = rowFor(report.rows, "TOTAL", "Overheads (nos)");
  assert.deepEqual(overheads!.slice(5), [null, null, 2, null, 2, null], "2 man-days for Yardservice");

  const notAllocated = rowFor(report.rows, "TOTAL", "Not Allocated (nos)");
  assert.deepEqual(notAllocated!.slice(5), [3, null, null, null, 3, null]);

  // Grand Total = booked MD + overheads + not allocated, OT kept in its own column.
  const grand = rowFor(report.rows, "TOTAL", "Grand Total");
  assert.deepEqual(grand!.slice(5), [10 / 8 + 3, 4 / 8, 2, null, 10 / 8 + 3 + 2, 4 / 8]);
});

test("a single-month request does not repeat its TOTAL block as an ALL block", () => {
  const report = assembleProjectWbsJoReport(baseInput([month()]));
  assert.equal(
    report.rows.filter((row) => String(row[0] ?? "").startsWith("ALL")).length,
    0,
    "one month = one TOTAL block"
  );
  assert.equal(report.months.length, 1);
});

test("a multi-month request closes with an ALL block summing every month", () => {
  const second: MonthInput = month({
    window: {
      label: "2026-10",
      start: "2026-10-01",
      endExclusive: "2026-11-01",
      attendanceEnd: "2026-11-01",
      startAdjustedFrom: null,
    },
    hours: [{ projectId: 10, wbsId: 100, jobOrderId: 1000, departmentId: 2, regular: 8, overtime: 0 }],
    overheadDays: {},
    notAllocatedDays: { 1: 1 },
    excluded: { rows: 0, regular: 0, overtime: 0 },
  });
  const report = assembleProjectWbsJoReport(baseInput([month(), second]));
  const all = report.rows.filter((row) => String(row[0] ?? "").startsWith("ALL"));
  assert.equal(all.length, 5, "the ALL block carries the same five rows as a month");
  const allSubTotal = rowFor(report.rows, "TOTAL", "Sub total Hrs");
  assert.ok(allSubTotal);
  // Find the ALL Sub total Hrs explicitly (the month blocks also use the TOTAL project cell).
  const allSubTotalRow = all.find((row) => row[3] === "Sub total Hrs");
  assert.deepEqual(allSubTotalRow!.slice(5), [10, 4, 8, null, 18, 4]);
  assert.equal(report.totals.regular, 18);
  assert.equal(report.totals.overtime, 4);
  assert.equal(report.totals.overheadDays, 2);
  assert.equal(report.totals.notAllocatedDays, 4);
  assert.equal(report.totals.grandTotalMd, 18 / 8 + 2 + 4);
});

test("no attendance register prints n/a, never a zero that reads as 'nothing unallocated'", () => {
  const report = assembleProjectWbsJoReport(baseInput([month({ notAllocatedDays: null })]));
  const notAllocated = rowFor(report.rows, "TOTAL", "Not Allocated (nos)");
  assert.equal(notAllocated![report.columns - 2], "n/a");
  assert.equal(report.totals.notAllocatedDays, null);
  assert.ok(report.notes.some((note) => note.includes("attendance")));
});

test("the CSV keeps the template shape: two header rows, blank cell = zero", () => {
  const report = assembleProjectWbsJoReport(baseInput([month()]));
  const csv = projectWbsJoCsv(report);
  const lines = csv.split("\r\n");
  assert.equal(lines[0].split(",").length, report.columns);
  assert.equal(lines[1].split(",").length, report.columns);
  assert.ok(lines[0].includes('"Civil - EOU"') && lines[0].includes('"Total"'));
  const detail = lines.find((line) => line.startsWith('"2026-09","ISN.001"'));
  assert.ok(detail);
  assert.ok(detail!.endsWith('"10","4","","","10","4"'), detail);
  assert.equal(formatCell(null), "");
  assert.equal(formatCell(7), "7");
  assert.equal(formatCell(7.58), "7.6");
  assert.equal(projectWbsJoFilename(report, "xlsx"), "workforce_project-wbs-jo_2026-09-23_to_2026-09-30.xlsx");
});
