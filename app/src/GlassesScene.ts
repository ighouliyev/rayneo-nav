// What the glasses show while driving. Canvas 540x220, one colour (#44FF66) at three
// brightness levels; text stays ASCII because the glasses font is not known yet.
//
//  +-----------+---------------------+-----------------+
//  |   arrow   | CAM 60 300 m        |                 |
//  |           | Nizami k.           |    mini map     |
//  |  250 m    | 54 / 60             |  (heading up)   |
//  |           | 13:42  12.4 km      |                 |
//  +-----------+---------------------+-----------------+
//
// Before intersections with mapped turn lanes, a row of small arrows under the big one
// shows every lane, left to right: the lanes that suit the route bright, others dim.
//
// Wheel: OK listens for a voice mark ("камера 60", "полиция", "начало участка"...),
// left/right zoom the mini map.

import {Column, Custom, KeyEvent, PathBuilder, Row, Space, Text, UIScene, type Canvas, type InputEvent, type UI} from 'rapp'
import {describe, engine} from './engine'

type Pt = readonly number[]
/** The immutable snapshot of GlassesView that Custom hands to draw(). */
interface View {
  readonly maneuver: string
  readonly exit: number
  readonly roads: readonly {readonly c: number, readonly p: readonly Pt[]}[]
  readonly route: readonly Pt[]
  readonly cameras: readonly Pt[]          // x, y, marker shape
  readonly lanes: readonly {readonly ways: readonly string[], readonly ok: boolean}[]
  readonly metresPerPixel: number
}

const FULL = 0x44ff66
const MID = 0x1b6629   // ~40 %
const DIM = 0x0e3314   // ~20 %

const ARROW_W = 140
const MAP_W = 190
const TEXT_W = 540 - ARROW_W - MAP_W - 24

export class GlassesScene extends UIScene {
  private lastKey = 0

  protected override buildContent(): UI {
    return Row({align: 'center'}, [
      Column({align: 'center'}, [
        Custom({
          bind: engine.view,
          draw: ({context, canvas, rect}) => {
            if (!rect) return
            drawArrow(canvas, rect.x, rect.y, ARROW_W, 130, context)
          },
        }).style({width: ARROW_W, height: 130}),
        Text({str: engine.distText, align: 'center'}).style({width: ARROW_W, height: 40, fontSize: 30, textColor: FULL}),
      ]).style({width: ARROW_W, height: 204}),
      Space(12),
      Column({justify: 'center'}, [
        Text({str: engine.alertText, maxLines: 1}).style({width: TEXT_W, height: 38, fontSize: 30, textColor: FULL}),
        Text({str: engine.streetText, maxLines: 2}).style({width: TEXT_W, height: 56, fontSize: 22, textColor: MID}),
        Text({str: engine.speedText, maxLines: 1}).style({width: TEXT_W, height: 44, fontSize: 36, textColor: FULL}),
        Text({str: engine.infoText, maxLines: 1}).style({width: TEXT_W, height: 30, fontSize: 22, textColor: MID}),
      ]).style({width: TEXT_W, height: 204}),
      Space(12),
      Custom({
        bind: engine.view,
        draw: ({context, canvas, rect}) => {
          if (!rect) return
          drawMap(canvas, rect.x, rect.y, MAP_W, 204, context)
        },
      }).style({width: MAP_W, height: 204}),
    ]).style({width: 540, height: 220, padding: 8})
  }

  protected override onInputEvent(event: InputEvent): void {
    if (!(event instanceof KeyEvent) || event.repeat) return super.onInputEvent(event)
    const key = (event.key ?? '').toLowerCase()
    const now = Date.now()
    if (now - this.lastKey < 250) return
    this.lastKey = now
    if (key === 'enter' || key === 'ok' || key === 'select' || event.code === 23 || event.code === 66) {
      // The glasses show the outcome themselves (engine flash line); the phone gets a toast.
      engine.voiceMark()
        .then(msg => { if (msg) console.log(`nav: ${msg}`) })
        .catch(e => console.log(`nav: voice mark failed: ${describe(e)}`))
      return
    }
    if (key === 'arrowleft' || key === 'left' || event.code === 21) return engine.zoomStep(-1)
    if (key === 'arrowright' || key === 'right' || event.code === 22) return engine.zoomStep(1)
    console.log(`nav: unhandled key code=${event.code} key=${event.key}`)
    super.onInputEvent(event)
  }
}

// ---------------------------------------------------------------- drawing

function stroke(color: number, width: number) {
  return {color, style: 'stroke' as const, strokeWidth: width, strokeCap: 'round' as const, strokeJoin: 'round' as const, antiAlias: true}
}

function fill(color: number) {
  return {color, style: 'fill' as const, antiAlias: true}
}

/** Maneuver arrow: a stem from the bottom centre that bends towards the turn. */
function drawArrow(canvas: Canvas, x: number, y: number, w: number, fullH: number, v: View): void {
  let h = fullH
  if (v.lanes.length) {
    const strip = 38
    drawLanes(canvas, x, y + fullH - strip, w, strip, v.lanes)
    h = fullH - strip - 2
  }
  const cx = x + w / 2
  const base = y + h - 8
  const m = v.maneuver
  if (m === 'none') return
  if (m === 'arrive') {
    canvas.drawCircle(stroke(FULL, 8), cx, y + h / 2, 34)
    canvas.drawCircle(fill(FULL), cx, y + h / 2, 14)
    return
  }
  if (m === 'roundabout') {
    const r = Math.min(28, h * 0.22)
    const cy = y + h / 2 + 6
    canvas.drawCircle(stroke(MID, 8), cx, cy, r)
    canvas.drawLine(stroke(FULL, 10), cx, base, cx, cy + r)
    if (v.exit > 0) {
      // Entering from the bottom and driving counter-clockwise, exit 1 is on the right,
      // 2 straight ahead, 3 on the left (canvas angles: 90 = down, 0 = right).
      const ang = (90 - Math.min(v.exit, 4) * 90) * Math.PI / 180
      const ex = cx + Math.cos(ang) * r
      const ey = cy + Math.sin(ang) * r
      const out = r * 0.9
      canvas.drawLine(stroke(FULL, 10), ex, ey, ex + Math.cos(ang) * out, ey + Math.sin(ang) * out)
      head(canvas, ex + Math.cos(ang) * out, ey + Math.sin(ang) * out, ang)
    }
    return
  }
  if (m === 'uturn') {
    const path = new PathBuilder().moveTo(cx + 22, base).lineTo(cx + 22, y + 46)
      .quadTo(cx + 22, y + 18, cx, y + 18).quadTo(cx - 22, y + 18, cx - 22, y + 46).lineTo(cx - 22, y + 70).build()
    canvas.drawPath(stroke(FULL, 10), path)
    head(canvas, cx - 22, y + 82, Math.PI / 2)
    return
  }
  // straight / slight / normal / sharp turns
  const angles: Record<string, number> = {
    'straight': 0, 'slight left': -35, 'slight right': 35, 'left': -90, 'right': 90,
    'sharp left': -135, 'sharp right': 135,
  }
  const deg = angles[m] ?? 0
  const knee = y + h * 0.52
  const len = Math.min(46, h * 0.36)   // shorter when the lane row takes the bottom
  const a = (deg - 90) * Math.PI / 180     // canvas angle, 0 = east, -90 = up
  const tx = cx + Math.cos(a) * len
  const ty = knee + Math.sin(a) * len
  const path = new PathBuilder().moveTo(cx, base).lineTo(cx, knee).lineTo(tx, ty).build()
  canvas.drawPath(stroke(FULL, 12), path)
  head(canvas, tx + Math.cos(a) * 10, ty + Math.sin(a) * 10, a)
}

// Lane arrows: one cell per lane, several arrows in a cell when the lane goes several ways.
const LANE_ANGLE: Record<string, number> = {
  'straight': 0, 'none': 0, 'slight left': -40, 'slight right': 40, 'left': -90, 'right': 90,
  'sharp left': -135, 'sharp right': 135, 'uturn': 180, 'merge to left': -30, 'merge to right': 30,
}

function drawLanes(canvas: Canvas, x: number, y: number, w: number, h: number, lanes: View['lanes']): void {
  const n = Math.min(lanes.length, 8)
  const cell = Math.min(34, Math.floor(w / n))
  const left = x + (w - cell * n) / 2
  for (let i = 0; i < n; i++) {
    const {ways, ok} = lanes[i]
    const color = ok ? FULL : DIM
    const cx = left + cell * i + cell / 2
    const base = y + h - 4
    const knee = y + h * 0.55
    if (i > 0) canvas.drawLine(stroke(DIM, 2), left + cell * i, y + 4, left + cell * i, y + h - 4)
    for (const way of ways.length ? ways : ['straight']) {
      const deg = LANE_ANGLE[way] ?? 0
      if (deg === 180) {
        const p = new PathBuilder().moveTo(cx + 5, base).lineTo(cx + 5, y + 10).quadTo(cx + 5, y + 4, cx, y + 4)
          .quadTo(cx - 5, y + 4, cx - 5, y + 10).lineTo(cx - 5, y + 16).build()
        canvas.drawPath(stroke(color, 3), p)
        continue
      }
      const a = (deg - 90) * Math.PI / 180
      const len = Math.min(cell * 0.45, 14)
      const tx = cx + Math.cos(a) * len
      const ty = knee + Math.sin(a) * len
      canvas.drawPath(stroke(color, 3), new PathBuilder().moveTo(cx, base).lineTo(cx, knee).lineTo(tx, ty).build())
      smallHead(canvas, tx, ty, a, color)
    }
  }
}

function smallHead(canvas: Canvas, tipX: number, tipY: number, angle: number, color: number): void {
  const size = 7
  const back = angle + Math.PI
  const p = new PathBuilder()
    .moveTo(tipX + Math.cos(angle) * 3, tipY + Math.sin(angle) * 3)
    .lineTo(tipX + Math.cos(back - 0.6) * size, tipY + Math.sin(back - 0.6) * size)
    .lineTo(tipX + Math.cos(back + 0.6) * size, tipY + Math.sin(back + 0.6) * size)
    .close().build()
  canvas.drawPath(fill(color), p)
}

function head(canvas: Canvas, tipX: number, tipY: number, angle: number): void {
  const size = 22
  const back = angle + Math.PI
  const p = new PathBuilder()
    .moveTo(tipX, tipY)
    .lineTo(tipX + Math.cos(back - 0.5) * size, tipY + Math.sin(back - 0.5) * size)
    .lineTo(tipX + Math.cos(back + 0.5) * size, tipY + Math.sin(back + 0.5) * size)
    .close().build()
  canvas.drawPath(fill(FULL), p)
}

/** Heading-up mini map: roads dim, route bright, cameras as rings, the car as a triangle. */
function drawMap(canvas: Canvas, x: number, y: number, w: number, h: number, v: View): void {
  canvas.save()
  canvas.clipRect(x, y, w, h, 14)
  canvas.drawRect(stroke(DIM, 2), x + 1, y + 1, w - 2, h - 2, 14)
  const ox = x + w / 2
  const oy = y + h * 0.68           // the car sits low, so more road ahead is visible
  const k = 1 / v.metresPerPixel
  const px = (p: Pt) => ox + p[0] * k
  const py = (p: Pt) => oy - p[1] * k
  for (const r of v.roads) {
    if (r.p.length < 2) continue
    const b = new PathBuilder().moveTo(px(r.p[0]), py(r.p[0]))
    for (let i = 1; i < r.p.length; i++) b.lineTo(px(r.p[i]), py(r.p[i]))
    canvas.drawPath(stroke(r.c <= 2 ? MID : DIM, r.c <= 2 ? 5 : r.c <= 4 ? 4 : 2), b.build())
  }
  if (v.route.length >= 2) {
    const b = new PathBuilder().moveTo(px(v.route[0]), py(v.route[0]))
    for (let i = 1; i < v.route.length; i++) b.lineTo(px(v.route[i]), py(v.route[i]))
    canvas.drawPath(stroke(FULL, 6), b.build())
  }
  for (const c of v.cameras) drawMarker(canvas, px(c), py(c), c[2])
  const car = new PathBuilder().moveTo(ox, oy - 12).lineTo(ox + 9, oy + 9).lineTo(ox, oy + 4).lineTo(ox - 9, oy + 9).close().build()
  canvas.drawPath(fill(FULL), car)
  canvas.restore()
}

/** 0 speed camera: ring; 1 red light: ring with a dot; 2 bus lane: square; 3 police: filled
 *  diamond; 4 average-speed section end: double ring. */
function drawMarker(canvas: Canvas, x: number, y: number, shape: number): void {
  switch (shape) {
    case 1:
      canvas.drawCircle(stroke(FULL, 3), x, y, 7)
      canvas.drawCircle(fill(FULL), x, y, 3)
      return
    case 2:
      canvas.drawRect(stroke(FULL, 3), x - 6, y - 6, 12, 12, 2)
      return
    case 3:
      canvas.drawPath(fill(FULL), new PathBuilder().moveTo(x, y - 8).lineTo(x + 8, y).lineTo(x, y + 8).lineTo(x - 8, y).close().build())
      return
    case 4:
      canvas.drawCircle(stroke(FULL, 2), x, y, 9)
      canvas.drawCircle(stroke(FULL, 2), x, y, 4)
      return
    default:
      canvas.drawCircle(stroke(FULL, 3), x, y, 7)
  }
}
