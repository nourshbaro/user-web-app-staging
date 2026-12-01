/**
 * GET /matches/{match}/zones/{zone}/seats (docs/API_CONTRACT_MIGRATION.md).
 * Pure module.
 *
 * Accepted:
 * - legacy `{ zone, seats }` (docs/API_INTEGRATION.md) or `{ data: { zone, seats } }`;
 * - the same object in the envelope `{ success: true, data: { zone, seats } }`;
 * - the documented collection `{ success: true, data: Seat[] }`
 *   (API-BREAKING-CHANGES Pattern 2; the zone then comes from the request).
 * The document calls the legacy body a bare array, which is not what this app
 * reads, so both wrapped forms are accepted until the real body is observed.
 *
 * An explicit `success: false`, a non-array seat list or a seat without an id
 * throws: the seat map shows its error/retry state, never an empty zone. An
 * empty list is valid.
 */
type Body = Record<string, unknown>;

const isRecord = (value: unknown): value is Body =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type ZoneSeatsResult<Seat> = { zone: { id: number; name: string } | undefined; seats: Seat[] };

function seatList<Seat>(value: unknown): Seat[] {
  if (
    !Array.isArray(value) ||
    !value.every((seat) => isRecord(seat) && (typeof seat.id === "number" || typeof seat.id === "string"))
  ) {
    throw new Error("Invalid zone seats response");
  }
  return value as Seat[];
}

function zoneOf(value: unknown): { id: number; name: string } | undefined {
  return isRecord(value) && typeof value.id === "number" && typeof value.name === "string"
    ? { id: value.id, name: value.name }
    : undefined;
}

export function readZoneSeatsResponse<Seat>(payload: unknown): ZoneSeatsResult<Seat> {
  if (!isRecord(payload) || payload.success === false) throw new Error("Invalid zone seats response");
  let level: Body = payload;
  if ("data" in payload) {
    if ("success" in payload && payload.success !== true) throw new Error("Invalid zone seats response");
    if (Array.isArray(payload.data)) return { zone: undefined, seats: seatList<Seat>(payload.data) };
    if (!isRecord(payload.data)) throw new Error("Invalid zone seats response");
    level = payload.data;
  }
  return { zone: zoneOf(level.zone), seats: seatList<Seat>(level.seats) };
}
