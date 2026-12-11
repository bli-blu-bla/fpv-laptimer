// @ts-nocheck
// Piper in a worker (`tts.js` starts it): text → phonemes (espeak-ng as
// WebAssembly, piper_phonemize) → phoneme ids (the voice's own table) →
// the voice model (onnxruntime-web) → samples. In a worker so the page
// stays smooth while it computes (a few hundred ms per sentence).
//
// The runtime comes from /tts/ (copied there by vite.config.js) and is
// imported at run time, not bundled.
//
// Messages in:  {type: 'load', id, model: ArrayBuffer, config}
//               {type: 'say', req, text, rate}
// Messages out: {type: 'loaded', id} | {type: 'audio', req, pcm, sampleRate}
//               | {type: 'error', req?, message}

const BASE = '/tts/'

/** onnxruntime-web, loaded once. */
let ortPromise = null
function loadOrt() {
  if (!ortPromise) {
    ortPromise = import(/* @vite-ignore */ `${BASE}ort.wasm.min.mjs`).then((ort) => {
      ort.env.wasm.wasmPaths = BASE
      // Several threads need a cross-origin isolated page (HTTPS and extra
      // headers); the Pi serves plain HTTP: one thread.
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1
      return ort
    })
  }
  return ortPromise
}

/** The phonemizer (Emscripten), created once; its `main` is called per text. */
let phonemizerPromise = null
/** What the phonemizer printed last (its result is one JSON line). */
let printed = ''
function loadPhonemizer() {
  if (!phonemizerPromise) {
    phonemizerPromise = (async () => {
      const [mod, wasm, data] = await Promise.all([
        import(/* @vite-ignore */ `${BASE}piper_phonemize.mjs`),
        fetch(`${BASE}piper_phonemize.wasm`).then(ok).then((r) => r.arrayBuffer()),
        fetch(`${BASE}piper_phonemize.data`).then(ok).then((r) => r.arrayBuffer()),
      ])
      return mod.default({
        wasmBinary: wasm,
        // espeak-ng's data (all languages, 18 MB), already loaded above.
        getPreloadedPackage: () => data,
        print: (s) => {
          printed = s
        },
        printErr: (s) => console.warn('piper_phonemize:', s),
      })
    })()
    phonemizerPromise.catch(() => {
      phonemizerPromise = null
    })
  }
  return phonemizerPromise
}

/** @param {Response} r */
function ok(r) {
  if (!r.ok) throw new Error(`${r.url}: ${r.status}`)
  return r
}

/** The loaded voice: {id, session, config}. */
let voice = null

async function load(id, model, config) {
  const ort = await loadOrt()
  await loadPhonemizer()
  if (voice?.id === id) return
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] })
  voice = { id, session, config }
}

/** Phonemes of a text, as the phonemizer's list of symbols. */
async function phonemes(text, lang) {
  const ph = await loadPhonemizer()
  printed = ''
  ph.callMain(['-l', lang, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data'])
  if (!printed) throw new Error('Phonemizer lieferte nichts')
  return JSON.parse(printed).phonemes.flat()
}

/**
 * Phonemes → ids with the voice's table, as Piper does it: "^" first, "_"
 * after each phoneme, "$" last. Voices from Piper 1.5 on know diphthongs
 * ("aɪ") as one symbol (`vowel_clusters`); the phonemizer gives them
 * apart, so they are joined here. Unknown symbols are left out.
 */
function phonemeIds(list, config) {
  const map = config.phoneme_id_map
  const clusters = new Set((config.vowel_clusters ?? []).map((c) => c.join('')))
  const pad = map._ ?? [0]
  const ids = [...(map['^'] ?? [1]), ...pad]
  for (let i = 0; i < list.length; i++) {
    let p = list[i]
    const two = p + (list[i + 1] ?? '')
    if (clusters.has(two) && map[two]) {
      p = two
      i++
    }
    if (!map[p]) continue
    ids.push(...map[p], ...pad)
  }
  ids.push(...(map.$ ?? [2]))
  return ids
}

async function say(text, rate) {
  if (!voice) throw new Error('Keine Stimme geladen')
  const ort = await loadOrt()
  const { session, config } = voice
  const ids = phonemeIds(await phonemes(text, config.espeak?.voice ?? 'de'), config)
  const inf = config.inference ?? {}
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor(
      'float32',
      Float32Array.from([inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / (rate || 1), inf.noise_w ?? 0.8]),
      [3],
    ),
  }
  if (config.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(config.default_speaker_id ?? 0)]), [1])
  const out = await session.run(feeds)
  return { pcm: Float32Array.from(out.output.data), sampleRate: config.audio.sample_rate }
}

// One after the other: the phonemizer and the session are not reentrant.
let chain = Promise.resolve()
self.onmessage = (e) => {
  const msg = e.data
  chain = chain.then(async () => {
    try {
      if (msg.type === 'load') {
        await load(msg.id, msg.model, msg.config)
        self.postMessage({ type: 'loaded', id: msg.id })
      } else if (msg.type === 'say') {
        const { pcm, sampleRate } = await say(msg.text, msg.rate)
        self.postMessage({ type: 'audio', req: msg.req, pcm, sampleRate }, [pcm.buffer])
      }
    } catch (err) {
      self.postMessage({ type: 'error', req: msg.req, id: msg.id, message: String(err?.message ?? err) })
    }
  })
}
