import { describe, expect, it } from "bun:test"

import { findStations, resolveStation } from "../../src/mcp/find-stations"
import { nearestTrips } from "../../src/mcp/plan-trip"
import type { RailApiRouteItem } from "../../src/types/rail-response"

const ids = (text: string) => findStations(text).map(({ id }) => id)

describe("findStations", () => {
  it("finds a station by its name in every language, its alias or its id", () => {
    for (const text of ["הרצליה", "Herzliya", "herzliya", "Герцлия", "هرتسليا", " 3500 "]) {
      expect(ids(text)[0]).toBe("3500")
    }
    expect(ids('נתב"ג')).toEqual(ids("נתבג"))
    expect(ids("נתב״ג")).toHaveLength(1)
  })

  it("ignores apostrophes and hyphens, and takes the words in any order", () => {
    expect(ids("bet yehoshua")).toEqual(["3400"])
    expect(ids("savidor tel aviv")).toEqual(["3700"])
    expect(ids("סבידור")).toEqual(["3700"])
  })

  it("finds nothing for an unknown name or punctuation alone", () => {
    expect(ids("Eilat")).toEqual([])
    expect(ids("--")).toEqual([])
  })
})

describe("resolveStation", () => {
  it("takes a whole name and a single match, and lists the candidates of an ambiguous one", () => {
    expect(resolveStation("Netanya")).toMatchObject({ station: { id: "3300" } })
    expect(resolveStation("savidor")).toMatchObject({ station: { id: "3700" } })
    const telAviv = resolveStation("תל אביב")
    expect("candidates" in telAviv && telAviv.candidates.length).toBeGreaterThan(1)
    expect(resolveStation("Eilat")).toEqual({ candidates: [] })
  })
})

describe("nearestTrips", () => {
  const trip = (departure: string, arrival: string, delay?: number) =>
    ({
      departureTime: `2026-12-24T${departure}:00`,
      arrivalTime: `2026-12-24T${arrival}:00`,
      trains: [{ trainPosition: delay === undefined ? null : { calcDiffMinutes: delay } }],
    }) as unknown as RailApiRouteItem
  const day = [trip("07:00", "07:30"), trip("08:00", "08:30", 12), trip("08:20", "08:50"), trip("09:00", "09:30")]
  const departures = (trips: RailApiRouteItem[]) => trips.map((t) => t.departureTime.slice(11, 16))

  it("lists the next departures, a late train that hasn't left included", () => {
    const asked = { date: "2026-12-24", time: "08:10", scheduleType: "ByDeparture" as const }
    expect(departures(nearestTrips(day, asked, 2))).toEqual(["08:00", "08:20"])
    expect(departures(nearestTrips(day, { ...asked, time: "08:13" }, 5))).toEqual(["08:20", "09:00"])
  })

  it("lists the last arrivals by the asked time", () => {
    const asked = { date: "2026-12-24", time: "08:50", scheduleType: "ByArrival" as const }
    expect(departures(nearestTrips(day, asked, 2))).toEqual(["08:00", "08:20"])
  })
})
