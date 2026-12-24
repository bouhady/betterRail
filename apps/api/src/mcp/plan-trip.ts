/**
 * plan-trip.ts — a timetable search for an assistant: a handful of trips around the asked time.
 *
 * The app gets a whole day with every stop of every train and picks what to show. A model
 * pays for each of those tokens, so this keeps the few trips that answer the question.
 */
import { config } from "../config"
import { getActiveFeed } from "../db"
import { logNames, logger } from "../logs"
import { type ScheduleType, searchTrain } from "../requests/gtfs-route-api"
import { INTERACTIVE_SEARCH_TIMING, type RailTimetableSearch, searchTimetableOnRailApi } from "../requests/rail-api"
import { shortcutChanges } from "../requests/rail-shortcuts"
import { searchViaOnRailApi } from "../requests/rail-via"
import type { RailApiRouteItem } from "../types/rail-response"

export type TripQuery = {
  from: number
  to: number
  via?: number
  /** Israel's date and clock: "YYYY-MM-DD", "HH:mm". */
  date: string
  time: string
  scheduleType: ScheduleType
}

const searchRailApi = async ({ from, to, via, date, time, scheduleType }: TripQuery): Promise<RailApiRouteItem[]> => {
  const search: RailTimetableSearch = {
    fromStation: from,
    toStation: to,
    date,
    hour: time,
    scheduleType,
    languageId: "Hebrew",
  }
  const options = { timing: INTERACTIVE_SEARCH_TIMING, cached: true }
  if (via) return (await searchViaOnRailApi(search, via, options)).result.travels

  const shortcuts = shortcutChanges(search, { cached: true })
  const result = await searchTimetableOnRailApi(search, options).catch((error) => {
    shortcuts.cancel()
    throw error
  })
  return (await shortcuts.addTo(result)).result.travels
}

const searchGtfs = async ({ from, to, via, date, time, scheduleType }: TripQuery): Promise<RailApiRouteItem[]> =>
  (await searchTrain(from, to, date, time, scheduleType, { viaStation: via })).result.travels

/**
 * The day's trips from the configured source. rail.co.il turns away requests from outside Israel (routes/proxy.ts),
 * and a Worker's fetch leaves from near its caller, which for a hosted assistant is usually abroad. So a rail API
 * search that fails is answered by the GTFS planner, when a feed is loaded.
 */
export const searchTrips = async (query: TripQuery): Promise<RailApiRouteItem[]> => {
  if (config.railDataSource === "gtfs") {
    if (!(await getActiveFeed())) throw new Error("No active GTFS feed")
    return searchGtfs(query)
  }
  try {
    return await searchRailApi(query)
  } catch (error) {
    if (!(await getActiveFeed())) throw error
    logger.warn(logNames.mcp.railSearchFailed, { error, query })
    return searchGtfs(query)
  }
}

const minutesLate = (travel: RailApiRouteItem): number => Number(travel.trains[0]?.trainPosition?.calcDiffMinutes) || 0

/** Naive wall-clock strings compared as if in UTC: only their order and distance matter. */
const wallClock = (naive: string) => Date.parse(`${naive}Z`)

/**
 * The `limit` trips nearest the asked time, in the order they run: leaving from it on, or arriving by it.
 * A late train that hasn't left yet still counts as leaving.
 */
export const nearestTrips = (
  travels: RailApiRouteItem[],
  { date, time, scheduleType }: Pick<TripQuery, "date" | "time" | "scheduleType">,
  limit: number,
): RailApiRouteItem[] => {
  const asked = wallClock(`${date}T${time}:00`)
  if (scheduleType === "ByArrival") return travels.filter((travel) => wallClock(travel.arrivalTime) <= asked).slice(-limit)
  return travels
    .filter((travel) => wallClock(travel.departureTime) + Math.max(minutesLate(travel), 0) * 60_000 >= asked)
    .slice(0, limit)
}
