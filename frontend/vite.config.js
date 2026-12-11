import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Piper in the browser (src/tts.js, src/ttsWorker.js) loads its runtime at
// run time from /tts/: onnxruntime-web and the phonemizer (espeak-ng as
// WebAssembly). Copied from node_modules into public/tts (not in git), so
// the Pi serves them itself (no internet at the field). The phonemizer is
// an Emscripten script without exports: it gets one, to be imported in the
// module worker.
function ttsRuntime() {
  return {
    name: 'tts-runtime',
    buildStart() {
      const out = new URL('./public/tts/', import.meta.url)
      mkdirSync(out, { recursive: true })
      const ort = new URL('./node_modules/onnxruntime-web/dist/', import.meta.url)
      for (const f of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
        copyFileSync(new URL(f, ort), new URL(f, out))
      }
      const piper = new URL('./node_modules/@diffusionstudio/piper-wasm/build/', import.meta.url)
      for (const f of ['piper_phonemize.wasm', 'piper_phonemize.data']) {
        copyFileSync(new URL(f, piper), new URL(f, out))
      }
      const js = readFileSync(new URL('piper_phonemize.js', piper), 'utf8')
      writeFileSync(new URL('piper_phonemize.mjs', out), `${js}\nexport default createPiperPhonemize\n`)
    },
  }
}

// During development (`npm run dev`) the page comes from Vite and the API
// from the laptimer server (`laptimer serve`, port 5800).
export default defineConfig({
  plugins: [react(), ttsRuntime()],
  server: {
    host: true, // also reachable from phones in the network
    proxy: {
      '/api': 'http://localhost:5800',
      '/ws': { target: 'ws://localhost:5800', ws: true },
    },
  },
})
