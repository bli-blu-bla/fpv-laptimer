// @ts-check
// Speech computed in the browser with Piper, instead of the system's voice
// (speechSynthesis). Firefox clicks at the end of each utterance of its
// system voice; Piper's audio is played with Web Audio (announcer.js), with
// short fades, and does not. Also: every speaker sounds the same.
//
// Per device (localStorage): engine "system" or "piper" and the voice. The
// voices come from the laptimer (`/api/voices`, server/src/voices.rs); a
// device downloads one once (~63 MB) and keeps it in IndexedDB (works over
// plain HTTP, unlike the Cache API or OPFS). The computing happens in a
// worker (`ttsWorker.js`), one sentence part after the other.

import { useSyncExternalStore } from 'react'

const KEY = 'laptimer.tts'
const DB_NAME = 'laptimer-tts'
const STORE = 'voices'

/** @typedef {{engine: 'system' | 'piper', voice: string}} TtsChoice */
/** @typedef {{id: string, size: number}} StoredVoice */
/** @typedef {{id: string, loaded: number, total: number}} Progress */

/** @typedef {{choice: TtsChoice, stored: StoredVoice[], download: Progress | null, error: string, loading: boolean}} TtsState */

/** @type {TtsState} */
let state = { choice: readChoice(), stored: [], download: null, error: '', loading: false }
const listeners = new Set()

/** @param {Partial<TtsState>} patch */
function set(patch) {
  state = { ...state, ...patch }
  for (const cb of listeners) cb()
}

/** The state for the settings page, kept current. */
export function useTts() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => state,
  )
}

/** @returns {TtsChoice} */
function readChoice() {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return { engine: c.engine === 'piper' ? 'piper' : 'system', voice: typeof c.voice === 'string' ? c.voice : '' }
  } catch {
    return { engine: 'system', voice: '' }
  }
}

/** @param {Partial<TtsChoice>} patch */
export function setChoice(patch) {
  const choice = { ...state.choice, ...patch }
  try {
    localStorage.setItem(KEY, JSON.stringify(choice))
  } catch {
    // private window: until the page is reloaded
  }
  set({ choice, error: '' })
  if (piperReady()) warmUp()
}

/** Piper is chosen and its voice is on this device: speak with it. */
export function piperReady() {
  const { engine, voice } = state.choice
  return engine === 'piper' && state.stored.some((v) => v.id === voice)
}

// --- IndexedDB: the voices on this device ---

/** @type {Promise<IDBDatabase> | null} */
let dbPromise = null
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' })
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    dbPromise.catch(() => {
      dbPromise = null
    })
  }
  return dbPromise
}

/**
 * @template T
 * @param {IDBTransactionMode} mode @param {(s: IDBObjectStore) => IDBRequest<T>} fn @returns {Promise<T>}
 */
async function tx(mode, fn) {
  const d = await db()
  return new Promise((resolve, reject) => {
    const req = fn(d.transaction(STORE, mode).objectStore(STORE))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Reads which voices this device has (keys and sizes, not the models). */
export async function refreshStored() {
  try {
    /** @type {StoredVoice[]} */
    const list = []
    const d = await db()
    await new Promise((resolve, reject) => {
      const req = d.transaction(STORE).objectStore(STORE).openCursor()
      req.onsuccess = () => {
        const cur = req.result
        if (!cur) return resolve(undefined)
        list.push({ id: cur.value.id, size: cur.value.size })
        cur.continue()
      }
      req.onerror = () => reject(req.error)
    })
    set({ stored: list })
  } catch (e) {
    set({ error: `Speicher im Browser nicht verfügbar: ${e}` })
  }
}

/** Downloads a voice from the laptimer onto this device. @param {string} id */
export async function downloadVoice(id) {
  if (state.download) return
  set({ download: { id, loaded: 0, total: 0 }, error: '' })
  try {
    const base = `/api/voices/files/${encodeURIComponent(id)}`
    const config = await fetch(`${base}.onnx.json`).then((r) => {
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
      return r.json()
    })
    const res = await fetch(`${base}.onnx`)
    if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText}`)
    const total = Number(res.headers.get('content-length')) || 0
    const reader = res.body.getReader()
    /** @type {Uint8Array[]} */
    const chunks = []
    let loaded = 0
    let shown = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      loaded += value.length
      // Not on every chunk: that re-renders the page thousands of times.
      if (loaded - shown > 512 * 1024) {
        shown = loaded
        set({ download: { id, loaded, total } })
      }
    }
    const model = new Blob(/** @type {BlobPart[]} */ (chunks))
    await tx('readwrite', (s) => s.put({ id, model, config, size: model.size, stored_at: Date.now() }))
    await refreshStored()
    // The first voice: use it.
    if (!state.choice.voice || !state.stored.some((v) => v.id === state.choice.voice)) setChoice({ voice: id })
  } catch (e) {
    set({ error: `Download fehlgeschlagen: ${e instanceof Error ? e.message : e}` })
  } finally {
    set({ download: null })
  }
}

/** @param {string} id */
export async function removeVoice(id) {
  await tx('readwrite', (s) => s.delete(id))
  if (loadedId === id) {
    worker?.terminate()
    worker = null
    loadedId = ''
  }
  await refreshStored()
}

// --- the worker ---

/** @type {Worker | null} */
let worker = null
/** The voice in the worker. */
let loadedId = ''
/** @type {Promise<void> | null} */
let loading = null
let nextReq = 1
/** @type {Map<number, {resolve: (r: {pcm: Float32Array, sampleRate: number}) => void, reject: (e: Error) => void}>} */
const pending = new Map()
/** @type {{resolve: () => void, reject: (e: Error) => void} | null} */
let loadWait = null

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./ttsWorker.js', import.meta.url), { type: 'module' })
    worker.onmessage = (e) => {
      const m = e.data
      if (m.type === 'loaded') {
        loadWait?.resolve()
        loadWait = null
      } else if (m.type === 'audio') {
        pending.get(m.req)?.resolve({ pcm: m.pcm, sampleRate: m.sampleRate })
        pending.delete(m.req)
      } else if (m.type === 'error') {
        const err = new Error(m.message)
        if (m.req != null) {
          pending.get(m.req)?.reject(err)
          pending.delete(m.req)
        } else {
          loadWait?.reject(err)
          loadWait = null
        }
      }
    }
    worker.onerror = (e) => {
      const err = new Error(e.message || 'Piper-Worker abgestürzt')
      loadWait?.reject(err)
      loadWait = null
      for (const p of pending.values()) p.reject(err)
      pending.clear()
      worker = null
      loadedId = ''
    }
  }
  return worker
}

/** Loads the chosen voice into the worker (once). */
async function ensureVoice() {
  const id = state.choice.voice
  if (loadedId === id) return
  if (loading) return loading
  loading = (async () => {
    set({ loading: true })
    try {
      const v = await tx('readonly', (s) => s.get(id))
      if (!v) throw new Error(`Stimme ${id} ist nicht auf diesem Gerät`)
      const model = await /** @type {Blob} */ (v.model).arrayBuffer()
      const w = getWorker()
      await new Promise((resolve, reject) => {
        loadWait = { resolve: () => resolve(undefined), reject }
        w.postMessage({ type: 'load', id, model, config: v.config }, [model])
      })
      loadedId = id
    } finally {
      loading = null
      set({ loading: false })
    }
  })()
  return loading
}

/** Loads the voice now, so the first announcement is not late. */
export function warmUp() {
  ensureVoice().catch((e) => set({ error: `Piper: ${e.message}` }))
}

/**
 * Computes speech for a text (one part; see `splitText`).
 * @param {string} text @param {number} rate
 * @returns {Promise<{pcm: Float32Array, sampleRate: number}>}
 */
export async function synth(text, rate) {
  await ensureVoice()
  const w = getWorker()
  const req = nextReq++
  return new Promise((resolve, reject) => {
    pending.set(req, { resolve, reject })
    w.postMessage({ type: 'say', req, text, rate })
  })
}

/** The voice used now (part of a cache key). */
export function voiceId() {
  return state.choice.voice
}

/**
 * Splits a text into parts that are computed one after the other, so the
 * first can play while the next is computed: after . ! ? ; : and after a
 * comma followed by a space ("13,7" stays whole).
 * @param {string} text
 */
export function splitText(text) {
  return text
    .split(/(?<=[.!?;:])\s+|(?<=,)\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Which voices this device has, read once at the start (`announcer.js` waits for it). */
export const storedRead = typeof window !== 'undefined' && 'indexedDB' in window ? refreshStored() : Promise.resolve()
