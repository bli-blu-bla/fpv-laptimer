// @ts-check
// A simple editor for one audio file: the waveform with the cut (beginning
// and end, drag the handles), the start mark (the point that falls on the
// start signal, e.g. the first "Los"), volume (with "Angleichen": loudest
// point to −1 dB) and fades. Nothing changes the file: the settings are
// saved next to it (`PUT /api/audio/files/{name}/meta`) and applied when it
// is played.
//
// Tap on the waveform: puts the cursor there (and plays from there with
// "Ab Cursor"); the buttons set beginning, end or mark at the cursor.
// Zoom: +/− around the cursor, the slider below moves the view.

import { useEffect, useRef, useState } from 'react'
import {
  ArrowCounterClockwiseIcon,
  FlagIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
  PlayIcon,
  StopIcon,
  WaveformIcon,
} from '@phosphor-icons/react'
import { api } from '../api.js'
import { audio, buffer, unblock } from '../announcer.js'
import Dialog from './Dialog.jsx'

/** @typedef {import('../types').ClipMeta} ClipMeta */

const HEIGHT = 160
/** How close (px) a tap must be to grab a handle. */
const GRAB_PX = 10

/** @param {number} s */
const sec = (s) => `${s.toFixed(2).replace('.', ',')} s`

/** @param {{clip: import('../types').Clip, onClose: () => void}} props */
export default function AudioEditor({ clip, onClose }) {
  const [buf, setBuf] = useState(/** @type {AudioBuffer | null} */ (null))
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const m = clip.meta
  const [start, setStart] = useState(m.start_s)
  const [end, setEnd] = useState(/** @type {number | null} */ (m.end_s))
  const [marker, setMarker] = useState(/** @type {number | null} */ (m.marker_s))
  const [gain, setGain] = useState(m.gain_db)
  const [fadeIn, setFadeIn] = useState(m.fade_in_s)
  const [fadeOut, setFadeOut] = useState(m.fade_out_s)
  const [cursor, setCursor] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [viewFrom, setViewFrom] = useState(0)
  const [play, setPlay] = useState(/** @type {{t0: number, from: number, to: number, src: AudioBufferSourceNode} | null} */ (null))
  const [head, setHead] = useState(/** @type {number | null} */ (null))
  const canvas = useRef(/** @type {HTMLCanvasElement | null} */ (null))
  const wrap = useRef(/** @type {HTMLDivElement | null} */ (null))
  const [width, setWidth] = useState(800)
  /** Which handle is being dragged. */
  const drag = useRef(/** @type {'start' | 'end' | 'marker' | null} */ (null))

  useEffect(() => {
    buffer(clip.url).then(setBuf, (e) => setLoadError(String(e.message ?? e)))
  }, [clip.url])

  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(Math.max(200, Math.floor(el.clientWidth))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const duration = buf?.duration ?? 0
  const endS = end ?? duration
  const span = duration / zoom
  const from = Math.max(0, Math.min(viewFrom, duration - span))
  /** Seconds → x (px). @param {number} t */
  const x = (t) => ((t - from) / span) * width
  /** x (px) → seconds. @param {number} px */
  const t = (px) => Math.max(0, Math.min(duration, from + (px / width) * span))

  // Draw the waveform and the marks.
  useEffect(() => {
    const c = canvas.current
    if (!c || !buf) return
    const dpr = window.devicePixelRatio || 1
    c.width = width * dpr
    c.height = HEIGHT * dpr
    const g = c.getContext('2d')
    if (!g) return
    g.scale(dpr, dpr)
    g.clearRect(0, 0, width, HEIGHT)
    /** @param {number} tt */
    const X = (tt) => ((tt - from) / span) * width
    const data = buf.getChannelData(0)
    const rate = buf.sampleRate
    const level = Math.pow(10, gain / 20)
    const mid = HEIGHT / 2
    const css = getComputedStyle(c)
    const accent = css.getPropertyValue('--accent').trim() || '#ff8a3d'
    for (let px = 0; px < width; px++) {
      const t0 = from + (px / width) * span
      const t1 = from + ((px + 1) / width) * span
      const i0 = Math.floor(t0 * rate)
      const i1 = Math.max(i0 + 1, Math.floor(t1 * rate))
      let lo = 0
      let hi = 0
      // Many samples per pixel: look at every few (enough for the picture).
      const stepN = Math.max(1, Math.floor((i1 - i0) / 200))
      for (let i = i0; i < i1 && i < data.length; i += stepN) {
        const v = data[i]
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
      const inside = t0 >= start && t0 <= endS
      // Fades shrink what is heard.
      let f = 1
      if (inside && fadeIn > 0 && t0 < start + fadeIn) f = (t0 - start) / fadeIn
      if (inside && fadeOut > 0 && t0 > endS - fadeOut) f = Math.min(f, (endS - t0) / fadeOut)
      const k = inside ? level * f : 1
      g.fillStyle = inside ? (Math.max(-lo, hi) * k > 1 ? '#ff6b6b' : '#b2b6ca') : '#3f424d'
      const top = mid - Math.min(1, hi * k) * mid
      const bottom = mid - Math.max(-1, lo * k) * mid
      g.fillRect(px, top, 1, Math.max(1, bottom - top))
    }
    // Cut handles.
    g.fillStyle = 'rgba(22, 24, 38, 0.55)'
    g.fillRect(0, 0, Math.max(0, X(start)), HEIGHT)
    g.fillRect(X(endS), 0, Math.max(0, width - X(endS)), HEIGHT)
    g.strokeStyle = '#e9e9ed'
    g.lineWidth = 2
    for (const h of [start, endS]) {
      g.beginPath()
      g.moveTo(X(h), 0)
      g.lineTo(X(h), HEIGHT)
      g.stroke()
    }
    // Start mark.
    if (marker != null) {
      g.strokeStyle = accent
      g.lineWidth = 2
      g.beginPath()
      g.moveTo(X(marker), 0)
      g.lineTo(X(marker), HEIGHT)
      g.stroke()
      g.fillStyle = accent
      g.beginPath()
      g.moveTo(X(marker), 0)
      g.lineTo(X(marker) + 12, 7)
      g.lineTo(X(marker), 14)
      g.fill()
    }
    // Cursor and playhead.
    g.strokeStyle = '#7b9cff'
    g.lineWidth = 1
    g.setLineDash([4, 3])
    g.beginPath()
    g.moveTo(X(cursor), 0)
    g.lineTo(X(cursor), HEIGHT)
    g.stroke()
    g.setLineDash([])
    if (head != null) {
      g.strokeStyle = '#5fd38a'
      g.beginPath()
      g.moveTo(X(head), 0)
      g.lineTo(X(head), HEIGHT)
      g.stroke()
    }
  }, [buf, width, from, span, start, endS, marker, gain, fadeIn, fadeOut, cursor, head])

  // The playhead follows the playback.
  useEffect(() => {
    if (!play) return
    let raf = 0
    const tick = () => {
      const pos = play.from + (audio().currentTime - play.t0)
      if (pos >= play.to) {
        setHead(null)
        setPlay(null)
        return
      }
      setHead(pos)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [play])

  useEffect(() => () => play?.src.stop(), [play])

  /** Plays from..to with the volume and fades; `click`: a short click at the start mark.
   * @param {number} a @param {number} b @param {boolean} [click] */
  function playRange(a, b, click = false) {
    if (!buf) return
    unblock()
    play?.src.stop()
    const c = audio()
    const src = c.createBufferSource()
    src.buffer = buf
    const g = c.createGain()
    const level = Math.pow(10, gain / 20)
    const t0 = c.currentTime + 0.05
    const len = b - a
    g.gain.setValueAtTime(level, t0)
    if (fadeIn > 0 && a <= start + 0.001) {
      g.gain.setValueAtTime(0, t0)
      g.gain.linearRampToValueAtTime(level, t0 + Math.min(fadeIn, len))
    }
    if (fadeOut > 0 && b >= endS - 0.001) {
      g.gain.setValueAtTime(level, t0 + Math.max(0, len - fadeOut))
      g.gain.linearRampToValueAtTime(0, t0 + len)
    }
    src.connect(g).connect(c.destination)
    src.start(t0, a, len)
    if (click && marker != null && marker >= a && marker <= b) {
      // A short high beep exactly on the mark: does it sit where the start should be?
      const o = c.createOscillator()
      const og = c.createGain()
      o.frequency.value = 1760
      og.gain.value = 0.3
      o.connect(og).connect(c.destination)
      const at = t0 + (marker - a)
      o.start(at)
      o.stop(at + 0.06)
    }
    setPlay({ t0, from: a, to: b, src })
  }

  function stop() {
    play?.src.stop()
    setPlay(null)
    setHead(null)
  }

  /** @param {React.PointerEvent<HTMLCanvasElement>} e */
  function pos(e) {
    const r = e.currentTarget.getBoundingClientRect()
    return e.clientX - r.left
  }
  /** @param {React.PointerEvent<HTMLCanvasElement>} e */
  function down(e) {
    if (!buf) return
    const px = pos(e)
    const near = (/** @type {number} */ s) => Math.abs(x(s) - px) <= GRAB_PX
    drag.current = marker != null && near(marker) ? 'marker' : near(start) ? 'start' : near(endS) ? 'end' : null
    e.currentTarget.setPointerCapture(e.pointerId)
    if (!drag.current) setCursor(t(px))
  }
  /** @param {React.PointerEvent<HTMLCanvasElement>} e */
  function move(e) {
    if (!drag.current || !buf) return
    const v = t(pos(e))
    if (drag.current === 'start') setStart(Math.min(v, endS - 0.05))
    else if (drag.current === 'end') setEnd(Math.max(v, start + 0.05))
    else setMarker(v)
  }
  function up() {
    drag.current = null
  }

  /** @param {number} f */
  function zoomTo(f) {
    const z = Math.max(1, Math.min(64, f))
    const newSpan = duration / z
    setZoom(z)
    setViewFrom(Math.max(0, Math.min(duration - newSpan, cursor - newSpan / 2)))
  }

  /** Loudest point of the cut to −1 dBFS. */
  function normalize() {
    if (!buf) return
    let peak = 0
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch)
      const i0 = Math.floor(start * buf.sampleRate)
      const i1 = Math.min(d.length, Math.floor(endS * buf.sampleRate))
      for (let i = i0; i < i1; i++) peak = Math.max(peak, Math.abs(d[i]))
    }
    if (peak > 0) setGain(Math.round(Math.max(-30, Math.min(30, -1 - 20 * Math.log10(peak))) * 10) / 10)
  }

  function reset() {
    setStart(0)
    setEnd(null)
    setMarker(null)
    setGain(0)
    setFadeIn(0)
    setFadeOut(0)
  }

  async function save() {
    setSaving(true)
    setError('')
    /** @type {ClipMeta} */
    const meta = {
      start_s: round(start),
      // To the end: stored as "no end", so it stays the end if the file is longer.
      end_s: end == null || end >= duration - 0.005 ? null : round(end),
      marker_s: marker == null ? null : round(marker),
      gain_db: gain,
      fade_in_s: fadeIn,
      fade_out_s: fadeOut,
    }
    try {
      await api(`/audio/files/${encodeURIComponent(clip.name)}/meta`, { method: 'PUT', body: meta })
      onClose()
    } catch (e) {
      setError(/** @type {Error} */ (e).message)
    } finally {
      setSaving(false)
    }
  }

  const markLead = marker != null ? marker - start : null
  return (
    <Dialog
      wide
      title={
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <WaveformIcon size={20} /> [{clip.name}]
        </span>
      }
      onClose={() => {
        stop()
        onClose()
      }}
    >
      {loadError && <p className="error">Lässt sich nicht laden: {loadError}</p>}
      <div ref={wrap} className="wave-wrap">
        <canvas
          ref={canvas}
          className="wave"
          style={{ width: '100%', height: HEIGHT }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
        />
        {!buf && !loadError && <span className="muted wave-loading">Lade …</span>}
      </div>
      {zoom > 1 && (
        <input
          type="range"
          className="wave-pan"
          min={0}
          max={Math.max(0, duration - span)}
          step={span / 100}
          value={from}
          onChange={(e) => setViewFrom(Number(e.target.value))}
          title="Ausschnitt verschieben"
        />
      )}
      <div className="wave-info muted small">
        <span>Länge {sec(duration)}</span>
        <span>Cursor {sec(cursor)}</span>
        <span>
          Ausschnitt {sec(start)} – {sec(endS)}
        </span>
        <span style={{ color: 'var(--accent)' }}>
          {markLead != null ? `Startmarke ${sec(marker ?? 0)} (${sec(markLead)} nach dem Anfang)` : 'Keine Startmarke'}
        </span>
      </div>

      <div className="wave-tools">
        <button className="btn btn-primary" disabled={!buf} onClick={() => (play ? stop() : playRange(start, endS))}>
          {play ? <StopIcon size={16} /> : <PlayIcon size={16} />} {play ? 'Stopp' : 'Abspielen'}
        </button>
        <button className="btn btn-secondary" disabled={!buf} onClick={() => playRange(cursor, endS)}>
          <PlayIcon size={16} /> Ab Cursor
        </button>
        {marker != null && (
          <button className="btn btn-secondary" disabled={!buf} onClick={() => playRange(start, endS, true)} title="Mit einem Piep genau auf der Startmarke">
            <FlagIcon size={16} /> Marke prüfen
          </button>
        )}
        <span className="wave-gap" />
        <button className="btn btn-ghost btn-icon" disabled={zoom >= 64} onClick={() => zoomTo(zoom * 2)} title="Vergrößern (um den Cursor)">
          <MagnifyingGlassPlusIcon size={18} />
        </button>
        <button className="btn btn-ghost btn-icon" disabled={zoom <= 1} onClick={() => zoomTo(zoom / 2)} title="Verkleinern">
          <MagnifyingGlassMinusIcon size={18} />
        </button>
      </div>

      <div className="wave-tools">
        <button className="btn btn-secondary" disabled={!buf} onClick={() => setStart(Math.min(cursor, endS - 0.05))}>
          Anfang hier
        </button>
        <button className="btn btn-secondary" disabled={!buf} onClick={() => setEnd(Math.max(cursor, start + 0.05))}>
          Ende hier
        </button>
        <button className="btn btn-secondary" disabled={!buf} onClick={() => setMarker(cursor)}>
          <FlagIcon size={16} /> Startmarke hier
        </button>
        {marker != null && (
          <button className="btn btn-ghost" onClick={() => setMarker(null)}>
            Marke entfernen
          </button>
        )}
      </div>

      <div className="wave-params">
        <label className="field">
          <span>Lautstärke: {gain > 0 ? '+' : ''}{String(gain).replace('.', ',')} dB</span>
          <input type="range" min={-30} max={30} step={0.5} value={gain} onChange={(e) => setGain(Number(e.target.value))} />
        </label>
        <button className="btn btn-secondary" disabled={!buf} onClick={normalize} title="Den lautesten Punkt im Ausschnitt auf −1 dB">
          Angleichen
        </button>
        <label className="field">
          <span>Einblenden (s)</span>
          <input className="input" type="number" min={0} max={10} step={0.05} value={fadeIn} onChange={(e) => setFadeIn(clampFade(e.target.value))} />
        </label>
        <label className="field">
          <span>Ausblenden (s)</span>
          <input className="input" type="number" min={0} max={10} step={0.05} value={fadeOut} onChange={(e) => setFadeOut(clampFade(e.target.value))} />
        </label>
      </div>

      <span className="muted small">
        Die Datei selbst bleibt unverändert. Die Startmarke wird in einer Startansage auf die Zeit des Teils gelegt (meist 0 = Startsignal); der Countdown wird bei
        Bedarf verlängert, wenn der Teil „verlängert“ hat. Rot im Bild: übersteuert.
      </span>
      {error && <p className="error">{error}</p>}
      <div className="wave-tools">
        <button className="btn btn-primary" disabled={!buf || saving} onClick={save}>
          {saving ? 'Speichert …' : 'Speichern'}
        </button>
        <button className="btn btn-ghost" onClick={reset} title="Ohne Schnitt, Marke, Lautstärke und Blenden">
          <ArrowCounterClockwiseIcon size={16} /> Alles zurück
        </button>
      </div>
    </Dialog>
  )
}

/** @param {number} v */
function round(v) {
  return Math.round(v * 1000) / 1000
}

/** @param {string} v */
function clampFade(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : 0
}
