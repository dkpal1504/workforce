/**
 * End-to-end check of the as-of contract (change A + B) against a REAL database.
 *
 *   DATABASE_URL=postgresql://... npx tsx scripts/portfolio-asof-check.ts
 *
 * It runs the same parse → build path the screen and both downloads use, three times:
 * no date, 15 Nov, 2 Dec. What must be true afterwards:
 *
 *   1. an explicit as-of date BOUNDS the figures (actual hours fall as the date moves back);
 *   2. the activity window is judged from that date, so the same window flags different rows;
 *   3. a report with no date keeps today's behaviour (cumulative figures, window from today).
 */
import { parsePortfolioFilters } from "../src/services/portfolioFilters";
import { buildPortfolioReport, type PortfolioReport, type ReportActor } from "../src/services/portfolioReport";
import { prisma } from "../src/db";

const actor: ReportActor = {
  id: 1,
  name: "asof-check",
  role: "ADMIN",
  departmentId: null,
  departmentIds: [],
};
const NOW = new Date("2026-12-03T06:00:00.000Z");

const scenarios = [
  { label: "no as-of date (default 7d window)", query: { activityDays: "7" } as Record<string, string> },
  { label: "as of 2026-11-15, window 1", query: { asOf: "2026-11-15", activityDays: "1" } as Record<string, string> },
  { label: "as of 2026-12-02, window 1", query: { asOf: "2026-12-02", activityDays: "1" } as Record<string, string> },
];

function summarise(report: PortfolioReport) {
  return {
    asOf: report.asOf,
    budgetHours: Math.round(report.pulse.budgetHours),
    actualHours: report.pulse.actualHours,
    noActivity: report.pulse.noActivity,
    red: report.pulse.bands.RED,
    amber: report.pulse.bands.AMBER,
    green: report.pulse.bands.GREEN,
    needsPushTotal: report.needsPushTotal,
  };
}

/** The one row a reader can check by hand: M6144 in DSN.001, whichever section it lands in. */
function focusRow(report: PortfolioReport) {
  const sections = [
    ["needsPush", report.needsPush],
    ["onTrack", report.onTrack],
    ["scheduleDelays", report.scheduleDelays],
    ["jobWork", report.jobWork],
  ] as const;
  for (const [name, rows] of sections) {
    const row = rows.find((candidate) => candidate.code === "M6144" && candidate.project?.code === "DSN.001");
    if (row) {
      return { section: name, code: row.code, project: row.project?.code, actualHours: row.actualHours,
               lastBooking: row.lastBooking, reasons: row.reasons };
    }
  }
  return null;
}

async function main(): Promise<void> {
  console.log("DATABASE_URL:", (process.env.DATABASE_URL ?? "(unset)").replace(/:[^:@/]*@/, ":***@"));
  for (const scenario of scenarios) {
    const parsed = parsePortfolioFilters(scenario.query);
    if (!parsed.ok) throw new Error(`${scenario.label}: ${JSON.stringify(parsed)}`);
    const report = await buildPortfolioReport(parsed.filters, actor, NOW);
    console.log(`\n=== ${scenario.label}`);
    console.log(JSON.stringify(summarise(report)));
    console.log(" focus:", JSON.stringify(focusRow(report)));
    const contract = report.definitions.notes.find((note) => /^(As-of date|No as-of date)/.test(note));
    console.log(" contract:", contract);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
