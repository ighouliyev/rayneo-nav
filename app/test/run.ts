// Offline drive tests: the engine against the real server, with a stubbed 'rapp'.
//  1. Fountain Square -> airport with the demo driver: maneuvers, cameras, sounds.
//  2. A drive through Bulbul prospekti, where OSM has turn lanes.
//  3. An average-speed section marked along a route.
//  4. Warnings with the server unreachable (the phone's own camera list).
//  5. Voice phrases.
import {engine} from '../src/engine'
import {parseVoice} from '../src/voice'
import {played, speech} from './stub-rapp'

// Virtual clock: every demo tick is one second, as on the road.
const realSetInterval = globalThis.setInterval
let clock = Date.now()
Date.now = () => clock
;(globalThis as any).setInterval = (f: () => void) => realSetInterval(() => { clock += 1000; f() }, 2)
const realFetch = globalThis.fetch

function line(tick: number): string {
  const v = engine.view.get()
  const lanes = v.lanes.map(l => (l.ok ? '' : '-') + l.ways.join('+')).join(' | ')
  return `${String(tick).padStart(4)} ${engine.distText.get().padEnd(8)} | ${v.maneuver.padEnd(12)} | ${engine.streetText.get().slice(0, 24).padEnd(24)} | ${engine.alertText.get().padEnd(20)} | ${engine.speedText.get().padEnd(9)} | ${lanes}`
}

function drive(label: string, maxTicks = 4000, every = false): Promise<void> {
  console.log(`\n=== ${label}: ${engine.routeSummary.get()}`)
  engine.startDemo()
  let tick = 0
  let last = ''
  return new Promise(resolve => {
    const timer = realSetInterval(() => {
      tick++
      const v = engine.view.get()
      const key = engine.alertText.get().replace(/^!/, '').replace(/[\d.]+ (m|km)$/, '') + v.maneuver + engine.streetText.get() + v.lanes.length
      if (every || key !== last) { console.log(line(tick)); last = key }
      if (!engine.demo.get() || tick > maxTicks) {
        clearInterval(timer)
        engine.stopDemo()
        resolve()
      }
    }, 2)
  })
}

async function main() {
  await engine.start()
  console.log('cameras', engine.camerasInfo.get(), engine.cams.source)

  // 1
  engine.placeAt({name: 'start', lat: 40.3707, lon: 49.8366})
  await engine.navigateTo({name: 'Airport', lat: 40.4675, lon: 50.0467})
  played.length = 0
  await drive('airport')
  console.log('sounds:', played.join(' '))

  // 2
  engine.placeAt({name: 'start', lat: 40.3820, lon: 49.8410})
  await engine.navigateTo({name: 'Neftchilar', lat: 40.3700, lon: 49.8460})
  await drive('lanes', 400, false)
  engine.placeAt({name: 'start', lat: 40.38870, lon: 49.83500})
  await engine.navigateTo({name: 'Bakikhanov east', lat: 40.38950, lon: 49.84100})
  await drive('lanes, right-only lane', 400, false)

  // 3: mark a section start and end on the airport road, then drive through it
  engine.placeAt({name: 'start', lat: 40.3707, lon: 49.8366})
  await engine.navigateTo({name: 'Airport', lat: 40.4675, lon: 50.0467})
  const a = (engine as any).active
  const at = (m: number) => a.line.pointAt(m)
  const mk = async (m: number, kind: 'avg_start' | 'avg_end', limit: number | null) => {
    const [lat, lon] = at(m)
    ;(engine as any).fix = {lat, lon, speedKmh: 0, heading: a.line.bearingAt(m), accuracy: 5, at: Date.now()}
    console.log('mark', kind, await engine.mark(kind, limit))
  }
  // offline, so nothing lands on the server: marks go to the local list and the queue
  globalThis.fetch = (async () => { throw new Error('offline') }) as typeof fetch
  await mk(9000, 'avg_start', 60)
  await mk(12000, 'avg_end', null)
  engine.placeAt({name: 'start', lat: 40.3707, lon: 49.8366})
  ;(engine as any).active = a
  a.hint = 0
  await drive('section (offline)')
  console.log(engine.camerasInfo.get())

  // 4: free driving offline along the same road (no route): warnings from the local list
  engine.finishRoute()
  ;(engine as any).around = null
  let along = 0
  let shown = new Set<string>()
  for (let i = 0; i < 26000 / 17; i++) {
    along += 17
    const [lat, lon] = a.line.pointAt(along)
    ;(engine as any).onFix({lat, lon, speedKmh: 61, heading: a.line.bearingAt(along), accuracy: 5, at: (clock += 1000)})
    const t = engine.alertText.get()
    const k = t.replace(/^!/, '').replace(/[\d.]+ (m|km)$/, '')
    if (t && !shown.has(k)) { shown.add(k); console.log('free offline:', Math.round(along), t) }
  }
  globalThis.fetch = realFetch

  // 5
  for (const t of ['камера 60', 'Камера шестьдесят', 'полиция', 'тут ГАИ стоят', 'начало участка 70',
    'конец участка', 'светофор', 'автобусная полоса', 'просто камера', 'привет', 'radar 90', 'сто двадцать камера']) {
    console.log('voice', JSON.stringify(t), '->', JSON.stringify(parseVoice(t)))
  }
  // Offline again: a test must never leave marks on the owner's server.
  globalThis.fetch = (async () => { throw new Error('offline') }) as typeof fetch
  speech.heard = 'полиция'
  console.log('voiceMark:', await engine.voiceMark().catch(e => 'ERR ' + e), '|', engine.alertText.get())
  speech.heard = 'привет'
  console.log('voiceMark:', await engine.voiceMark().catch(e => 'ERR ' + e), '|', engine.alertText.get())
  speech.heard = null
  console.log('voiceMark (no recogniser):', await engine.voiceMark().catch(e => 'ERR ' + e))
  process.exit(0)
}
main().catch(e => { console.error(e); process.exit(1) })
