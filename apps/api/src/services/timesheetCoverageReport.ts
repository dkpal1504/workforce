/**
 * TIMESHEET COVERAGE BY DATE — "which employees have a timesheet on each date, and who is missing".
 *
 * WHAT IT ANSWERS: for every date in a range, EVERY active contract (CLMS) employee in the caller's
 * scope appears — 500 employees means 500 rows per date — with that person's hours per Project
 * (Regular / OT), that day's overheads and combined hours, and where the sheet has got to in the
 * approval chain. Plus the question the report exists for: per Department and Section, how many
 * employees were covered and how many were not.
 *
 * THE THREE DESIGN DECISIONS A READER WILL ASK ABOUT
 *
 *   1. THE ROW SET IS THE ROSTER, NOT THE BOOKINGS. Rows are built from the EMPLOYEE population and
 *      then matched to whatever sheets exist, so a person with no sheet still gets a row reading
 *      "Not Filled". Building it from bookings (the obvious way) would make the missing employees
 *      invisible — which is precisely the population this report is for.
 *
 *   2. ONE ROW PER (date x employee), even though a sheet is unique per (employee, workDate, tagger)
 *      and the same person can appear on two supervisors' sheets on the same day. The hours are
 *      summed across those sheets, the row names BOTH supervisors, and the status is the LEAST
 *      advanced of them. Two rows per person would break the roster count; and overheads must be
 *      computed on the person's whole day, because daily capacity belongs to the PERSON: two sheets
 *      of 4h are 8h against an 8h day (no overhead), where per-sheet arithmetic would invent 4h of
 *      unused capacity twice over.
 *
 *   3. THE PROJECT FILTER CHOOSES COLUMNS, NOT HOURS. Totals, overheads and combined hours always
 *      cover the whole day, so narrowing the project columns cannot change them. Narrowing the HOURS
 *      instead would inflate overheads (unused capacity measured against a smaller denominator), and
 *      the report would show two different answers for the same day depending on a display choice.
 *
 * SCOPE: the same rule as the rest of the Reports screen — `reportScopeFor` + `intersectDepartmentFilter`,
 * so PM/ADMIN/COO read every department and an HOD/DEPT_HEAD reads their own, a missing Department
 * mapping reads NOTHING (fail closed), and the request can only narrow.
 */

import { prisma } from "../db";
import { getMaxDailyHours } from "../config";
import { intersectDepartmentFilter, reportScopeDepartmentIds, reportScopeForActor, type ReportScope } from "./roleAccess";
import { projectHoursFromEntries, type BookingEntryLike } from "./contractWorkHours";
import { approvedOtForDays } from "./approvedOt";
import { OT_NOT_BOOKED_COLOR_KEY } from "./contractWorkHours";
import { settledCoverageFor } from "./settledWorkDays";
import {
  NOT_FILLED,
  buildCoverage,
  combineCoverageStatuses,
  coverageRange,
  filterCoverageRows,
  parseCoverageStatuses,
  type CoverageBucket,
  type CoverageStatus,
} from "./timesheetCoverage";

/** The caller's identity, stamped into the provenance and used to derive the scope. */
export type CoverageActor = {
  id: number;
  name: string;
  role: string;
  departmentId: number | null;
  /** Every Department he heads — a Sectional Head over two plants covers both rosters. */
  departmentIds?: readonly number[] | null;
};

export type CoverageFilters = {
  from: string;
  to: string;
  departmentIds: number[];
  sectionIds: number[];
  projectIds: number[];
  /** The Approval Status filter. Narrows the DETAIL rows only — see `filterCoverageRows`. */
  statuses?: string[];
  /** 1-based, JSON screen only. The export NEVER passes one (a download is always complete). */
  page?: number;
  pageSize?: number;
};

export type CoverageRow = {
  date: string;
  department: { id: number; name: string };
  section: { id: number; name: string } | null;
  /** The supervisors whose sheet(s) cover this employee-day; more than one when two sheets exist. */
  supervisors: string[];
  /**
   * What the supervisor wrote against this employee-day, verbatim, or null when nothing was written.
   *
   * One row is one employee-day, so this is that day's remark exactly — no joining, no cap, no formatting. The
   * remark is stored whether or not the day carried overtime, so a day with no OT still explains itself.
   */
  remarks: string | null;
  employee: { id: number; ecNo: string; name: string };
  /** Regular hours per Project colour key (the keys of `projects`). */
  projectHours: Record<string, number>;
  /** APPROVED overtime hours per Project colour key (CLMS `AcceptedOT`). */
  projectOtHours: Record<string, number>;
  regularTotal: number;
  /** Approved overtime counted for this employee-day (never the punched figure). */
  otTotal: number;
  /** OT the supervisor punched, kept as the captured reference. */
  punchedOtHours: number;
  /** The approved figure CLMS states for this employee-day (0 when it approved none). */
  approvedOtHours: number;
  /** False when this employee-day has never been read from CLMS. */
  approvedOtFetched: boolean;
  /** Approved OT nobody booked a Job Order against (reported as "OT not booked"). */
  otNotBookedHours: number;
  totalHours: number;
  overheads: number;
  combinedHours: number;
  status: CoverageStatus;
};

export type TimesheetCoverageReport = {
  from: string;
  to: string;
  days: string[];
  generatedAt: string;
  provenance: {
    filters: Array<{ label: string; value: string }>;
    scope: string;
    generatedBy: { id: number; name: string; role: string };
  };
  definitions: {
    statuses: Array<{ status: CoverageStatus; meaning: string }>;
    hours: {
      regular: string;
      overtime: string;
      overheads: string;
      combined: string;
      maxDailyHours: number;
    };
    population: string;
    duplicateSheets: string;
    notes: string[];
  };
  /**
   * What the figures divide by.
   *
   * SETTLED means every man's own attendance decided which days he owed a sheet (the customer's rule: each
   * worker can have a different weekly off, so no yard-wide calendar can answer it). CALENDAR means the old
   * behaviour — every man owes every calendar day — and is what you get with the flag off.
   */
  denominator?: {
    mode: "CALENDAR" | "SETTLED";
    /** (employee, date) pairs the report divides by. */
    employeeDays: number;
    /** Employees with no settled attendance in the range: they keep their calendar days. */
    employeesOnCalendarDays: number;
    /**
     * Employees whose FIRST day falls inside the period. They are counted from that day, so a man who
     * joined last week is not reported as missing a sheet for the weeks before he worked here.
     */
    employeesStartedInRange?: number;
  };
  /** The Project columns of this report, in display order. */
  projects: Array<{ colorKey: string; name: string }>;
  /** The page of rows (JSON) or every row (export). */
  rows: CoverageRow[];
  rowTotal: number;
  page: number;
  pageSize: number;
  pageCount: number;
  coverage: CoverageBucket[];
  totals: {
    employees: number;
    employeeDays: number;
    filledDays: number;
    notFilledDays: number;
    employeesWithNoFilledDay: number;
    /** A FRACTION (0.87 = 87%), always finite. */
    filledPct: number;
  };
  maxDailyHours: number;
};

/** A refusal the route turns into a 400 (a bad range is the caller's mistake, not an empty report). */
export class CoverageRequestError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/** `YYYY-MM-DD` -> the UTC midnight the rows are keyed on (the timesheet's own convention). */
function dayToDate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function dateToDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function normalizePage(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

function normalizePageSize(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.floor(n));
}

/**
 * Build the report. `includeAllRows` is what the export sets: it assembles every row and ignores any
 * page numbers, so a download can never be a page of the screen.
 */
export async function buildTimesheetCoverageReport(
  filters: CoverageFilters,
  actor: CoverageActor,
  options: { includeAllRows: boolean } = { includeAllRows: false }
): Promise<TimesheetCoverageReport> {
  const range = coverageRange(filters.from, filters.to);
  if (!range.ok) throw new CoverageRequestError(range.code, range.error);

  const maxDailyHours = getMaxDailyHours();

  // ---- Scope: derived server-side, intersected with the request, never trusted from it --------
  const scope = reportScopeForActor(actor.role, actor.departmentId, actor.departmentIds);
  const effectiveDepartmentIds = intersectDepartmentFilter(scope, filters.departmentIds.length ? filters.departmentIds : null);
  if (effectiveDepartmentIds !== null && effectiveDepartmentIds.length === 0) {
    // A DISJOINT request is an honest empty report, never a fallback to the actor's own department.
    return emptyReport(filters, actor, range, maxDailyHours, scopeLabel(scope, effectiveDepartmentIds));
  }
  const departmentWhere = effectiveDepartmentIds === null ? {} : { departmentId: { in: effectiveDepartmentIds } };

  // ---- The roster ---------------------------------------------------------------------------
  const employees = await prisma.employee.findMany({
    where: {
      active: true,
      employmentType: "CLMS",
      ...departmentWhere,
      ...(filters.sectionIds.length ? { sectionAssignment: { sectionId: { in: filters.sectionIds } } } : {}),
    },
    select: {
      id: true,
      ecNo: true,
      name: true,
      department: { select: { id: true, name: true } },
      sectionAssignment: { select: { section: { select: { id: true, name: true } } } },
    },
    orderBy: [{ department: { name: "asc" } }, { name: "asc" }],
  });

  const fromDate = dayToDate(range.from);
  const toDate = dayToDate(range.to);
  const employeeIds = employees.map((employee) => employee.id);

  // Which (employee, date) pairs this report divides by: each man's own attendance decides whether he owed
  // a sheet that day, because a weekly off is a roster fact per person.
  const settled = await settledCoverageFor(employeeIds, range.days);

  // ---- The sheets, and the bookings on them --------------------------------------------------
  const sheets = employeeIds.length
    ? await prisma.timesheetDay.findMany({
        where: { employeeId: { in: employeeIds }, workDate: { gte: fromDate, lte: toDate } },
        select: {
          employeeId: true,
          workDate: true,
          status: true,
          remarks: true,
          /** The approved overtime stamped on the day by the CLMS sync / settlement. */
          approvedOtHours: true,
          approvedOtSource: true,
          taggedBy: { select: { name: true } },
          entries: {
            select: {
              projectWbsId: true,
              jobOrderId: true,
              status: true,
              shiftSlot: true,
              hourSlot: true,
              otHours: true,
              project: { select: { colorKey: true } },
              projectWbs: { select: { wbsCode: true, name: true } },
              jobOrder: { select: { project: { select: { colorKey: true } } } },
            },
          },
        },
      })
    : [];

  const sheetsByEmployeeDay = new Map<string, typeof sheets>();
  for (const sheet of sheets) {
    const key = `${sheet.employeeId}:${dateToDay(sheet.workDate)}`;
    const list = sheetsByEmployeeDay.get(key);
    if (list) list.push(sheet);
    else sheetsByEmployeeDay.set(key, [sheet]);
  }

  // ---- The Project columns: the master, in display order, narrowed by the Projects filter -----
  const projects = await prisma.project.findMany({
    where: filters.projectIds.length ? { id: { in: filters.projectIds } } : {},
    select: { colorKey: true, name: true },
    orderBy: { name: "asc" },
  });
  const projectColumns = projects
    .filter((project) => project.colorKey)
    .map((project) => ({ colorKey: String(project.colorKey).toUpperCase(), name: project.name }));

  // ---- One row per (date x employee) the man actually owed ------------------------------------
  // A day he was absent, on his own weekly off, or on a holiday is not a day he failed to fill in —
  // and neither is a day before he existed: `expectedFrom` carries each man's first day (his first
  // settled attendance, his first sheet, or the day this app created his row). That floor is applied
  // HERE as well as in the settled denominator, because `pairs === null` in calendar mode means "every
  // day of the range", which is exactly how a man who joined four days ago ended up "Not Filled" for
  // forty.
  const rows: CoverageRow[] = [];
  for (const day of range.days) {
    for (const employee of employees) {
      const firstDay = settled.expectedFrom.get(employee.id);
      if (firstDay && day < firstDay) continue;
      if (settled.pairs && !settled.pairs.has(`${employee.id}:${day}`)) continue;
      const daySheets = sheetsByEmployeeDay.get(`${employee.id}:${day}`) ?? [];
      const entries: BookingEntryLike[] = daySheets.flatMap((sheet) => sheet.entries);
      // NO SHEET MEANS NO HOURS — including no overheads. Overheads are UNUSED CAPACITY on a day the
      // person was present, and a missing sheet is not evidence that they were: inventing 8h there
      // would turn the very gap this report exists to expose into a booking, and would make
      // "combined hours" claim a day nobody can account for. A day WITH a sheet does report the
      // capacity gap, because the sheet is what proves the day happened.
      //
      // ONE approved-OT fact per employee-day, taken from the day rows themselves (never summed
      // across two supervisors' sheets for the same man-day): CLMS approves overtime per man-day.
      const approvedFact = approvedOtForDays(daySheets).get(`${employee.id}|${day}`);
      const approvedOt = { hours: approvedFact?.hours ?? 0, fetched: approvedFact?.fetched ?? false };
      const booking = daySheets.length
        ? projectHoursFromEntries(entries, maxDailyHours, approvedOt)
        : {
            projectHours: {},
            projectOtHours: {},
            overhead: 0,
            totalAlloc: 0,
            regularTotalAlloc: 0,
            totalOtHours: 0,
            punchedOtHours: 0,
            otFetched: approvedOt.fetched,
            otNotBookedHours: 0,
          };
      rows.push({
        date: day,
        department: employee.department,
        section: employee.sectionAssignment?.section ?? null,
        supervisors: [...new Set(daySheets.map((sheet) => sheet.taggedBy.name))].sort(),
        // Two sheets can exist for one employee-day (a re-tag); their remarks are the same field on two rows, so
        // the joined text is what a reader would see on either screen. Blank collapses to null so an empty cell
        // stays empty rather than holding "".
        remarks: [...new Set(daySheets.map((sheet) => (sheet.remarks ?? "").trim()).filter(Boolean))].join(" | ") || null,
        employee: { id: employee.id, ecNo: employee.ecNo, name: employee.name },
        projectHours: booking.projectHours,
        projectOtHours: booking.projectOtHours,
        regularTotal: booking.regularTotalAlloc,
        otTotal: booking.totalOtHours,
        punchedOtHours: booking.punchedOtHours,
        approvedOtHours: approvedOt.hours,
        approvedOtFetched: approvedOt.fetched,
        otNotBookedHours: booking.otNotBookedHours,
        totalHours: booking.totalAlloc,
        overheads: booking.overhead,
        combinedHours: booking.totalAlloc + booking.overhead,
        status: combineCoverageStatuses(daySheets.map((sheet) => sheet.status)),
      });
    }
  }

  // ---- Coverage is computed over EVERY row, never over the page NOR over the status filter -----
  const coverage = buildCoverage(
    rows.map((row) => ({
      date: row.date,
      employeeId: row.employee.id,
      departmentId: row.department.id,
      departmentName: row.department.name,
      sectionId: row.section?.id ?? null,
      sectionName: row.section?.name ?? null,
      status: row.status,
    }))
  );
  const employeeDays = rows.length;
  const filledDays = rows.filter((row) => row.status !== NOT_FILLED).length;
  const employeesWithFilledDay = new Set(rows.filter((row) => row.status !== NOT_FILLED).map((row) => row.employee.id)).size;

  // The Approval Status filter narrows the DETAIL rows only: the coverage figures and the totals
  // above describe the whole roster, so filtering to "Not Filled" shows the gap rows while the
  // summary still states how big the gap is. `detailRows` is what the pager and the export use.
  const statusFilter = parseCoverageStatuses(filters.statuses);
  const detailRows = filterCoverageRows(rows, statusFilter);

  const pageSize = normalizePageSize(filters.pageSize);
  const pageCount = Math.max(1, Math.ceil(detailRows.length / pageSize));
  const page = options.includeAllRows ? 1 : Math.min(normalizePage(filters.page), pageCount);
  const pageRows = options.includeAllRows
    ? detailRows
    : detailRows.slice((page - 1) * pageSize, page * pageSize);

  return {
    from: range.from,
    to: range.to,
    days: range.days,
    generatedAt: new Date().toISOString(),
    denominator: {
      mode: settled.mode,
      employeeDays: rows.length,
      employeesOnCalendarDays: settled.employeesOnCalendarDays.length,
      /** Men whose first day falls inside the period: counted from that day, never before it. */
      employeesStartedInRange: settled.employeesStartedInRange.length,
    },
    provenance: {
      filters: [
        { label: "Period", value: `${range.from} to ${range.to} (${range.days.length} day(s))` },
        {
          label: "Denominator",
          value:
            (settled.mode === "SETTLED"
              ? `${settled.pairCount.toLocaleString("en-IN")} man-day(s) each man actually owed, from settled attendance` +
                (settled.employeesOnCalendarDays.length
                  ? ` (${settled.employeesOnCalendarDays.length} man/men had no settled attendance — calendar days used for them)`
                  : "")
              : `all ${range.days.length} calendar day(s) per employee`) +
            (settled.employeesStartedInRange.length
              ? `; ${settled.employeesStartedInRange.length} man/men joined inside this period and are counted from their first day`
              : ""),
        },
        {
          label: "Department",
          value: effectiveDepartmentIds === null ? "All (no filter)" : effectiveDepartmentIds.join(", ") || "None",
        },
        { label: "Section", value: filters.sectionIds.length ? filters.sectionIds.join(", ") : "All (no filter)" },
        {
          label: "Projects (columns)",
          value: filters.projectIds.length ? projectColumns.map((project) => project.name).join(" · ") : "All projects",
        },
        {
          label: "Approval status (detail rows only)",
          value: statusFilter.length ? statusFilter.join(", ") : "All statuses",
        },
      ],
      scope: scopeLabel(scope, effectiveDepartmentIds),
      generatedBy: { id: actor.id, name: actor.name, role: actor.role },
    },
    definitions: {
      statuses: [
        { status: "Draft", meaning: "Timesheet is in draft, or was rejected / sent back to the supervisor" },
        { status: "Submitted", meaning: "Submitted by the supervisor, awaiting HOD approval" },
        { status: "HOD Approved", meaning: "Approved by the HOD, awaiting PM approval" },
        { status: "Approved", meaning: "Approved by the PM" },
        { status: NOT_FILLED, meaning: "No timesheet exists for this employee on this date" },
      ],
      hours: {
        regular: "Sum of booked regular slots: a shift slot (am1/am2/pm1/pm2) is 2h, a legacy hour slot is 1h.",
        overtime:
          "APPROVED overtime from CLMS (LabourWorks `AcceptedOT`) for the employee-day, kept under the Project of the Job Order the OT was booked against; approved OT nobody booked appears in the 'OT not booked' column.",
        overheads: `Unused regular capacity, computed once per employee-day: max(0, ${maxDailyHours}h - regular hours), and 0 on an OT-only day (OT then represents the whole attendance).`,
        combined: "Regular + OT + Overheads.",
        maxDailyHours,
      },
      population:
        "Every ACTIVE contract (CLMS) employee in scope, listed from his FIRST day — an employee with no timesheet is a row reading Not Filled, which is the point of the report, but a day before he existed is not one of his days.",
      duplicateSheets:
        "A sheet is unique per employee, date and supervisor, so one employee can appear on two supervisors' sheets on one day. The row sums their hours, names both supervisors, and reports the LEAST advanced status: a day is not approved until every sheet covering it is.",
      notes: [
        "Coverage counts the roster (employees) and the exposure (employee-days x dates) separately; an employee with one filled day out of twenty counts as covered AND leaves nineteen unfilled days.",
        "A man who joined inside the period is counted from his FIRST day (his earliest settled attendance, earliest sheet, or the day this app created his record) and named in the Denominator line. The days before that are not listed as Not Filled: he had not joined, so charging him with them invents absence and depresses his Section's coverage for something he could not have done.",
        "A date with NO sheet reports ZERO hours, including zero overheads: overheads are unused capacity on a day the person was present, and a missing sheet is not evidence that they were. A date WITH a sheet reports the capacity gap, because the sheet proves the day.",
        "The Project filter chooses which project COLUMNS appear; totals, overheads and combined hours always cover the whole day, so narrowing the columns cannot change them.",
        "The Approval Status filter narrows the DETAIL rows only. The coverage figures and the headline totals always describe the WHOLE roster — recomputing them from the filtered rows would make the filter circular: selecting 'Not Filled' would report 0% filled everywhere and hide the very gap being looked for.",
        "Days with no bookings at all are listed, not skipped: a date nobody filled in is the finding, not noise.",
      ],
    },
    // One extra column when CLMS approved overtime nobody booked a Job Order against: the hours are
    // real, and a report whose columns add up to less than the approved total is the report nobody
    // can reconcile. The key is reserved (`OT_NOT_BOOKED_COLOR_KEY`) so the UI can label it.
    projects:
      rows.some((row) => row.otNotBookedHours > 0)
        ? [...projectColumns, { colorKey: OT_NOT_BOOKED_COLOR_KEY, name: "OT not booked" }]
        : projectColumns,
    rows: pageRows,
    rowTotal: detailRows.length,
    page,
    pageSize,
    pageCount,
    coverage,
    totals: {
      employees: employees.length,
      employeeDays,
      filledDays,
      notFilledDays: employeeDays - filledDays,
      employeesWithNoFilledDay: employees.length - employeesWithFilledDay,
      filledPct: employeeDays === 0 ? 0 : filledDays / employeeDays,
    },
    maxDailyHours,
  };
}

function scopeLabel(scope: ReportScope, effectiveDepartmentIds: number[] | null): string {
  if (scope.kind === "NONE") return "None — this account has no usable scope, so the report is empty.";
  if (scope.kind === "ORGANISATION") {
    return effectiveDepartmentIds === null
      ? "Whole organisation (no Department filter)"
      : `Organisation scope, narrowed by the request to Department(s) ${effectiveDepartmentIds.join(", ")}`;
  }
  if (scope.kind === "PROJECTS") {
    // HONEST, NOT SILENT: this report's row set is the EMPLOYEE ROSTER, and a project scope cannot
    // define who is in it. The route gate refuses that role before it can reach here; if a caller
    // ever did, the report says exactly why it holds no rows rather than pretending to be empty.
    return `Project scope (${scope.projectIds.length} assigned project(s)) — this report lists the `
      + "employee roster, which a project scope cannot define, so it contains no rows.";
  }
  const ids = reportScopeDepartmentIds(scope);
  return ids.length > 1
    ? `Departments ${ids.join(", ")} (the account's own scope; the request can only narrow it)`
    : `Department ${scope.departmentId} (the account's own scope; the request can only narrow it)`;
}

/** An honest empty report — used for a disjoint scope. It still carries the definitions. */
function emptyReport(
  filters: CoverageFilters,
  actor: CoverageActor,
  range: Extract<ReturnType<typeof coverageRange>, { ok: true }>,
  maxDailyHours: number,
  scope: string
): TimesheetCoverageReport {
  return {
    from: range.from,
    to: range.to,
    days: range.days,
    generatedAt: new Date().toISOString(),
    // A disjoint scope was refused before any roster was read, so the emptiness has nothing to do with days.
    denominator: { mode: "CALENDAR", employeeDays: 0, employeesOnCalendarDays: 0 },
    provenance: {
      filters: [
        { label: "Period", value: `${range.from} to ${range.to} (${range.days.length} day(s))` },
        { label: "Denominator", value: `all ${range.days.length} calendar day(s)` },
        { label: "Department", value: "None — the request is outside your scope" },
      ],
      scope,
      generatedBy: { id: actor.id, name: actor.name, role: actor.role },
    },
    definitions: {
      statuses: [],
      hours: { regular: "", overtime: "", overheads: "", combined: "", maxDailyHours },
      population: "Nothing is in scope, so there is no population to report.",
      duplicateSheets: "",
      notes: ["An empty report from a disjoint filter is the honest answer; the filter is never widened to your own Department."],
    },
    projects: [],
    rows: [],
    rowTotal: 0,
    page: 1,
    pageSize: normalizePageSize(filters.pageSize),
    pageCount: 1,
    coverage: [],
    totals: { employees: 0, employeeDays: 0, filledDays: 0, notFilledDays: 0, employeesWithNoFilledDay: 0, filledPct: 0 },
    maxDailyHours,
  };
}
