import { useCallback, useEffect, useState } from "react";
import { api, getToken } from "../api/client";
import { formatDay } from "./formatDate";

/**
 * "Not booked" — the CLMS men nobody put on a team, folded per person for the chosen range.
 *
 * This is NOT another portfolio tab: it does not read the portfolio report, it does not take the project
 * or section filters, and its numbers cannot be compared row-for-row with the sections next door. It is a
 * roster question — who was paid to be here and booked nowhere — and it says so above the table, because a
 * reader who assumes it obeys the filter bar will misread it.
 */

type Person = {
  id: number;
  ecNo: string;
  name: string;
  department: string;
  section: string;
  category: string;
  notBookedDays: number;
  rangeDays: number;
  firstDay: string;
  lastDay: string;
  longestRun: number;
  runAtEnd: number;
  hours: number;
  cost: number;
};

type Report = {
  from: string;
  to: string;
  rangeDays: number;
  maxDailyHours: number;
  /** ONE PAGE of people — the server slices, the screen never holds the whole roster. */
  people: Person[];
  page: number;
  pageSize: number;
  pageCount: number;
  rowTotal: number;
  totals: { roster: number; peopleWithAnyGap: number; notBookedDays: number; hours: number; cost: number };
  notes: string[];
  /**
   * What the figures divided by. SETTLED means each man's own attendance decided which days he owed a
   * sheet — a weekly off is a roster fact per person, so no yard-wide calendar can answer it.
   */
  denominator?: { mode: "CALENDAR" | "SETTLED"; employeeDays: number; employeesOnCalendarDays: number; employeesStartedInRange?: number };
};

type DepartmentOption = { id: number; name: string };
type SectionOption = { id: number; departmentId: number; name: string };

const money = (value: number) =>
  value.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: 0 });

function firstOfMonth(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
}

export function NotBookedPanel() {
  const [from, setFrom] = useState(firstOfMonth);
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  // Department and Section narrow the roster, exactly as they do on the other Reports tabs.
  const [departmentId, setDepartmentId] = useState<number | "">("");
  const [sectionId, setSectionId] = useState<number | "">("");
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  const [sections, setSections] = useState<SectionOption[]>([]);

  useEffect(() => {
    void (async () => {
      try {
        const [departmentData, sectionData] = await Promise.all([
          api<{ departments: DepartmentOption[] }>("/departments"),
          api<{ sections: SectionOption[] }>("/sections"),
        ]);
        setDepartments(departmentData.departments);
        setSections(sectionData.sections);
      } catch {
        // The pickers are optional: the report still builds without them.
      }
    })();
  }, []);

  /** The filters as a query string, shared by the screen and the export so they cannot disagree. */
  const filterQuery = [
    departmentId === "" ? "" : `&departmentIds=${departmentId}`,
    sectionId === "" ? "" : `&sectionIds=${sectionId}`,
  ].join("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api<Report>(
        `/reports/not-booked?from=${from}&to=${to}${filterQuery}&page=${page}&pageSize=50`
      );
      setReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not build the report.");
      setReport(null);
    } finally {
      setLoading(false);
    }
  }, [from, to, page, departmentId, sectionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = report?.people ?? [];

  const download = async () => {
    try {
      const token = getToken();
      const response = await fetch(`/api/reports/not-booked.csv?from=${from}&to=${to}${filterQuery}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) throw new Error(`Export failed (${response.status}).`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `not-booked-${from}_to_${to}.csv`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Export failed.");
    }
  };

  return (
    <div className="not-booked">
      <div className="filter-row">
        <div className="filter-field">
          <label>From Date</label>
          <input type="date" value={from} max={to} onChange={(e) => { setFrom(e.target.value); setPage(1); }} />
        </div>
        <div className="filter-field">
          <label>To Date</label>
          <input type="date" value={to} min={from} onChange={(e) => { setTo(e.target.value); setPage(1); }} />
        </div>
        <div className="filter-field">
          <label>Department</label>
          <select
            value={departmentId}
            onChange={(e) => {
              setDepartmentId(e.target.value === "" ? "" : Number(e.target.value));
              // A section belongs to a department, so a department change clears a section it excludes.
              setSectionId("");
              setPage(1);
            }}
          >
            <option value="">All departments</option>
            {departments.map((department) => (
              <option key={department.id} value={department.id}>
                {department.name}
              </option>
            ))}
          </select>
        </div>
        <div className="filter-field">
          <label>Section</label>
          <select
            value={sectionId}
            onChange={(e) => {
              setSectionId(e.target.value === "" ? "" : Number(e.target.value));
              setPage(1);
            }}
          >
            <option value="">All sections</option>
            {sections
              .filter((section) => departmentId === "" || section.departmentId === departmentId)
              .map((section) => (
                <option key={section.id} value={section.id}>
                  {section.name}
                </option>
              ))}
          </select>
        </div>
        <div className="filter-field">
          <label>&nbsp;</label>
          <button type="button" className="csv-link" onClick={() => void download()} disabled={!report}>
            ⤓ Export CSV
          </button>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {loading && !report && <div className="loading-state">Looking for men nobody booked…</div>}

      {report && (
        <>
          <div className="not-booked__totals">
            <div><span>Roster</span><strong>{report.totals.roster}</strong></div>
            <div><span>Nobody booked, at least one day</span><strong>{report.totals.peopleWithAnyGap}</strong></div>
            <div><span>Unbooked days</span><strong>{report.totals.notBookedDays.toLocaleString("en-IN")}</strong></div>
            <div><span>Idle hours</span><strong>{report.totals.hours.toLocaleString("en-IN")}</strong></div>
            <div><span>Idle cost</span><strong>{money(report.totals.cost)}</strong></div>
          </div>

          <p className="not-booked__note">
            {report.rangeDays} days in range
            {report.denominator?.mode === "SETTLED"
              ? ` · counting only the days each man was actually present (${report.denominator.employeeDays.toLocaleString("en-IN")} man-days)`
              : " · every calendar day counts for every man"}
            {report.denominator?.employeesStartedInRange
              ? ` · ${report.denominator.employeesStartedInRange} joined inside this period and are counted from their first day`
              : ""}{" "}
            · a day with ANY sheet counts as booked, whatever its status ·
            idle hours are {report.maxDailyHours} per unbooked day at each person's category rate · payroll
            staff are not in this report.
          </p>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>EC No</th>
                  <th>Employee</th>
                  <th>Department</th>
                  <th>Section</th>
                  <th className="num">Not booked</th>
                  <th className="num">Of</th>
                  <th>First</th>
                  <th>Last</th>
                  <th className="num">Longest run</th>
                  <th className="num">Run at end</th>
                  <th className="num">Idle hours</th>
                  <th className="num">Idle cost</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((person) => (
                  <tr key={person.id}>
                    <td className="mono">{person.ecNo}</td>
                    <td>{person.name}</td>
                    <td>{person.department}</td>
                    <td>{person.section || "—"}</td>
                    <td className="num">{person.notBookedDays}</td>
                    <td className="num muted">{person.rangeDays}</td>
                    <td>{formatDay(person.firstDay)}</td>
                    <td>{formatDay(person.lastDay)}</td>
                    <td className="num">
                      {person.longestRun}
                      {person.longestRun >= 7 && <span className="chip chip--danger"> pattern</span>}
                    </td>
                    <td className="num">{person.runAtEnd || "—"}</td>
                    <td className="num">{person.hours}</td>
                    <td className="num">{money(person.cost)}</td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={12} className="muted">
                      Everyone on the roster has a sheet on at least one day of this range.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {report.pageCount > 1 && (
            <div className="pager">
              <button type="button" onClick={() => setPage(1)} disabled={page === 1}>« First</button>
              <button type="button" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}>
                ‹ Prev
              </button>
              <span>
                Page {report.page} of {report.pageCount} · {report.rowTotal.toLocaleString("en-IN")} people
              </span>
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(report.pageCount, p + 1))}
                disabled={page === report.pageCount}
              >
                Next ›
              </button>
              <button
                type="button"
                onClick={() => setPage(report.pageCount)}
                disabled={page === report.pageCount}
              >
                Last »
              </button>
            </div>
          )}

          <ul className="not-booked__notes">
            {report.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
