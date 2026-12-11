// @ts-check
// The announcements, played in the browser: the server sends what happened
// (WebSocket message `announce`, see server/src/announce.rs), this file
// picks the text from the profile, fills it in, speaks it (speechSynthesis,
// or Piper if this device is set to it: tts.js) and plays the audio files (Web Audio: cut, volume and fades as set in the
// audio editor, exact start times).
//
// Only a browser switched on as speaker plays them (remembered in this
// browser), so phones stay quiet; it tells the server so, and every page
// shows how many speakers there are. Browsers only play sound after a tap on
// the page: until then the header shows "Ton freigeben" (any tap will do).
//
// The start announcement of a race is a timeline: each item at its time
// relative to the start signal (server clock, `setClock`), an audio file
// with a start mark so that the mark falls on that time. `delay` (per
// device) plays everything that much earlier, for a Bluetooth box that lags.

import { useSyncExternalStore } from 'react'
import { render } from './templates.js'
import { piperReady, splitText, storedRead, synth, voiceId, warmUp } from './tts.js'

/** @typedef {import('./templates.js').Part} Part */
/** @typedef {import('./types').Profile} Profile */
/** @typedef {import('./types').Voice} Voice */
/** @typedef {import('./types').AnnounceConfig} AnnounceConfig */

const KEY = 'laptimer.speaker'
const DELAY_KEY = 'laptimer.speakerDelayMs'

// --- profiles and audio files (GET /api/announce) ---

/** @type {AnnounceConfig | null} */
let config = null
/** The active profile's id (from the settings). */
let activeId = 'standard'
const configListeners = new Set()

/** Loads profiles and audio files (again: after `announce_config`). */
export async function loadConfig() {
  try {
    const res = await fetch('/api/announce')
    if (!res.ok) return
    config = await res.json()
    for (const cb of configListeners) cb()
    if (isSpeaker()) preload()
  } catch {
    // offline: the next `state` tries again
  }
}

/** @param {string} id */
export function setActiveProfile(id) {
  activeId = id || 'standard'
}

/** Profiles and audio files for the pages (null until loaded). */
export function useAnnounceConfig() {
  return useSyncExternalStore(
    (cb) => {
      configListeners.add(cb)
      if (!config) loadConfig()
      return () => configListeners.delete(cb)
    },
    () => config,
  )
}

/** @param {string | undefined} id @returns {Profile | undefined} */
function profileOf(id) {
  const list = config?.profiles ?? []
  return list.find((p) => p.id === id) ?? list.find((p) => p.id === activeId) ?? list.find((p) => p.id === 'standard')
}

/** @param {string} name */
function clipOf(name) {
  return config?.clips.find((c) => c.name === name)
}

// --- server clock, connection ---

/** Server time now, µs (`api.js`). */
let serverNow = () => Date.now() * 1000
/** @param {() => number} fn */
export function setClock(fn) {
  serverNow = fn
}

/** Sends a message to the server over the page's WebSocket (`api.js`). @type {(msg: object) => void} */
let send = () => {}
/** @param {(msg: object) => void} fn */
export function setSender(fn) {
  send = fn
}

/** The WebSocket is (again) connected: tell the server whether this is a speaker. */
export function connected() {
  if (isSpeaker()) send({ type: 'speaker', on: true })
}

// --- speaker on/off, delay, sound allowed ---

export function isSpeaker() {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

const speakerListeners = new Set()

/** Called from a tap (the switch): sound is allowed from then on. @param {boolean} on */
export function setSpeaker(on) {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    // private window: then only until the page is reloaded
  }
  send({ type: 'speaker', on })
  if (on) {
    unblock()
    preload()
    if (piperReady()) warmUp()
  } else {
    stopAll()
  }
  wakeLock()
  for (const cb of speakerListeners) cb()
}

/** Whether this browser is a speaker, kept current. */
export function useSpeaker() {
  return useSyncExternalStore(
    (cb) => {
      speakerListeners.add(cb)
      return () => speakerListeners.delete(cb)
    },
    isSpeaker,
  )
}

/** How much earlier this device plays (Bluetooth lag), ms. */
export function getDelayMs() {
  try {
    return Number(localStorage.getItem(DELAY_KEY)) || 0
  } catch {
    return 0
  }
}

/** @param {number} ms */
export function setDelayMs(ms) {
  try {
    localStorage.setItem(DELAY_KEY, String(Math.round(ms)))
  } catch {
    // private window
  }
}

/** Browsers only play sound after a tap on the page; until then: true. */
let blocked = false
/** @type {Set<(blocked: boolean) => void>} */
const listeners = new Set()

/** Tells `cb` when sound gets blocked or allowed again. @param {(blocked: boolean) => void} cb */
export function onBlocked(cb) {
  listeners.add(cb)
  cb(blocked)
  return () => {
    listeners.delete(cb)
  }
}

/** @param {boolean} b */
function setBlocked(b) {
  if (b === blocked) return
  blocked = b
  for (const cb of listeners) cb(b)
}

/** @type {AudioContext | null} */
let ctx = null

/** The audio context (made on first use; it may start suspended until a tap). */
export function audio() {
  if (!ctx) {
    ctx = new AudioContext()
    ctx.onstatechange = () => {
      setBlocked(isSpeaker() && ctx?.state === 'suspended')
      if (ctx?.state === 'running') openOutput()
    }
    if (ctx.state === 'running') openOutput()
  }
  return ctx
}

let outputOpened = false
/**
 * Firefox opens the sound output only with the first sound, and the sound
 * card wakes up with a crack (once; then it stays open). An inaudible
 * moment right when sound is allowed (the tap) moves that crack there, not
 * into the first announcement of the race.
 */
function openOutput() {
  if (outputOpened || !ctx) return
  outputOpened = true
  const c = ctx
  const buf = c.createBuffer(1, Math.round(c.sampleRate * 0.1), c.sampleRate)
  // Not exactly zero: inaudible (−100 dB), but certainly "something playing".
  buf.getChannelData(0).fill(1e-5)
  const src = c.createBufferSource()
  src.buffer = buf
  src.connect(c.destination)
  src.start()
}

/** After a tap: sound is allowed from now on. */
export function unblock() {
  const c = audio()
  c.resume().then(
    () => setBlocked(false),
    () => {},
  )
  unlockSpeech()
}

let speechUnlocked = false
/**
 * speechSynthesis also wants a tap first (Chrome): an empty utterance does
 * it. Only once, and not with Piper: in Firefox even an empty utterance
 * cracks (the system voice opens and closes the output).
 */
function unlockSpeech() {
  if (speechUnlocked || piperReady() || !('speechSynthesis' in window)) return
  speechUnlocked = true
  speechSynthesis.speak(new SpeechSynthesisUtterance(''))
}

// Any tap on the page allows sound (not only the button).
if (typeof document !== 'undefined') {
  document.addEventListener(
    'pointerdown',
    () => {
      if (ctx?.state === 'suspended' || blocked) unblock()
    },
    true,
  )
  if (isSpeaker()) {
    storedRead.then(() => {
      if (piperReady()) warmUp()
    })
    // Can't know yet whether sound is allowed: ask for a tap until it runs.
    setTimeout(() => {
      if (audio().state !== 'running') setBlocked(true)
    }, 500)
  }
}

// --- the screen stays on while this is a speaker ---

/** @type {WakeLockSentinel | null} */
let lock = null
async function wakeLock() {
  try {
    if (isSpeaker() && document.visibilityState === 'visible' && !lock && 'wakeLock' in navigator) {
      lock = await navigator.wakeLock.request('screen')
      lock.addEventListener('release', () => {
        lock = null
      })
    } else if (!isSpeaker() && lock) {
      await lock.release()
      lock = null
    }
  } catch {
    // not allowed (battery saver, no HTTPS on some browsers): the screen may go off
  }
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', wakeLock)
  wakeLock()
}

// --- audio files ---

/** Decoded files by URL (a replaced file has a new URL). @type {Map<string, Promise<AudioBuffer>>} */
const buffers = new Map()

/** @param {string} url */
export function buffer(url) {
  let b = buffers.get(url)
  if (!b) {
    b = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`${url}: ${r.status}`)
        return r.arrayBuffer()
      })
      .then((data) => audio().decodeAudioData(data))
    b.catch(() => buffers.delete(url))
    buffers.set(url, b)
  }
  return b
}

/** Decodes the files the profiles use, so the first announcement is not late. */
function preload() {
  if (!config) return
  for (const c of config.clips) buffer(c.url).catch(() => {})
}

/** Shortest fade at the start and end of a clip, against clicks. */
const EDGE_S = 0.005

/** Something that plays and can be stopped. @typedef {{stop: () => void}} Playing */
/** @type {Set<Playing>} */
const playing = new Set()

/**
 * Plays an audio file with its cut, volume and fades. `when`: AudioContext
 * time to start at (0: now). Resolves when it is over (or missing).
 * `from`: the editor's preview plays from there, ignoring the cut.
 * @param {string} name @param {number} [when] @param {{from?: number, meta?: import('./types').ClipMeta, url?: string}} [opts]
 */
export async function playClip(name, when = 0, opts = {}) {
  const clip = clipOf(name)
  const url = opts.url ?? clip?.url
  if (!url) {
    console.warn('announce: no audio file', name)
    return
  }
  const meta = opts.meta ?? clip?.meta
  let buf
  try {
    buf = await buffer(url)
  } catch (e) {
    console.warn('announce', e)
    return
  }
  const c = audio()
  const start = Math.max(0, opts.from ?? meta?.start_s ?? 0)
  const end = Math.min(buf.duration, meta?.end_s ?? buf.duration)
  const length = end - start
  if (length <= 0) return
  const src = c.createBufferSource()
  src.buffer = buf
  const gain = c.createGain()
  const level = Math.pow(10, (meta?.gain_db ?? 0) / 20)
  const t0 = Math.max(when, c.currentTime)
  // A start time already past: start later in the file, so the rest stays in time.
  const late = when > 0 ? Math.max(0, c.currentTime - when) : 0
  const g = gain.gain
  const rest = length - late
  // Always a few ms of fade at both ends: a cut (or a late start) mid-wave
  // jumps from silence to full level, which clicks (Firefox most of all).
  const fadeIn = Math.min(Math.max(opts.from == null ? (meta?.fade_in_s ?? 0) : 0, EDGE_S), rest / 2)
  const fadeOut = Math.min(Math.max(meta?.fade_out_s ?? 0, EDGE_S), rest / 2)
  g.setValueAtTime(0, t0)
  g.linearRampToValueAtTime(level, t0 + fadeIn)
  g.setValueAtTime(level, t0 + rest - fadeOut)
  g.linearRampToValueAtTime(0, t0 + rest)
  src.connect(gain).connect(c.destination)
  if (late >= length) return
  return new Promise((resolve) => {
    /** @type {Playing} */
    const p = {
      stop: () => {
        try {
          // fade out briefly instead of cutting off (that clicks too)
          const now = c.currentTime
          g.cancelScheduledValues(now)
          g.setValueAtTime(g.value, now)
          g.linearRampToValueAtTime(0, now + EDGE_S)
          src.stop(now + EDGE_S)
        } catch {
          // not started yet
        }
      },
    }
    playing.add(p)
    src.onended = () => {
      playing.delete(p)
      resolve(undefined)
    }
    src.start(t0, start + late, length - late)
  })
}

// --- speech ---

/** The voice of a profile on this device. @param {Voice | undefined} v */
function pickVoice(v) {
  if (!('speechSynthesis' in window)) return null
  const voices = speechSynthesis.getVoices()
  return (
    (v?.name && voices.find((x) => x.name === v.name)) ||
    voices.find((x) => x.lang.toLowerCase().startsWith('de') && x.default) ||
    voices.find((x) => x.lang.toLowerCase().startsWith('de')) ||
    null
  )
}

/** The voices of this device, German ones first. */
export function voices() {
  if (!('speechSynthesis' in window)) return []
  const all = speechSynthesis.getVoices()
  const de = (/** @type {SpeechSynthesisVoice} */ x) => x.lang.toLowerCase().startsWith('de')
  return [...all.filter(de), ...all.filter((x) => !de(x))]
}

/** @param {() => void} cb */
export function onVoicesChanged(cb) {
  if (!('speechSynthesis' in window)) return () => {}
  speechSynthesis.addEventListener('voiceschanged', cb)
  return () => speechSynthesis.removeEventListener('voiceschanged', cb)
}

/** Speaks a text: with Piper if this device is set to it, else with the
 * system's voice (also when Piper fails).
 * @param {string} text @param {Voice | undefined} v @returns {Promise<void>} */
async function speak(text, v) {
  if (piperReady()) {
    try {
      await speakPiper(text, v)
      return
    } catch (e) {
      console.warn('Piper, nehme die Systemstimme:', e)
    }
  }
  return speakSystem(text, v)
}

/** Computed speech by text, rate and voice (names and phrases come again and again). @type {Map<string, Promise<AudioBuffer>>} */
const speechCache = new Map()
const SPEECH_CACHE_MAX = 80

/** Speech for one part, from the cache or computed. @param {string} part @param {number} rate */
function speechBuffer(part, rate) {
  const key = `${voiceId()}|${rate}|${part}`
  let b = speechCache.get(key)
  if (b) {
    // most recently used last
    speechCache.delete(key)
    speechCache.set(key, b)
    return b
  }
  b = synth(part, rate).then(({ pcm, sampleRate }) => {
    const buf = audio().createBuffer(1, pcm.length, sampleRate)
    buf.copyToChannel(/** @type {Float32Array<ArrayBuffer>} */ (pcm), 0)
    return buf
  })
  b.catch(() => speechCache.delete(key))
  speechCache.set(key, b)
  while (speechCache.size > SPEECH_CACHE_MAX) speechCache.delete(/** @type {string} */ (speechCache.keys().next().value))
  return b
}

/** Computes a text ahead (start announcement), so it plays on time. @param {string} text @param {Voice | undefined} v */
function prepareSpeech(text, v) {
  if (!piperReady()) return
  for (const part of splitText(text)) speechBuffer(part, v?.rate ?? 1).catch(() => {})
}

/**
 * Speaks with Piper: all parts are asked for at once (the worker does one
 * after the other), each plays as soon as it is there and the one before
 * has ended.
 * @param {string} text @param {Voice | undefined} v
 */
async function speakPiper(text, v) {
  const gen = generation
  const c = audio()
  const rate = v?.rate ?? 1
  const level = v?.volume ?? 1
  const buffers = splitText(text).map((part) => speechBuffer(part, rate))
  let at = 0
  /** @type {Promise<void>} */
  let last = Promise.resolve()
  for (const b of buffers) {
    const buf = await b
    if (gen !== generation) return
    const t0 = Math.max(at, c.currentTime + 0.02)
    last = playBuffer(buf, t0, level)
    at = t0 + buf.duration
  }
  await last
}

/**
 * Plays a buffer at `t0` (AudioContext time) with 5 ms fades at both ends;
 * resolves when it is over (or stopped).
 * @param {AudioBuffer} buf @param {number} t0 @param {number} level @returns {Promise<void>}
 */
function playBuffer(buf, t0, level) {
  const c = audio()
  const src = c.createBufferSource()
  src.buffer = buf
  const gain = c.createGain()
  const g = gain.gain
  const edge = Math.min(EDGE_S, buf.duration / 2)
  g.setValueAtTime(0, t0)
  g.linearRampToValueAtTime(level, t0 + edge)
  g.setValueAtTime(level, t0 + buf.duration - edge)
  g.linearRampToValueAtTime(0, t0 + buf.duration)
  src.connect(gain).connect(c.destination)
  return new Promise((resolve) => {
    /** @type {Playing} */
    const p = {
      stop: () => {
        try {
          const now = c.currentTime
          g.cancelScheduledValues(now)
          g.setValueAtTime(g.value, now)
          g.linearRampToValueAtTime(0, now + EDGE_S)
          src.stop(now + EDGE_S)
        } catch {
          // not started yet
        }
      },
    }
    playing.add(p)
    src.onended = () => {
      playing.delete(p)
      resolve()
    }
    src.start(t0)
  })
}

/** @param {string} text @param {Voice | undefined} v @returns {Promise<void>} */
function speakSystem(text, v) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window)) return resolve()
    const u = new SpeechSynthesisUtterance(text)
    const voice = pickVoice(v)
    if (voice) u.voice = voice
    u.lang = voice?.lang ?? 'de-DE'
    u.rate = v?.rate ?? 1
    u.pitch = v?.pitch ?? 1
    u.volume = v?.volume ?? 1
    /** @type {Playing} */
    const p = { stop: () => speechSynthesis.cancel() }
    playing.add(p)
    const done = () => {
      playing.delete(p)
      clearTimeout(guard)
      resolve()
    }
    // Some browsers never fire `end` (Chrome on long queues): don't hang.
    const guard = setTimeout(done, 1500 + text.length * 150)
    u.onend = done
    u.onerror = done
    speechSynthesis.speak(u)
  })
}

/** Plays parts one after the other. `stopped()`: give up between parts.
 * @param {Part[]} parts @param {Voice | undefined} voice @param {() => boolean} [stopped] */
async function playParts(parts, voice, stopped = () => false) {
  for (const part of parts) {
    if (stopped()) return
    if ('clip' in part) await playClip(part.clip)
    else await speak(part.text, voice)
  }
}

// --- the queue ---

/** @type {{parts: Part[], voice: Voice | undefined}[]} */
const queue = []
let busy = false
/** Counts `stopAll`: a running queue notices it was stopped. */
let generation = 0
/** Timers of the start announcement. @type {ReturnType<typeof setTimeout>[]} */
let timers = []

/** Stops everything: queue, what is playing, a start announcement. */
export function stopAll() {
  generation++
  queue.length = 0
  for (const t of timers) clearTimeout(t)
  timers = []
  for (const p of [...playing]) p.stop()
  playing.clear()
  // Only if it speaks: Firefox may touch the output (crack) even for nothing.
  if ('speechSynthesis' in window && (speechSynthesis.speaking || speechSynthesis.pending)) speechSynthesis.cancel()
}

/** @param {Part[]} parts @param {Voice | undefined} voice */
function enqueue(parts, voice) {
  if (!parts.length) return
  queue.push({ parts, voice })
  if (!busy) next()
}

async function next() {
  const item = queue.shift()
  if (!item) {
    busy = false
    return
  }
  busy = true
  const gen = generation
  try {
    await playParts(item.parts, item.voice, () => gen !== generation)
  } catch (e) {
    console.warn('announce', e)
  }
  next()
}

// --- messages from the server ---

/**
 * @typedef {object} AnnounceMessage
 * @property {string} [event]
 * @property {number} [variant]
 * @property {Record<string, unknown>} [vars]
 * @property {string} [profile]
 * @property {Part[]} [parts]
 * @property {boolean} [interrupt]
 * @property {number} [start_us]
 * @property {number} [countdown_s]
 */

/** An `announce` message. `late`: µs it arrived late (a backlog after the screen lock). @param {AnnounceMessage} msg @param {number} late */
export function announce(msg, late) {
  if (!isSpeaker()) return
  if (msg.event === 'race_start') {
    // A timeline: what is still ahead is played.
    if (msg.interrupt) stopAll()
    startTimeline(msg)
    return
  }
  if (late > 2_000_000) return
  if (msg.interrupt) stopAll()
  const profile = profileOf(msg.profile)
  if (msg.parts) {
    enqueue(msg.parts, profile?.voice)
    return
  }
  const texts = profile?.events[msg.event ?? '']
  const template = texts?.variants[msg.variant ?? 0] ?? texts?.variants[0]
  if (!template) return
  enqueue(render(template, msg.vars ?? {}), profile?.voice)
}

/** `announce_stop`. */
export function announceStop() {
  if (isSpeaker()) stopAll()
}

/** The start announcement: each item at its time. @param {AnnounceMessage} msg */
function startTimeline(msg) {
  const profile = profileOf(msg.profile)
  const items = profile?.start.variants[msg.variant ?? 0] ?? profile?.start.variants[0]
  if (!items || msg.start_us == null) return
  scheduleItems(items, msg.start_us, msg.countdown_s ?? 0, profile?.voice, msg.vars ?? {}, serverNow)
}

/**
 * Plans the items of a start announcement. `startUs` in the clock of `now`.
 * Items before the countdown are left out (the server made the countdown
 * long enough for those that may extend it).
 * @param {import('./types').StartItem[]} items @param {number} startUs @param {number} countdownS
 * @param {Voice | undefined} voice @param {Record<string, unknown>} vars @param {() => number} now
 */
function scheduleItems(items, startUs, countdownS, voice, vars, now) {
  const c = audio()
  const gen = generation
  const delayUs = getDelayMs() * 1000 + (c.outputLatency || 0) * 1e6
  for (const it of items) {
    const parts = render(it.say, { countdown: countdownS, ...vars })
    if (!parts.length) continue
    for (const part of parts) if ('text' in part) prepareSpeech(part.text, voice)
    const first = parts[0]
    let begin = it.at_s
    if ('clip' in first) {
      const m = clipOf(first.clip)?.meta
      if (m?.marker_s != null) begin -= Math.max(0, m.marker_s - m.start_s)
    }
    // A little slack: an item exactly at the countdown's beginning stays.
    if (begin < -countdownS - 0.05) continue
    const atUs = startUs + begin * 1e6 - delayUs
    const inUs = atUs - now()
    // Long past (arrived late): left out.
    if (inUs < -500_000) continue
    if ('clip' in first) {
      // Audio files start exactly (Web Audio), the rest follows.
      const when = c.currentTime + Math.max(0, inUs) / 1e6
      const rest = parts.slice(1)
      // Started a little early so the decoding is done in time.
      timers.push(
        setTimeout(
          () => {
            if (gen !== generation) return
            playClip(first.clip, when).then(() => {
              if (gen === generation) playParts(rest, voice, () => gen !== generation)
            })
          },
          Math.max(0, inUs / 1000 - 300),
        ),
      )
    } else {
      timers.push(
        setTimeout(
          () => {
            if (gen === generation) playParts(parts, voice, () => gen !== generation)
          },
          Math.max(0, inUs / 1000),
        ),
      )
    }
  }
}

// --- samples in this browser (settings), speaker or not ---

/** Plays a template here with sample values. @param {string} template @param {Record<string, unknown>} vars @param {Voice | undefined} voice */
export function previewTemplate(template, vars, voice) {
  unblock()
  stopAll()
  enqueue(render(template, vars), voice)
}

/** Plays a start announcement here as if a race started in `countdownS` seconds.
 * @param {import('./types').StartItem[]} items @param {number} countdownS @param {Voice | undefined} voice */
export function previewStart(items, countdownS, voice) {
  unblock()
  stopAll()
  const now = () => Date.now() * 1000
  // The mark of the earliest item that may extend decides the countdown, as on the server.
  let lead = 0
  for (const it of items) {
    if (!it.extend) continue
    const parts = render(it.say, {})
    const first = parts[0]
    let begin = it.at_s
    if (first && 'clip' in first) {
      const m = clipOf(first.clip)?.meta
      if (m?.marker_s != null) begin -= Math.max(0, m.marker_s - m.start_s)
    }
    lead = Math.max(lead, -begin)
  }
  const countdown = Math.max(countdownS, Math.ceil(lead - 0.001))
  scheduleItems(items, now() + countdown * 1e6, countdown, voice, {}, now)
  return countdown
}
