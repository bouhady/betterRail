/**
 * mcp.test.ts — the MCP endpoint on workerd: the real Worker entry (SELF), spoken to as an MCP client does.
 */
import { SELF, env } from "cloudflare:test"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { applySchema, invalidateActiveFeedCache } from "../../src/db"
import { FARES_KEY, invalidateFareCache } from "../../src/fares/store"
import { invalidateDeparturesCache } from "../../src/status/departures"
import { invalidateServiceStatusCache } from "../../src/status/service-status"
import { israelServiceClock, makeFeed, naiveIso, seedFeed } from "./helpers"

const post = (body: unknown) =>
  SELF.fetch("https://api.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  })

/** The JSON-RPC reply, whether it came as JSON or as one server-sent event. */
const rpc = async (method: string, params: unknown): Promise<any> => {
  const response = await post({ jsonrpc: "2.0", id: 1, method, params })
  expect(response.status).toBe(200)
  const text = await response.text()
  const data = text
    .split("\n")
    .find((line) => line.startsWith("data: {"))
    ?.slice(6)
  return JSON.parse(data ?? text)
}

const call = async (name: string, args: Record<string, unknown>) => {
  const { result } = await rpc("tools/call", { name, arguments: args })
  const [{ text }] = result.content
  return { isError: result.isError === true, text, data: result.isError ? undefined : JSON.parse(text) }
}

// The Worker runs in this isolate, so its per-isolate caches outlive a test's feed.
beforeEach(() => {
  invalidateActiveFeedCache()
  invalidateServiceStatusCache()
  invalidateDeparturesCache()
  invalidateFareCache()
})

describe("protocol", () => {
  it("answers initialize and lists only read-only tools", async () => {
    const { result } = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })
    expect(result.serverInfo.name).toBe("better-rail")

    const { tools } = (await rpc("tools/list", {})).result
    expect(tools.map((tool: any) => tool.name)).toEqual([
      "find_stations",
      "plan_trip",
      "get_station_departures",
      "get_service_status",
      "get_fare",
      "get_station_buses",
      "get_station_info",
    ])
    for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true)
  })

  it("keeps no session to GET, and refuses a body that is too large", async () => {
    expect((await SELF.fetch("https://api.test/mcp")).status).toBe(405)
    expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(70_000) } })).status).toBe(413)
  })
})

describe("tools", () => {
  const clock = israelServiceClock()

  // Train 100, from Savidor to Herzliya, leaves at 08:00.
  const seed = () => seedFeed(makeFeed({ departureOffsetSec: 8 * 3600, serviceDate: clock.serviceDate }))
  const trip = { from: "savidor", to: "הרצליה", date: clock.serviceDate }
  const expectTrain100 = (data: any) => {
    expect(data.trips).toHaveLength(1)
    expect(data.trips[0]).toMatchObject({
      departure: naiveIso(clock.serviceDate, 8 * 3600),
      durationMinutes: 20,
      changes: 0,
      trains: [{ trainNumber: 100, from: { id: "3700" }, to: { id: "3500", name: "Herzliya" }, departurePlatform: 3 }],
    })
  }

  it("plans a trip by station names, leaving after or arriving by a time", async () => {
    await seed()
    expectTrain100((await call("plan_trip", { ...trip, time: "07:00" })).data)
    expectTrain100((await call("plan_trip", { ...trip, time: "08:20", arriveBy: true })).data)
    expect((await call("plan_trip", { ...trip, time: "08:01" })).data).toMatchObject({ trips: [], note: expect.any(String) })
    expect((await call("plan_trip", { ...trip, time: "08:19", arriveBy: true })).data.trips).toEqual([])
  })

  it("explains an ambiguous, unknown or repeated station, and a bad time", async () => {
    const ambiguous = await call("plan_trip", { ...trip, from: "Tel Aviv" })
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.text).toContain("(3700)")
    expect((await call("plan_trip", { ...trip, to: "Eilat" })).text).toContain("No station matches")
    expect((await call("plan_trip", { ...trip, to: "3700" })).isError).toBe(true)
    expect((await call("plan_trip", { ...trip, via: "3500" })).isError).toBe(true)
    expect((await call("plan_trip", { ...trip, time: "25:00" })).isError).toBe(true)
  })

  describe("when rail.co.il refuses the request", () => {
    const vars = env as unknown as Record<string, unknown>
    const realFetch = globalThis.fetch
    let refused = 0

    beforeEach(() => {
      refused = 0
      Object.assign(vars, { RAIL_DATA_SOURCE: "rail", RAIL_URL: "https://rail.test", RAIL_API_KEY: "key" })
      globalThis.fetch = (async () => {
        refused++
        return new Response("<html>Forbidden</html>", { status: 403 })
      }) as unknown as typeof fetch
    })
    afterEach(() => {
      for (const name of ["RAIL_DATA_SOURCE", "RAIL_URL", "RAIL_API_KEY"]) delete vars[name]
      globalThis.fetch = realFetch
      vi.restoreAllMocks()
    })

    it("plans the trip on the GTFS timetable", async () => {
      await seed()
      expectTrain100((await call("plan_trip", { ...trip, time: "07:00" })).data)
      expect(refused).toBeGreaterThan(0)
    })

    it("says so, without the error's details, when there is no feed either", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {})
      await applySchema(env.DB)
      await env.DB.prepare("DELETE FROM feeds").run()
      const reply = await call("plan_trip", { ...trip, time: "07:00" })
      expect(reply.isError).toBe(true)
      expect(reply.text).toContain("unavailable right now")
      expect(reply.text).not.toContain("403")
    })
  })

  it("lists a station's next departures and a line's status", async () => {
    await seedFeed(makeFeed({ departureOffsetSec: clock.offsetSec + 10 * 60, serviceDate: clock.serviceDate }))
    const { data: board } = await call("get_station_departures", { station: "3700" })
    expect(board.lines[0].directions[0].trains[0]).toMatchObject({ trainNumber: 100, destination: "Herzliya", platform: 3 })

    const { data: status } = await call("get_service_status", { line: "1", locale: "he" })
    expect(status.liveDataAvailable).toBe(false)
    expect(status.lines).toHaveLength(1)
    expect(status.lines[0]).toMatchObject({ line: { id: "1", name: "נהריה – מודיעין" }, level: "unknown" })
  })

  it("prices a pair of stations", async () => {
    const prices = { single: 9, daily: 18, monthly: 255 }
    const snapshot = {
      pulledAt: "2026-12-01T00:00:00Z",
      railVersion: null,
      profiles: [],
      pairs: { "3700-3500": { distanceCode: 1, prices } },
    }
    await env.KV.put(FARES_KEY, JSON.stringify(snapshot))
    expect((await call("get_fare", { from: "3700", to: "3500" })).data).toMatchObject({ currency: "ILS", prices })
    expect((await call("get_fare", { from: "3700", to: "3300" })).isError).toBe(true)
  })

  it("reports the rail API's own pages as unavailable while it isn't configured", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect((await call("get_station_info", { station: "3700" })).isError).toBe(true)
    expect((await call("get_station_buses", { station: "3700" })).isError).toBe(true)
  })
})
