import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import test from "node:test";
import ts from "typescript";
import { confirmedPublication } from "./cartPublication.ts";
import { lightColors } from "./themePalette.ts";
import {
  commitEffects,
  executeSelectionCommit,
  firstSelectableZone,
  gaCartChanges,
  isZoneSoldOut,
  nextSelectedZone,
  pruneSoldOutGaDrafts,
  soldOutAcquisitions,
} from "./ticketSelection.ts";
import { en } from "../i18n/messages/en.ts";
import { ar } from "../i18n/messages/ar.ts";

/*
 * Sold-out zone enforcement (backend `data.stadium.zones[].sold_out`).
 * Behavioural coverage of the parser/cache, the selection rules, the commit
 * boundary, the real ZoneRow component and the Match Details wiring.
 */

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const toModuleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const transpile = (source, jsx = false) =>
  ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      ...(jsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
    },
  }).outputText;

const MATCH = "10";
const zone = (id, extra = {}) => ({ id, name: `Zone ${id}`, has_seats: false, price: "10.00", currency: "USD", capacity: null, ...extra });
const envelope = (zones) => ({ success: true, message: null, data: { id: 10, status: "scheduled", stadium: { id: 9, zones } } });

/* ------------------------------------------------------------------------ *
 * 1–3, 8: response parsing, cache and refresh (real matches service).
 * ------------------------------------------------------------------------ */

let serviceInstance = 0;
async function loadMatchesService() {
  serviceInstance += 1;
  const key = `__zoneSoldOut_${serviceInstance}`;
  const state = { calls: [], responses: {} };
  globalThis[key] = state;
  const apiUrl = toModuleUrl(`
    export async function apiRequest(path) {
      const state = globalThis[${JSON.stringify(key)}];
      state.calls.push(path);
      const answer = state.responses[path];
      return typeof answer === "function" ? answer() : answer;
    }
    export function unwrapData(payload) {
      return payload && typeof payload === "object" && "data" in payload ? payload.data : payload;
    }
    export class ApiError extends Error {}
  `);
  const source = transpile(await read("../services/matches.ts"))
    .replace('from "@/lib/queryCache"', `from ${JSON.stringify(toModuleUrl(
      transpile(await read("./queryCache.ts")).replace(/from "(\.\.\/i18n\/[^"\n]+\.ts)"/g, (_, path) => `from ${JSON.stringify(new URL(path, import.meta.url).href)}`),
    ))}`)
    .replace('from "@/services/api"', `from ${JSON.stringify(apiUrl)}`)
    .replace('from "@/lib/zoneSeatsResponse"', `from ${JSON.stringify(new URL("./zoneSeatsResponse.ts", import.meta.url).href)}`);
  const service = await import(toModuleUrl(`${source}\n// ${key}`));
  return { ...service, state };
}

test("the single-match parser keeps sold_out true, a legitimate false, and an absent flag absent", async () => {
  const m = await loadMatchesService();
  m.state.responses[`/matches/single/${MATCH}`] = envelope([
    zone(13, { available: 0, sold_out: true }),
    zone(14, { available: 2977, sold_out: false }),
    zone(15),
  ]);
  const detail = await m.matchesService.details(MATCH);
  const [soldOut, open, legacy] = detail.stadium.zones;
  assert.equal(soldOut.sold_out, true);
  assert.equal(open.sold_out, false, "false is preserved, not dropped");
  assert.equal(open.available, 2977);
  assert.equal("sold_out" in legacy, false, "a legacy zone gains no invented flag");
  // The cached copy (no second request) carries the same flags.
  const cached = await m.matchesService.details(MATCH);
  assert.equal(m.state.calls.length, 1);
  assert.equal(cached.stadium.zones[0].sold_out, true);
});

test("a forced re-read (pull-to-refresh / pre-commit) replaces the cached sold-out state both ways", async () => {
  const m = await loadMatchesService();
  let soldOut = false;
  m.state.responses[`/matches/single/${MATCH}`] = () => envelope([zone(13, { sold_out: soldOut })]);
  assert.equal((await m.matchesService.details(MATCH)).stadium.zones[0].sold_out, false);
  soldOut = true;
  assert.equal((await m.matchesService.details(MATCH, true)).stadium.zones[0].sold_out, true);
  soldOut = false;
  assert.equal((await m.matchesService.details(MATCH, true)).stadium.zones[0].sold_out, false);
  assert.equal(m.state.calls.length, 3, "only the explicit re-reads reach the API; no polling");
});

/* ------------------------------------------------------------------------ *
 * Selection rules.
 * ------------------------------------------------------------------------ */

test("only an explicit boolean true is sold out; legacy and malformed values keep existing behavior", () => {
  assert.equal(isZoneSoldOut({ sold_out: true }), true);
  for (const value of [false, "false", "true", 1, 0, null, undefined]) {
    assert.equal(isZoneSoldOut({ sold_out: value }), false, JSON.stringify(value));
  }
  assert.equal(isZoneSoldOut({}), false);
  assert.equal(isZoneSoldOut(null), false);
});

test("initial selection skips sold-out zones; legacy zones pre-select the first zone as before", () => {
  assert.equal(nextSelectedZone([zone(1, { sold_out: true }), zone(2, { sold_out: false })], null)?.id, 2);
  assert.equal(nextSelectedZone([zone(1), zone(2)], null)?.id, 1, "missing flag: unchanged legacy default");
  assert.equal(nextSelectedZone([zone(1, { sold_out: "false" }), zone(2)], null)?.id, 1, "malformed flag is not coerced");
  assert.equal(nextSelectedZone([zone(1, { sold_out: true })], null), null, "nothing selectable: no selection");
  assert.equal(firstSelectableZone([]), null);
});

test("a refreshed sold-out current zone is dropped (no silent jump); recovery restores it", () => {
  const stale = [zone(1), zone(2, { has_seats: true })];
  assert.equal(nextSelectedZone(stale, 2)?.id, 2);
  const refreshed = [zone(1), zone(2, { has_seats: true, sold_out: true })];
  assert.equal(nextSelectedZone(refreshed, 2), null);
  const recovered = [zone(1), zone(2, { has_seats: true, sold_out: false })];
  assert.equal(nextSelectedZone(recovered, 2)?.id, 2, "sold_out:false makes it selectable again");
  // A current zone the backend no longer lists falls back to the first selectable one.
  assert.equal(nextSelectedZone([zone(1, { sold_out: true }), zone(3)], 2)?.id, 3);
});

/* ------------------------------------------------------------------------ *
 * 4, 5, 8–11: the commit boundary (zero cart calls when blocked).
 * ------------------------------------------------------------------------ */

function cartOwner({ lines = [], latestZones = [] } = {}) {
  const state = { lines: lines.map((line) => ({ ...line })), calls: [], latestZones, reads: 0 };
  let next = 500;
  const publish = () => confirmedPublication("S1", state.lines.map((line) => ({ ...line })));
  const ops = {
    addZone: async (zoneId, quantity) => {
      state.calls.push(`add:${zoneId}:${quantity}`);
      state.lines.push({ lock_key: `L${next++}`, match_id: MATCH, stadium_zone_id: String(zoneId), type: "zone", quantity });
      return publish();
    },
    setZone: async (lockKey, quantity) => {
      state.calls.push(`set:${lockKey}:${quantity}`);
      state.lines.find((line) => line.lock_key === lockKey).quantity = quantity;
      return publish();
    },
    removeLine: async (lockKey) => {
      state.calls.push(`remove:${lockKey}`);
      state.lines = state.lines.filter((line) => line.lock_key !== lockKey);
      return publish();
    },
    addSeats: async (zoneId, seatIds) => {
      state.calls.push(`seats:${zoneId}:${seatIds.join(",")}`);
      state.lines.push({ lock_key: `S${next++}`, match_id: MATCH, stadium_zone_id: String(zoneId), type: "seats", seat_ids: [...seatIds] });
      return publish();
    },
    currentSessionId: () => "S1",
    confirmStillOnSale: async () => { state.reads += 1; return true; },
    latestZones: () => state.latestZones,
  };
  return { state, ops };
}

const heldGa = { lock_key: "HELD", match_id: MATCH, stadium_zone_id: "13", type: "zone", quantity: 2 };

test("a sold-out refresh drops acquisitions and preserves mixed GA reductions, removals and open-zone drafts", async () => {
  const latestZones = [13, 14, 15, 16, 17].map((id) => zone(id, { sold_out: id !== 17 }));
  const lines = [heldGa, ...[14, 15].map((id) => ({ ...heldGa, lock_key: `L${id}`, stadium_zone_id: String(id) }))];
  const cartByZone = new Map(lines.map((line) => [Number(line.stadium_zone_id), { quantity: line.quantity, lockKey: line.lock_key }]));
  const drafts = new Map([[13, 1], [14, 0], [15, 3], [16, 2], [17, 1]]);
  const { state, ops } = cartOwner({ lines, latestZones });
  const planFor = (quantities) => ({
    matchId: MATCH,
    gaChanges: gaCartChanges(latestZones, (id) => quantities.get(id) ?? cartByZone.get(id)?.quantity ?? 0, cartByZone),
    seats: null,
  });

  assert.deepEqual(await executeSelectionCommit(planFor(drafts), ops), { status: "soldOut", zoneIds: [15, 16] });
  assert.deepEqual(state.calls, [], "the initial mixed commit is blocked even with reductions first");
  assert.deepEqual(state.lines, lines);
  const remaining = pruneSoldOutGaDrafts(drafts, new Set([13, 14, 15, 16]), cartByZone);
  assert.deepEqual([...remaining], [[13, 1], [14, 0], [17, 1]]);
  assert.equal(drafts.size, 5);
  assert.equal((await executeSelectionCommit(planFor(remaining), ops)).status, "confirmed");
  assert.deepEqual(state.calls, ["set:HELD:1", "remove:L14", "add:17:1"]);
});

test("sold-out general admission: a new GA line sends nothing and reports soldOut", async () => {
  const { state, ops } = cartOwner({ latestZones: [zone(13, { sold_out: true })] });
  const plan = { matchId: MATCH, gaChanges: [{ zoneId: 13, action: "add", from: 0, to: 2 }], seats: null };
  const outcome = await executeSelectionCommit(plan, ops);
  assert.deepEqual(outcome, { status: "soldOut", zoneIds: [13] });
  assert.deepEqual(state.calls, []);
  assert.equal(state.reads, 1, "judged on the fresh pre-commit read");
  assert.deepEqual(commitEffects(outcome, null), { success: false, needsReconcile: false, discardDraft: false });
});

test("sold-out reserved seating: new seats send nothing", async () => {
  const { state, ops } = cartOwner({ latestZones: [zone(20, { has_seats: true, sold_out: true })] });
  const outcome = await executeSelectionCommit({ matchId: MATCH, gaChanges: [], seats: { zoneId: 20, seatIds: [1, 2] } }, ops);
  assert.equal(outcome.status, "soldOut");
  assert.deepEqual(state.calls, []);
});

test("a selection drafted while available is blocked once the refreshed zone is sold out, and allowed when it reopens", async () => {
  const { state, ops } = cartOwner({ latestZones: [zone(13, { sold_out: false })] });
  const plan = { matchId: MATCH, gaChanges: [{ zoneId: 13, action: "add", from: 0, to: 1 }], seats: null };
  state.latestZones = [zone(13, { sold_out: true })]; // backend flipped between draft and confirm
  assert.equal((await executeSelectionCommit(plan, ops)).status, "soldOut");
  assert.deepEqual(state.calls, []);
  state.latestZones = [zone(13, { sold_out: false })];
  assert.equal((await executeSelectionCommit(plan, ops)).status, "confirmed");
  assert.deepEqual(state.calls, ["add:13:1"]);
});

test("existing reservations in a sold-out zone stay intact; lowering or removing them is still allowed", async () => {
  const latestZones = [zone(13, { sold_out: true })];
  // Nothing is sent for a blocked increase, so the held line is untouched.
  const blocked = cartOwner({ lines: [heldGa], latestZones });
  const increase = { matchId: MATCH, gaChanges: [{ zoneId: 13, action: "update", from: 2, to: 3, lockKey: "HELD" }], seats: null };
  assert.equal((await executeSelectionCommit(increase, blocked.ops)).status, "soldOut");
  assert.deepEqual(blocked.state.lines, [heldGa]);
  assert.deepEqual(blocked.state.calls, []);

  const lower = cartOwner({ lines: [heldGa], latestZones });
  const decrease = { matchId: MATCH, gaChanges: [{ zoneId: 13, action: "update", from: 2, to: 1, lockKey: "HELD" }], seats: null };
  assert.equal((await executeSelectionCommit(decrease, lower.ops)).status, "confirmed");
  assert.deepEqual(lower.state.calls, ["set:HELD:1"]);

  const remove = cartOwner({ lines: [heldGa], latestZones });
  const removal = { matchId: MATCH, gaChanges: [{ zoneId: 13, action: "remove", from: 2, to: 0, lockKey: "HELD" }], seats: null };
  assert.equal((await executeSelectionCommit(removal, remove.ops)).status, "confirmed");
  assert.deepEqual(remove.state.calls, ["remove:HELD"]);
});

test("available and legacy zones commit exactly as before; one sold-out zone blocks the whole mixed commit", async () => {
  const plan = { matchId: MATCH, gaChanges: [{ zoneId: 14, action: "add", from: 0, to: 2 }], seats: { zoneId: 15, seatIds: [7] } };
  for (const latestZones of [[zone(14, { sold_out: false }), zone(15, { has_seats: true, sold_out: false })], [zone(14), zone(15, { has_seats: true })], null]) {
    const { state, ops } = cartOwner({ latestZones });
    assert.equal((await executeSelectionCommit(plan, ops)).status, "confirmed");
    assert.deepEqual(state.calls, ["add:14:2", "seats:15:7"]);
  }
  const { state, ops } = cartOwner({ latestZones: [zone(14), zone(15, { has_seats: true, sold_out: true })] });
  assert.deepEqual(await executeSelectionCommit(plan, ops), { status: "soldOut", zoneIds: [15] });
  assert.deepEqual(state.calls, [], "no partial commit ahead of the blocked zone");
  assert.deepEqual(
    soldOutAcquisitions({ matchId: MATCH, gaChanges: [{ zoneId: 14, action: "add", from: 0, to: 1 }], seats: null }, [zone(14, { sold_out: "true" })]),
    [],
    "a malformed flag never blocks",
  );
});

/* ------------------------------------------------------------------------ *
 * 7, 12: the real ZoneRow component (list/card interaction, EN/AR copy).
 * ------------------------------------------------------------------------ */

async function renderZoneRow(props) {
  const require = createRequire(import.meta.url);
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const key = `__zoneRow_${Math.random()}`;
  const captured = { pressables: [] };
  globalThis[key] = { React, captured, colors: lightColors };
  const mocks = toModuleUrl(`
    const g = globalThis[${JSON.stringify(key)}];
    const h = g.React.createElement;
    export const View = (p) => h("div", null, p.children);
    export const Pressable = (p) => {
      g.captured.pressables.push(p);
      const style = typeof p.style === "function" ? p.style({ pressed: false }) : p.style;
      return h("div", { role: p.accessibilityRole, "aria-label": p.accessibilityLabel, "aria-disabled": p["aria-disabled"] ? "true" : undefined, "data-style": JSON.stringify(style) }, p.children);
    };
    export const AppText = (p) => h("span", null, p.children);
    export const SymbolView = () => null;
    export const useTheme = () => ({ colors: g.colors });
    export const useI18n = () => ({ t: (k) => k, plural: (k) => k });
    export const size = { iconMd: 20, touchTargetMin: 44 };
    export const spacing = { md: 12, lg: 16 };
  `);
  const executable = transpile(await read("../components/match/TicketOptions.tsx"), true)
    .replace(/from "([^"]+)"/g, (_, specifier) =>
      `from ${JSON.stringify(specifier === "react/jsx-runtime" ? pathToFileURL(require.resolve("react/jsx-runtime")).href : mocks)}`);
  const { ZoneRow } = await import(toModuleUrl(`${executable}\n// ${key}`));
  try {
    const html = renderToStaticMarkup(React.createElement(ZoneRow, { first: true, selected: false, priceLabel: "$10.00", ...props }));
    return { html, pressable: captured.pressables[0] };
  } finally {
    delete globalThis[key];
  }
}

test("a sold-out zone row stays visible with its price but has no press handler and announces disabled", async () => {
  let pressed = 0;
  const { html, pressable } = await renderZoneRow({
    name: "Zone A",
    detail: `${en["tickets.soldOut"]} · ${en["tickets.kind.ga"]}`,
    soldOut: true,
    onPress: () => { pressed += 1; },
    accessibilityLabel: "Zone A, Sold Out · General admission, $10.00 per ticket",
  });
  assert.match(html, /Zone A/);
  assert.match(html, /\$10\.00/, "price is preserved");
  assert.match(html, /Sold Out/, "text label, not colour alone");
  assert.equal(pressable.disabled, true);
  assert.equal(pressable.onPress, undefined, "no handler to bypass the disabled look");
  assert.equal(pressable["aria-disabled"], true);
  assert.deepEqual(pressable.accessibilityState, { checked: false, disabled: true });
  assert.equal(pressed, 0);
});

test("an available zone row keeps its existing press behavior", async () => {
  let pressed = 0;
  const { pressable } = await renderZoneRow({
    name: "Zone B",
    detail: en["tickets.kind.reserved"],
    onPress: () => { pressed += 1; },
    accessibilityLabel: "Zone B",
  });
  assert.equal(pressable.disabled, false);
  assert.equal(pressable["aria-disabled"], false);
  pressable.onPress();
  assert.equal(pressed, 1);
});

test("English and Arabic sold-out copy, including the map's accessible name", async () => {
  assert.equal(en["tickets.soldOut"], "Sold Out");
  assert.equal(ar["tickets.soldOut"], "نفدت التذاكر");
  assert.equal(en["stadium.zone.soldOutA11y"], "{zone}, sold out");
  assert.equal(ar["stadium.zone.soldOutA11y"], "{zone}، نفدت التذاكر");
  for (const catalog of [en, ar]) {
    assert.ok(catalog["selection.soldOut.title"]);
    assert.ok(catalog["selection.soldOut.message"]);
  }
  const { html } = await renderZoneRow({
    name: "المنطقة أ",
    detail: `${ar["tickets.soldOut"]} · ${ar["tickets.kind.ga"]}`,
    soldOut: true,
    onPress: () => {},
    accessibilityLabel: "المنطقة أ",
  });
  assert.match(html, /نفدت التذاكر/);
});

/* ------------------------------------------------------------------------ *
 * 6, 7, 8: Match Details wiring (every entry point asks the latest read).
 * ------------------------------------------------------------------------ */

const route = await read("../app/match/[id].tsx");
const section = (source, start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `section ${start} not found`);
  return source.slice(from, to);
};

test("selectZone (list and map) and the GA increment refuse a zone the latest read reports sold out", () => {
  const availability = section(route, "const selectableZoneNow =", "const mapImageUrl");
  assert.match(availability, /const snapshot = latestZonesRef\.current;/);
  assert.match(availability, /if \(snapshot\?\.matchId !== routeMatchId\) return null;/);
  assert.match(availability, /return zone && !isZoneSoldOut\(zone\) \? zone : null;/);
  const select = section(route, "const selectZone = (", "const estimate =");
  assert.match(select, /const zone = selectableZoneNow\(requestedZone\.id\);\s*if \(!zone\) return;\s*commitZone\(zone, routeMatchId\)/);
  const increment = section(route, "const incrementGaDraft", "const decrementGaDraft");
  assert.match(increment, /const zone = selectableZoneNow\(zoneId\);\s*if \(!zone\) return;\s*commitZone\(zone, routeMatchId\)[\s\S]*setDraftQuantity/);
  const decrement = section(route, "const decrementGaDraft", "const gaChanges");
  assert.doesNotMatch(decrement, /selectableZoneNow|isZoneSoldOut/, "lowering a draft stays available");
  // Both list and map route through the guarded entry point.
  assert.match(route, /onSelectZone=\{\(zone\) => selectZone\(zone, true, true\)\}/);
  assert.match(route, /soldOut=\{soldOut\}\s*first=\{index === 0\}\s*onPress=\{\(\) => selectZone\(zone\)\}/);
});

test("the stadium map cannot be used to bypass the restriction on web or native", () => {
  const map = section(route, "function ZoneMap(", "function compactZoneName");
  assert.match(map, /onClick: soldOut \? undefined : \(\) => onSelectZone\(zone\)/, "web polygon has no handler");
  assert.match(map, /"aria-hidden": true/, "the Expo web map is the pointer shortcut and the list is the keyboard picker");
  assert.doesNotMatch(map, /onKeyDown|tabIndex/);
  assert.match(map, /disabled=\{isZoneSoldOut\(zone\)\}\s*onPress=\{isZoneSoldOut\(zone\) \? undefined : \(\) => onSelectZone\(zone\)\}/, "native touch area");
  assert.match(map, /disabled=\{soldOut\}\s*onPress=\{soldOut \? undefined : \(\) => onSelectZone\(zone\)\}/, "native marker");
  assert.match(map, /accessibilityState=\{\{ selected: active, disabled: soldOut \}\}\s*aria-selected=\{active\}\s*aria-disabled=\{soldOut\}/);
  assert.match(map, /i18n\.t\("stadium\.zone\.soldOutA11y", \{ zone: zone\.name \}\)/);
  assert.match(map, /i18n\.t\("tickets\.soldOut"\)/, "visible Sold Out label on the polygon");
});

test("a refresh publishes availability before rendering, closes a sold-out picker and preserves the remaining commit action", () => {
  const load = section(route, "const loadMatch = useCallback(", "useEffect(() => {");
  assert.match(load, /: nextSelectedZone\(latestZones, currentZone\?\.id\);/);
  assert.match(load, /if \(currentZone && soldOutZoneIds\.has\(currentZone\.id\)\) \{\s*setSeatPickerOpen\(false\);/);
  assert.match(load, /latestZonesRef\.current = \{ matchId: requestIdentity, zones: latestZones \};\s*setMatch\(data\)/);
  assert.match(load, /pruneSoldOutGaDrafts\(current, soldOutZoneIds, currentCart\)/);
  assert.doesNotMatch(load, /cart\.(addItem|updateItem|removeItem|removeItems|clearCart\w*)\(/, "the cart is never touched by a refresh");
  const pending = section(route, "const zoneBar = !selectedZone", "onLayout={(event)");
  assert.match(pending, /!selectedZone && gaChanges\.length === 0 \? null[\s\S]*primaryAction=\{primaryAction\}/);
  const toggleSeat = section(route, "const toggleSeat =", "const removeDraftSeat =");
  assert.match(toggleSeat, /!selectableZoneNow\(selectedZone\.id\)\?\.has_seats[\s\S]*return;[\s\S]*setSelectedSeatsIdentity/);
  assert.match(route, /selectableZoneNow\(selectedZone\.id\)\?\.has_seats\) \{\s*setSeatPickerOpen\(true\)/);
});

test("the commit judges sold-out on its own fresh re-read and keeps the cart on a soldOut outcome", () => {
  const commit = section(route, "const commitSelections = async", "const reconcileCart");
  assert.match(commit, /reread = current;\s*return isPurchasableMatchStatus\(current\.status\);/);
  assert.match(commit, /latestZones: \(\) => reread\?\.stadium\?\.zones \?\? null,/);
  const soldOut = section(commit, 'if (outcome.status === "soldOut") {', "return;");
  assert.match(soldOut, /selection\.soldOut\.title/);
  assert.doesNotMatch(soldOut, /cart\.|router\.|requireCartReconciliation/);
});
