// Small-area geometry in metres. A local equirectangular projection is accurate to
// well under a metre over the few kilometres a navigation screen ever looks at.

export type LatLon = [number, number]

const EARTH = 6371000
const RAD = Math.PI / 180

export function toXY(lat: number, lon: number, lat0: number, lon0: number): [number, number] {
  return [(lon - lon0) * RAD * EARTH * Math.cos(lat0 * RAD), (lat - lat0) * RAD * EARTH]
}

export function fromXY(x: number, y: number, lat0: number, lon0: number): LatLon {
  return [lat0 + y / (RAD * EARTH), lon0 + x / (RAD * EARTH * Math.cos(lat0 * RAD))]
}

export function distance(a: LatLon, b: LatLon): number {
  const [x, y] = toXY(b[0], b[1], a[0], a[1])
  return Math.hypot(x, y)
}

export function bearing(a: LatLon, b: LatLon): number {
  const [x, y] = toXY(b[0], b[1], a[0], a[1])
  return (Math.atan2(x, y) / RAD + 360) % 360
}

/** Signed smallest difference b - a in degrees, in (-180, 180]. */
export function angleDiff(a: number, b: number): number {
  return ((b - a + 540) % 360) - 180
}

/** Distance from P to segment AB (all in local metres) and the fraction t along AB. */
export function pointSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2
  t = Math.max(0, Math.min(1, t))
  return {d: Math.hypot(px - ax - t * dx, py - ay - t * dy), t}
}

/** A route line with cumulative distances, and a way to find where a point lies on it. */
export class Polyline {
  readonly cum: number[] = [0]

  constructor(readonly pts: LatLon[]) {
    for (let i = 1; i < pts.length; i++) this.cum.push(this.cum[i - 1] + distance(pts[i - 1], pts[i]))
  }

  get length(): number {
    return this.cum[this.cum.length - 1]
  }

  /**
   * Snap a point to the line. `hint` is the segment index of the previous snap; the
   * search looks a little behind it and further ahead, so a road that passes near
   * itself (a loop, a flyover) does not make the position jump.
   */
  snap(p: LatLon, hint = -1): {index: number, along: number, off: number} {
    let from = 0
    let to = this.pts.length - 1
    if (hint >= 0) {
      from = Math.max(0, hint - 5)
      to = Math.min(this.pts.length - 1, hint + 80)
    }
    let best = {index: 0, along: 0, off: Infinity}
    for (let i = from; i < to; i++) {
      const a = this.pts[i]
      const b = this.pts[i + 1]
      const [ax, ay] = toXY(a[0], a[1], p[0], p[1])
      const [bx, by] = toXY(b[0], b[1], p[0], p[1])
      const {d, t} = pointSegment(0, 0, ax, ay, bx, by)
      if (d < best.off) best = {index: i, along: this.cum[i] + t * (this.cum[i + 1] - this.cum[i]), off: d}
    }
    if (hint >= 0 && best.off > 80) return this.snap(p, -1)
    return best
  }

  /** Direction of travel at a distance along the line. */
  bearingAt(along: number): number {
    let i = 0
    while (i < this.cum.length - 2 && this.cum[i + 1] < along) i++
    return bearing(this.pts[i], this.pts[i + 1])
  }

  /** Point at a distance along the line. */
  pointAt(along: number): LatLon {
    if (along <= 0) return this.pts[0]
    if (along >= this.length) return this.pts[this.pts.length - 1]
    let i = 0
    while (i < this.cum.length - 2 && this.cum[i + 1] < along) i++
    const seg = this.cum[i + 1] - this.cum[i]
    const t = seg === 0 ? 0 : (along - this.cum[i]) / seg
    const a = this.pts[i]
    const b = this.pts[i + 1]
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
  }
}

/** Azerbaijani street names in plain ASCII, in case the glasses font lacks ə, ş, ğ. */
export function latinize(text: string): string {
  const map: Record<string, string> = {
    'ə': 'e', 'Ə': 'E', 'ş': 'sh', 'Ş': 'Sh', 'ç': 'ch', 'Ç': 'Ch', 'ğ': 'gh', 'Ğ': 'Gh',
    'ı': 'i', 'İ': 'I', 'ö': 'o', 'Ö': 'O', 'ü': 'u', 'Ü': 'U',
  }
  let out = ''
  for (const ch of text) out += map[ch] ?? ch
  // Long official names: drop the generic street word to save width.
  return out.replace(/\s+(kuchesi|kuch\.|prospekti|pr\.|shossesi|yolu)$/i, (m) => {
    const w = m.trim().toLowerCase()
    return w.startsWith('pr') ? ' pr.' : w.startsWith('sh') ? ' sh.' : w.startsWith('y') ? ' yolu' : ' k.'
  })
}

export function formatDistance(m: number): string {
  if (m < 1000) return `${Math.max(0, Math.round(m / 10) * 10)} m`
  if (m < 10000) return `${(m / 1000).toFixed(1)} km`
  return `${Math.round(m / 1000)} km`
}
