// @ts-check
// Editing the texts of an announcement profile: the variants of one event
// (one is picked at random each time), and the start announcement (a
// timeline of items relative to the start signal). Variables and audio
// files are inserted where the cursor is.

import { useRef, useState } from 'react'
import { PlayIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react'
import { previewStart, previewTemplate } from '../announcer.js'
import { VAR_LABELS, sampleVars } from '../templates.js'

/**
 * Insert buttons for variables and audio files; they go into the field
 * that had the focus last.
 * @param {{vars: string[], clips: import('../types').Clip[], onInsert: (text: string) => void}} props
 */
function Inserts({ vars, clips, onInsert }) {
  return (
    <div className="tpl-inserts">
      {vars.map((v) => (
        <button key={v} className="tag tpl-var" title={VAR_LABELS[v]} onMouseDown={(e) => e.preventDefault()} onClick={() => onInsert(`{${v}}`)}>
          {`{${v}}`}
        </button>
      ))}
      {clips.length > 0 && (
        <select
          className="input tpl-clip-select"
          value=""
          onChange={(e) => {
            if (e.target.value) onInsert(`[${e.target.value}]`)
          }}
        >
          <option value="">Audiodatei einfügen …</option>
          {clips.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
      )}
    </div>
  )
}

/** Keeps the field focused last and inserts text at its cursor. */
function useInsertTarget() {
  /** @type {React.MutableRefObject<{el: HTMLInputElement, index: number} | null>} */
  const last = useRef(null)
  /** @param {number} index */
  const track = (index) => (/** @type {React.FocusEvent<HTMLInputElement>} */ e) => {
    last.current = { el: e.currentTarget, index }
  }
  /** Inserts into the last field: (index, new text), or null if none. @param {string} text @returns {[number, string] | null} */
  const insert = (text) => {
    const t = last.current
    if (!t) return null
    const { el } = t
    const a = el.selectionStart ?? el.value.length
    const b = el.selectionEnd ?? a
    const value = el.value.slice(0, a) + text + el.value.slice(b)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(a + text.length, a + text.length)
    })
    return [t.index, value]
  }
  return { track, insert }
}

/**
 * The variants of one event.
 * @param {{texts: import('../types').EventTexts, vars: string[], clips: import('../types').Clip[], voice: import('../types').Voice, onChange: (t: import('../types').EventTexts) => void}} props
 */
export function EventEditor({ texts, vars, clips, voice, onChange }) {
  const { track, insert } = useInsertTarget()
  const variants = texts.variants
  /** @param {string[]} v */
  const set = (v) => onChange({ ...texts, variants: v })
  return (
    <div className="tpl-editor">
      {variants.map((v, i) => (
        <div key={i} className="tpl-row">
          <input className="input" value={v} placeholder="Text, z. B. {pilot} mit {time}" onFocus={track(i)} onChange={(e) => set(variants.map((x, j) => (j === i ? e.target.value : x)))} />
          <button className="btn btn-ghost btn-icon" title="Hier anhören" disabled={!v.trim()} onClick={() => previewTemplate(v, sampleVars(), voice)}>
            <PlayIcon size={18} />
          </button>
          <button className="btn btn-ghost btn-icon" title="Variante entfernen" onClick={() => set(variants.filter((_, j) => j !== i))}>
            <TrashIcon size={18} />
          </button>
        </div>
      ))}
      <Inserts
        vars={vars}
        clips={clips}
        onInsert={(text) => {
          const r = insert(text)
          if (r) set(variants.map((x, j) => (j === r[0] ? r[1] : x)))
          else set([...variants, text])
        }}
      />
      <button className="btn btn-secondary tpl-add" onClick={() => set([...variants, ''])}>
        <PlusIcon size={16} /> Variante
      </button>
      {variants.length > 1 && <span className="muted small">Jedes Mal wird zufällig eine Variante gewählt (nicht zweimal dieselbe hintereinander).</span>}
    </div>
  )
}

/**
 * The start announcement: variants, each a list of items with their time.
 * @param {{start: import('../types').Profile['start'], clips: import('../types').Clip[], voice: import('../types').Voice, countdownS: number, onChange: (s: import('../types').Profile['start']) => void}} props
 */
export function StartEditor({ start, clips, voice, countdownS, onChange }) {
  const [tab, setTab] = useState(0)
  const { track, insert } = useInsertTarget()
  const variants = start.variants
  const v = Math.min(tab, Math.max(0, variants.length - 1))
  const items = variants[v] ?? []
  /** @param {import('../types').StartItem[]} next */
  const setItems = (next) => onChange({ ...start, variants: variants.length ? variants.map((x, j) => (j === v ? next : x)) : [next] })
  /** @param {number} i @param {Partial<import('../types').StartItem>} patch */
  const setItem = (i, patch) => setItems(items.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const [played, setPlayed] = useState(/** @type {number | null} */ (null))
  return (
    <div className="tpl-editor">
      <div className="seg seg-wrap" style={{ alignSelf: 'flex-start' }}>
        {variants.map((_, i) => (
          <button key={i} className={i === v ? 'on' : ''} onClick={() => setTab(i)}>
            Variante {i + 1}
          </button>
        ))}
        <button
          onClick={() => {
            onChange({ ...start, variants: [...variants, items.map((x) => ({ ...x }))] })
            setTab(variants.length)
          }}
          title="Neue Variante (Kopie dieser)"
        >
          <PlusIcon size={14} />
        </button>
      </div>
      <div className="start-items">
        <div className="start-item start-head muted small">
          <span>Sekunden</span>
          <span>Text oder Audiodatei</span>
          <span title="Passt der Teil nicht in den Countdown, wird der Countdown verlängert (sonst fällt er weg)">verlängert</span>
          <span />
        </div>
        {items.map((it, i) => (
          <div key={i} className="start-item">
            <input
              className="input"
              type="number"
              step="0.1"
              value={it.at_s}
              title="Zeitpunkt relativ zum Startsignal (−3 = drei Sekunden vorher)"
              onChange={(e) => setItem(i, { at_s: Number(e.target.value) })}
            />
            <input className="input" value={it.say} placeholder="z. B. Rennen beginnt in, oder [start]" onFocus={track(i)} onChange={(e) => setItem(i, { say: e.target.value })} />
            <input type="checkbox" checked={it.extend} onChange={(e) => setItem(i, { extend: e.target.checked })} title="Countdown verlängern, wenn nötig" />
            <button className="btn btn-ghost btn-icon" title="Teil entfernen" onClick={() => setItems(items.filter((_, j) => j !== i))}>
              <TrashIcon size={18} />
            </button>
          </div>
        ))}
      </div>
      <Inserts
        vars={['countdown']}
        clips={clips}
        onInsert={(text) => {
          const r = insert(text)
          if (r) setItem(r[0], { say: r[1] })
          else setItems([...items, { at_s: 0, say: text, extend: true }])
        }}
      />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn btn-secondary" onClick={() => setItems([...items, { at_s: 0, say: '', extend: false }])}>
          <PlusIcon size={16} /> Teil
        </button>
        <button className="btn btn-secondary" disabled={!items.length} onClick={() => setPlayed(previewStart(items, countdownS, voice))}>
          <PlayIcon size={16} /> Hier anhören
        </button>
        {variants.length > 1 && (
          <button
            className="btn btn-ghost"
            onClick={() => {
              onChange({ ...start, variants: variants.filter((_, j) => j !== v) })
              setTab(0)
            }}
          >
            <TrashIcon size={16} /> Variante löschen
          </button>
        )}
      </div>
      <span className="muted small">
        Zeiten relativ zum Startsignal. Beginnt ein Teil mit einer Audiodatei mit Startmarke, fällt die Marke auf diese Zeit (z. B. das erste „Los“ auf 0). Teile
        vor dem Countdown ({countdownS} s, im Rennen-Dialog) fallen weg, außer sie verlängern ihn.
        {played != null && played > countdownS && ` Die Probe lief mit ${played} s Countdown.`}
      </span>
    </div>
  )
}
