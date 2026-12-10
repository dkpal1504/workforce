/**
 * Project × WBS × Job Order × Department — the operator's monthly Regular/OT matrix, in the app.
 *
 * This is the report that used to be pulled by hand (`scripts/wbs-department-timesheet-report.py` in the
 * skill, then a manual ExcelJS pass). The layout is the one the operator accepted and must not drift:
 *
 *   Month | Project | Project Name | WBS | Job Order | <dept> Regular | OT … | Total Regular | OT
 *
 *   per project:  one row per (WBS, Job Order) with hours, then `Sub total Hrs`, then `Sub total (Mandays)`
 *   per month  :  a TOTAL block — Sub total Hrs, Sub total (Mandays), Overheads (nos),
 *                 Not Allocated (nos), Grand Total
 *   closing    :  an `ALL <first>..<last>` block with the same five rows, only when >1 month is asked for
 *
 * WHY THE ARITHMETIC LIVES HERE AND NOT IN THE ROUTE: the three figures that make this report easy to get
 * silently wrong (Non-Project hours leaking into both the project rows and `Overheads`, the attendance
 * window running past the register, a WBS that drops rows) are all decided during assembly. Keeping it a
 * pure function over loaded rows is what lets `projectWbsJoReport.test.ts` pin them without a database.
 *
 * POSTGRES ASSUMPTION: the three aggregates are raw SQL because the slot→hours rule (`shift_slot` = 2h,
 * legacy `hour_slot` = 1h) cannot be expressed in `groupBy`. Date bounds MUST be bound as `Date` objects —
 * a string parameter fails against a timestamp column (`operator does not exist: timestamp >= text`).
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../db";

/**
 * The statuses a booking must hold to be COUNTED. Deliberately NOT `NON_DRAFT_STATUSES` from
 * `attendanceHours.ts`: that list includes REJECTED / FINAL_REJECTED / PLANNING_RETURNED, and a rejected
 * sheet contributing hours to a report titled "booked hours" is a silent lie. The excluded volume is
 * counted and printed instead, so the exclusion is visible rather than assumed.
 */
export const COUNTED_STATUSES = ["SUBMITTED", "SUP_APPROVED", "HOD_APPROVED", "PM_APPROVED"] as const;

/** Attendance classes that mean the man was on site (the register's own vocabulary). */
const PRESENT_CLASSES = ["WORKED", "WORKED_HOLIDAY", "WORKED_WEEKLY_OFF"] as const;

/** Hours per booked manday — the divisor on every `Sub total (Mandays)` row. */
export const HOURS_PER_DAY = 8;

/** A longer span is almost certainly a mistyped year; refuse instead of building a 60-column monster. */
export const MAX_SPAN_MONTHS = 24;

export type MonthWindow = {
  /** `YYYY-MM` — the Month cell, so a pivot on it isolates one month. */
  label: string;
  /** Inclusive first day reported (clipped to the request, and to the month's first booked day). */
  start: string;
  /** Exclusive end day. */
  endExclusive: string;
  /** Exclusive end used for the attendance query; never past the register's last day + 1. */
  attendanceEnd: string;
  /** The requested start, when `start` was pulled forward to the month's first booked day. */
  startAdjustedFrom: string | null;
};

export type HoursRow = {
  projectId: number;
  wbsId: number | null;
  jobOrderId: number | null;
  departmentId: number | null;
  regular: number;
  overtime: number;
};

export type MonthInput = {
  window: MonthWindow;
  hours: HoursRow[];
  overheadDays: Record<number, number>;
  /** null = no attendance register to answer with (never zero — `n/a` is printed instead). */
  notAllocatedDays: Record<number, number> | null;
  excluded: { rows: number; regular: number; overtime: number };
};

export type DepartmentRef = { id: number; name: string };
export type ProjectRef = { id: number; code: string; name: string; isNonProject: boolean; sortOrder: number };
export type WbsRef = { id: number; projectId: number; code: string; name: string; sortOrder: number };
export type JobOrderRef = { id: number; code: string; name: string };

export type AssembleInput = {
  departments: DepartmentRef[];
  projects: ProjectRef[];
  wbs: WbsRef[];
  jobOrders: JobOrderRef[];
  months: MonthInput[];
  registerMax: string | null;
  entriesMax: string | null;
};

export type MonthSummary = {
  label: string;
  start: string;
  endExclusive: string;
  attendanceEnd: string;
  startAdjustedFrom: string | null;
  regular: number;
  overtime: number;
  subTotalMd: number;
  overheadDays: number;
  notAllocatedDays: number | null;
  grandTotalMd: number;
  excluded: { rows: number; regular: number; overtime: number };
};

export type ProjectWbsJoReport = {
  from: string;
  to: string;
  generatedAt: string;
  header1: string[];
  header2: string[];
  /** Lead columns are strings; every hour/manday cell is a number, or null for "blank = zero". */
  rows: (string | number | null)[][];
  columns: number;
  /** Project × WBS × Job Order rows only (no band rows, no blanks) — what the reader counts. */
  detailRowCount: number;
  months: MonthSummary[];
  totals: {
    regular: number;
    overtime: number;
    subTotalMd: number;
    overheadDays: number;
    notAllocatedDays: number | null;
    grandTotalMd: number;
    excludedRows: number;
  };
  notes: string[];
  meta: { registerMax: string | null; entriesMax: string | null; departments: number };
};

/** `YYYY-MM-DD` + n days, in UTC so a DST boundary can never move a month. */
export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function nextMonthFirst(monthStart: string): string {
  const [year, month] = monthStart.split("-").map(Number);
  return new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
}

/**
 * One window per calendar month the requested span touches, each clipped to the span.
 *
 * A month is the report's unit (the operator pivots on it), so a two-week request still produces whole
 * month BLOCKS covering only those days — never a "partial month" label that hides where it stopped.
 */
export function monthWindowsFor(
  from: string,
  to: string
): Array<Pick<MonthWindow, "label" | "start" | "endExclusive">> {
  const out: Array<Pick<MonthWindow, "label" | "start" | "endExclusive">> = [];
  const end = addDays(to, 1);
  let cursor = `${from.slice(0, 7)}-01`;
  let guard = 0;
  while (cursor < end && guard < 120) {
    guard += 1;
    const next = nextMonthFirst(cursor);
    const start = cursor < from ? from : cursor;
    const endExclusive = next < end ? next : end;
    out.push({ label: cursor.slice(0, 7), start, endExclusive });
    cursor = next;
  }
  return out;
}

export function monthsInSpan(from: string, to: string): number {
  return monthWindowsFor(from, to).length;
}

const toNumber = (value: unknown): number => {
  if (value == null) return 0;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** The department columns, plus a synthetic one when a booking carries no (or an unknown) department. */
function departmentColumns(input: AssembleInput): DepartmentRef[] {
  const columns = [...input.departments].sort((a, b) => a.id - b.id);
  const known = new Set(columns.map((dept) => dept.id));
  const unknown = new Set<number>();
  for (const month of input.months) {
    for (const row of month.hours) {
      if (row.departmentId == null || !known.has(row.departmentId)) unknown.add(row.departmentId ?? 0);
    }
  }
  for (const id of [...unknown].sort((a, b) => a - b)) {
    columns.push({ id, name: id === 0 ? "(no department)" : `Department #${id}` });
  }
  return columns;
}

function jobOrderLabel(ref: JobOrderRef | undefined, id: number | null): string {
  if (id == null || id === 0) return "(no Job Order)";
  if (!ref) return `Job Order #${id}`;
  return ref.name ? `${ref.code} - ${ref.name}` : ref.code;
}

function wbsLabel(ref: WbsRef | undefined, id: number): string {
  if (id === 0 || !ref) return id === 0 ? "(no WBS)" : `WBS #${id}`;
  return ref.name ? `${ref.code} - ${ref.name}` : ref.code;
}

const addTo = (map: Map<number, number>, key: number, value: number): void => {
  if (!value) return;
  map.set(key, (map.get(key) ?? 0) + value);
};

const divideByDay = (source: Map<number, number>): Map<number, number> =>
  new Map([...source.entries()].map(([deptId, hours]) => [deptId, hours / HOURS_PER_DAY]));

const sumOf = (source: Map<number, number>): number =>
  [...source.values()].reduce((sum, value) => sum + value, 0);

/**
 * Assemble the matrix. Pure: same input, same sheet — which is what makes the two structural invariants
 * testable (detail rows must sum to the project Sub totals; those must sum to the month's Sub total).
 */
export function assembleProjectWbsJoReport(input: AssembleInput): ProjectWbsJoReport {
  const departments = departmentColumns(input);
  const deptIds = departments.map((dept) => dept.id);
  const wbsById = new Map(input.wbs.map((entry) => [entry.id, entry]));
  const jobOrderById = new Map(input.jobOrders.map((entry) => [entry.id, entry]));
  const nonProjectIds = new Set(input.projects.filter((project) => project.isNonProject).map((project) => project.id));

  const header1 = ["Month", "Project", "Project Name", "WBS", "Job Order"];
  const header2 = ["", "", "", "", ""];
  for (const dept of departments) {
    header1.push(dept.name, "");
    header2.push("Regular", "OT");
  }
  header1.push("Total", "");
  header2.push("Regular", "OT");

  const rows: (string | number | null)[][] = [];
  let detailRowCount = 0;

  const emit = (
    month: string,
    projectCode: string,
    projectName: string,
    band: string,
    jobOrder: string,
    regular: Map<number, number>,
    overtime: Map<number, number>
  ): void => {
    const line: (string | number | null)[] = [month, projectCode, projectName, band, jobOrder];
    let totalRegular = 0;
    let totalOvertime = 0;
    for (const deptId of deptIds) {
      const regularHours = regular.get(deptId) ?? 0;
      const overtimeHours = overtime.get(deptId) ?? 0;
      totalRegular += regularHours;
      totalOvertime += overtimeHours;
      line.push(regularHours || null, overtimeHours || null);
    }
    line.push(totalRegular || null, totalOvertime || null);
    rows.push(line);
  };

  // Totals across every month, per department, for the closing ALL block.
  const allRegular = new Map<number, number>();
  const allOvertime = new Map<number, number>();
  const allOverhead = new Map<number, number>();
  const allNotAllocated = new Map<number, number>();

  const monthSummaries: MonthSummary[] = [];

  for (const [index, month] of input.months.entries()) {
    const regular = new Map<string, number>();
    const overtime = new Map<string, number>();
    const projectsWithHours = new Set<number>();

    for (const row of month.hours) {
      const key = `${row.projectId}|${row.wbsId ?? 0}|${row.jobOrderId ?? 0}|${row.departmentId ?? 0}`;
      regular.set(key, (regular.get(key) ?? 0) + row.regular);
      overtime.set(key, (overtime.get(key) ?? 0) + row.overtime);
      projectsWithHours.add(row.projectId);
    }

    // Project order follows the master data; a project that only exists on bookings still gets its rows
    // (sorted last) rather than having its hours vanish from the sheet while they stay in the totals.
    const projectOrder = [...input.projects].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
    for (const project of projectOrder) {
      if (project.isNonProject || !projectsWithHours.has(project.id)) continue;

      // Which (WBS, Job Order) pairs carry hours for this project.
      const pairs = new Map<number, Set<number>>();
      for (const [key, hours] of regular.entries()) {
        const [pid, wbsId, jobOrderId] = key.split("|").map(Number);
        if (pid !== project.id) continue;
        if (!hours && !(overtime.get(key) ?? 0)) continue;
        if (!pairs.has(wbsId)) pairs.set(wbsId, new Set());
        pairs.get(wbsId)!.add(jobOrderId);
      }
      if (!pairs.size) continue;

      const wbsOrder = input.wbs
        .filter((entry) => entry.projectId === project.id)
        .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code))
        .map((entry) => entry.id);
      for (const wbsId of [...pairs.keys()].sort((a, b) => a - b)) {
        if (!wbsOrder.includes(wbsId)) wbsOrder.push(wbsId);
      }

      const projectRegular = new Map<number, number>();
      const projectOvertime = new Map<number, number>();
      for (const wbsId of wbsOrder) {
        const jobOrderIds = pairs.get(wbsId);
        if (!jobOrderIds) continue;
        const orderedJobOrders = [...jobOrderIds].sort((a, b) => {
          const left = jobOrderById.get(a)?.code ?? "";
          const right = jobOrderById.get(b)?.code ?? "";
          return left.localeCompare(right) || a - b;
        });
        for (const jobOrderId of orderedJobOrders) {
          const byDeptRegular = new Map<number, number>();
          const byDeptOvertime = new Map<number, number>();
          for (const deptId of deptIds) {
            const key = `${project.id}|${wbsId}|${jobOrderId}|${deptId}`;
            addTo(byDeptRegular, deptId, regular.get(key) ?? 0);
            addTo(byDeptOvertime, deptId, overtime.get(key) ?? 0);
          }
          if (!byDeptRegular.size && !byDeptOvertime.size) continue;
          emit(
            month.window.label,
            project.code,
            project.name,
            wbsLabel(wbsById.get(wbsId), wbsId),
            jobOrderLabel(jobOrderById.get(jobOrderId), jobOrderId),
            byDeptRegular,
            byDeptOvertime
          );
          detailRowCount += 1;
          for (const [deptId, hours] of byDeptRegular) addTo(projectRegular, deptId, hours);
          for (const [deptId, hours] of byDeptOvertime) addTo(projectOvertime, deptId, hours);
        }
      }
      if (!projectRegular.size && !projectOvertime.size) continue;
      emit(month.window.label, project.code, project.name, "Sub total Hrs", "", projectRegular, projectOvertime);
      emit(month.window.label, project.code, project.name, "Sub total (Mandays)", "", divideByDay(projectRegular), divideByDay(projectOvertime));
    }

    /*
     * THE MONTH'S OWN TOTALS EXCLUDE THE NON-PROJECT PROJECT. Its hours are reported as `Overheads (nos)`,
     * counted in DAYS; including them here as well was the bug that made October read 57,308 h instead of
     * 23,654 h, because the same hours appeared once as project work and again as an overhead.
     */
    const monthRegular = new Map<number, number>();
    const monthOvertime = new Map<number, number>();
    for (const [key, hours] of regular.entries()) {
      const [pid, , , deptId] = key.split("|").map(Number);
      if (nonProjectIds.has(pid)) continue;
      addTo(monthRegular, deptId, hours);
    }
    for (const [key, hours] of overtime.entries()) {
      const [pid, , , deptId] = key.split("|").map(Number);
      if (nonProjectIds.has(pid)) continue;
      addTo(monthOvertime, deptId, hours);
    }
    const overhead = new Map<number, number>(
      Object.entries(month.overheadDays).map(([deptId, days]) => [Number(deptId), days])
    );
    const notAllocated =
      month.notAllocatedDays == null
        ? null
        : new Map<number, number>(
            Object.entries(month.notAllocatedDays).map(([deptId, days]) => [Number(deptId), days])
          );

    rows.push(new Array(header1.length).fill(null));
    emit(month.window.label, "TOTAL", "", "Sub total Hrs", "", monthRegular, monthOvertime);
    emit(month.window.label, "TOTAL", "", "Sub total (Mandays)", "", divideByDay(monthRegular), divideByDay(monthOvertime));
    emit(month.window.label, "TOTAL", "", "Overheads (nos)", "", overhead, new Map());
    emit(month.window.label, "TOTAL", "", "Not Allocated (nos)", "", notAllocated ?? new Map(), new Map());
    if (notAllocated == null) {
      // `n/a` replaces the Regular cell of the last department pair: a zero there would read as
      // "nothing unallocated", which is a different claim from "this source has no register".
      const marker = rows[rows.length - 1];
      if (marker) marker[marker.length - 2] = "n/a";
    }
    const grandRegular = new Map<number, number>();
    const grandOvertime = new Map<number, number>();
    for (const deptId of deptIds) {
      const bookedMd = (monthRegular.get(deptId) ?? 0) / HOURS_PER_DAY;
      addTo(grandRegular, deptId, bookedMd + (overhead.get(deptId) ?? 0) + (notAllocated?.get(deptId) ?? 0));
      addTo(grandOvertime, deptId, (monthOvertime.get(deptId) ?? 0) / HOURS_PER_DAY);
    }
    emit(month.window.label, "TOTAL", "", "Grand Total", "", grandRegular, grandOvertime);

    for (const [deptId, hours] of monthRegular) addTo(allRegular, deptId, hours);
    for (const [deptId, hours] of monthOvertime) addTo(allOvertime, deptId, hours);
    for (const [deptId, days] of overhead) addTo(allOverhead, deptId, days);
    for (const [deptId, days] of notAllocated ?? new Map<number, number>()) addTo(allNotAllocated, deptId, days);

    const regularHours = sumOf(monthRegular);
    const overtimeHours = sumOf(monthOvertime);
    const overheadTotal = sumOf(overhead);
    const notAllocatedTotal = notAllocated == null ? null : sumOf(notAllocated);
    monthSummaries.push({
      label: month.window.label,
      start: month.window.start,
      endExclusive: month.window.endExclusive,
      attendanceEnd: month.window.attendanceEnd,
      startAdjustedFrom: month.window.startAdjustedFrom,
      regular: regularHours,
      overtime: overtimeHours,
      subTotalMd: regularHours / HOURS_PER_DAY,
      overheadDays: overheadTotal,
      notAllocatedDays: notAllocatedTotal,
      // The README's Grand Total is booked MD + overheads + not allocated — OT stays in its own column.
      grandTotalMd: regularHours / HOURS_PER_DAY + overheadTotal + (notAllocatedTotal ?? 0),
      excluded: month.excluded,
    });

    if (index < input.months.length - 1) rows.push(new Array(header1.length).fill(null));
  }

  // The closing block repeats the five per-month rows summed. A single-month request already ends with
  // that month's own TOTAL block, so repeating it under an "ALL" label would just duplicate five rows.
  if (input.months.length > 1) {
    const label = `ALL ${monthSummaries[0].label}..${monthSummaries[monthSummaries.length - 1].label}`;
    const allGrandRegular = new Map<number, number>();
    const allGrandOvertime = new Map<number, number>();
    for (const deptId of deptIds) {
      addTo(
        allGrandRegular,
        deptId,
        (allRegular.get(deptId) ?? 0) / HOURS_PER_DAY + (allOverhead.get(deptId) ?? 0) + (allNotAllocated.get(deptId) ?? 0)
      );
      addTo(allGrandOvertime, deptId, (allOvertime.get(deptId) ?? 0) / HOURS_PER_DAY);
    }
    rows.push(new Array(header1.length).fill(null));
    emit(label, "TOTAL", "", "Sub total Hrs", "", allRegular, allOvertime);
    emit(label, "TOTAL", "", "Sub total (Mandays)", "", divideByDay(allRegular), divideByDay(allOvertime));
    emit(label, "TOTAL", "", "Overheads (nos)", "", allOverhead, new Map());
    // A month with no register day contributes nothing here and is named in the notes; printing `n/a`
    // for the whole block would throw away the months that DO have a register.
    emit(label, "TOTAL", "", "Not Allocated (nos)", "", allNotAllocated, new Map());
    emit(label, "TOTAL", "", "Grand Total", "", allGrandRegular, allGrandOvertime);
  }

  const sumMonths = (pick: (month: MonthSummary) => number): number =>
    monthSummaries.reduce((sum, month) => sum + pick(month), 0);
  const monthsWithNotAllocated = monthSummaries.filter((month) => month.notAllocatedDays != null);
  // A month without register coverage contributes nothing to the total; the note names the gap rather
  // than letting a partial sum look complete.
  const totalsNotAllocated =
    monthsWithNotAllocated.length === 0 ? null : monthsWithNotAllocated.reduce((sum, month) => sum + (month.notAllocatedDays ?? 0), 0);
  const excludedRows = sumMonths((month) => month.excluded.rows);
  const lastMonth = monthSummaries[monthSummaries.length - 1];

  const notes: string[] = [];
  notes.push(
    `Counted statuses: ${COUNTED_STATUSES.join(", ")}. DRAFT / REJECTED / returned sheets are excluded (${excludedRows} booking rows, ${sumMonths(
      (month) => month.excluded.regular
    )} regular h, ${sumMonths((month) => month.excluded.overtime)} OT h).`
  );
  notes.push(
    "Regular hours: a shift-slot booking counts 2 h, a legacy hour-slot booking 1 h. OT hours: the supervisor-entered overtime on the booking. Sub total (Mandays) = hours ÷ 8."
  );
  notes.push(
    "Overheads (nos) are MAN-DAYS (distinct employee × date) booked to the flagged Non-Project project, counted in days and kept OUT of Sub total Hrs so the two never double count."
  );
  notes.push(
    "Not Allocated (nos) are present attendance days (WORKED / WORKED_HOLIDAY / WORKED_WEEKLY_OFF, accepted hours > 0) with no counted booking that day, by the employee's own department."
  );
  notes.push(
    "Grand Total = Sub total (Mandays) + Overheads + Not Allocated; OT is kept in its own column and is not part of that total. A blank cell is zero."
  );
  for (const month of monthSummaries) {
    if (month.startAdjustedFrom) {
      notes.push(
        `${month.label}: reported from ${month.start}, the month's first booked day, instead of ${month.startAdjustedFrom} as requested — starting earlier pairs filing days with a full month of attendance and inflates Not Allocated.`
      );
    }
  }
  for (const month of monthSummaries) {
    if (month.notAllocatedDays == null) {
      notes.push(
        `${month.label}: the attendance register holds no settled day in this month (latest register day ${input.registerMax ?? "none"}), so Not Allocated is n/a here — a zero would claim nobody was unbooked.`
      );
    } else if (month.attendanceEnd < month.endExclusive) {
      notes.push(
        `${month.label}: the attendance register ends before the booking window, so Not Allocated is measured to ${addDays(
          month.attendanceEnd,
          -1
        )} inclusive.`
      );
    }
  }
  if (monthsWithNotAllocated.length && monthsWithNotAllocated.length < monthSummaries.length) {
    notes.push(
      `Not Allocated covers only ${monthsWithNotAllocated
        .map((month) => month.label)
        .join(", ")}; the other month(s) have no settled register day, so the ALL block's Not Allocated (and Grand Total) are partial.`
    );
  }
  const synthetic = departments.filter((dept) => !input.departments.some((real) => real.id === dept.id));
  if (synthetic.length) {
    notes.push(
      `Columns ${synthetic.map((dept) => `"${dept.name}"`).join(", ")} hold bookings whose frozen department is missing from the master data — reported rather than dropped.`
    );
  }

  return {
    from: input.months[0]?.window.start ?? "",
    to: lastMonth ? addDays(lastMonth.endExclusive, -1) : "",
    generatedAt: new Date().toISOString(),
    header1,
    header2,
    rows,
    columns: header1.length,
    detailRowCount,
    months: monthSummaries,
    totals: {
      regular: sumMonths((month) => month.regular),
      overtime: sumMonths((month) => month.overtime),
      subTotalMd: sumMonths((month) => month.subTotalMd),
      overheadDays: sumMonths((month) => month.overheadDays),
      notAllocatedDays: totalsNotAllocated,
      grandTotalMd: sumMonths((month) => month.grandTotalMd),
      excludedRows,
    },
    notes,
    meta: {
      registerMax: input.registerMax,
      entriesMax: input.entriesMax,
      departments: departments.length,
    },
  };
}

/** Build filters shared by the screen preview and both downloads. */
export type BuildFilters = { from: string; to: string };

/** The last day the attendance register holds, or null when it holds nothing. */
async function registerMaxDate(): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ last_day: Date | string | null }>>(
    Prisma.sql`select max(work_date) as last_day from attendance_day`
  );
  const value = rows[0]?.last_day;
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

async function entriesMaxDate(): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ last_day: Date | string | null }>>(
    Prisma.sql`select max(work_date) as last_day from timesheet_entries`
  );
  const value = rows[0]?.last_day;
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

async function firstBookedDay(start: string, endExclusive: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ first_day: Date | string | null }>>(Prisma.sql`
    select min(work_date) as first_day from timesheet_entries
    where work_date >= ${new Date(`${start}T00:00:00Z`)}
      and work_date < ${new Date(`${endExclusive}T00:00:00Z`)}
      and status in (${Prisma.join([...COUNTED_STATUSES])})`);
  const value = rows[0]?.first_day;
  if (value == null) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/**
 * Load and assemble the report for a date range (inclusive `from`/`to`).
 *
 * The FIRST month is clamped to its own first counted booking day. `attendance_day` covers days the
 * bookings do not (the app's first filing day is late in its first month), so a range that starts before
 * the yard filed anything pairs filing days with a full month of attendance and inflates `Not Allocated`
 * several-fold. The clamp only moves the ATTENDANCE window (no booking exists earlier), and every month
 * it touched says so in the notes — silent, it would be indistinguishable from a lost month.
 */
export async function buildProjectWbsJoReport(filters: BuildFilters): Promise<ProjectWbsJoReport> {
  const [departments, projects, wbs, jobOrders, registerMax, entriesMax] = await Promise.all([
    prisma.department.findMany({ select: { id: true, name: true } }),
    prisma.project.findMany({
      select: { id: true, code: true, name: true, isNonProject: true, sortOrder: true },
    }),
    prisma.projectWbs.findMany({ select: { id: true, projectId: true, wbsCode: true, name: true, sortOrder: true } }),
    prisma.jobOrder.findMany({ select: { id: true, code: true, name: true } }),
    registerMaxDate(),
    entriesMaxDate(),
  ]);

  const months: MonthInput[] = [];
  for (const [index, window] of monthWindowsFor(filters.from, filters.to).entries()) {
    let start = window.start;
    let startAdjustedFrom: string | null = null;
    if (index === 0) {
      const first = await firstBookedDay(start, window.endExclusive);
      if (first && first > start) {
        startAdjustedFrom = start;
        start = first;
      }
    }
    // The register can end before the booking window (a month still open) — never measure unbooked
    // attendance on days the yard has not settled yet. A month the register does not reach AT ALL is
    // reported as `n/a`, not zero: zero would claim nobody was unbooked.
    const registerNextDay = registerMax == null ? null : addDays(registerMax, 1);
    const registerTouchesMonth = registerNextDay != null && registerNextDay > start;
    const attendanceEnd = registerNextDay != null && registerNextDay < window.endExclusive ? registerNextDay : window.endExclusive;
    const attendanceWindowStart = registerTouchesMonth ? start : window.endExclusive;

    const startDate = new Date(`${start}T00:00:00Z`);
    const endDate = new Date(`${window.endExclusive}T00:00:00Z`);
    const attendanceStart = new Date(`${attendanceWindowStart}T00:00:00Z`);
    const attendanceEndDate = new Date(`${attendanceEnd}T00:00:00Z`);

    const [hoursRows, overheadRows, notAllocatedRows, excludedRows] = await Promise.all([
      prisma.$queryRaw<
        Array<{
          project_id: number;
          project_wbs_id: number | null;
          job_order_id: number | null;
          department_id: number | null;
          reg: unknown;
          ot: unknown;
        }>
      >(Prisma.sql`
        select t.project_id as project_id, t.project_wbs_id as project_wbs_id, t.job_order_id as job_order_id,
               t.department_id as department_id,
               sum(case when t.shift_slot is not null then 2 when t.hour_slot is not null then 1 else 0 end) as reg,
               sum(coalesce(t.ot_hours, 0)) as ot
        from timesheet_entries t
        where t.work_date >= ${startDate} and t.work_date < ${endDate}
          and t.status in (${Prisma.join([...COUNTED_STATUSES])})
        group by t.project_id, t.project_wbs_id, t.job_order_id, t.department_id`),
      prisma.$queryRaw<Array<{ department_id: number | null; days: unknown }>>(Prisma.sql`
        select t.department_id as department_id,
               count(distinct t.employee_id || '|' || t.work_date) as days
        from timesheet_entries t
        join projects p on p.id = t.project_id
        where p.is_non_project
          and t.work_date >= ${startDate} and t.work_date < ${endDate}
          and t.status in (${Prisma.join([...COUNTED_STATUSES])})
        group by t.department_id`),
      prisma.$queryRaw<Array<{ department_id: number | null; days: unknown }>>(Prisma.sql`
        select e.department_id as department_id, count(*) as days
        from attendance_day a
        join employees e on e.id = a.employee_id
        where a.work_date >= ${attendanceStart} and a.work_date < ${attendanceEndDate}
          and a.attendance_class in (${Prisma.join([...PRESENT_CLASSES])})
          and a.accepted_hours > 0
          and not exists (
            select 1 from timesheet_entries t
            where t.employee_id = a.employee_id and t.work_date = a.work_date
              and t.status in (${Prisma.join([...COUNTED_STATUSES])})
          )
        group by e.department_id`),
      prisma.$queryRaw<Array<{ nrows: unknown; reg: unknown; ot: unknown }>>(Prisma.sql`
        select count(*) as nrows,
               sum(case when shift_slot is not null then 2 when hour_slot is not null then 1 else 0 end) as reg,
               sum(coalesce(ot_hours, 0)) as ot
        from timesheet_entries
        where work_date >= ${startDate} and work_date < ${endDate}
          and status not in (${Prisma.join([...COUNTED_STATUSES])})`),
    ]);

    const hours: HoursRow[] = hoursRows.map((row) => ({
      projectId: row.project_id,
      wbsId: row.project_wbs_id,
      jobOrderId: row.job_order_id,
      departmentId: row.department_id,
      regular: toNumber(row.reg),
      overtime: toNumber(row.ot),
    }));

    const byDepartment = (rows: Array<{ department_id: number | null; days: unknown }>): Record<number, number> => {
      const out: Record<number, number> = {};
      for (const row of rows) {
        const key = row.department_id ?? 0;
        out[key] = (out[key] ?? 0) + toNumber(row.days);
      }
      return out;
    };

    const excluded = excludedRows[0];
    months.push({
      window: { ...window, start, attendanceEnd, startAdjustedFrom },
      hours,
      overheadDays: byDepartment(overheadRows),
      // No register rows for the month — or none at all — means the answer is unknowable, not zero.
      notAllocatedDays: registerTouchesMonth ? byDepartment(notAllocatedRows) : null,
      excluded: {
        rows: toNumber(excluded?.nrows),
        regular: toNumber(excluded?.reg),
        overtime: toNumber(excluded?.ot),
      },
    });
  }

  return assembleProjectWbsJoReport({
    departments,
    projects: projects.map((project) => ({
      id: project.id,
      code: project.code,
      name: project.name,
      isNonProject: project.isNonProject,
      sortOrder: project.sortOrder,
    })),
    wbs: wbs.map((entry) => ({
      id: entry.id,
      projectId: entry.projectId,
      code: entry.wbsCode,
      name: entry.name ?? "",
      sortOrder: entry.sortOrder,
    })),
    jobOrders: jobOrders.map((entry) => ({ id: entry.id, code: entry.code, name: entry.name ?? "" })),
    months,
    registerMax,
    entriesMax,
  });
}
