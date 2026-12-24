/**
 * find-stations.ts — a station from what a person calls it, in any of the four languages.
 *
 * An assistant passes on the name its user typed ("נתב״ג", "beer sheva", "Savidor"), so the
 * match ignores case, punctuation and accents, and takes the start of each word.
 */
import { stations, stationsObject } from "../data/stations"
import type { Station } from "../types/rail"

/** Lower case, no accents or niqqud, no quote marks ("Be'er" is "beer"), other punctuation as spaces. */
const normalize = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/['"`´‘’“”׳״]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase()

const index = stations.map((station) => ({
  station,
  names: [station.hebrew, station.english, station.russian, station.arabic, ...(station.alias ?? [])].map(normalize),
}))

/** 0 for the whole name, 1 for its start, 2 for the start of its words in any order; undefined for no match. */
const rank = (name: string, query: string): number | undefined => {
  if (name === query) return 0
  if (name.startsWith(`${query} `)) return 1
  const words = name.split(" ")
  return query.split(" ").every((part) => words.some((word) => word.startsWith(part))) ? 2 : undefined
}

/** The stations `text` may mean, best match first. An id matches its own station only. */
export const findStations = (text: string): Station[] => {
  const byId = stationsObject[text.trim()]
  if (byId) return [byId]
  const query = normalize(text)
  if (!query) return []
  return index
    .map(({ station, names }) => ({ station, rank: Math.min(...names.map((name) => rank(name, query) ?? Infinity)) }))
    .filter((match) => match.rank !== Infinity)
    .sort((a, b) => a.rank - b.rank)
    .map((match) => match.station)
}

/** The one station `text` means: its id, its whole name, or the only match. Otherwise the candidates. */
export const resolveStation = (text: string): { station: Station } | { candidates: Station[] } => {
  const matches = findStations(text)
  const query = normalize(text)
  const exact = index.find(({ station, names }) => station === matches[0] && names.includes(query))
  if (exact || matches.length === 1) return { station: matches[0] }
  return { candidates: matches }
}
