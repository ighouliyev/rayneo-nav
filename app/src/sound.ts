// Short warning sounds (res/audio/*.wav, made by tools/sounds.py). They play on the
// glasses when the host offers glasses audio, otherwise on the phone; with neither,
// silently nothing: the picture on the glasses is the main warning.

import {audioPlayback, type PlaybackTarget} from 'rapp'

export type Sound = 'camera' | 'near' | 'over' | 'police' | 'ok' | 'listen' | 'error'

let target: PlaybackTarget | null | undefined   // undefined = not asked yet, null = no audio
let lastAt = 0

async function pickTarget(): Promise<PlaybackTarget | null> {
  if (target !== undefined) return target
  try {
    const caps = await audioPlayback.capabilities()
    const ok = (t: PlaybackTarget) => caps.targets.some(x => x.target === t && x.available)
    target = ok('glasses') ? 'glasses' : ok('phone') ? 'phone' : null
  } catch {
    target = null
  }
  return target
}

export async function play(sound: Sound): Promise<void> {
  const now = Date.now()
  if (now - lastAt < 400) return   // never stack sounds on top of each other
  lastAt = now
  const t = await pickTarget()
  if (!t) return
  try {
    await audioPlayback.playResource({
      resId: `@audio/${sound}.wav`, targets: [t], conflict: 'interrupt', onTargetLoss: 'continueSelected',
    })
  } catch {
    // UNSUPPORTED / NO_DEVICE: stay quiet, ask again next time in case the glasses came back
    target = undefined
  }
}
