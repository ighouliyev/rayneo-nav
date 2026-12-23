// Minimal stand-in for the 'rapp' runtime, enough to drive engine.ts under Node.
type Listener<T> = (v: T) => void

class Leaf<T> {
  constructor(private v: T) {}
  get(): T { return this.v }
  set(v: T): void { this.v = v }
  update(f: (v: T) => T): void { this.v = f(this.v) }
}
export function state<T>(v: T): Leaf<T> { return new Leaf(v) }
export function State<T>(cls: T): T { return cls }

export const fixes: Listener<unknown>[] = []
export const location = {
  phone: {
    async watchPosition() {
      return {
        onUpdate(f: Listener<unknown>) { fixes.push(f); return () => {} },
        onError() { return () => {} },
        async stop() {},
      }
    },
  },
}
const kv = new Map<string, unknown>()
export const storage = {
  async get(k: string) { return kv.get(k) ?? null },
  async set(k: string, v: unknown) { kv.set(k, v) },
  async remove(k: string) { kv.delete(k) },
}
export const Toast = {show(msg: string) { console.log('TOAST', msg) }}
export type PositionWatcher = unknown

// Speech: tests set `heard` before pressing OK; null = recogniser unavailable.
export const speech = {heard: null as string | null}
export const speechRecognition = {
  async capabilities() { return {available: speech.heard !== null} },
  async start() { return {sessionId: 's1', source: 'phone', state: 'recording'} },
  async finish() { return {sessionId: 's1', source: 'phone', state: 'completed', text: speech.heard ?? ''} },
  async cancel() { return {state: 'cancelled'} },
  onResult() { return () => {} },
}
export const played: string[] = []
export const audioPlayback = {
  async capabilities() { return {targets: [{target: 'glasses', available: true}]} },
  async playResource(o: {resId: string}) { played.push(o.resId.replace('@audio/', '').replace('.wav', '')); return {} },
}
export const files = {
  async readResource(id: string) {
    const fs = await import('fs')
    return fs.readFileSync(id.replace('@', 'res/'), 'utf8')
  },
}
export type PlaybackTarget = 'phone' | 'glasses'
