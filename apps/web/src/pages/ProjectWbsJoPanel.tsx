/**
 * Reports → "Project × WBS × Job Order" panel.
 *
 * The report itself is a workbook the operator forwards, so the screen's job is only to answer "what will
 * this file contain, for this period, before I download it": the per-month windows and headline figures,
 * the number of Project × WBS × Job Order lines, and every caveat the file carries. The 85-column matrix
 * is deliberately NOT rendered here — a browser table of it would be a worse copy of the file.
 */
import { useCallback, useEffect, useState } from "react";
import { api, getToken } from "../api/client";

type MonthSummary = {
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

type Preview = {
  from: string;
  to: string;
  generatedAt: string;
  columns: number;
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

const localIso = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** Default period: the whole previous month — the report is a monthly one. */
function defaultPeriod(): { from: string; to: string } {
  const today = new Date();
  const firstOfThisMonth = new Date(today.getFullYear(), today.getMonth(), 1);
  const firstOfPrevMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const lastOfPrevMonth = new Date(firstOfThisMonth.getTime() - 24 * 3600 * 1000);
  return { from: localIso(firstOfPrevMonth), to: localIso(lastOfPrevMonth) };
}

const hours = (value: number | null): string =>
  value == null ? "n/a" : value.toLocaleString(undefined, { maximumFractionDigits: 1 });
const mandays = (value: number): string => value.toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 });

export function ProjectWbsJoPanel() {
  const initial = defaultPeriod();
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"xlsx" | "csv" | null>(null);
  const [saved, setSaved] = useState("");

  useEffect(() => {
    let cancelled = false;
    // A short debounce: typing a date fires several change events, and every one of them is a query.
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      void (async () => {
        try {
          const data = await api<Preview>(
            `/reports/project-wbs-job-order?${new URLSearchParams({ from, to }).toString()}`
          );
          if (!cancelled) setPreview(data);
        } catch (e) {
          if (!cancelled) {
            setPreview(null);
            setError(e instanceof Error ? e.message : "The report could not be prepared.");
          }
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [from, to]);

  const download = useCallback(
    async (format: "xlsx" | "csv") => {
      setBusy(format);
      setError("");
      setSaved("");
      try {
        const token = getToken();
        const response = await fetch(
          `/api/reports/project-wbs-job-order.${format}?${new URLSearchParams({ from, to }).toString()}`,
          { headers: token ? { Authorization: `Bearer ${token}` } : {} }
        );
        if (!response.ok) {
          const payload = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(payload?.error ?? `Download failed (${response.status}).`);
        }
        const disposition = response.headers.get("Content-Disposition") ?? "";
        const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `project-wbs-jo.${format}`;
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = name;
        anchor.click();
        URL.revokeObjectURL(url);
        setSaved(`Saved ${name}.`);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Download failed.");
      } finally {
        setBusy(null);
      }
    },
    [from, to]
  );

  return (
    <>
      <div className="pf-filters pf-filters--coverage">
        <div className="filter-field">
          <label htmlFor="pwjo-from">From</label>
          <input
            id="pwjo-from"
            type="date"
            value={from}
            max={to}
            onChange={(event) => setFrom(event.target.value)}
          />
        </div>
        <div className="filter-field">
          <label htmlFor="pwjo-to">To</label>
          <input
            id="pwjo-to"
            type="date"
            value={to}
            min={from}
            onChange={(event) => setTo(event.target.value)}
          />
        </div>
        <div className="pf-filters__actions">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null || !preview} onClick={() => void download("xlsx")}>
            {busy === "xlsx" ? "Preparing…" : "Download Excel"}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null || !preview} onClick={() => void download("csv")}>
            {busy === "csv" ? "Preparing…" : "Download CSV"}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              const period = defaultPeriod();
              setFrom(period.from);
              setTo(period.to);
            }}
          >
            Reset to last month
          </button>
          <span className="pf-filters__hint">
            Every month in the range becomes its own block (Month → Project → WBS → Job Order, one Regular/OT pair
            per department), each closing with Sub total Hrs, Sub total (Mandays), Overheads, Not Allocated and
            Grand Total; the file ends with an ALL block. Contract workmen (timesheet) source; OT is the
            supervisor-entered overtime.
          </span>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {saved && <div className="alloc-note">{saved}</div>}
      {loading && !preview && <p className="muted">Preparing the report…</p>}

      {preview && (
        <>
          <p className="muted tiny">
            {preview.detailRowCount.toLocaleString()} Project × WBS × Job Order lines · {preview.columns} columns (
            {preview.meta.departments} department groups + Total) · counted statuses only, DRAFT/REJECTED excluded (
            {preview.totals.excludedRows.toLocaleString()} rows) · bookings to {preview.meta.entriesMax ?? "n/a"} ·
            register to {preview.meta.registerMax ?? "n/a"}
          </p>

          <div className="pf-table-wrap">
            <table className="pf-table">
              <thead>
                <tr>
                  <th>Month</th>
                  <th>Bookings window</th>
                  <th>Attendance to</th>
                  <th className="pf-num">Regular h</th>
                  <th className="pf-num">OT h</th>
                  <th className="pf-num">Sub total MD</th>
                  <th className="pf-num">Overheads (days)</th>
                  <th className="pf-num">Not Allocated (days)</th>
                  <th className="pf-num">Grand Total MD</th>
                </tr>
              </thead>
              <tbody>
                {preview.months.map((month) => (
                  <tr key={month.label}>
                    <td>
                      {month.label}
                      {month.startAdjustedFrom ? (
                        <span className="pf-cell-sub" title={`Requested from ${month.startAdjustedFrom}; reported from the month's first booked day.`}>
                          {" "}
                          (clamped)
                        </span>
                      ) : null}
                    </td>
                    <td>
                      {month.start} → {new Date(new Date(`${month.endExclusive}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10)}
                    </td>
                    <td>
                      {month.notAllocatedDays == null
                        ? "no register day"
                        : new Date(new Date(`${month.attendanceEnd}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10)}
                    </td>
                    <td className="pf-num">{hours(month.regular)}</td>
                    <td className="pf-num">{hours(month.overtime)}</td>
                    <td className="pf-num">{mandays(month.subTotalMd)}</td>
                    <td className="pf-num">{hours(month.overheadDays)}</td>
                    <td className="pf-num">{hours(month.notAllocatedDays)}</td>
                    <td className="pf-num">{mandays(month.grandTotalMd)}</td>
                  </tr>
                ))}
                <tr>
                  <td>
                    <strong>Total</strong>
                  </td>
                  <td colSpan={2} />
                  <td className="pf-num">
                    <strong>{hours(preview.totals.regular)}</strong>
                  </td>
                  <td className="pf-num">
                    <strong>{hours(preview.totals.overtime)}</strong>
                  </td>
                  <td className="pf-num">
                    <strong>{mandays(preview.totals.subTotalMd)}</strong>
                  </td>
                  <td className="pf-num">
                    <strong>{hours(preview.totals.overheadDays)}</strong>
                  </td>
                  <td className="pf-num">
                    <strong>{hours(preview.totals.notAllocatedDays)}</strong>
                  </td>
                  <td className="pf-num">
                    <strong>{mandays(preview.totals.grandTotalMd)}</strong>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <details className="pwjo-details" open>
            <summary>Definitions and caveats carried by the file</summary>
            <ul className="pwjo-notes">
              {preview.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </details>
        </>
      )}
    </>
  );
}
