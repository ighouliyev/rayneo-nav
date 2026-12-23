// The phone's own copy of every camera, so warnings keep working without internet.
//
// Sources, newest wins: the server (refreshed at start and every half hour), the copy
// saved in storage from the last refresh, and the snapshot baked into the app at build
// time (res/data/cameras.json). Marks made while offline are kept in a queue and sent
// when the server answers again.

import {files, storage} from 'rapp'
import {api, type CameraKind, type CompactCamera} from './api'

export interface Cam {
  key: string
  lat: number
  lon: number
  maxspeed: number | null
  facing: number | null
  kind: CameraKind
  section: number      // average-speed sections: start and end share a number, 0 = none
  expires: number      // epoch seconds, 0 = never (police marks expire)
}

// A type alias, not an interface, so it counts as a StorageValue.
export type PendingMark = {
  lat: number
  lon: number
  heading: number | null
  maxspeed: number | null
  kind: CameraKind
}

const KINDS: Record<string, CameraKind> = {
  s: 'speed', r: 'redlight', b: 'bus', p: 'police', a: 'avg_start', e: 'avg_end',
}
const CELL = 0.01            // grid cell in degrees, about 1.1 km x 0.85 km in Baku
const STORE_KEY = 'cameras'
const PENDING_KEY = 'pendingMarks'
const REFRESH_MS = 30 * 60 * 1000

export class CameraDB {
  private all: Cam[] = []
  private grid = new Map<string, Cam[]>()
  private pending: PendingMark[] = []
  private refreshedAt = 0
  private refreshing = false
  private localSection = 1_000_000   // numbers for sections made offline, above the server's
  source = 'none'

  get size(): number {
    return this.all.length
  }

  get pendingCount(): number {
    return this.pending.length
  }

  async load(): Promise<void> {
    try {
      const saved = await storage.get<{time: number, cameras: CompactCamera[]}>(STORE_KEY)
      if (saved && Array.isArray(saved.cameras) && saved.cameras.length) {
        this.set(saved.cameras)
        this.source = 'saved'
      }
    } catch { /* fall through to the bundled copy */ }
    if (!this.all.length) {
      try {
        const text = await files.readResource('@data/cameras.json', 'utf8')
        this.set((JSON.parse(text) as {cameras: CompactCamera[]}).cameras)
        this.source = 'bundled'
      } catch { /* no bundled copy; the server refresh fills it */ }
    }
    try {
      const queued = await storage.get<PendingMark[]>(PENDING_KEY)
      if (Array.isArray(queued)) this.pending = queued
    } catch { /* nothing queued */ }
  }

  /** Fetch the server list if it is due (or forced); quietly keeps the old one offline. */
  async refresh(force = false): Promise<boolean> {
    if (this.refreshing || (!force && Date.now() - this.refreshedAt < REFRESH_MS)) return false
    this.refreshing = true
    try {
      await this.flushPending()
      const data = await api.cameras()
      this.set(data.cameras)
      this.source = 'server'
      this.refreshedAt = Date.now()
      try {
        await storage.set(STORE_KEY, {time: data.time, cameras: data.cameras})
      } catch { /* over the 128 KiB storage quota: keep it in memory only */ }
      return true
    } catch {
      this.refreshedAt = Date.now() - REFRESH_MS + 60_000   // offline: try again in a minute
      return false
    } finally {
      this.refreshing = false
    }
  }

  /** Add a mark right away for warnings, then send it (or queue it when offline). */
  async add(mark: PendingMark): Promise<boolean> {
    let section = 0
    if (mark.kind === 'avg_end') {
      // Pair with the nearest open start, as the server will.
      const start = [...this.all].reverse().find(c => c.kind === 'avg_start'
        && !this.all.some(o => o.kind === 'avg_end' && o.section !== 0 && o.section === c.section))
      if (start) {
        if (!start.section) start.section = ++this.localSection
        section = start.section
        if (mark.maxspeed === null) mark.maxspeed = start.maxspeed
      }
    }
    this.insert({
      key: `local-${Date.now()}`, lat: mark.lat, lon: mark.lon, maxspeed: mark.maxspeed,
      facing: mark.heading, kind: mark.kind, section,
      expires: mark.kind === 'police' ? Math.floor(Date.now() / 1000) + 2 * 3600 : 0,
    })
    try {
      await api.addCamera(mark)
      this.refreshedAt = 0   // pick up the server's pairing and ids on the next refresh
      return true
    } catch {
      this.pending.push(mark)
      await storage.set(PENDING_KEY, this.pending).catch(() => undefined)
      return false
    }
  }

  private async flushPending(): Promise<void> {
    while (this.pending.length) {
      await api.addCamera(this.pending[0])   // throws while offline; the rest wait
      this.pending.shift()
      await storage.set(PENDING_KEY, this.pending).catch(() => undefined)
    }
  }

  /** Cameras within roughly `radius` metres (whole grid cells; callers measure exactly). */
  near(lat: number, lon: number, radius: number): Cam[] {
    const now = Date.now() / 1000
    const span = Math.ceil(radius / 850)
    const ci = Math.floor(lat / CELL)
    const cj = Math.floor(lon / CELL)
    const out: Cam[] = []
    for (let i = ci - span; i <= ci + span; i++) {
      for (let j = cj - span; j <= cj + span; j++) {
        for (const c of this.grid.get(`${i}:${j}`) ?? []) {
          if (!c.expires || c.expires > now) out.push(c)
        }
      }
    }
    return out
  }

  /** The other end of an average-speed section. */
  sectionEnd(start: Cam): Cam | null {
    if (!start.section) return null
    return this.all.find(c => c.kind === 'avg_end' && c.section === start.section) ?? null
  }

  private set(rows: CompactCamera[]): void {
    this.all = []
    this.grid.clear()
    for (const r of rows) {
      if (!Array.isArray(r) || r.length < 5 || typeof r[0] !== 'number' || typeof r[1] !== 'number') continue
      this.insert({
        key: `${r[0]},${r[1]},${r[4]}`, lat: r[0], lon: r[1], maxspeed: r[2] || null,
        facing: r[3] >= 0 ? r[3] : null, kind: KINDS[r[4]] ?? 'speed', section: r[5] || 0, expires: r[6] || 0,
      })
    }
  }

  private insert(c: Cam): void {
    this.all.push(c)
    const k = `${Math.floor(c.lat / CELL)}:${Math.floor(c.lon / CELL)}`
    const cell = this.grid.get(k)
    if (cell) cell.push(c)
    else this.grid.set(k, [c])
  }
}
