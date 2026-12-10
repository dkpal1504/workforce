/**
 * The Project × WBS × Job Order workbook and CSV — one report, two renderings.
 *
 * The XLSX is the operator's accepted template: yellow two-row header with every department merged over
 * its Regular/OT pair, banded `Sub total` / TOTAL blocks, frozen lead columns, and numbers as NUMBERS (a
 * file that only opens is not a file that is right — the hour cells must sum in Excel). The Notes sheet
 * carries the definitions and the period windows so the workbook stands alone once it is forwarded.
 *
 * Both renderings read the SAME assembled report, so a CSV that disagrees with the workbook — or with the
 * screen's totals — cannot exist without the report itself being wrong.
 */
import ExcelJS from "exceljs";
import { addDays, type ProjectWbsJoReport } from "./projectWbsJoReport";

/** Numeric display: no trailing `.0`, one decimal otherwise (the operator's template convention). */
export function formatCell(value: string | number | null): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Math.abs(value - Math.round(value)) < 1e-9) return String(Math.round(value));
  return value.toFixed(1);
}

function quote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** The CSV the operator can also open in Excel — same layout, blank cell = zero. */
export function projectWbsJoCsv(report: ProjectWbsJoReport): string {
  const lines: string[] = [];
  lines.push(report.header1.map(quote).join(","));
  lines.push(report.header2.map(quote).join(","));
  for (const row of report.rows) {
    lines.push(row.map((cell) => quote(formatCell(cell))).join(","));
  }
  return lines.join("\r\n");
}

const THIN = { style: "thin" as const, color: { argb: "FF7F7F7F" } };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };
const HEADER_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFFFFF00" } };
const TOTAL_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFF2F2F2" } };
const SUBTOTAL_FILL = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFFBFBFB" } };

/** Lead columns always end where the first department's `Regular` begins; here that is 5. */
const LEAD = 5;
const LEAD_WIDTHS = [11, 11, 24, 22, 26];

export async function buildProjectWbsJoXlsx(report: ProjectWbsJoReport): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Workforce";
  workbook.created = new Date(report.generatedAt);

  const columns = report.columns;
  // Excel caps a sheet name at 31 characters; the month labels are the part a reader needs.
  const first = report.months[0]?.label ?? report.from;
  const last = report.months[report.months.length - 1]?.label ?? report.to;
  const sheetName = first === last ? `PWJO ${first}` : `PWJO ${first}..${last}`;
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31), {
    views: [{ state: "frozen", xSplit: LEAD, ySplit: 2 }],
    pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 },
  });

  sheet.getRow(1).height = 20;
  sheet.getRow(2).height = 18;

  for (let column = 1; column <= columns; column += 1) {
    const top = sheet.getCell(1, column);
    const sub = sheet.getCell(2, column);
    top.value = report.header1[column - 1] || null;
    sub.value = report.header2[column - 1] || null;
    for (const cell of [top, sub]) {
      cell.fill = HEADER_FILL;
      cell.font = { bold: true, size: 9 };
      cell.border = BORDER;
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    }
  }
  // Merge the identity columns down, each department across its pair, and `Total` across its pair.
  for (let column = 1; column <= LEAD; column += 1) sheet.mergeCells(1, column, 2, column);
  for (let column = LEAD + 1; column <= columns - 2; column += 2) sheet.mergeCells(1, column, 1, column + 1);
  sheet.mergeCells(1, columns - 1, 1, columns);

  let rowNumber = 3;
  for (const row of report.rows) {
    const label = String(row[LEAD - 1] ?? "");
    const isBand = /^Sub total/.test(label) || /^Overheads/.test(label) || /^Not Allocated/.test(label) || /^Grand Total/.test(label);
    const isTotalBlock = row[1] === "TOTAL" || /^Grand Total/.test(label);
    const excelRow = sheet.getRow(rowNumber);
    row.forEach((value, index) => {
      const cell = excelRow.getCell(index + 1);
      if (value == null) {
        cell.value = null;
      } else if (typeof value === "number") {
        cell.value = value;
        cell.numFmt = Number.isInteger(value) ? "0" : "0.0";
      } else {
        cell.value = value;
      }
      cell.font = { size: 9, bold: isTotalBlock || isBand };
      cell.border = BORDER;
      cell.alignment = { horizontal: index < LEAD ? "left" : "right", vertical: "middle" };
      if (isTotalBlock) cell.fill = TOTAL_FILL;
      else if (/^Sub total/.test(label)) cell.fill = SUBTOTAL_FILL;
    });
    rowNumber += 1;
  }

  for (let column = 1; column <= LEAD; column += 1) sheet.getColumn(column).width = LEAD_WIDTHS[column - 1] ?? 12;
  for (let column = LEAD + 1; column < columns - 1; column += 1) sheet.getColumn(column).width = 7;
  sheet.getColumn(columns - 1).width = 9;
  sheet.getColumn(columns).width = 9;
  sheet.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: LEAD } };

  /**
   * The notes sheet. A forwarded workbook has to say what its columns mean and which days each month
   * actually covered — the screen's caveats do not travel with the file.
   */
  const notes = workbook.addWorksheet("Notes");
  notes.getColumn(1).width = 4;
  notes.getColumn(2).width = 120;
  const push = (text: string, bold = false) => {
    const row = notes.addRow(["", text]);
    row.getCell(2).font = { size: 10, bold };
    row.getCell(2).alignment = { wrapText: true, vertical: "top" };
  };
  push(`Project × WBS × Job Order × Department — timesheet report (contract workmen)`, true);
  push(`Requested range: ${report.from} → ${report.to}. Generated ${report.generatedAt.slice(0, 19).replace("T", " ")} UTC.`);
  push(`Rows: ${report.detailRowCount} Project × WBS × Job Order lines. Columns: ${report.columns} (${report.meta.departments} department groups + Total).`);
  push("");
  push("Periods", true);
  for (const month of report.months) {
    push(
      `${month.label}: bookings ${month.start} → ${addDays(month.endExclusive, -1)}` +
        `; attendance to ${addDays(month.attendanceEnd, -1)}` +
        `; regular ${formatCell(month.regular)} h; OT ${formatCell(month.overtime)} h;` +
        ` sub total ${formatCell(month.subTotalMd)} MD; overheads ${formatCell(month.overheadDays)};` +
        ` not allocated ${month.notAllocatedDays == null ? "n/a" : formatCell(month.notAllocatedDays)};` +
        ` grand total ${formatCell(month.grandTotalMd)} MD`
    );
  }
  push("");
  for (const note of report.notes) push(`• ${note}`);
  push("");
  push(
    `Sources: latest booking ${report.meta.entriesMax ?? "n/a"}; latest attendance ${report.meta.registerMax ?? "n/a"}. A blank cell is zero; the ALL block (when present) is computed from unrounded figures, so it is the one to quote.`
  );

  const written = (await workbook.xlsx.writeBuffer()) as unknown as Uint8Array;
  return Buffer.from(written);
}

export function projectWbsJoFilename(report: ProjectWbsJoReport, extension: "xlsx" | "csv"): string {
  const from = report.months[0]?.start ?? report.from;
  const to = addDays(report.months[report.months.length - 1]?.endExclusive ?? addDays(report.to, 1), -1);
  return `workforce_project-wbs-jo_${from}_to_${to}.${extension}`;
}
