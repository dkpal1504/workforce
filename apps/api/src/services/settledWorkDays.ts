import { prisma } from "../db";

/**
 * Which (employee, date) pairs a report is allowed to divide by.
 *
 * THE CUSTOMER'S RULE (2026-10-24): every worker can have a different weekly off, so a yard-wide calendar
 * cannot say who was expected to work. LabourWorks already answers it per man: his day is a WORKING day for
 * HIM when `OriginalStatus` is `P`, `P/HL` or `P/WO`. A day he was absent, on his weekly off, or on a
 * holiday is not a day he owed a timesheet — so it must not appear as a day he failed to fill one in.
 *
 * This replaces the plant calendar as the DENOMINATOR (the calendar still exists, and is still the right
 * thing to show a reader as "the yard's day", but it no longer decides who owed what).
 *
 * Two fallbacks, both chosen so a report never looks better than the truth:
 *   - SETTLE_REPORTS off        -> every pair (calendar days), i.e. today's numbers exactly
 *   - an employee with no settled rows in the range -> his calendar days, and he is named
 */

/**
 * The earliest day a man could possibly owe a sheet: the first day he EXISTED for this app.
 *
 * WHY THIS EXISTS (reported 2026-12): a man who joined four days ago was listed as "Not Filled" for the
 * whole reporting window — forty days of phantom absence in his Section's coverage, and his Section Head
 * carried the blame for it. The roster is built from the EMPLOYEE population, so a brand-new employee
 * inherits every date in the range, including the ones before the company had ever seen him.
 *
 * THE FLOOR IS THE EARLIEST EVIDENCE, never the latest: a settled attendance day (the register says he
 * was at work that day, which is the strongest possible evidence he existed), a sheet tagged for him, or
 * the moment this app created his row (the LabourWorks sync inserts on first sight). Taking the MINIMUM
 * means an org change that recreates an Employee row cannot hide real history, and it can only ever err
 * by ONE day early — `created_at` is a UTC instant while the settlement keys man-days on UTC midnight,
 * so a row created just after midnight IST lands on the previous UTC date. Erring early is the safe
 * direction: it never hides work that actually happened, and a day or two of margin does not move a
 * percentage. A day BEFORE the floor is not "not filled" — the man was not there to fill it.
 *
 * LabourWorks also carries `DateofJoining` on the register view; wiring that in as one more candidate is
 * the tightening this rule is designed for (see `references/new-joiner-attendance-floor.md`), because the
 * minimum only has to gain a member — nothing else changes.
 */
export function firstExpectedDay(evidence: {
  /** `employees.created_at`, as `YYYY-MM-DD` (UTC, matching the day keys the report uses). */
  createdAt: string;
  firstAttendanceDay?: string | null;
  firstSheetDay?: string | null;
}): string {
  const candidates = [evidence.createdAt, evidence.firstAttendanceDay, evidence.firstSheetDay].filter(
    (day): day is string => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
  );
  // `createdAt` is required, so there is always at least one candidate.
  return candidates.reduce((earliest, day) => (day < earliest ? day : earliest));
}

export type SettledCoverageMode = "CALENDAR" | "SETTLED";

export type SettledCoverage = {
  mode: SettledCoverageMode;
  /**
   * `employeeId:date` for every pair the report includes, or NULL in calendar mode (include everything).
   */
  pairs: Set<string> | null;
  /** The dates each employee owes, for callers that work per person (Not booked). NULL in calendar mode. */
  daysByEmployee: Map<number, string[]> | null;
  /**
   * The first day each man existed, `YYYY-MM-DD` — ALWAYS populated, in BOTH modes, because a day before
   * it must never be counted or listed whatever the denominator. A caller that reads `pairs === null` as
   * "include every day" has to intersect it with this floor or it reintroduces the phantom days.
   */
  expectedFrom: Map<number, string>;
  /** Employees with no settled attendance at all in the range: they keep their calendar days. */
  employeesOnCalendarDays: number[];
  /** Employees whose settled rows show no worked day at all: they owe nothing, and are named. */
  employeesWithNoWorkedDay: number[];
  /** Employees whose first day falls inside the range, so the days before it were dropped. */
  employeesStartedInRange: number[];
  /** How many (employee, date) pairs the report now divides by. */
  pairCount: number;
};

export function settleReportsEnabled(): boolean {
  return String(process.env.SETTLE_REPORTS || "false").toLowerCase() === "true";
}

/** Attendance classes that mean "he was here": the source said P, P/HL or P/WO. */
const WORKED_CLASSES = new Set(["WORKED", "WORKED_WEEKLY_OFF", "WORKED_HOLIDAY"]);

/**
 * The decision, pure, so the states that matter are testable without a database: a man with a different
 * weekly off, a man with no settled data at all, and the flag being off.
 */
export function chooseSettledCoverage(input: {
  mode: SettledCoverageMode;
  employeeIds: readonly number[];
  rangeDays: readonly string[];
  /** Settled rows for the range: one per man-day, with the class the settlement decided. */
  settled: ReadonlyArray<{ employeeId: number; date: string; attendanceClass: string }>;
  /** Each man's first day (see `firstExpectedDay`). Days before it are never counted, in EITHER mode. */
  expectedFrom?: ReadonlyMap<number, string>;
}): SettledCoverage {
  const { mode, employeeIds, rangeDays, settled } = input;
  const expectedFrom = new Map(input.expectedFrom ?? []);
  const floorOf = (employeeId: number): string | null => expectedFrom.get(employeeId) ?? null;
  /** The range days this man can be expected on: everything from his first day onwards. */
  const expectedDays = (employeeId: number): string[] => {
    const floor = floorOf(employeeId);
    return floor === null ? [...rangeDays] : rangeDays.filter((day) => day >= floor);
  };
  /**
   * A man whose first day falls inside the range is counted from that day, and NAMED: the reader has to
   * be able to tell "he was not there yet" from "the roster is short of him", which are the same number
   * if the clamp is silent.
   */
  const employeesStartedInRange = employeeIds.filter((employeeId) => {
    const floor = floorOf(employeeId);
    return floor !== null && rangeDays.length > 0 && floor > rangeDays[0] && floor <= rangeDays[rangeDays.length - 1];
  });

  if (mode === "CALENDAR" || employeeIds.length === 0 || rangeDays.length === 0) {
    // Calendar mode still honours the FLOOR: `pairs: null` means "every day of the range" to callers, so
    // the per-man clamp has to travel in `expectedFrom` (and in `pairCount` here) or a new joiner is
    // back-dated exactly as before.
    const pairCount = employeeIds.reduce((sum, employeeId) => sum + expectedDays(employeeId).length, 0);
    return {
      mode: "CALENDAR",
      pairs: null,
      daysByEmployee: null,
      expectedFrom,
      employeesOnCalendarDays: [],
      employeesWithNoWorkedDay: [],
      employeesStartedInRange,
      pairCount,
    };
  }

  const byEmployee = new Map<number, string[]>();
  for (const row of settled) {
    if (!WORKED_CLASSES.has(row.attendanceClass)) continue;
    const list = byEmployee.get(row.employeeId);
    if (list) list.push(row.date);
    else byEmployee.set(row.employeeId, [row.date]);
  }
  const settledIds = new Set(settled.map((row) => row.employeeId));

  const pairs = new Set<string>();
  const daysByEmployee = new Map<number, string[]>();
  const employeesOnCalendarDays: number[] = [];
  const employeesWithNoWorkedDay: number[] = [];

  for (const employeeId of employeeIds) {
    const floor = floorOf(employeeId);
    const notBefore = (day: string): boolean => floor === null || day >= floor;
    if (!settledIds.has(employeeId)) {
      // No settled attendance for this man in the range: keep his calendar days rather than dropping him
      // out of the report, and name him so the reason is visible. From his FIRST day only — a man who
      // joined three days ago owes three days, not the whole window.
      const days = expectedDays(employeeId);
      if (days.length === 0) {
        // He appears in the roster but did not exist inside this range at all: nothing to count.
        daysByEmployee.set(employeeId, []);
        continue;
      }
      employeesOnCalendarDays.push(employeeId);
      for (const day of days) pairs.add(`${employeeId}:${day}`);
      daysByEmployee.set(employeeId, days);
      continue;
    }
    // The register answered for this man: his own days decide, even when the answer is "none". A man absent
    // or on leave for the whole range owed no timesheet, so he contributes no employee-days — counting his
    // calendar days instead would invent a debt he never had and quietly depress every Section's coverage.
    // The floor is applied defensively as well: a settled row can never precede it, and filtering costs
    // nothing if that ever stops being true.
    const days = (byEmployee.get(employeeId) ?? []).filter(notBefore);
    if (!days.length) employeesWithNoWorkedDay.push(employeeId);
    daysByEmployee.set(employeeId, days);
    for (const day of days) pairs.add(`${employeeId}:${day}`);
  }

  // Everyone fell back: say so, and behave exactly like calendar mode so no number is left ambiguous.
  // `expectedFrom` still carries the floors, so the phantom days do not come back through this door.
  if (employeesOnCalendarDays.length === employeeIds.length) {
    return {
      mode: "CALENDAR",
      pairs: null,
      daysByEmployee: null,
      expectedFrom,
      employeesOnCalendarDays,
      employeesWithNoWorkedDay,
      employeesStartedInRange,
      pairCount: employeeIds.reduce((sum, employeeId) => sum + expectedDays(employeeId).length, 0),
    };
  }

  return {
    mode: "SETTLED",
    pairs,
    daysByEmployee,
    expectedFrom,
    employeesOnCalendarDays,
    employeesWithNoWorkedDay,
    employeesStartedInRange,
    pairCount: pairs.size,
  };
}

/** Read the settled man-days for a range, then decide. */
export async function settledCoverageFor(
  employeeIds: readonly number[],
  rangeDays: readonly string[],
  options: { mode?: SettledCoverageMode } = {}
): Promise<SettledCoverage> {
  const mode: SettledCoverageMode = options.mode ?? (settleReportsEnabled() ? "SETTLED" : "CALENDAR");
  const ids = [...employeeIds];
  if (!ids.length || !rangeDays.length) {
    return chooseSettledCoverage({ mode: "CALENDAR", employeeIds: [], rangeDays, settled: [] });
  }

  // ---- Each man's FIRST DAY: the floor a report must not claim days before -----------------------
  // Three pieces of evidence, all read in one round: when this app created his row, the earliest day the
  // register settled for him, and the earliest sheet tagged for him. The floor is their MINIMUM (see
  // `firstExpectedDay`), so it is a fact we already hold and no schema change is needed to stop a new
  // joiner being back-dated to the start of the window.
  const [employees, firstAttendance, firstSheets] = await Promise.all([
    prisma.employee.findMany({ where: { id: { in: ids } }, select: { id: true, createdAt: true } }),
    prisma.attendanceDay.groupBy({
      by: ["employeeId"],
      where: { employeeId: { in: ids } },
      _min: { workDate: true },
    }),
    prisma.timesheetDay.groupBy({
      by: ["employeeId"],
      where: { employeeId: { in: ids } },
      _min: { workDate: true },
    }),
  ]);

  const isoDay = (value: Date | null | undefined): string | null =>
    value ? value.toISOString().slice(0, 10) : null;
  const firstAttendanceBy = new Map<number, string | null>(
    firstAttendance
      .filter((row) => row.employeeId != null)
      .map((row) => [row.employeeId as number, isoDay(row._min.workDate)])
  );
  const firstSheetBy = new Map<number, string | null>(
    firstSheets
      .filter((row) => row.employeeId != null)
      .map((row) => [row.employeeId as number, isoDay(row._min.workDate)])
  );
  const expectedFrom = new Map<number, string>();
  for (const employee of employees) {
    const createdAt = isoDay(employee.createdAt);
    if (!createdAt) continue;
    expectedFrom.set(
      employee.id,
      firstExpectedDay({
        createdAt,
        firstAttendanceDay: firstAttendanceBy.get(employee.id) ?? null,
        firstSheetDay: firstSheetBy.get(employee.id) ?? null,
      })
    );
  }

  if (mode === "CALENDAR") {
    // No settled read is needed, but the FLOOR is not optional: calendar mode is where the phantom days
    // are most visible (every man, every day of the window).
    return chooseSettledCoverage({ mode: "CALENDAR", employeeIds: ids, rangeDays, settled: [], expectedFrom });
  }

  const rows = await prisma.attendanceDay.findMany({
    where: {
      employeeId: { in: ids },
      workDate: {
        gte: new Date(`${rangeDays[0]}T00:00:00.000Z`),
        lte: new Date(`${rangeDays[rangeDays.length - 1]}T00:00:00.000Z`),
      },
    },
    select: { employeeId: true, workDate: true, attendanceClass: true },
  });

  return chooseSettledCoverage({
    mode,
    employeeIds: ids,
    rangeDays,
    expectedFrom,
    settled: rows
      .filter((row) => row.employeeId != null)
      .map((row) => ({
        employeeId: row.employeeId as number,
        date: row.workDate.toISOString().slice(0, 10),
        attendanceClass: row.attendanceClass,
      })),
  });
}
