import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { groupMatchesByDate, sortMatchesForTab, sortMatchesNewestFirst } from "./matchDiscovery.ts";

// Results (`/matches/scheduled?status=completed`) are one complete backend
// collection with no sort or pagination parameter, so the client orders the
// whole list newest first before grouping. Upcoming and Live stay ascending.

const m = (id, match_date, kickoff_at) => ({ id, match_date, kickoff_at });

const completed = Object.freeze([
  m(1, "2026-09-20", "16:00:00"),
  m(2, "2026-09-27", "18:00:00"),
  m(3, "2026-09-27", "15:30:00"),
  m(4, "2026-10-04", "20:00:00"),
  m(5, "2026-09-27", null), // valid date, unknown kickoff
  m(6, "", null), // no valid date
  m(7, "2026-09-30T19:00:00Z", "2026-09-30T19:00:00Z"),
]);

test("Results are ordered newest to oldest by match date, then kickoff time", () => {
  const ids = sortMatchesNewestFirst(completed).map((match) => match.id);
  assert.deepEqual(ids, [4, 7, 2, 3, 5, 1, 6]);
});

test("ordering never mutates the backend list it was given", () => {
  const input = [...completed];
  const before = input.map((match) => match.id);
  sortMatchesNewestFirst(input);
  sortMatchesForTab(input, "results");
  assert.deepEqual(input.map((match) => match.id), before);
  // Frozen input would throw on an in-place sort.
  assert.doesNotThrow(() => sortMatchesNewestFirst(completed));
});

test("date groups follow the newest-first order (newest day first, newest kickoff first within a day)", () => {
  const groups = groupMatchesByDate(sortMatchesForTab(completed, "results"));
  assert.deepEqual(groups.map((group) => group.date), ["2026-10-04", "2026-09-30", "2026-09-27", "2026-09-20", null]);
  assert.deepEqual(groups[2].matches.map((match) => match.id), [2, 3, 5]);
});

test("ties and unknown kickoffs keep the backend order", () => {
  const same = [m("a", "2026-09-27", "18:00"), m("b", "2026-09-27", "18:00"), m("c", "bad", null), m("d", null, null)];
  assert.deepEqual(sortMatchesNewestFirst(same).map((match) => match.id), ["a", "b", "c", "d"]);
});

test("Upcoming and Live keep the ascending kickoff order", () => {
  const fixtures = [m(1, "2026-10-04", "20:00"), m(2, "2026-09-27", "18:00"), m(3, "2026-09-27", "15:30")];
  assert.deepEqual(sortMatchesForTab(fixtures, "upcoming").map((match) => match.id), [3, 2, 1]);
  assert.deepEqual(sortMatchesForTab(fixtures, "live").map((match) => match.id), [3, 2, 1]);
  assert.deepEqual(sortMatchesForTab(fixtures, "results").map((match) => match.id), [1, 2, 3]);
});

test("Matches orders the visible rows by the selected tab, before grouping", async () => {
  const source = await readFile(new URL("../components/MatchesList.tsx", import.meta.url), "utf8");
  assert.match(source, /sortMatchesForTab\(data\.matches, tab\)/);
  assert.doesNotMatch(source, /sortMatchesByKickoff\(data\.matches\)/);
  assert.ok(source.indexOf("sortMatchesForTab(data.matches, tab)") < source.indexOf("groupMatchesByDate(matches)"));
  // No invented server-side sort or pagination parameter.
  const service = await readFile(new URL("../services/matches.ts", import.meta.url), "utf8");
  assert.doesNotMatch(service, /params\.set\("(sort|order|order_by|direction|page|per_page)"/);
});
