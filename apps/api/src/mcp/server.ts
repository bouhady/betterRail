/**
 * server.ts — the MCP server: the API's read-only answers as tools for AI assistants.
 *
 * Every tool calls the same functions as the matching route and trims the answer to what a
 * model needs, with station names beside the ids. Nothing here writes, and nothing concerns
 * a device or a ride. A new server is built for each request, so there is no session to keep.
 */
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"

import { stationNameIn } from "../data/stations"
import { findFare, getFareSnapshot } from "../fares/store"
import { logNames, logger } from "../logs"
import { isRailApiConfigured } from "../requests/rail-api"
import { getStationBuses } from "../requests/station-buses"
import { getStationInfo } from "../routes/station-info"
import { getStationDepartures } from "../status/departures"
import { RAIL_LINES, type RailLineId, railLineById } from "../status/lines"
import { getServiceStatus } from "../status/service-status"
import type { Train } from "../types/rail-response"
import { type Disruption, isDisruptedLevel } from "../types/service-status"
import { israelDateAndHour, israelEpoch } from "../utils/israel-time"
import { findStations, resolveStation } from "./find-stations"
import { nearestTrips, searchTrips } from "./plan-trip"

const LOCALES = ["he", "en", "ru", "ar"] as const
type Locale = (typeof LOCALES)[number]

const MAX_STATIONS = 10
const MAX_BUSES = 30
const MAX_TRAINS_PER_DISRUPTION = 5

const INSTRUCTIONS = `Israel Railways timetable, live delays, service disruptions and fares, from Better Rail.
Stations can be given by name (Hebrew, English, Russian or Arabic) or by id. All times are Israel local time.
Delays are in minutes and are added to the scheduled time; 0 or null can also mean there is no live report.`

const station = (what: string) => z.string().min(1).max(100).describe(`${what}: a station name in any language, or its id`)
const locale = z.enum(LOCALES).default("en").describe("Language of the names and texts in the answer")
const readOnly = { readOnlyHint: true, openWorldHint: true }

/** What the assistant is told instead of an answer. Anything else thrown is logged and reported as a failure of ours. */
class ToolError extends Error {}

const answer = (payload: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(payload) }] })
const failure = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true })

const respond = async (tool: string, run: () => Promise<unknown>): Promise<CallToolResult> => {
  try {
    return answer(await run())
  } catch (error) {
    if (error instanceof ToolError) return failure(error.message)
    logger.error(logNames.mcp.toolFailed, { tool, error })
    return failure("This information is unavailable right now. Try again in a few minutes.")
  }
}

const requireStation = (text: string): string => {
  const found = resolveStation(text)
  if ("station" in found) return found.station.id
  if (found.candidates.length === 0) throw new ToolError(`No station matches "${text}". Use find_stations to look one up.`)
  const names = found.candidates.slice(0, MAX_STATIONS).map(({ id, english, hebrew }) => `${english} / ${hebrew} (${id})`)
  throw new ToolError(`"${text}" matches several stations. Pick one, or ask the user: ${names.join("; ")}`)
}

const named = (id: string | number, language: Locale) => ({ id: String(id), name: stationNameIn(String(id), language).trim() })

const trainOf = (train: Train, language: Locale) => ({
  trainNumber: train.trainNumber,
  from: named(train.orignStation, language),
  to: named(train.destinationStation, language),
  departure: train.departureTime,
  arrival: train.arrivalTime,
  departurePlatform: train.originPlatform || null,
  arrivalPlatform: train.destPlatform || null,
  delayMinutes: train.trainPosition?.calcDiffMinutes ?? null,
  ...(train.isCancelled ? { cancelled: true } : {}),
})

const disruptionOf = (disruption: Disruption, language: Locale) => ({
  kind: disruption.kind,
  level: disruption.level,
  source: disruption.source,
  reason: disruption.reason?.[language],
  stations: disruption.section?.stationIds.map((id) => named(id, language).name),
  validity: disruption.validity,
  alternatives: disruption.alternatives?.map(({ mode, free, description }) => ({
    mode,
    free,
    description: description[language],
  })),
  link: disruption.link,
  affectedTrainCount: disruption.trains.length,
  trains: disruption.trains.slice(0, MAX_TRAINS_PER_DISRUPTION).map((train) => ({
    trainNumber: train.trainNumber,
    status: train.status,
    from: named(train.originStationId, language).name,
    to: named(train.destinationStationId, language).name,
    departure: train.departureTime,
    delayMinutes: train.delayMinutes,
  })),
})

const lineName = (lineId: string, language: Locale) => {
  const line = railLineById.get(lineId as RailLineId)
  return line ? { id: line.id, badge: line.badge, name: language === "he" ? line.name.he : line.name.en } : { id: lineId }
}

export const createMcpServer = (): McpServer => {
  const server = new McpServer({ name: "better-rail", version: "1.0.0" }, { instructions: INSTRUCTIONS })

  server.registerTool(
    "find_stations",
    {
      title: "Find train stations",
      description: "Look up Israel Railways stations by name or part of one. The other tools also take a name directly.",
      inputSchema: z.object({ query: station("What to look for") }),
      annotations: readOnly,
    },
    ({ query }) =>
      respond("find_stations", async () => ({
        stations: findStations(query)
          .slice(0, MAX_STATIONS)
          .map(({ id, hebrew, english, russian, arabic }) => ({ id, hebrew, english, russian, arabic })),
      })),
  )

  server.registerTool(
    "plan_trip",
    {
      title: "Plan a train trip",
      description:
        "Trains between two stations, with changes, platforms and live delays: the next ones from now, or around a given date and time.",
      inputSchema: z.object({
        from: station("Origin"),
        to: station("Destination"),
        via: station("Change trains at this station").optional(),
        date: z.iso.date().optional().describe("YYYY-MM-DD in Israel; today when omitted"),
        time: z
          .string()
          .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
          .optional()
          .describe("HH:mm in Israel; the current time when omitted, so pass it for another day"),
        arriveBy: z.boolean().default(false).describe("Treat the time as the latest arrival instead of the earliest departure"),
        limit: z.number().int().min(1).max(10).default(5).describe("How many trips to list"),
        locale,
      }),
      annotations: readOnly,
    },
    ({ from, to, via, date, time, arriveBy, limit, locale: language }) =>
      respond("plan_trip", async () => {
        const fromId = requireStation(from)
        const toId = requireStation(to)
        const viaId = via === undefined ? undefined : requireStation(via)
        if (new Set([fromId, toId, viaId]).size < 3) {
          throw new ToolError("The origin, the destination and the change station must be different stations.")
        }

        const now = israelDateAndHour(new Date().toISOString())
        const asked = {
          date: date ?? now.date,
          time: time ?? now.hour,
          scheduleType: arriveBy ? ("ByArrival" as const) : ("ByDeparture" as const),
        }
        const travels = await searchTrips({
          from: Number(fromId),
          to: Number(toId),
          via: viaId ? Number(viaId) : undefined,
          ...asked,
        })
        const trips = nearestTrips(travels, asked, limit)
        return {
          from: named(fromId, language),
          to: named(toId, language),
          date: asked.date,
          [arriveBy ? "arriveBy" : "departAfter"]: asked.time,
          trips: trips.map((trip) => ({
            departure: trip.departureTime,
            arrival: trip.arrivalTime,
            durationMinutes: Math.round((israelEpoch(trip.arrivalTime) - israelEpoch(trip.departureTime)) / 60_000),
            changes: trip.trains.length - 1,
            trains: trip.trains.map((train) => trainOf(train, language)),
          })),
          ...(trips.length === 0 ? { note: "No trains found around this time. Try another time or date." } : {}),
        }
      }),
  )

  server.registerTool(
    "get_station_departures",
    {
      title: "Station departures",
      description:
        "The next trains leaving a station in the coming three hours, by line and direction, with live delays and platforms.",
      inputSchema: z.object({ station: station("The station"), locale }),
      annotations: readOnly,
    },
    ({ station: asked, locale: language }) =>
      respond("get_station_departures", async () => {
        const id = requireStation(asked)
        const board = await getStationDepartures(id)
        if (!board) throw new ToolError("Departures are unavailable right now.")
        return {
          station: named(id, language),
          liveDataAvailable: board.realtime.available,
          lines: board.lines.map(({ lineId, directions }) => ({
            line: lineName(lineId, language),
            directions: directions.map(({ towardsStationId, trains }) => ({
              towards: named(towardsStationId, language).name,
              trains: trains.map(({ trainNumber, time, delayMinutes, platform, destinationStationId, cancelled }) => ({
                trainNumber,
                time,
                delayMinutes,
                platform: platform || null,
                destination: named(destinationStationId, language).name,
                cancelled,
              })),
            })),
          })),
        }
      }),
  )

  server.registerTool(
    "get_service_status",
    {
      title: "Service status",
      description:
        "Delays, cancellations, closures and announced works on the rail network now. Lists the disrupted lines, or one line when asked for.",
      inputSchema: z.object({
        line: z
          .enum(RAIL_LINES.map(({ id }) => id))
          .optional()
          .describe(`Only this line. Ids: ${RAIL_LINES.map(({ id, name }) => `${id} = ${name.en}`).join("; ")}`),
        locale,
      }),
      annotations: readOnly,
    },
    ({ line: asked, locale: language }) =>
      respond("get_service_status", async () => {
        const status = await getServiceStatus()
        if (!status) throw new ToolError("The service status is unavailable right now.")
        const lines = status.lines.filter((line) =>
          asked ? line.lineId === asked : isDisruptedLevel(line.level) || line.disruptions.length > 0,
        )
        return {
          generatedAt: status.generatedAt,
          liveDataAvailable: status.realtime.available,
          network: status.network,
          lines: lines.map((line) => ({
            line: lineName(line.lineId, language),
            level: line.level,
            trains: line.trains,
            disruptions: line.disruptions.map((disruption) => disruptionOf(disruption, language)),
          })),
        }
      }),
  )

  server.registerTool(
    "get_fare",
    {
      title: "Train fare",
      description:
        "The full-price single, daily and monthly fares between two stations, in shekels, before any discount profile.",
      inputSchema: z.object({ from: station("Origin"), to: station("Destination"), locale }),
      annotations: readOnly,
    },
    ({ from, to, locale: language }) =>
      respond("get_fare", async () => {
        const fromId = requireStation(from)
        const toId = requireStation(to)
        const snapshot = await getFareSnapshot()
        if (!snapshot) throw new ToolError("Fares are unavailable right now.")
        const fare = findFare(snapshot, Number(fromId), Number(toId))
        if (!fare) throw new ToolError("There is no fare for this pair of stations.")
        return {
          from: named(fromId, language),
          to: named(toId, language),
          currency: "ILS",
          prices: fare.prices,
          updatedAt: snapshot.pulledAt,
        }
      }),
  )

  server.registerTool(
    "get_station_buses",
    {
      title: "Buses from a station",
      description: "Buses leaving the stops around a train station in the hour from a given time, at most a day ahead.",
      inputSchema: z.object({
        station: station("The station"),
        time: z.iso
          .datetime({ local: true, offset: true })
          .optional()
          .describe("From when, like 2026-12-24T18:30:00 in Israel local time; now when omitted"),
        locale,
      }),
      annotations: readOnly,
    },
    ({ station: asked, time, locale: language }) =>
      respond("get_station_buses", async () => {
        const id = requireStation(asked)
        const buses = await getStationBuses(Number(id), time === undefined ? undefined : israelEpoch(time), language)
        const stopNames = new Map(buses.stops.map(({ code, name, distance }) => [code, { name, distanceMeters: distance }]))
        const local = (ms: number) => {
          const { date, hour } = israelDateAndHour(new Date(ms).toISOString())
          return `${date}T${hour}`
        }
        return {
          station: named(id, language),
          departureCount: buses.departures.length,
          departures: buses.departures.slice(0, MAX_BUSES).map((bus) => ({
            line: bus.line,
            operator: bus.operator,
            destination: bus.destination,
            departure: local(bus.time),
            live: bus.live,
            stop: { code: bus.stopCode, ...stopNames.get(bus.stopCode) },
          })),
        }
      }),
  )

  server.registerTool(
    "get_station_info",
    {
      title: "Station information",
      description: "A station's entrances and opening hours, facilities, parking, elevators out of service and notices.",
      inputSchema: z.object({ station: station("The station"), locale }),
      annotations: readOnly,
    },
    ({ station: asked, locale: language }) =>
      respond("get_station_info", async () => {
        const id = requireStation(asked)
        const info = isRailApiConfigured() ? await getStationInfo(id, language) : null
        if (!info) throw new ToolError("Station information is unavailable right now.")
        const { schemaVersion: _, ...page } = info
        // The page numbers the days, which a model can't tell from Monday-first numbering
        const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
        return {
          ...page,
          entrances: page.entrances.map((entrance) => ({
            ...entrance,
            hours: entrance.hours.map((hours) => ({ ...hours, days: hours.days.map((day) => days[day - 1]) })),
          })),
        }
      }),
  )

  return server
}
