// Navigation engine: position in, everything the two screens show out.
//
// Runs on the phone (the app's leader). Fixes come from the phone GPS, or from the
// demo driver that rolls along the current route, so the whole app can be tried at a
// desk. The engine owns the route, the speed-camera warnings and the mini-map data;
// the scenes only read the states below.
//
// Camera warnings come from the phone's own camera list (cameras.ts), so they work
// without internet; with a route, the server's list of cameras on the route is used
// as well, because it knows which carriageway each camera watches.

import {location, state, State, storage, Toast, type PositionWatcher} from 'rapp'
import {api, type Around, type CameraKind, type Place, type Route, type Step} from './api'
import {CameraDB} from './cameras'
import {angleDiff, bearing, distance, formatDistance, latinize, Polyline, toXY, type LatLon} from './geo'
import {play} from './sound'
import {listen, parseVoice} from './voice'

// ---------------------------------------------------------------- tuning

const OFF_ROUTE_M = 45          // further than this from the line counts as off route...
const OFF_ROUTE_FIXES = 3       // ...for this many fixes in a row
const REROUTE_EVERY_MS = 8000
const ARRIVED_M = 30
const CAMERA_WARN_M = 700       // first warning
const CAMERA_FREE_CONE = 35     // without a route: camera must lie this close to straight ahead
const AROUND_RADIUS = 450
const AROUND_REFRESH_M = 200    // fetch new mini-map roads after moving this far...
const AROUND_REFRESH_MS = 20000 // ...or after this long
const DEMO_KMH = 60
const CAMERA_NEAR_M = 250       // second, more urgent sound
const OVER_SOUND_MS = 3000      // repeat the over-limit sound this often
const SECTION_HIT_M = 40        // passing this close to a section start/end counts
const LANES_AHEAD_M = 350       // show turn lanes this far before the intersection

// Short glasses labels per kind of camera.
const LABEL: Record<CameraKind, string> = {
  speed: 'CAM', redlight: 'RED CAM', bus: 'BUS CAM', police: 'POLICE', avg_start: 'AVG', avg_end: 'AVG END',
}
// Mini-map marker shapes (see GlassesScene.drawMap).
const MARKER: Record<CameraKind, number> = {speed: 0, redlight: 1, bus: 2, police: 3, avg_start: 4, avg_end: 4}
const RU: Record<CameraKind, string> = {
  speed: 'камера', redlight: 'камера на красный', bus: 'камера на автобусную полосу', police: 'полиция',
  avg_start: 'начало участка', avg_end: 'конец участка',
}

// ---------------------------------------------------------------- glasses mini map

export interface MapLine {
  c: number            // road class, 1 = motorway ... 6 = service
  p: [number, number][] // metres relative to the car, +y = straight ahead
}

/** Everything the glasses Custom views draw, published as one immutable snapshot. */
/** One lane: where it goes ('left', 'straight', ...) and whether it suits the route. */
export interface Lane {
  ways: string[]
  ok: boolean
}

@State
export class GlassesView {
  constructor(
    public maneuver: string = 'none',     // 'left', 'slight right', 'uturn', 'roundabout', 'arrive', ...
    public exit: number = 0,
    public roads: MapLine[] = [],
    public route: [number, number][] = [],
    public cameras: [number, number, number][] = [],   // x, y, marker shape
    public lanes: Lane[] = [],                          // next intersection's lanes, left to right
    public metresPerPixel: number = 3,
    public revision: number = 0,
  ) {}
}

// ---------------------------------------------------------------- engine

interface Fix {
  lat: number
  lon: number
  speedKmh: number
  heading: number | null
  accuracy: number | null
  at: number
}

interface ActiveRoute {
  dest: Place
  route: Route
  line: Polyline
  stepAt: number[]       // distance along the line of each step's maneuver
  laneAt: number[]       // same for route.lanes
  hint: number
  offCount: number
}

interface Alert {
  key: string
  kind: CameraKind
  dist: number
  maxspeed: number | null
}

/** An average-speed section being driven. */
interface Section {
  key: string
  limit: number | null
  end: LatLon
  startedAt: number
  travelled: number
  closest: number
}

const ZOOMS = [1.5, 3, 5]  // metres per pixel on the mini map

export class Engine {
  // glasses texts (ASCII only: the glasses font is unknown)
  readonly distText = state('')
  readonly streetText = state('')
  readonly alertText = state('')
  readonly speedText = state('--')
  readonly infoText = state('')
  readonly view = state(new GlassesView())

  // phone texts
  readonly status = state('Жду GPS…')
  readonly routeSummary = state('Маршрута нет')
  readonly places = state<Place>([])
  readonly results = state<Place>([])
  readonly demo = state(false)
  readonly camerasInfo = state('')

  readonly cams = new CameraDB()

  private fix: Fix | null = null
  private prev: Fix | null = null
  private active: ActiveRoute | null = null
  private around: Around | null = null
  private aroundAt: {lat: number, lon: number, time: number} | null = null
  private aroundBusy = false
  private rerouteAt = 0
  private rerouting = false
  private watcher: PositionWatcher | null = null
  private demoTimer: ReturnType<typeof setInterval> | null = null
  private demoAlong = 0
  private zoom = 1
  private blink = false
  private revision = 0
  private warned = new Map<string, number>()   // alert key -> 1 first sound done, 2 near sound done
  private overSoundAt = 0
  private section: Section | null = null
  private lastSection = {key: '', at: 0}
  private flash: {text: string, until: number} | null = null
  private listening = false

  async start(): Promise<void> {
    void this.loadPlaces()
    await this.cams.load()
    this.updateCamerasInfo()
    void this.cams.refresh(true).then(() => this.updateCamerasInfo())
    try {
      this.watcher = await location.phone.watchPosition({accuracy: 'precise', intervalMs: 1000})
      this.watcher.onUpdate(p => {
        if (this.demo.get()) return
        this.onFix({
          lat: p.latitude, lon: p.longitude,
          speedKmh: p.speedMetersPerSecond !== null && p.speedMetersPerSecond >= 0 ? p.speedMetersPerSecond * 3.6 : -1,
          heading: p.headingDegrees, accuracy: p.accuracyMeters, at: p.timestampMs || Date.now(),
        })
      })
      this.watcher.onError(e => this.status.set(`GPS: ${e.code}`))
    } catch (e) {
      this.status.set(`GPS недоступен: ${describe(e)}`)
    }
  }

  async stop(): Promise<void> {
    this.stopDemo()
    await this.watcher?.stop()
    this.watcher = null
  }

  // ------------------------------------------------------------ position

  private onFix(raw: Fix): void {
    const prev = this.fix
    let heading = raw.heading
    let speed = raw.speedKmh
    if (prev) {
      const moved = distance([prev.lat, prev.lon], [raw.lat, raw.lon])
      const dt = (raw.at - prev.at) / 1000
      if ((heading === null || heading < 0) && moved > 4) heading = bearing([prev.lat, prev.lon], [raw.lat, raw.lon])
      if (speed < 0 && dt > 0) speed = (moved / dt) * 3.6
      if ((heading === null || heading < 0) && moved <= 4) heading = prev.heading
    }
    this.prev = prev
    this.fix = {...raw, heading: heading !== null && heading >= 0 ? heading : null, speedKmh: Math.max(0, speed)}
    if (this.section && prev) this.section.travelled += distance([prev.lat, prev.lon], [raw.lat, raw.lon])
    this.status.set(`GPS ±${raw.accuracy !== null ? Math.round(raw.accuracy) : '?'} м · ${Math.round(this.fix.speedKmh)} км/ч`)
    this.maybeRefreshAround()
    void this.cams.refresh().then(done => { if (done) this.updateCamerasInfo() })
    this.update()
  }

  private updateCamerasInfo(): void {
    const queued = this.cams.pendingCount
    this.camerasInfo.set(`Камер в памяти телефона: ${this.cams.size}` +
      (queued ? ` · не отправлено отметок: ${queued} (уйдут, когда будет интернет)` : ''))
  }

  private update(): void {
    const fix = this.fix
    if (!fix) return
    const here: LatLon = [fix.lat, fix.lon]
    let heading = fix.heading ?? 0
    let maneuver = 'none'
    let exit = 0
    let lanes: Lane[] = []

    // route progress
    let along = 0
    const a = this.active
    if (a) {
      const s = a.line.snap(here, a.hint)
      a.hint = s.index
      along = s.along
      // On the line the route's own direction is steadier than the GPS heading.
      if (s.off < 25) heading = a.line.bearingAt(along + 5)
      if (s.off > OFF_ROUTE_M && (fix.accuracy ?? 0) < OFF_ROUTE_M) a.offCount++
      else a.offCount = 0
      if (a.offCount >= OFF_ROUTE_FIXES) void this.reroute()

      const remaining = a.line.length - along
      if (remaining < ARRIVED_M) {
        this.finishRoute(true)
        return
      }
      let next = a.stepAt.findIndex((at, i) => i > 0 && at > along + 3)
      if (next < 0) next = a.route.steps.length - 1
      const step = a.route.steps[next]
      maneuver = maneuverName(step)
      exit = step.exit ?? 0
      this.distText.set(formatDistance(a.stepAt[next] - along))
      // Lanes of the next mapped intersection, like Waze: at the maneuver itself, or
      // on the way where some lane leads off the route (a right-turn-only lane).
      const lanePoint = a.laneAt.findIndex(at => at > along + 5)
      if (lanePoint >= 0 && a.laneAt[lanePoint] - along <= LANES_AHEAD_M && a.laneAt[lanePoint] <= a.stepAt[next] + 30) {
        const point = a.route.lanes![lanePoint]
        if (a.stepAt[next] - a.laneAt[lanePoint] <= 30 || point.lanes.some(([, ok]) => !ok)) {
          lanes = point.lanes.map(([ways, ok]) => ({ways, ok}))
        }
      }
      const name = step.name || step.ref || (step.type === 'arrive' ? a.dest.name : '')
      this.streetText.set(latinize(name).slice(0, 40))
      const left = a.route.duration * (remaining / Math.max(1, a.line.length))
      const eta = new Date(Date.now() + left * 1000)
      this.infoText.set(`${pad(eta.getHours())}:${pad(eta.getMinutes())}  ${formatDistance(remaining)}`)
      this.routeSummary.set(`→ ${a.dest.name}: ${formatDistance(remaining)}, прибытие ${pad(eta.getHours())}:${pad(eta.getMinutes())}`)
    } else {
      this.distText.set('')
      const road = this.around?.road
      this.streetText.set(road?.name ? latinize(road.name).slice(0, 40) : '')
      this.infoText.set('')
    }

    // speed and limit, camera warnings
    const cam = this.nextCamera(here, heading, along)
    const section = this.trackSection(here, heading)
    const roadLimit = this.around?.road?.maxspeed ?? null
    const camLimit = cam && cam.dist < 350 && cam.maxspeed && cam.kind !== 'police' ? cam.maxspeed : null
    const limit = camLimit ?? roadLimit ?? section?.limit ?? null
    const speed = Math.round(fix.speedKmh)
    const over = limit !== null && speed > limit + 3
    const sectionOver = section !== null && section.limit !== null && section.avg !== null && section.avg > section.limit
    this.blink = !this.blink
    this.speedText.set(`${over && this.blink ? '!' : ''}${speed}${limit ? ' / ' + limit : ''}`)

    let alert = ''
    if (cam && (!section || cam.dist < 300)) {
      alert = `${LABEL[cam.kind]} ${cam.maxspeed ?? ''} ${formatDistance(cam.dist)}`.replace(/\s+/g, ' ')
    } else if (section) {
      const avg = section.avg === null ? '--' : String(section.avg)
      alert = `${sectionOver && this.blink ? '!' : ''}AVG ${avg}/${section.limit ?? '?'} ${formatDistance(section.left)}`
    } else if (this.around?.road?.bus) {
      alert = 'BUS LANE'   // the street has a camera-watched bus lane in our direction
    }
    if (this.flash && this.flash.until > Date.now()) alert = this.flash.text
    else this.flash = null
    this.alertText.set(alert)
    this.sounds(cam, (over && (cam !== null && cam.dist <= 300)) || sectionOver)

    this.publishView(here, heading, maneuver, exit, lanes)
  }

  private sounds(cam: Alert | null, overNearCamera: boolean): void {
    if (cam) {
      const stage = this.warned.get(cam.key) ?? 0
      if (stage === 0) {
        this.warned.set(cam.key, 1)
        void play(cam.kind === 'police' ? 'police' : 'camera')
      } else if (stage === 1 && cam.dist <= CAMERA_NEAR_M) {
        this.warned.set(cam.key, 2)
        void play('near')
      }
      if (this.warned.size > 200) this.warned.clear()
    }
    if (overNearCamera && Date.now() - this.overSoundAt > OVER_SOUND_MS) {
      this.overSoundAt = Date.now()
      void play('over')
    }
  }

  // ------------------------------------------------------------ average-speed sections

  private trackSection(here: LatLon, heading: number): {limit: number | null, avg: number | null, left: number} | null {
    const now = Date.now()
    let s = this.section
    if (!s && this.fix && this.fix.speedKmh > 10) {
      for (const c of this.cams.near(here[0], here[1], 200)) {
        if (c.kind !== 'avg_start' || distance(here, [c.lat, c.lon]) > SECTION_HIT_M) continue
        const end = this.cams.sectionEnd(c)
        if (!end) continue
        if (this.lastSection.key === c.key && now - this.lastSection.at < 120_000) continue
        if (Math.abs(angleDiff(heading, bearing(here, [end.lat, end.lon]))) > 100) continue   // driving away from it
        s = this.section = {key: c.key, limit: c.maxspeed ?? end.maxspeed, end: [end.lat, end.lon],
          startedAt: now, travelled: 0, closest: Infinity}
        this.lastSection = {key: c.key, at: now}
        this.flash = {text: `AVG ${s.limit ?? ''} START`, until: now + 3000}
        void play('camera')
        break
      }
    }
    if (!s) return null
    const left = distance(here, s.end)
    s.closest = Math.min(s.closest, left)
    const elapsed = (now - s.startedAt) / 1000
    const avg = elapsed > 5 ? Math.round(s.travelled / elapsed * 3.6) : null
    if (left < SECTION_HIT_M || left > s.closest + 1000 || elapsed > 3600) {
      // passed the end, or left the section for another road
      this.section = null
      if (left < SECTION_HIT_M) this.flash = {text: `AVG END ${avg ?? ''}`, until: now + 4000}
      return null
    }
    return {limit: s.limit, avg, left}
  }

  // ------------------------------------------------------------ cameras

  private nextCamera(here: LatLon, heading: number, along: number): Alert | null {
    let best: Alert | null = null
    const a = this.active
    if (a) {
      const cam = a.route.cameras.find(c => c.at > along - 15)
      if (cam && cam.at - along <= CAMERA_WARN_M) {
        best = {key: cam.id, kind: cam.kind ?? 'speed', dist: Math.max(0, cam.at - along), maxspeed: cam.maxspeed}
      }
    }
    // Ahead in the direction of travel and, when its facing is known, watching our
    // direction. With a route only police (fresh marks the route does not know) count.
    if (!this.fix || this.fix.speedKmh < 8 || this.fix.heading === null) return best
    for (const c of this.cams.near(here[0], here[1], CAMERA_WARN_M)) {
      if (a && c.kind !== 'police') continue
      if (c.kind === 'avg_end') continue
      const d = distance(here, [c.lat, c.lon])
      if (d > CAMERA_WARN_M) continue
      if (Math.abs(angleDiff(heading, bearing(here, [c.lat, c.lon]))) > CAMERA_FREE_CONE && d > 25) continue
      if (c.facing !== null && Math.abs(angleDiff(heading, c.facing)) > 60) continue
      if (!best || d < best.dist) best = {key: c.key, kind: c.kind, dist: d, maxspeed: c.maxspeed}
    }
    return best
  }

  /** Mark something at the current spot; the limit defaults to the road's. */
  async mark(kind: CameraKind, maxspeed: number | null = null): Promise<string> {
    const fix = this.fix
    if (!fix) throw new Error('нет GPS')
    const limit = kind === 'police' ? null : maxspeed ?? this.around?.road?.maxspeed ?? null
    const sent = await this.cams.add({lat: fix.lat, lon: fix.lon, heading: fix.heading, maxspeed: limit, kind})
    this.updateCamerasInfo()
    this.flash = {text: `SAVED ${LABEL[kind]} ${limit ?? ''}`.trim(), until: Date.now() + 3000}
    void play('ok')
    this.update()
    return `${RU[kind]} отмечена${limit ? ', лимит ' + limit : ''}${sent ? '' : ' (отправится, когда будет интернет)'}`
  }

  /** OK on the glasses: listen for what to mark. Without speech recognition, a speed camera. */
  async voiceMark(): Promise<string> {
    if (this.listening) return ''
    this.listening = true
    this.flash = {text: 'SAY: CAM / POLICE...', until: Date.now() + 6000}
    this.update()
    void play('listen')
    try {
      const heard = await listen()
      if (heard === null) return await this.mark('speed')
      const parsed = parseVoice(heard)
      if (!parsed) {
        this.flash = {text: heard ? 'NOT UNDERSTOOD' : 'HEARD NOTHING', until: Date.now() + 3000}
        void play('error')
        this.update()
        return heard ? `не понял: «${heard}»` : 'ничего не услышал'
      }
      return await this.mark(parsed.kind, parsed.maxspeed)
    } catch (e) {
      this.flash = {text: 'VOICE ERROR', until: Date.now() + 3000}
      void play('error')
      this.update()
      throw e
    } finally {
      this.listening = false
    }
  }

  // ------------------------------------------------------------ mini map

  private maybeRefreshAround(): void {
    const fix = this.fix
    if (!fix || this.aroundBusy) return
    const last = this.aroundAt
    if (last && distance([last.lat, last.lon], [fix.lat, fix.lon]) < AROUND_REFRESH_M && Date.now() - last.time < AROUND_REFRESH_MS) return
    this.aroundBusy = true
    api.around(fix.lat, fix.lon, AROUND_RADIUS, fix.heading)
      .then(around => {
        this.around = around
        this.aroundAt = {lat: fix.lat, lon: fix.lon, time: Date.now()}
      })
      .catch(e => this.status.set(`сервер: ${describe(e)}`))
      .finally(() => { this.aroundBusy = false })
  }

  zoomStep(delta: number): void {
    this.zoom = Math.max(0, Math.min(ZOOMS.length - 1, this.zoom + delta))
    this.update()
  }

  private publishView(here: LatLon, heading: number, maneuver: string, exit: number, lanes: Lane[]): void {
    const rot = -heading * Math.PI / 180
    const cos = Math.cos(rot)
    const sin = Math.sin(rot)
    const mpp = ZOOMS[this.zoom]
    const reach = mpp * 160
    // Rotate a point given in metres east/north of the car so the travel direction is up.
    const turn = (x: number, y: number): [number, number] => [
      Math.round(x * cos - y * sin), Math.round(x * sin + y * cos),
    ]
    const roads: MapLine[] = []
    const around = this.around
    const origin = this.aroundAt
    if (around && origin) {
      const [ox, oy] = toXY(origin.lat, origin.lon, here[0], here[1])
      for (const r of around.roads) {
        if (r.c > 5 && mpp > 2) continue
        const pts: [number, number][] = []
        let near = false
        for (const [x, y] of r.p) {
          const px = x + ox
          const py = y + oy
          if (Math.abs(px) < reach && Math.abs(py) < reach) near = true
          pts.push(turn(px, py))
        }
        if (near) roads.push({c: r.c, p: pts})
      }
    }
    const route: [number, number][] = []
    if (this.active) {
      for (const [lat, lon] of this.active.line.pts) {
        const [x, y] = toXY(lat, lon, here[0], here[1])
        if (Math.abs(x) < reach * 1.5 && Math.abs(y) < reach * 1.5) route.push(turn(x, y))
        else if (route.length) route.push(turn(x, y))  // keep the line continuous past the edge once started
        if (route.length > 400) break
      }
    }
    const cameras: [number, number, number][] = []
    for (const c of this.cams.near(here[0], here[1], reach * 1.5)) {
      const [x, y] = toXY(c.lat, c.lon, here[0], here[1])
      if (Math.abs(x) < reach && Math.abs(y) < reach) cameras.push([...turn(x, y), MARKER[c.kind]])
    }
    this.view.set(new GlassesView(maneuver, exit, roads, route, cameras, lanes, mpp, ++this.revision))
  }

  // ------------------------------------------------------------ routes

  async navigateTo(dest: Place): Promise<void> {
    const fix = this.fix
    if (!fix) throw new Error('нет GPS, маршрут не от чего строить')
    this.routeSummary.set(`Строю маршрут: ${dest.name}…`)
    const route = await api.route(fix.lat, fix.lon, dest.lat, dest.lon, fix.speedKmh > 10 ? fix.heading : null)
    this.setRoute(dest, route)
    void storage.set('lastDest', {name: dest.name, lat: dest.lat, lon: dest.lon})
  }

  private setRoute(dest: Place, route: Route): void {
    const line = new Polyline(route.line)
    const stepAt: number[] = []
    let hint = 0
    for (const s of route.steps) {
      const snap = line.snap([s.lat, s.lon], hint)
      hint = snap.index
      stepAt.push(snap.along)
    }
    const laneAt: number[] = []
    hint = 0
    for (const l of route.lanes ?? []) {
      const snap = line.snap([l.lat, l.lon], hint)
      hint = snap.index
      laneAt.push(snap.along)
    }
    this.active = {dest, route, line, stepAt, laneAt, hint: 0, offCount: 0}
    this.demoAlong = 0
    this.routeSummary.set(`→ ${dest.name}: ${formatDistance(route.distance)}, ${Math.round(route.duration / 60)} мин, камер по пути: ${route.cameras.length}`)
    this.update()
  }

  private async reroute(): Promise<void> {
    const a = this.active
    const fix = this.fix
    if (!a || !fix || this.rerouting || Date.now() - this.rerouteAt < REROUTE_EVERY_MS) return
    this.rerouting = true
    this.rerouteAt = Date.now()
    this.streetText.set('REROUTE...')
    try {
      const route = await api.route(fix.lat, fix.lon, a.dest.lat, a.dest.lon, fix.heading)
      if (this.active === a) this.setRoute(a.dest, route)
    } catch (e) {
      this.status.set(`перестроение: ${describe(e)}`)
    } finally {
      this.rerouting = false
    }
  }

  finishRoute(arrived = false): void {
    this.active = null
    this.stopDemo()
    this.routeSummary.set(arrived ? 'Приехали' : 'Маршрута нет')
    if (arrived) {
      this.alertText.set('')
      this.distText.set('')
      this.streetText.set('ARRIVED')
      try { Toast.show('Приехали') } catch { /* no phone scene */ }
    }
    this.update()
  }

  // ------------------------------------------------------------ demo drive

  /** Roll along the current route at DEMO_KMH, feeding fixes like the GPS would. */
  startDemo(): void {
    const a = this.active
    if (!a) throw new Error('сначала выбери, куда ехать')
    this.stopDemo()
    this.demo.set(true)
    this.demoAlong = 0
    const stepM = DEMO_KMH / 3.6
    this.demoTimer = setInterval(() => {
      const cur = this.active
      if (!cur) return this.stopDemo()
      this.demoAlong += stepM
      const [lat, lon] = cur.line.pointAt(this.demoAlong)
      this.onFix({lat, lon, speedKmh: DEMO_KMH, heading: cur.line.bearingAt(this.demoAlong), accuracy: 5, at: Date.now()})
    }, 1000)
  }

  stopDemo(): void {
    if (this.demoTimer) clearInterval(this.demoTimer)
    this.demoTimer = null
    this.demo.set(false)
  }

  /** Without a GPS fix (desk testing), pretend to stand at a given place. */
  placeAt(p: Place): void {
    this.onFix({lat: p.lat, lon: p.lon, speedKmh: 0, heading: null, accuracy: 5, at: Date.now()})
  }

  // ------------------------------------------------------------ places

  async loadPlaces(): Promise<void> {
    try {
      this.places.set(await api.places())
    } catch (e) {
      this.status.set(`сервер: ${describe(e)}`)
    }
  }

  async saveHere(name: string): Promise<void> {
    const fix = this.fix
    if (!fix) throw new Error('нет GPS')
    const list = this.places.get().filter(p => p.name !== name)
    list.push({name, lat: fix.lat, lon: fix.lon})
    this.places.set(await api.savePlaces(list))
  }

  async removePlace(name: string): Promise<void> {
    this.places.set(await api.savePlaces(this.places.get().filter(p => p.name !== name)))
  }

  async search(query: string): Promise<void> {
    const fix = this.fix
    this.results.set(await api.search(query, fix?.lat, fix?.lon))
  }

  hasFix(): boolean {
    return this.fix !== null
  }
}

function maneuverName(step: Step): string {
  if (step.type === 'arrive') return 'arrive'
  if (step.type === 'roundabout' || step.type === 'rotary' || step.type === 'roundabout turn') return 'roundabout'
  const m = step.modifier ?? 'straight'
  if (step.type === 'continue' || step.type === 'new name' || step.type === 'depart') {
    return m === 'uturn' ? 'uturn' : m.includes('left') || m.includes('right') ? m : 'straight'
  }
  return m
}

function pad(n: number): string {
  return n < 10 ? '0' + n : String(n)
}

export function describe(e: unknown): string {
  if (e instanceof Error) return e.message
  if (e && typeof e === 'object' && 'code' in e) return String((e as {code: unknown}).code)
  return String(e)
}

export const engine = new Engine()
