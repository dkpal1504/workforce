import { Router } from "express";
import { prisma } from "../db";
import { requireAuth, requireRoles } from "../middleware/auth";
import { writeAudit } from "../audit";
import { getMaxDailyHours } from "../config";
import { contractOverheadHours, hasBookedWork, projectHoursFromEntries, slotsFromEntries } from "../services/contractWorkHours";
import {
  approvedOtOfDay,
  loadApprovedOtContext,
  type ApprovedOtFact,
} from "../services/approvedOt";
import { isDepartmentViewRole } from "../services/roleAccess";
import { hodRoutingScopeFor } from "../services/approvalRouting";
import type { HodScope } from "../services/hodScope";
import { getEmployeeDayHourTotals } from "../services/hours";
import { isProtectedEntryStatus } from "../services/timesheetEditLock";
import { rejectionStatusForEmployee } from "../services/employeeEligibility";

export const approvalsRouter = Router();

approvalsRouter.use(requireAuth);

/**
 * Who may LOOK at the approval screens: the two approvers plus Admin, who is read-only
 * oversight ("Admin sees everything; Admin approves nothing").
 */
const APPROVER_ROLES = ["HOD", "PM", "ADMIN"] as const;

/**
 * Who may DECIDE. The chain is Supervisor -> HOD -> Project Head, and Admin has no part in
 * it: an Admin account previously sat in BOTH queues, so approving from its own queue moved
 * a sheet to HOD_APPROVED and left it there, and approving again completed it as
 * PM_APPROVED. A sheet could therefore be finished without the Project Head ever seeing it.
 */
const DECIDER_ROLES = ["HOD", "PM"] as const;

/*
 * Whose labour an approver may act on now lives in `services/approvalRouting.ts`, which takes the SET
 * of Sections a multi-Section Section Head covers rather than one scalar. An EMPTY set means the whole
 * Department, exactly as a null `sectionId` did before, so today's accounts behave identically.
 *
 * The scope is keyed on the SECTION OF THE SUPERVISOR WHO TAGGED THE SHEET — not on the Section of the
 * person whose hours are on it — so a Supervisor's whole team submits to HIS Section Head however many
 * Sections of the Department he drew the team from. See that module for the rule, its one fallback
 * (a tagger with no Section of his own), and why the fragment must not be re-implemented by hand here.
 */

/** Legacy WBS link on a booking row. The WBS carries no colour of its own. */
type ProjectWbsRef = { wbsCode: string; name: string | null } | null;
/** Frozen project snapshot captured when the hours were booked. */
type ProjectRef = { colorKey: string } | null;
type JobOrderRef = {
  code: string;
  name: string;
  project: { colorKey: string; name: string };
} | null;

type EntryLike = {
  projectWbsId: number | null;
  jobOrderId: number | null;
  status: string;
  shiftSlot: string | null;
  hourSlot: number | null;
  otHours: number | null;
  /** Snapshot first: a later master-data change must not move booked hours. */
  project: ProjectRef;
  projectWbs: ProjectWbsRef;
  jobOrder: JobOrderRef;
};

type DayRow = {
  id: number;
  employeeId: number;
  workDate: Date;
  status: string;
  remarks: string | null;
  updatedAt: Date;
  employee: {
    id: number;
    name: string;
    ecNo: string;
    active: boolean;
    departmentId: number;
    department: { name: string };
  };
  taggedBy: { id: number; name: string; email: string };
  entries: EntryLike[];
  /** CLMS-approved OT for this employee-day, as stamped by the sync/settlement. */
  approvedOtHours: number | null;
  approvedOtSource: string | null;
  approvals: {
    action: string;
    comment: string | null;
    createdAt: Date;
    approver: { id: number; name: string; role: string };
  }[];
};

function pendingStatusesForRole(role: string): string[] {
  // Department Head is oversight-only: no approval queue to action.
  if (role === "DEPT_HEAD") return [];
  if (role === "HOD") return ["SUBMITTED"];
  if (role === "PM") return ["HOD_APPROVED"];
  return ["SUBMITTED", "HOD_APPROVED"];
}

function nextStatusOnApprove(role: string, current: string): string | null {
  if (role === "HOD" && current === "SUBMITTED") return "HOD_APPROVED";
  if (role === "PM" && current === "HOD_APPROVED") return "PM_APPROVED";
  return null;
}

function roleLabel(role: string): string {
  if (role === "PM") return "Project Head";
  if (role === "HOD") return "HOD";
  if (role === "ADMIN") return "Admin";
  return role;
}

function daysPending(updatedAt: Date): number {
  const ms = Date.now() - updatedAt.getTime();
  return Math.max(0, Math.floor(ms / (24 * 60 * 60 * 1000)));
}

/** Entries pending this approver's action (amendments keep prior approvals on other entries). */
function pendingEntriesForRole(d: DayRow, role: string) {
  // A "tagged" entry is one tagged to a project (via legacy projectWbs OR via
  // the new jobOrder path). Filter must OR both, otherwise days tagged solely
  // through the supervisor's Daily Timesheet Entry never appear here.
  const tagged = d.entries.filter((e) => e.projectWbsId != null || e.jobOrderId != null);
  const hasProtected = tagged.some((e) => isProtectedEntryStatus(e.status));
  const hasPriorApprove = d.approvals.some((a) => a.action === "APPROVE");

  if (role === "HOD" || (role === "ADMIN" && d.status === "SUBMITTED")) {
    if (hasProtected || hasPriorApprove) {
      const pending = tagged.filter((e) => e.status === "SUBMITTED");
      return { entries: pending, isAmendment: pending.length > 0 && pending.length < tagged.length };
    }
    return { entries: tagged, isAmendment: false };
  }

  if (role === "PM" || (role === "ADMIN" && d.status === "HOD_APPROVED")) {
    // PM reviews HOD-approved sheets; for amendments after PM approve, only SUBMITTED slots
    if (tagged.some((e) => e.status === "PM_APPROVED") && tagged.some((e) => e.status === "SUBMITTED")) {
      const pending = tagged.filter((e) => e.status === "SUBMITTED");
      return { entries: pending, isAmendment: true };
    }
    return { entries: tagged.filter((e) => e.status === "HOD_APPROVED" || e.status === "SUBMITTED"), isAmendment: false };
  }

  return { entries: tagged, isAmendment: false };
}

const SHIFT_CLOCK_HOURS: Record<string, readonly number[]> = {
  am1: [9, 10],
  am2: [11, 12],
  pm1: [14, 15],
  pm2: [16, 17],
};

function entryClockHours(entry: { shiftSlot: string | null; hourSlot: number | null }): number[] {
  if (entry.shiftSlot != null) return [...(SHIFT_CLOCK_HOURS[entry.shiftSlot] ?? [])];
  // Legacy slot 0 is 8am, slot 1 is 9am, and so on.
  return entry.hourSlot != null ? [entry.hourSlot + 8] : [];
}

async function conflictEmployeeIds(employeeIds: number[], workDates: Date[]): Promise<Map<string, string[]>> {
  const flagged = new Map<string, string[]>();
  if (!employeeIds.length || !workDates.length) return flagged;

  const entries = await prisma.timesheetEntry.findMany({
    where: {
      employeeId: { in: employeeIds },
      workDate: { in: workDates },
      status: { in: ["SUBMITTED", "SUP_APPROVED", "HOD_APPROVED", "PM_APPROVED"] },
      OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }],
    },
    select: {
      employeeId: true,
      workDate: true,
      shiftSlot: true,
      hourSlot: true,
      taggedById: true,
      taggedBy: { select: { name: true } },
    },
  });

  // Flag only actual clock-hour overlap. Different supervisors may allocate
  // different slots for the same employee without creating a conflict.
  const occupied = new Map<string, Map<number, string>>();
  for (const entry of entries) {
    const dayKey = `${entry.employeeId}|${entry.workDate.toISOString().slice(0, 10)}`;
    for (const hour of entryClockHours(entry)) {
      const key = `${dayKey}|${hour}`;
      const supervisors = occupied.get(key) ?? new Map<number, string>();
      supervisors.set(entry.taggedById, entry.taggedBy?.name ?? `#${entry.taggedById}`);
      occupied.set(key, supervisors);
    }
  }
  for (const [slotKey, supervisors] of occupied) {
    if (supervisors.size < 2) continue;
    const dayKey = slotKey.split("|").slice(0, 2).join("|");
    const existing = new Set(flagged.get(dayKey) ?? []);
    for (const name of supervisors.values()) existing.add(name);
    flagged.set(dayKey, [...existing]);
  }
  return flagged;
}

function mapEmployeeRow(
  d: DayRow,
  dayTotalHours: number,
  maxDailyHours: number,
  conflictMap: Map<string, string[]>,
  role: string,
  approvedContext: { byDay: Map<string, ApprovedOtFact>; carriers: Set<number> }
) {
  const workDate = d.workDate.toISOString().slice(0, 10);
  const { entries: pendingEntries, isAmendment } = pendingEntriesForRole(d, role);
  const approvedOt = approvedOtOfDay(approvedContext, d);
  /**
   * THE COUNTED FIGURE BELONGS TO ONE SHEET OF THE DAY.
   *
   * `timesheet_days` is keyed by (employee, date, supervisor), so two supervisors who each booked
   * the same man have two rows. The approved OT is a man-day fact, shown on BOTH rows (so neither
   * supervisor is misled) but COUNTED on exactly one — the sheet whose entries carry the OT booking.
   * Counting it on both would double the day's approved overtime in every column total below.
   */
  const countedApprovedOt = { hours: approvedOt.carriedHere ? approvedOt.hours : 0, fetched: approvedOt.fetched };
  const { projectHours, projectOtHours, overhead, totalAlloc, punchedOtHours, otNotBookedHours } =
    projectHoursFromEntries(pendingEntries, maxDailyHours, countedApprovedOt);
  // "All tagged" (across the whole day, not just pending) must include both flows too.
  const allTagged = projectHoursFromEntries(d.entries, maxDailyHours, countedApprovedOt);
  const unallocatedHours = contractOverheadHours(maxDailyHours, dayTotalHours, allTagged.totalOtHours);
  const conflictKey = `${d.employeeId}|${workDate}`;
  const conflictSupervisors = conflictMap.get(conflictKey) ?? null;
  // OT: the supervisor's stored booking for this employee/day — a REFERENCE, not the figure.
  const otEntry = d.entries.find((e) => e.otHours != null);
  const punchedOt = otEntry?.otHours ?? null;
  /**
   * THE OVERTIME THAT IS REPORTED IS THE ONE CLMS APPROVED.
   *
   * It used to be the supervisor's punch, falling back to the excess over the daily max. Both
   * are now shown as references only: an approver must see what the yard approved, and a day
   * CLMS has not approved carries 0 even when the supervisor punched hours. The excess-over-max
   * warning still rides along (`exceedsLimit`) because it is a planning signal, not a payment.
   */
  const effectiveOT = approvedOt.fetched ? approvedOt.hours : 0;
  const otSource = !approvedOt.fetched ? "not-fetched" : approvedOt.hours > 0 ? "clms" : null;
  return {
    id: d.id,
    workDate,
    status: d.status,
    remarks: d.remarks,
    pendingDays: daysPending(d.updatedAt),
    projectHours,
    projectOtHours,
    overhead,
    totalAlloc,
    /** Remaining capacity vs daily max (empty / untagged hours). */
    unallocatedHours,
    /** Full day total across all supervisors/slots — used for OT alerts. */
    dayTotalHours,
    allTotalAlloc: allTagged.totalAlloc,
    maxDailyHours,
    exceedsLimit: dayTotalHours > maxDailyHours,
    /** OT the supervisor punched for this employee/day (reference only, never paid). */
    otHours: punchedOt,
    punchedOtHours,
    /** Approved OT as CLMS states it; 0 when CLMS approved none. */
    approvedOtHours: approvedOt.hours,
    /** False when this day has never been read from CLMS, so the screen can say so. */
    approvedOtFetched: approvedOt.fetched,
    /** 'clms' | 'not-fetched' | null — where the reported OT came from. */
    otSource,
    /** Approved OT this sheet carries into the project columns (counted once per employee-day). */
    approvedOtCarries: approvedOt.carriedHere,
    /** Approved OT nobody booked a Job Order against (reported as "OT not booked"). */
    otNotBookedHours,
    /** Effective OT shown to HOD/PM: the CLMS-approved figure. */
    effectiveOT,
    /** The work order the OT is charged to (null if no OT). */
    otJobOrderId: otEntry?.jobOrderId ?? null,
    /**
     * The per-SLOT bookings behind those project columns: which Job Order sits in which shift
     * slot. The approver was shown the totals only, so the four bookings that make up a day —
     * and the Job Order number on each — were invisible on this screen.
     */
    slots: slotsFromEntries(pendingEntries),
    isAmendment,
    hasConflict: conflictSupervisors != null,
    /** Names of the supervisors who tagged this employee on this date (the conflict reason). */
    conflictSupervisors,
    employee: {
      id: d.employee.id,
      name: d.employee.name,
      ecNo: d.employee.ecNo,
      department: d.employee.department.name,
    },
    supervisor: d.taggedBy,
  };
}

type EmployeeMapped = ReturnType<typeof mapEmployeeRow>;

function groupBySupervisor(rows: EmployeeMapped[]) {
  const groups = new Map<
    string,
    {
      supervisorId: number;
      supervisorName: string;
      workDate: string;
      pendingDays: number;
      hasConflict: boolean;
      isAmendment: boolean;
      projectHours: Record<string, number>;
      projectOtHours: Record<string, number>;
      overhead: number;
      totalAlloc: number;
      unallocatedHours: number;
      exceedsLimit: boolean;
      employees: EmployeeMapped[];
    }
  >();

  for (const row of rows) {
    const key = `${row.supervisor.id}|${row.workDate}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        supervisorId: row.supervisor.id,
        supervisorName: row.supervisor.name,
        workDate: row.workDate,
        pendingDays: row.pendingDays,
        hasConflict: false,
        isAmendment: false,
        projectHours: {},
        projectOtHours: {},
        overhead: 0,
        totalAlloc: 0,
        unallocatedHours: 0,
        exceedsLimit: false,
        employees: [],
      };
      groups.set(key, g);
    }
    g.employees.push(row);
    g.pendingDays = Math.max(g.pendingDays, row.pendingDays);
    g.hasConflict = g.hasConflict || row.hasConflict;
    g.isAmendment = g.isAmendment || row.isAmendment;
    g.exceedsLimit = g.exceedsLimit || row.exceedsLimit;
    // Merge the dynamic per-project map (A/B/C/D/…) — a row may not have every key.
    for (const [k, v] of Object.entries(row.projectHours)) {
      g.projectHours[k] = (g.projectHours[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(row.projectOtHours)) {
      g.projectOtHours[k] = (g.projectOtHours[k] || 0) + v;
    }
    g.overhead += row.overhead;
    g.totalAlloc += row.totalAlloc;
    g.unallocatedHours += row.unallocatedHours;
  }

  return Array.from(groups.values()).sort((a, b) => {
    if (a.workDate !== b.workDate) return b.workDate.localeCompare(a.workDate);
    return a.supervisorName.localeCompare(b.supervisorName);
  });
}

const dayInclude = {
  employee: { include: { department: true } },
  taggedBy: { select: { id: true, name: true, email: true } },
  entries: {
    // Load all entries that reference a project (legacy ProjectWbs OR new JobOrder).
    // Without the OR, jobOrder-only days render as empty rows to HOD.
    where: {
      OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }],
    },
    include: { project: true, projectWbs: true, jobOrder: { include: { project: true } } },
  },
  approvals: {
    include: { approver: { select: { id: true, name: true, role: true } } },
    orderBy: { createdAt: "desc" as const },
  },
};

async function buildRows(days: DayRow[], maxDailyHours: number, role: string) {
  const employeeIds = [...new Set(days.map((d) => d.employeeId))];
  const workDates = [...new Set(days.map((d) => d.workDate.toISOString()))].map((s) => new Date(s));
  const conflictMap = await conflictEmployeeIds(employeeIds, workDates);
  // ONE read of the approved OT for the whole screen, including the sibling sheets of the same
  // employee-day: a PM approving one supervisor's sheet still needs the day's approved figure,
  // which may have been booked by another supervisor.
  const approvedContext = await loadApprovedOtContext(days);

  const rows: EmployeeMapped[] = [];
  for (const d of days) {
    const { entries: pendingEntries } = pendingEntriesForRole(d, role);
    if (pendingEntries.length === 0) continue;
    const totals = await getEmployeeDayHourTotals([d.employeeId], d.workDate);
    const dayTotalHours = totals.get(d.employeeId)?.totalHours ?? 0;
    rows.push(mapEmployeeRow(d, dayTotalHours, maxDailyHours, conflictMap, role, approvedContext));
  }
  return rows;
}

approvalsRouter.get("/pending", requireRoles(...APPROVER_ROLES), async (req, res) => {
  const role = req.user!.role;
  const statusFilter = pendingStatusesForRole(role);
  const maxDailyHours = getMaxDailyHours();

  const days = (await prisma.timesheetDay.findMany({
    where: {
      status: { in: statusFilter },
      ...(isDepartmentViewRole(role)
        ? hodRoutingScopeFor(req.user!.hodScope)
        : {}),
      // Only days that have at least one project-tagged hour (legacy WBS OR new JobOrder).
      entries: {
        some: { OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }] },
      },
    },
    include: dayInclude,
    orderBy: [{ workDate: "desc" }, { updatedAt: "desc" }],
  })) as unknown as DayRow[];

  const rows = await buildRows(days, maxDailyHours, role);
  // A group is listable when at least one of its rows has a booking to DECIDE — see `hasBookedWork`:
  // an OT-only sheet whose CLMS figure is still 0 must stay visible, or it can never be approved and
  // never leaves SUBMITTED. The printed overtime is still CLMS's figure, so such a row shows 0 until
  // the yard approves it.
  const received = groupBySupervisor(rows).filter(
    (g) => g.employees.length > 0 && g.employees.some(hasBookedWork)
  );

  let returnedByPlanning: {
    id: number;
    workDate: string;
    supervisor: { id: number; name: string; email: string };
    employee: { id: number; name: string; ecNo: string; department: string };
    projectHours: Record<string, number>;
    projectOtHours: Record<string, number>;
    overhead: number;
    totalAlloc: number;
    /** OT the supervisor punched — reference only; CLMS decides what is approved. */
    punchedOtHours: number;
    /** The approved overtime CLMS states for this employee-day (0 when none). */
    approvedOtHours: number;
    approvedOtFetched: boolean;
    planningComment: string | null;
    planningReturnedAt: string | null;
    planningApprover: string | null;
  }[] = [];

  if (role === "HOD" || role === "ADMIN") {
    const returned = (await prisma.timesheetDay.findMany({
      where: {
        status: "PLANNING_RETURNED",
        ...(isDepartmentViewRole(role)
          ? hodRoutingScopeFor(req.user!.hodScope)
          : {}),
        entries: {
          some: { OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }] },
        },
      },
      include: dayInclude,
      orderBy: [{ updatedAt: "desc" }],
    })) as unknown as DayRow[];

    const returnedContext = await loadApprovedOtContext(returned);

    returnedByPlanning = returned
      .map((d) => {
        const approvedOt = approvedOtOfDay(returnedContext, d);
        const { projectHours, projectOtHours, overhead, totalAlloc, punchedOtHours } = projectHoursFromEntries(
          d.entries,
          maxDailyHours,
          // Counted once per employee-day, on the sheet that carries the OT booking.
          { hours: approvedOt.carriedHere ? approvedOt.hours : 0, fetched: approvedOt.fetched }
        );
        if (!hasBookedWork({ slots: slotsFromEntries(d.entries), projectOtHours })) return null;
        const planning = d.approvals.find(
          (a) => a.action === "PLANNING_RETURN" || (a.action === "REJECT" && a.approver.role === "PM")
        );
        return {
          id: d.id,
          workDate: d.workDate.toISOString().slice(0, 10),
          supervisor: d.taggedBy,
          employee: {
            id: d.employee.id,
            name: d.employee.name,
            ecNo: d.employee.ecNo,
            department: d.employee.department.name,
          },
          projectHours,
          projectOtHours,
          overhead,
          totalAlloc,
          punchedOtHours,
          approvedOtHours: approvedOt.hours,
          approvedOtFetched: approvedOt.fetched,
          planningComment: planning?.comment ?? d.remarks,
          planningReturnedAt: planning?.createdAt?.toISOString() ?? d.updatedAt.toISOString(),
          planningApprover: planning?.approver.name ?? null,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row != null);
  }

  // Project columns are labelled by the Project's `color_key` and ordered by its
  // sort order. The colour lives on the Project, not on the WBS row.
  const projects = await prisma.project.findMany({
    orderBy: { sortOrder: "asc" },
    select: { id: true, code: true, name: true, colorKey: true, isNonProject: true },
  });

  res.json({
    role,
    roleLabel: roleLabel(role),
    maxDailyHours,
    projects,
    received,
    returnedByPlanning,
  });
});

/**
 * Approved / decided timesheets.
 *
 * The scope is the CALLER'S, not "my own decisions": a PM is the central authority and must
 * see what an HOD (or an Admin acting for one) already approved, otherwise a sheet approved
 * by somebody else is invisible on this screen and looks lost. An HOD sees their own
 * department/section; anyone else sees only their own decisions.
 */
approvalsRouter.get("/history", requireRoles(...APPROVER_ROLES), async (req, res) => {
  const role = req.user!.role;
  const approvals = await prisma.approval.findMany({
    where: {
      action: { in: ["APPROVE", "REJECT", "PLANNING_RETURN", "SEND_BACK"] },
      ...(role === "PM" || role === "ADMIN"
        ? {}
        : isDepartmentViewRole(role)
          ? { timesheetDay: hodRoutingScopeFor(req.user!.hodScope) }
          : { approverId: req.user!.id }),
    },
    include: {
      approver: { select: { id: true, name: true, role: true } },
      timesheetDay: {
        include: {
          employee: { include: { department: true } },
          taggedBy: { select: { id: true, name: true, email: true } },
          entries: {
            where: { OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }] },
            include: { project: true, projectWbs: true, jobOrder: { include: { project: true } } },
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  const historyDays = approvals.map((a) => a.timesheetDay);
  const historyContext = await loadApprovedOtContext(historyDays);
  const items = approvals.map((a) => {
    const d = a.timesheetDay;
    const approvedOt = approvedOtOfDay(historyContext, d);
    const { projectHours, projectOtHours, overhead, totalAlloc, punchedOtHours } = projectHoursFromEntries(
      d.entries,
      getMaxDailyHours(),
      // Counted once per employee-day, on the sheet that carries the OT booking.
      { hours: approvedOt.carriedHere ? approvedOt.hours : 0, fetched: approvedOt.fetched }
    );
    return {
      approvalId: a.id,
      action: a.action,
      comment: a.comment,
      approvedAt: a.createdAt.toISOString(),
      resultingStatus: d.status,
      id: d.id,
      workDate: d.workDate.toISOString().slice(0, 10),
      projectHours,
      projectOtHours,
      overhead,
      totalAlloc,
      /** OT the supervisor punched — reference only. */
      punchedOtHours,
      /** The approved overtime CLMS states for this employee-day. */
      approvedOtHours: approvedOt.hours,
      approvedOtFetched: approvedOt.fetched,
      employee: {
        id: d.employee.id,
        name: d.employee.name,
        ecNo: d.employee.ecNo,
        department: d.employee.department.name,
      },
      supervisor: d.taggedBy,
      // Who decided it, so the screen can say "approved by X (HOD)" and a PM can see that
      // an HOD already cleared the sheet.
      approver: { id: a.approver.id, name: a.approver.name, role: a.approver.role },
    };
  });

  res.json({ items, roleLabel: roleLabel(req.user!.role) });
});

/**
 * "Group by Job Order" lens for the Approvals page.
 * Sums consumption across the HOD's department for the period, split by
 * approved vs unapproved entry status, per Job Order.
 *
 * Note: this is scoped to the HOD's department (via supervisor + employee
 * department), matching the doc footnote "Figures reflect this department's
 * submissions only". Cross-department totals live on the Job Order Summary screen.
 */
approvalsRouter.get("/job-order-consumption", requireRoles(...APPROVER_ROLES), async (req, res) => {
  const role = req.user!.role;
  const scope = req.user!.hodScope;

  // Scope: only entries whose sheet is ROUTED to this approver (by the Section of the Supervisor who
  // submitted it), matching the pending view. If the approver has no department (e.g. PM), no
  // department filter is applied — consistent with the existing pending view.
  const deptWhere = role === "HOD"
    ? { timesheetDay: hodRoutingScopeFor(scope) }
    : {};

  const entries = await prisma.timesheetEntry.findMany({
    where: {
      jobOrderId: { not: null },
      ...deptWhere,
    },
    include: {
      jobOrder: { include: { project: true } },
    },
  });

  // Group by (job order × workDate) so each row carries a DATE and the per-project
  // A/B/C hour breakdown for that submission, plus the approved/unapproved split.
  type Row = {
    jobOrderId: number;
    code: string;
    name: string;
    workDate: string;
    projectColorKey: string;
    projectName: string;
    budgetedHours: number | null;
    projectA: number;
    projectB: number;
    projectC: number;
    overhead: number;
    consumptionApproved: number;
    consumptionUnapproved: number;
    consumptionPct: number | null;
  };

  const byKey = new Map<string, Row>();

  for (const e of entries) {
    if (!e.jobOrder || !e.jobOrderId) continue;
    const jo = e.jobOrder;
    const dateKey = e.workDate.toISOString().slice(0, 10);
    const key = `${jo.id}|${dateKey}`;
    let row = byKey.get(key);
    if (!row) {
      row = {
        jobOrderId: jo.id,
        code: jo.code,
        name: jo.name,
        workDate: dateKey,
        projectColorKey: jo.project.colorKey,
        projectName: jo.project.name,
        budgetedHours: jo.budgetedHours,
        projectA: 0,
        projectB: 0,
        projectC: 0,
        overhead: 0,
        consumptionApproved: 0,
        consumptionUnapproved: 0,
        consumptionPct: null,
      };
      byKey.set(key, row);
    }

    const hours = e.otHours ?? (e.shiftSlot != null ? 2 : e.hourSlot != null ? 1 : 0);
    // Approved vs unapproved classification derived server-side from entry status.
    const isApproved = e.status === "HOD_APPROVED" || e.status === "PM_APPROVED";
    if (isApproved) {
      row.consumptionApproved += hours;
    } else {
      row.consumptionUnapproved += hours;
    }

    // Per-project hour breakdown (legacy ProjectWbs fallback kept for consistency).
    const colorKey = String(jo.project.colorKey || "").toUpperCase();
    if (colorKey === "A") row.projectA += hours;
    else if (colorKey === "B") row.projectB += hours;
    else if (colorKey === "C") row.projectC += hours;
    else row.overhead += hours;
  }

  const rows = Array.from(byKey.values())
    .map((r) => {
      const total = r.consumptionApproved + r.consumptionUnapproved;
      r.consumptionPct =
        r.budgetedHours && r.budgetedHours > 0 ? Math.round((total / r.budgetedHours) * 100) : null;
      return r;
    })
    .sort((a, b) => {
      if (a.workDate !== b.workDate) return b.workDate.localeCompare(a.workDate);
      return a.code.localeCompare(b.code);
    });

  res.json({ rows, role });
});

/**
 * Is this sheet routed to the acting HOD's Section?
 *
 * THE SCOPE IS THE ROUTING SCOPE (services/approvalRouting.ts): a sheet belongs to the Section Head of
 * the SECTION OF THE SUPERVISOR WHO SUBMITTED IT, which is not necessarily the Section of the person
 * whose hours are on it. The check is the SAME filter the queue is built from, asked about one id — the
 * queue and the decision can therefore never disagree about who may act. PM/Admin are not department
 * scoped here and pass.
 */
async function routedToHod(dayId: number, role: string, scope: HodScope): Promise<boolean> {
  if (role !== "HOD") return true;
  const reachable = await prisma.timesheetDay.count({
    where: { id: dayId, ...hodRoutingScopeFor(scope) },
  });
  return reachable > 0;
}

async function applyApprove(ids: number[], userId: number, role: string, scope: HodScope, comment: string | null) {
  const results: { id: number; status: string }[] = [];
  const errors: { id: number; error: string }[] = [];

  for (const id of ids) {
    const day = await prisma.timesheetDay.findUnique({
      where: { id },
      include: {
        employee: { select: { active: true, departmentId: true, sectionAssignment: { select: { sectionId: true } } } },
        entries: {
          where: { OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }] },
        },
      },
    });
    if (!day) {
      errors.push({ id, error: "Not found" });
      continue;
    }
    if (!(await routedToHod(id, role, scope))) {
      errors.push({ id, error: "Timesheet is routed to another Section Head (the Section of the Supervisor who submitted it)." });
      continue;
    }
    const next = nextStatusOnApprove(role, day.status);
    if (!next) {
      errors.push({ id, error: `Cannot approve from status ${day.status} as ${role}` });
      continue;
    }

    const hasProtected = day.entries.some((e) => isProtectedEntryStatus(e.status));
    // Amendment: only the newly submitted slots go pending — keep prior approvals intact.
    const entryWhere =
      hasProtected && day.status === "SUBMITTED"
        ? {
            timesheetDayId: id,
            status: "SUBMITTED" as const,
            OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }],
          }
        : { timesheetDayId: id };

    await prisma.$transaction([
      prisma.timesheetDay.update({ where: { id }, data: { status: next } }),
      prisma.timesheetEntry.updateMany({
        where: entryWhere,
        data: { status: next },
      }),
      prisma.approval.create({
        data: {
          timesheetDayId: id,
          approverId: userId,
          action: "APPROVE",
          comment,
        },
      }),
    ]);
    await writeAudit(userId, "APPROVE", "timesheet_day", id, { nextStatus: next, partial: hasProtected });
    results.push({ id, status: next });
  }

  return { results, errors };
}

async function applyReject(ids: number[], userId: number, role: string, scope: HodScope, comment: string | null) {
  const results: { id: number; status: string }[] = [];
  const errors: { id: number; error: string }[] = [];

  for (const id of ids) {
    const day = await prisma.timesheetDay.findUnique({
      where: { id },
      include: {
        employee: { select: { active: true, departmentId: true, sectionAssignment: { select: { sectionId: true } } } },
        entries: {
          where: { OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }] },
        },
      },
    });
    if (!day) {
      errors.push({ id, error: "Not found" });
      continue;
    }
    if (!(await routedToHod(id, role, scope))) {
      errors.push({ id, error: "Timesheet is routed to another Section Head (the Section of the Supervisor who submitted it)." });
      continue;
    }

    const isPlanningReturn = role === "PM" && day.status === "HOD_APPROVED";
    const nextStatus = rejectionStatusForEmployee(day.employee.active, isPlanningReturn ? "PLANNING_RETURNED" : "REJECTED");
    const action = !day.employee.active ? "REJECT" : isPlanningReturn ? "PLANNING_RETURN" : "REJECT";

    if (role === "HOD" && day.status !== "SUBMITTED") {
      errors.push({ id, error: `Cannot reject from status ${day.status} as HOD` });
      continue;
    }
    if (role === "PM" && day.status !== "HOD_APPROVED") {
      errors.push({ id, error: `Cannot reject from status ${day.status} as Project Head` });
      continue;
    }
    if (role === "ADMIN" && !["SUBMITTED", "HOD_APPROVED"].includes(day.status)) {
      errors.push({ id, error: `Cannot reject from status ${day.status} as Admin` });
      continue;
    }

    const hasProtected = day.entries.some((e) => isProtectedEntryStatus(e.status));
    // Amendment reject: bounce only the newly submitted slots; keep prior approvals intact.
    const entryWhere =
      hasProtected && day.status === "SUBMITTED" && !isPlanningReturn
        ? {
            timesheetDayId: id,
            status: "SUBMITTED" as const,
            OR: [{ projectWbsId: { not: null } }, { jobOrderId: { not: null } }],
          }
        : { timesheetDayId: id };

    await prisma.$transaction([
      prisma.timesheetDay.update({ where: { id }, data: { status: nextStatus } }),
      prisma.timesheetEntry.updateMany({
        where: entryWhere,
        data: { status: nextStatus },
      }),
      prisma.approval.create({
        data: {
          timesheetDayId: id,
          approverId: userId,
          action,
          comment,
        },
      }),
    ]);
    await writeAudit(userId, action, "timesheet_day", id, { nextStatus, partial: hasProtected });
    results.push({ id, status: nextStatus });
  }

  return { results, errors };
}

approvalsRouter.post("/batch", requireRoles(...DECIDER_ROLES), async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map((n: unknown) => Number(n)).filter((n: number) => Number.isFinite(n) && n > 0)
    : [];
  const action = req.body?.action === "reject" ? "reject" : "approve";
  const comment = typeof req.body?.comment === "string" ? req.body.comment : null;

  if (!ids.length) return res.status(400).json({ error: "No timesheet ids provided" });

  const outcome =
    action === "approve"
      ? await applyApprove(ids, req.user!.id, req.user!.role, req.user!.hodScope, comment)
      : await applyReject(ids, req.user!.id, req.user!.role, req.user!.hodScope, comment);

  res.json({ ok: outcome.errors.length === 0, ...outcome });
});

approvalsRouter.post("/:id/approve", requireRoles(...DECIDER_ROLES), async (req, res) => {
  const id = Number(req.params.id);
  const comment = typeof req.body?.comment === "string" ? req.body.comment : null;
  const { results, errors } = await applyApprove([id], req.user!.id, req.user!.role, req.user!.hodScope, comment);
  if (errors.length) return res.status(400).json({ error: errors[0].error });
  res.json({ ok: true, status: results[0].status });
});

approvalsRouter.post("/:id/reject", requireRoles(...DECIDER_ROLES), async (req, res) => {
  const id = Number(req.params.id);
  const comment = typeof req.body?.comment === "string" ? req.body.comment : null;
  const { results, errors } = await applyReject([id], req.user!.id, req.user!.role, req.user!.hodScope, comment);
  if (errors.length) return res.status(400).json({ error: errors[0].error });
  res.json({ ok: true, status: results[0].status });
});

approvalsRouter.post("/:id/send-back", requireRoles("HOD"), async (req, res) => {
  const id = Number(req.params.id);
  const day = await prisma.timesheetDay.findUnique({ where: { id }, include: { employee: { select: { active: true, departmentId: true, sectionAssignment: { select: { sectionId: true } } } } } });
  if (!day) return res.status(404).json({ error: "Not found" });
  if (!(await routedToHod(id, req.user!.role, req.user!.hodScope))) {
    return res.status(403).json({ error: "Timesheet is routed to another Section Head (the Section of the Supervisor who submitted it).", code: "FORBIDDEN" });
  }
  if (day.status !== "PLANNING_RETURNED") {
    return res.status(400).json({ error: "Only Planning-returned sheets can be sent back to supervisor" });
  }
  const comment = typeof req.body?.comment === "string" ? req.body.comment : null;

  await prisma.$transaction([
    prisma.timesheetDay.update({
      where: { id },
      data: { status: rejectionStatusForEmployee(day.employee.active), remarks: comment || day.remarks },
    }),
    prisma.timesheetEntry.updateMany({
      where: { timesheetDayId: id },
      data: { status: rejectionStatusForEmployee(day.employee.active) },
    }),
    prisma.approval.create({
      data: {
        timesheetDayId: id,
        approverId: req.user!.id,
        action: "SEND_BACK",
        comment,
      },
    }),
  ]);

  await writeAudit(req.user!.id, "SEND_BACK", "timesheet_day", id);
  res.json({ ok: true, status: rejectionStatusForEmployee(day.employee.active) });
});
