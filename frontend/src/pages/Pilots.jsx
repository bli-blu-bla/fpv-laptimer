// @ts-check
// The pilots and their best times (until 2026-12 two pages, "Piloten" and
// "Bestzeiten"): today or all time, the pilots who flew ranked by best lap,
// with the best N in a row, races and wins; below them the pilots without a
// lap in that time, and guests (no profile) only in the ranking. A tap opens
// the pilot's dialog with their presets (renamed or deleted here; made in
// race control at a slot's detection). Who flies in which slot is set in
// race control.

import { useState } from 'react'
import { TrashIcon, UserPlusIcon } from '@phosphor-icons/react'
import { api } from '../api.js'
import { useAuth } from '../auth.js'
import { initials, secs, slotColor } from '../format.js'
import { presetSummary } from '../model.js'
import { useHashPart } from '../route.js'
import Dialog from '../components/Dialog.jsx'

/** @param {{state: import('../types').State, stats: import('../types').Stats | null}} props */
export default function Pilots({ state, stats }) {
  const [edit, setEdit] = useState(/** @type {import('../types').Pilot | 'new' | null} */ (null))
  const [scope, setScope] = useHashPart(1, /** @type {const} */ (['today', 'all']), 'today')
  const { canEdit } = useAuth()
  const n = state.settings.consecutive
  // The server sends them sorted by best lap; only who has one is ranked.
  const ranked = ((scope === 'today' ? stats?.today : stats?.all) ?? []).filter((r) => r.best_lap_us != null)
  const rest = state.pilots.filter((p) => !ranked.some((r) => r.pilot_id === p.id))
  const best = ranked[0]?.best_lap_us
  const bestN = Math.min(...ranked.map((r) => r.best_consecutive_us ?? Infinity))

  /** @param {import('../types').Pilot | undefined} p @param {import('../types').PilotStats | undefined} st @param {number} [rank] */
  const card = (p, st, rank) => {
    const slot = p ? state.settings.seats.findIndex((s) => s.pilot_id === p.id && s.enabled !== false && !s.label.trim()) : -1
    const color = slot >= 0 ? slotColor(slot) : undefined
    const presets = p ? state.presets.filter((x) => x.pilot_id === p.id).length : 0
    const races = st?.races ?? 0
    const wins = st?.wins ?? 0
    return (
      <button
        key={p ? p.id : 'g' + st?.label}
        className="pilot"
        style={color ? { boxShadow: `0 0 0 1px ${color}55` } : undefined}
        disabled={!canEdit || !p}
        onClick={() => p && setEdit(p)}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%' }}>
          {rank != null && (
            <span className="pilot-rank tnum" style={rank === 1 ? { color: 'var(--accent)' } : undefined}>
              {rank}
            </span>
          )}
          <span className="avatar" style={color ? { borderColor: color, color } : undefined}>
            {initials(p?.full_name ?? '', p?.name ?? st?.label ?? '')}
          </span>
          <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.25, minWidth: 0 }}>
            <span style={{ fontWeight: 600 }}>{p?.name ?? st?.label}</span>
            <span className="muted small">{p ? p.full_name : 'Gast'}</span>
          </span>
          {rank != null ? (
            <span className="tnum" style={{ marginLeft: 'auto', fontSize: 18, fontWeight: 600, color: st?.best_lap_us === best ? 'var(--accent)' : undefined }}>
              {secs(st?.best_lap_us)}
            </span>
          ) : (
            <span className="small" style={{ marginLeft: 'auto', color: color ?? 'var(--n600)' }}>
              {slot >= 0 ? `Slot ${slot + 1}` : ''}
            </span>
          )}
        </span>
        <span className="muted small tnum" style={{ display: 'flex', justifyContent: 'space-between', gap: 8, width: '100%' }}>
          <span>
            {races} Rennen · {wins} {wins === 1 ? 'Sieg' : 'Siege'}
            {presets ? ` · ${presets} ${presets === 1 ? 'Preset' : 'Presets'}` : ''}
          </span>
          {rank != null && st?.best_consecutive_us != null && (
            <span style={{ whiteSpace: 'nowrap' }}>
              Beste {n}{' '}
              <span style={st.best_consecutive_us === bestN ? { color: 'var(--accent)' } : { color: 'var(--n300)' }}>{secs(st.best_consecutive_us)}</span>
            </span>
          )}
        </span>
      </button>
    )
  }

  return (
    <>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        <div className="seg" style={{ flex: '1 1 200px', maxWidth: 320 }}>
          <button className={scope === 'today' ? 'on' : ''} onClick={() => setScope('today')}>
            Heute
          </button>
          <button className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>
            Gesamt
          </button>
        </div>
        {canEdit && (
          <button className="btn btn-primary" style={{ marginLeft: 'auto' }} title="Pilot hinzufügen" onClick={() => setEdit('new')}>
            <UserPlusIcon size={18} /> <span className="wide-only">Pilot hinzufügen</span>
          </button>
        )}
      </div>
      {!ranked.length && !state.pilots.length && <p className="muted">Noch keine Piloten.</p>}
      {!!ranked.length && <div className="roster">{ranked.map((r, k) => card(state.pilots.find((p) => p.id === r.pilot_id), r, k + 1))}</div>}
      {!!rest.length && (
        <>
          <div className="kicker" style={{ marginTop: 8 }}>
            {scope === 'today' ? 'Heute noch ohne Runde' : 'Noch ohne Runde'}
          </div>
          <div className="roster">
            {rest.map((p) =>
              card(
                p,
                stats?.all.find((x) => x.pilot_id === p.id),
                undefined,
              ),
            )}
          </div>
        </>
      )}
      {canEdit && <span className="muted small">Wer in welchem Slot fliegt, stellst du in der Rennleitung ein: Namen in der Karte antippen.</span>}
      {edit && <PilotDialog pilot={edit === 'new' ? null : edit} presets={edit === 'new' ? [] : state.presets.filter((x) => x.pilot_id === edit.id)} onClose={() => setEdit(null)} />}
    </>
  )
}

/** Add or edit a pilot.
 * @param {{pilot: import('../types').Pilot | null, presets: import('../types').Preset[], onClose: () => void}} props */
function PilotDialog({ pilot, presets, onClose }) {
  const [name, setName] = useState(pilot?.name ?? '')
  const [fullName, setFullName] = useState(pilot?.full_name ?? '')
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  /** @param {() => Promise<unknown>} f */
  const run = async (f) => {
    setError('')
    try {
      await f()
      onClose()
    } catch (e) {
      setError(/** @type {Error} */ (e).message)
    }
  }
  const body = { name, full_name: fullName }
  return (
    <Dialog title={pilot ? pilot.name : 'Neuer Pilot'} onClose={onClose}>
      <form
        style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        onSubmit={(e) => {
          e.preventDefault()
          run(() => (pilot ? api(`/pilots/${pilot.id}`, { method: 'PUT', body }) : api('/pilots', { body })))
        }}
      >
        <label className="field">
          <span>Callsign</span>
          <input className="input" value={name} autoFocus onChange={(e) => setName(e.target.value)} placeholder="z. B. NITRO" />
        </label>
        <label className="field">
          <span>Name (optional)</span>
          <input className="input" value={fullName} onChange={(e) => setFullName(e.target.value)} />
        </label>
        {pilot && (
          <div className="field">
            <span>Presets · Erkennung</span>
            {presets.map((p) => (
              <PresetItem key={p.id} preset={p} onError={setError} />
            ))}
            <span className="muted small">
              {presets.length ? 'Mit nur einem Preset wird es beim Zuweisen zum Slot gleich übernommen.' : 'Noch keine.'} Neue legst du in der Rennleitung an: Slot antippen, Erkennung einstellen, „Neues Preset“.
            </span>
          </div>
        )}
        {error && <p className="error">{error}</p>}
        <div style={{ display: 'flex', gap: 8 }}>
          {pilot &&
            (confirm ? (
              <button type="button" className="btn btn-danger" onClick={() => run(() => api(`/pilots/${pilot.id}`, { method: 'DELETE' }))}>
                Wirklich löschen
              </button>
            ) : (
              <button type="button" className="btn btn-ghost" onClick={() => setConfirm(true)}>
                Löschen
              </button>
            ))}
          <button type="submit" className="btn btn-primary" style={{ marginLeft: 'auto' }} disabled={!name.trim()}>
            Speichern
          </button>
        </div>
        {pilot && confirm && <span className="muted small">Alte Sessions behalten den Namen.</span>}
      </form>
    </Dialog>
  )
}

/** One preset in the pilot dialog: rename (saved on leaving the field), delete.
 * @param {{preset: import('../types').Preset, onError: (msg: string) => void}} props */
function PresetItem({ preset, onError }) {
  const [name, setName] = useState(preset.name)
  const [confirm, setConfirm] = useState(false)
  /** @param {() => Promise<unknown>} f */
  const run = (f) => f().catch((e) => onError(/** @type {Error} */ (e).message))
  function rename() {
    if (!name.trim() || name.trim() === preset.name) return setName(preset.name)
    onError('')
    run(() => api(`/presets/${preset.id}`, { method: 'PUT', body: { name } }))
  }
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
      <input
        className="input"
        style={{ flex: '1 1 0', minWidth: 0 }}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={rename}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault() // not the pilot form
            e.currentTarget.blur()
          }
        }}
      />
      <span className="muted small" style={{ whiteSpace: 'nowrap' }}>
        {presetSummary(preset)}
      </span>
      {confirm ? (
        <button type="button" className="btn btn-danger" onClick={() => run(() => api(`/presets/${preset.id}`, { method: 'DELETE' }))}>
          Löschen
        </button>
      ) : (
        <button type="button" className="btn btn-ghost btn-icon" title="Preset löschen" onClick={() => setConfirm(true)}>
          <TrashIcon size={18} />
        </button>
      )}
    </div>
  )
}
