// Voice marks while driving: press OK on the glasses, say what is there.
//
//   "камера" / "камера 60"         speed camera (with its limit)
//   "светофор" / "красный"          red-light camera
//   "автобус" / "полоса"            bus-lane camera
//   "полиция" / "гаи" / "дорожная"  police, disappears after 2 hours
//   "начало участка" / "конец участка" [60]   average-speed section
//
// Russian, Azerbaijani and English words all count, the recogniser may return any.

import {speechRecognition} from 'rapp'
import {type CameraKind} from './api'

export interface VoiceMark {
  kind: CameraKind
  maxspeed: number | null
}

const LISTEN_MS = 4000

const WORDS: [CameraKind, RegExp][] = [
  ['avg_start', /(начал|start|başla|basla)/],
  ['avg_end', /(конец|кончил|закончил|end|son)/],
  ['police', /(полиц|гаи|дпс|дорожн|мент|патрул|police|polis|dyp|yol polis)/],
  ['redlight', /(светофор|красн|red|qırmızı|qirmizi|işıqfor|isiqfor)/],
  ['bus', /(автобус|полос|bus|avtobus|zolaq)/],
  ['speed', /(камер|радар|скорост|camera|radar|kamera|sürət|suret)/],
]

const NUMBERS: Record<string, number> = {
  'двадцать': 20, 'тридцать': 30, 'сорок': 40, 'пятьдесят': 50, 'шестьдесят': 60,
  'семьдесят': 70, 'восемьдесят': 80, 'девяносто': 90, 'сто': 100, 'сто десять': 110,
  'сто двадцать': 120, 'сто тридцать': 130,
}

export function parseVoice(text: string): VoiceMark | null {
  const t = text.toLowerCase().replace(/ё/g, 'е')
  let kind: CameraKind | null = null
  for (const [k, re] of WORDS) {
    if (re.test(t)) { kind = k; break }
  }
  // "участок" alone means the start; "участок 60" too.
  if (!kind && /(участ|section|hissə|hisse)/.test(t)) kind = 'avg_start'
  if (!kind) return null
  let maxspeed: number | null = null
  const digits = t.match(/\b(\d{2,3})\b/)
  if (digits) maxspeed = Number(digits[1])
  else {
    // the longest spoken number wins ("сто двадцать" over "сто")
    // whole words only: "сто" must not match "просто"
    const spaced = ` ${t.replace(/[^\p{L}\p{N}]+/gu, ' ')} `
    for (const [word, n] of Object.entries(NUMBERS).sort((a, b) => b[0].length - a[0].length)) {
      if (spaced.includes(` ${word} `)) { maxspeed = n; break }
    }
  }
  if (maxspeed !== null && (maxspeed < 5 || maxspeed > 150)) maxspeed = null
  if (kind === 'police') maxspeed = null
  return {kind, maxspeed}
}

/** null: speech recognition is not available here (caller falls back to a plain mark). */
export async function listen(): Promise<string | null> {
  try {
    const caps = await speechRecognition.capabilities()
    if (!caps.available) return null
  } catch {
    return null
  }
  const session = await speechRecognition.start({source: 'default', language: 'ru-RU'})
  let text = ''
  const off = speechRecognition.onResult(r => {
    if (r.sessionId === session.sessionId && r.text) text = r.text
  })
  try {
    await new Promise(resolve => setTimeout(resolve, LISTEN_MS))
    const done = await speechRecognition.finish(session.sessionId)
    return (done.text || text || '').trim()
  } catch (e) {
    await speechRecognition.cancel(session.sessionId).catch(() => undefined)
    if (text) return text.trim()
    throw e
  } finally {
    off()
  }
}
