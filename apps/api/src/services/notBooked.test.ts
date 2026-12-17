import assert from "node:assert/strict";
import test from "node:test";
import { eachDay, notBookedCsv, summariseNotBooked } from "./notBooked";

const people = [
  { id: 1, ecNo: "E1", name: "Absent All Week", department: "Production", section: "Piping", category: "CONTRACTOR" },
  { id: 2, ecNo: "E2", name: "Works Every Day", department: "Production", section: "Piping", category: "CONTRACTOR" },
  { id: 3, ecNo: "E3", name: "Odd Day Off", department: "Production", section: "Steel", category: "CONTRACTOR" },
];

// 3-day range; everyone except #2 has some gap
const booked = new Map<number, Set<string>>([
  [1, new Set()],
  [2, new Set(["2026-09-01", "2026-09-02", "2026-09-03"])],
  [3, new Set(["2026-09-02"])],
]);

const report = summariseNotBooked({
  from: "2026-09-01",
  to: "2026-09-03",
  maxDailyHours: 8,
  people,
  booked,
  rateFor: () => 100,
});

test("a person booked on every day is not listed at all", () => {
  assert.equal(report.people.some((p) => p.id === 2), false);
  assert.equal(report.totals.roster, 3);
  assert.equal(report.totals.peopleWithAnyGap, 2);
});

test("consecutive days collapse into one run, and the longest run is what is reported", () => {
  const absent = report.people.find((p) => p.id === 1)!;
  assert.equal(absent.notBookedDays, 3);
  assert.equal(absent.longestRun, 3);
  assert.equal(absent.runAtEnd, 3);
  assert.equal(absent.hours, 24);
  assert.equal(absent.cost, 2400);
});

test("a day worked in the middle breaks the run", () => {
  const odd = report.people.find((p) => p.id === 3)!;
  assert.equal(odd.notBookedDays, 2);
  assert.equal(odd.longestRun, 1);   // 1 Sep and 3 Sep, not a 2-day run
  assert.equal(odd.runAtEnd, 1);     // he was unbooked on the last day
  assert.equal(odd.firstDay, "2026-09-01");
  assert.equal(odd.lastDay, "2026-09-03");
});

test("people are ordered by the size of the gap, worst first", () => {
  assert.deepEqual(report.people.map((p) => p.id), [1, 3]);
});

test("the CSV carries the header and one line per listed person", () => {
  const rows = notBookedCsv(report);
  assert.equal(rows[0][0], "EC No");
  assert.equal(rows.length, 3);
  assert.equal(rows[1][0], "E1");
  assert.equal(rows[1][12], "2400.00");
});

test("eachDay includes both ends and refuses an inverted range", () => {
  assert.deepEqual(eachDay("2026-09-01", "2026-09-03"), ["2026-09-01", "2026-09-02", "2026-09-03"]);
  assert.deepEqual(eachDay("2026-09-03", "2026-09-01"), []);
});

test("a caller that passes the settled working days does not count a Sunday as a day nobody booked", () => {
  const people = [
    { id: 1, ecNo: "BAPL1", name: "A", department: "Civil", section: "Civil", category: "UNSKILLED" },
  ];
  // The period is 21-27 Sep: seven calendar days, of which the 27th is the Sunday.
  const workingDays = ["2026-09-21", "2026-09-22", "2026-09-23"];
  const booked = new Map([[1, new Set(["2026-09-21"])]]);

  const withCalendar = summariseNotBooked({
    from: "2026-09-21",
    to: "2026-09-27",
    maxDailyHours: 8,
    people,
    booked,
    rateFor: () => 0,
  });
  const withWorkingDays = summariseNotBooked({
    from: "2026-09-21",
    to: "2026-09-27",
    workingDaysByEmployee: new Map([[1, workingDays]]),
    maxDailyHours: 8,
    people,
    booked,
    rateFor: () => 0,
  });

  assert.equal(withCalendar.people[0].notBookedDays, 6, "7 calendar days minus the one booked day");
  assert.equal(withWorkingDays.people[0].notBookedDays, 2, "3 working days minus the one booked day");
  // rangeDays states the LENGTH OF THE PERIOD; how many of those days a man owed is his own business.
  assert.equal(withCalendar.rangeDays, 7);
  assert.equal(withWorkingDays.rangeDays, 7);
});

test("a man who joined mid-period is not 'not booked' for the days before he existed", () => {
  const roster = [
    { id: 1, ecNo: "BAPL1", name: "Old Hand", department: "Civil", section: "Civil", category: "UNSKILLED" },
    { id: 2, ecNo: "FRNEGJ999", name: "New Joiner", department: "Civil", section: "Civil", category: "UNSKILLED" },
  ];
  const booked = new Map([
    [1, new Set<string>()],
    [2, new Set<string>()],
  ]);
  const floors = new Map([
    [1, "2026-08-01"], // long before the period: no clamp
    [2, "2026-09-25"], // joined three days before the end
  ]);

  const withoutFloor = summariseNotBooked({
    from: "2026-09-21",
    to: "2026-09-27",
    maxDailyHours: 8,
    people: roster,
    booked,
    rateFor: () => 100,
  });
  const withFloor = summariseNotBooked({
    from: "2026-09-21",
    to: "2026-09-27",
    expectedFromByEmployee: floors,
    maxDailyHours: 8,
    people: roster,
    booked,
    rateFor: () => 100,
  });

  const joiner = (report: typeof withFloor) => report.people.find((p) => p.id === 2)!;
  assert.equal(joiner(withoutFloor).notBookedDays, 7, "the old behaviour: seven phantom days");
  assert.equal(joiner(withFloor).notBookedDays, 3, "counted from the 25th only");
  assert.equal(joiner(withFloor).firstDay, "2026-09-25", "his gap does not start before he joined");
  assert.equal(joiner(withFloor).longestRun, 3, "and the run is measured over his own days");
  // The man who was here all along is untouched by the rule.
  assert.equal(withFloor.people.find((p) => p.id === 1)!.notBookedDays, 7);
  // The count travels with the report so the screen can say why the numbers moved.
  assert.ok(withFloor.notes.some((note) => note.includes("joined inside this period")));
  assert.ok(!withoutFloor.notes.some((note) => note.includes("joined inside this period")));
});

test("a man who joined AFTER the period is not listed at all", () => {
  const roster = [
    { id: 1, ecNo: "BAPL1", name: "Old Hand", department: "Civil", section: "Civil", category: "UNSKILLED" },
  ];
  const report = summariseNotBooked({
    from: "2026-09-21",
    to: "2026-09-27",
    expectedFromByEmployee: new Map([[1, "2026-10-02"]]),
    maxDailyHours: 8,
    people: roster,
    booked: new Map([[1, new Set<string>()]]),
    rateFor: () => 100,
  });
  assert.equal(report.people.length, 0, "no owed days, so nothing to report");
  assert.equal(report.totals.notBookedDays, 0);
});
