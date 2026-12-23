// Client for the nav server (see server/app.py). Set NAV_HOST to your own host.

import {NAV_TOKEN} from './secret'

export const NAV_HOST = 'nav.example.com'  // also in manifest.json networkHosts
const BASE = `https://${NAV_HOST}`

export interface Step {
  type: string
  modifier: string | null
  exit: number | null
  lat: number
  lon: number
  name: string
  ref: string
  distance: number
  duration: number
}

/** What a camera mark is. avg_start/avg_end bound an average-speed section. */
export type CameraKind = 'speed' | 'redlight' | 'bus' | 'police' | 'avg_start' | 'avg_end'

export interface RouteCamera {
  id: string
  lat: number
  lon: number
  maxspeed: number | null
  at: number
  source: string
  kind: CameraKind
  section?: string
}

/** Turn lanes at one intersection: per lane, where it goes and whether it suits the route. */
export interface LanePoint {
  lat: number
  lon: number
  lanes: [string[], boolean][]
}

/** Camera list for offline warnings: [lat, lon, limit|0, facing|-1, kind code, section|0, expires|0] */
export type CompactCamera = [number, number, number, number, string, number, number]

export interface Route {
  distance: number
  duration: number
  line: [number, number][]
  steps: Step[]
  lanes?: LanePoint[]
  cameras: RouteCamera[]
}

export interface NearCamera {
  id: string
  lat: number
  lon: number
  maxspeed: number | null
  facing: number | null
  source: string
  dist: number
}

export interface Around {
  roads: {c: number, p: [number, number][]}[]
  road: {maxspeed: number | null, name: string | null, class: number, off: number, bus?: boolean} | null
  cameras: NearCamera[]
}

export interface Place {
  name: string
  lat: number
  lon: number
  address?: string
  dist?: number
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(BASE + path, {
    method,
    headers: {
      'Authorization': `Bearer ${NAV_TOKEN}`,
      ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    let detail = ''
    try {
      detail = (JSON.parse(await response.text()) as {error?: string}).error ?? ''
    } catch {
      // the body was not JSON; the status says enough
    }
    throw new Error(`server ${response.status}${detail ? ': ' + detail : ''}`)
  }
  return JSON.parse(await response.text()) as T
}

const ll = (lat: number, lon: number) => `${lat.toFixed(6)},${lon.toFixed(6)}`

export const api = {
  route(fromLat: number, fromLon: number, toLat: number, toLon: number, heading?: number | null) {
    let path = `/api/route?from=${ll(fromLat, fromLon)}&to=${ll(toLat, toLon)}`
    if (heading !== null && heading !== undefined) path += `&bearing=${Math.round(heading)}`
    return call<Route>('GET', path)
  },
  around(lat: number, lon: number, radius: number, heading: number | null) {
    let path = `/api/around?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}&r=${Math.round(radius)}`
    if (heading !== null) path += `&heading=${Math.round(heading)}`
    return call<Around>('GET', path)
  },
  search(query: string, lat?: number, lon?: number) {
    let path = `/api/search?q=${encodeURIComponent(query)}`
    if (lat !== undefined && lon !== undefined) path += `&near=${ll(lat, lon)}`
    return call<Place[]>('GET', path)
  },
  addCamera(mark: {lat: number, lon: number, heading: number | null, maxspeed: number | null, kind: CameraKind}) {
    return call<{id: string}>('POST', '/api/cameras', mark)
  },
  cameras() {
    return call<{time: number, cameras: CompactCamera[]}>('GET', '/api/cameras?compact=1')
  },
  places() {
    return call<Place[]>('GET', '/api/places')
  },
  savePlaces(places: Place[]) {
    return call<Place[]>('PUT', '/api/places', places.map(p => ({name: p.name, lat: p.lat, lon: p.lon})))
  },
}
