// @ts-check
// Settings → Ansagen. Left: the announcement profile (choose the active
// one, copy, rename, delete, export/import) and what it says, per event
// (on/off, texts) and at the start of a race. Right: this browser as a
// speaker, how it speaks (system voice or Piper, TtsPanel), the profile's
// voice, and the audio files.
//
// Edits change a draft of the profile, saved 0.7 s after the last change;
// the draft is only replaced from the server when another profile is shown
// or after a reset/import (the server tidies texts, e.g. drops empty ones,
// which must not happen while typing).

import { useEffect, useRef, useState } from 'react'
import {
  CaretDownIcon,
  CaretRightIcon,
  CopyIcon,
  DownloadSimpleIcon,
  MicrophoneIcon,
  PencilSimpleIcon,
  PlayIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  TrashIcon,
  UploadSimpleIcon,
  UserSoundIcon,
  WarningIcon,
  ArrowCounterClockwiseIcon,
} from '@phosphor-icons/react'
import { api } from '../api.js'
import {
  getDelayMs,
  onVoicesChanged,
  previewTemplate,
  setDelayMs,
  setSpeaker,
  useAnnounceConfig,
  useSpeaker,
  voices as deviceVoices,
} from '../announcer.js'
import { EVENTS, preview, profileClips, sampleVars } from '../templates.js'
import AudioLibrary from './AudioLibrary.jsx'
import Stepper from './Stepper.jsx'
import TtsPanel from './TtsPanel.jsx'
import { EventEditor, StartEditor } from './TemplateEditor.jsx'

/** @typedef {import('../types').Profile} Profile */

/** @param {{state: import('../types').State, save: (patch: Partial<import('../types').Settings>) => void}} props */
export default function AnnouncePanel({ state, save }) {
  const s = state.settings
  const config = useAnnounceConfig()
  const profiles = config?.profiles ?? []
  const active = s.announce.profile
  // The profile being edited (by default the active one).
  const [shownId, setShownId] = useState(active)
  const server = profiles.find((p) => p.id === shownId) ?? profiles.find((p) => p.id === active) ?? profiles.find((p) => p.id === 'standard')
  const { draft, change, reload, error, saving } = useDraft(server)

  if (!config || !draft) return <p className="muted">Lade Ansagen …</p>

  const clips = config.clips
  return (
    <div className="settings-grid">
      <div className="settings-col">
        <ProfileBar
          state={state}
          profiles={profiles}
          shown={draft}
          active={active}
          onShow={setShownId}
          onActivate={(id) => save({ announce: { ...s.announce, profile: id } })}
          onReloaded={reload}
          save={save}
        />
        <div className="panel">
          <div className="panel-head">
            <SpeakerHighIcon size={18} /> Was „{draft.name}“ ansagt
            <span className="end muted small">{saving ? 'Speichert …' : ''}</span>
          </div>
          {error && <p className="error" style={{ padding: '0 16px' }}>{error}</p>}
          <EventList draft={draft} change={change} clips={clips} countdownS={s.race.countdown_s} disabled={!s.sound} />
        </div>
      </div>

      <div className="settings-col">
        <SpeakerPanel state={state} profile={draft} />
        <TtsPanel />
        <VoicePanel voice={draft.voice} onChange={(voice) => change({ ...draft, voice })} />
        <AudioLibrary clips={clips} profiles={profiles} />
      </div>
    </div>
  )
}

/**
 * A draft of `profile`, saved after a short pause.
 * @param {Profile | undefined} profile
 */
function useDraft(profile) {
  const [draft, setDraft] = useState(profile)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const timer = useRef(/** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined))
  const shownId = useRef(profile?.id)
  // Another profile (or the first load): take it from the server.
  useEffect(() => {
    if (profile && profile.id !== shownId.current) {
      clearTimeout(timer.current)
      shownId.current = profile.id
      setDraft(profile)
    } else if (profile && !draft) setDraft(profile)
  }, [profile, draft])
  /** @param {Profile} p */
  function change(p) {
    setDraft(p)
    clearTimeout(timer.current)
    setSaving(true)
    timer.current = setTimeout(() => {
      setError('')
      api(`/announce/profiles/${encodeURIComponent(p.id)}`, { method: 'PUT', body: p })
        .catch((e) => setError(e.message))
        .finally(() => setSaving(false))
    }, 700)
  }
  /** After a reset or import: the server's version. @param {Profile} p */
  function reload(p) {
    clearTimeout(timer.current)
    shownId.current = p.id
    setDraft(p)
  }
  return { draft, change, reload, error, saving }
}

/** @param {string} name */
function newId(name) {
  const slug = name
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30)
  return `${slug || 'profil'}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * Choosing, copying, renaming, deleting, exporting and importing profiles.
 * @param {{state: import('../types').State, profiles: Profile[], shown: Profile, active: string, onShow: (id: string) => void,
 *   onActivate: (id: string) => void, onReloaded: (p: Profile) => void, save: (patch: Partial<import('../types').Settings>) => void}} props
 */
function ProfileBar({ state, profiles, shown, active, onShow, onActivate, onReloaded, save }) {
  const s = state.settings
  const [mode, setMode] = useState(/** @type {'' | 'copy' | 'rename' | 'delete' | 'reset'} */ (''))
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const file = useRef(/** @type {HTMLInputElement | null} */ (null))
  const isStandard = shown.id === 'standard'

  /** @param {Promise<unknown>} p */
  const run = (p) => {
    setError('')
    return p.then(() => setMode('')).catch((e) => setError(e.message))
  }
  function copy() {
    const n = name.trim()
    if (!n) return
    const p = { ...structuredClone(shown), id: newId(n), name: n }
    run(api(`/announce/profiles/${p.id}`, { method: 'PUT', body: p }).then(() => onShow(p.id)))
  }
  function rename() {
    const n = name.trim()
    if (!n) return
    const p = { ...shown, name: n }
    run(api(`/announce/profiles/${p.id}`, { method: 'PUT', body: p }).then(() => onReloaded(p)))
  }
  function remove() {
    run(api(`/announce/profiles/${shown.id}`, { method: 'DELETE' }).then(() => onShow(active === shown.id ? 'standard' : active)))
  }
  function reset() {
    run(
      api('/announce/profiles/standard/reset', { method: 'POST' })
        .then(() => api('/announce'))
        .then((/** @type {import('../types').AnnounceConfig} */ c) => {
          const p = c.profiles.find((x) => x.id === 'standard')
          if (p) onReloaded(p)
        }),
    )
  }
  function exportProfile() {
    const data = { format: 'laptimer-announce-profile', version: 1, profile: shown }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `ansagen_${shown.name.replace(/[^A-Za-z0-9äöüÄÖÜß_-]+/g, '_')}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  /** @param {File} f */
  async function importProfile(f) {
    setError('')
    try {
      const data = JSON.parse(await f.text())
      const p = data?.profile
      if (data?.format !== 'laptimer-announce-profile' || !p?.events) throw new Error('Das ist keine Profil-Datei des Laptimers.')
      let n = String(p.name || 'Import')
      if (profiles.some((x) => x.name === n)) n += ' (Import)'
      const np = { ...p, id: newId(n), name: n }
      await api(`/announce/profiles/${np.id}`, { method: 'PUT', body: np })
      onShow(np.id)
    } catch (e) {
      setError(e instanceof SyntaxError ? 'Die Datei ist kein gültiges JSON.' : /** @type {Error} */ (e).message)
    }
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <UserSoundIcon size={18} /> Ansage-Profil
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <button className="row-toggle" onClick={() => save({ sound: !s.sound })} style={{ minHeight: 44 }}>
          <span className="text">
            <span>Ansagen und Töne</span>
            <span className="hint">Alle an oder aus (auch oben rechts)</span>
          </span>
          <span className={s.sound ? 'switch on' : 'switch'} />
        </button>
        <div className="profile-list">
          {profiles.map((p) => (
            <button key={p.id} className={p.id === shown.id ? 'profile-chip on' : 'profile-chip'} onClick={() => onShow(p.id)}>
              {p.name}
              {p.id === active && <span className="tag tag-accent">aktiv</span>}
            </button>
          ))}
        </div>
        <div className="profile-actions">
          {shown.id !== active && (
            <button className="btn btn-primary" onClick={() => onActivate(shown.id)}>
              Verwenden
            </button>
          )}
          <button className="btn btn-secondary" onClick={() => (setMode(mode === 'copy' ? '' : 'copy'), setName(`${shown.name} Kopie`))}>
            <CopyIcon size={16} /> Kopieren
          </button>
          {!isStandard && (
            <button className="btn btn-secondary" onClick={() => (setMode(mode === 'rename' ? '' : 'rename'), setName(shown.name))}>
              <PencilSimpleIcon size={16} /> Umbenennen
            </button>
          )}
          <button className="btn btn-secondary" onClick={exportProfile} title="Als Datei speichern (zum Weitergeben)">
            <DownloadSimpleIcon size={16} /> Export
          </button>
          <button className="btn btn-secondary" onClick={() => file.current?.click()} title="Profil-Datei laden (als neues Profil)">
            <UploadSimpleIcon size={16} /> Import
          </button>
          <input
            ref={file}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) importProfile(f)
            }}
          />
          {isStandard ? (
            <button className={mode === 'reset' ? 'btn btn-danger' : 'btn btn-ghost'} onClick={() => (mode === 'reset' ? reset() : setMode('reset'))}>
              <ArrowCounterClockwiseIcon size={16} /> {mode === 'reset' ? 'Wirklich zurücksetzen?' : 'Zurücksetzen'}
            </button>
          ) : (
            <button className={mode === 'delete' ? 'btn btn-danger' : 'btn btn-ghost'} onClick={() => (mode === 'delete' ? remove() : setMode('delete'))}>
              <TrashIcon size={16} /> {mode === 'delete' ? 'Wirklich löschen?' : 'Löschen'}
            </button>
          )}
        </div>
        {(mode === 'copy' || mode === 'rename') && (
          <form
            className="profile-name"
            onSubmit={(e) => {
              e.preventDefault()
              if (mode === 'copy') copy()
              else rename()
            }}
          >
            <input className="input" autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Name, z. B. Halloween-Cup" />
            <button className="btn btn-primary" disabled={!name.trim()}>
              {mode === 'copy' ? 'Anlegen' : 'Speichern'}
            </button>
          </form>
        )}
        {error && <span className="error">{error}</span>}
        <span className="muted small">
          {shown.id === active ? 'Dieses Profil ist aktiv.' : 'Du bearbeitest ein Profil, das gerade nicht aktiv ist.'} Ein Profil gilt für alle Lautsprecher; per API lässt
          es sich umschalten oder für eine Session wählen.
        </span>
      </div>
    </div>
  )
}

/**
 * The events and the start announcement, each with a switch; a tap on the
 * name opens its texts.
 * @param {{draft: Profile, change: (p: Profile) => void, clips: import('../types').Clip[], countdownS: number, disabled: boolean}} props
 */
function EventList({ draft, change, clips, countdownS, disabled }) {
  const [open, setOpen] = useState(/** @type {string | null} */ (null))
  const known = new Set(clips.map((c) => c.name))
  const missing = [...profileClips(draft)].filter((c) => !known.has(c))
  /** @param {string} key */
  const toggleOpen = (key) => setOpen(open === key ? null : key)
  /** @param {string} k */
  const caret = (k) => (open === k ? <CaretDownIcon size={16} className="row-icon" /> : <CaretRightIcon size={16} className="row-icon" />)

  return (
    <div className="toggle-list">
      {missing.length > 0 && (
        <p className="warn-text small" style={{ padding: '8px 0' }}>
          <WarningIcon size={14} /> Fehlende Audiodateien: {missing.map((m) => `[${m}]`).join(', ')}
        </p>
      )}
      <div className="event-row">
        <div className="event-head">
          <button className="event-name" onClick={() => toggleOpen('start')}>
            {caret('start')}
            <span className="text">
              <span>Startansage</span>
              <span className="hint">
                Rennen: Countdown bis zum Startsignal
                {draft.start.variants.length > 1 ? ` · ${draft.start.variants.length} Varianten` : ''}
              </span>
            </span>
          </button>
          <button
            className={draft.start.enabled ? 'switch on' : 'switch'}
            disabled={disabled}
            title={draft.start.enabled ? 'Aus' : 'An'}
            onClick={() => change({ ...draft, start: { ...draft.start, enabled: !draft.start.enabled } })}
          />
        </div>
        {open === 'start' && (
          <StartEditor start={draft.start} clips={clips} voice={draft.voice} countdownS={countdownS} onChange={(start) => change({ ...draft, start })} />
        )}
      </div>
      {EVENTS.map((ev) => {
        const t = draft.events[ev.key]
        if (!t) return null
        const first = t.variants.find((v) => v.trim())
        return (
          <div key={ev.key} className="event-row">
            <div className="event-head">
              <button className="event-name" onClick={() => toggleOpen(ev.key)}>
                {caret(ev.key)}
                <span className="text">
                  <span>{ev.label}</span>
                  <span className="hint">
                    {first ? `„${preview(first)}“` : 'Kein Text'}
                    {t.variants.length > 1 ? ` (+${t.variants.length - 1})` : ''} · {ev.hint}
                  </span>
                </span>
              </button>
              <button
                className={t.enabled ? 'switch on' : 'switch'}
                disabled={disabled}
                title={t.enabled ? 'Aus' : 'An'}
                onClick={() => change({ ...draft, events: { ...draft.events, [ev.key]: { ...t, enabled: !t.enabled } } })}
              />
            </div>
            {open === ev.key && (
              <>
                <EventEditor
                  texts={t}
                  vars={ev.vars}
                  clips={clips}
                  voice={draft.voice}
                  onChange={(nt) => change({ ...draft, events: { ...draft.events, [ev.key]: nt } })}
                />
                {ev.key === 'time_left' && <TimeLeftMarks marks={draft.time_left} onChange={(time_left) => change({ ...draft, time_left })} />}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** Seconds before the end of a timed race, as "60, 30, 10".
 * @param {{marks: number[], onChange: (m: number[]) => void}} props */
function TimeLeftMarks({ marks, onChange }) {
  const [text, setText] = useState(marks.join(', '))
  return (
    <label className="field" style={{ marginBottom: 12 }}>
      <span>Sekunden vor dem Ende (mit Komma getrennt)</span>
      <input
        className="input"
        value={text}
        inputMode="numeric"
        onChange={(e) => {
          setText(e.target.value)
          const m = e.target.value
            .split(/[,;\s]+/)
            .map(Number)
            .filter((x) => Number.isInteger(x) && x > 0 && x <= 3600)
          onChange([...new Set(m)].sort((a, b) => b - a))
        }}
      />
    </label>
  )
}

/** The profile's voice (each device has its own voices: the name is looked up there).
 * @param {{voice: import('../types').Voice, onChange: (v: import('../types').Voice) => void}} props */
function VoicePanel({ voice, onChange }) {
  const [list, setList] = useState(deviceVoices)
  useEffect(() => onVoicesChanged(() => setList(deviceVoices())), [])
  const known = !voice.name || list.some((v) => v.name === voice.name)
  /** @param {string} label @param {keyof import('../types').Voice} key @param {number} min @param {number} max @param {number} step */
  const slider = (label, key, min, max, step) => (
    <label className="field voice-slider">
      <span>
        {label}: {String(voice[key]).replace('.', ',')}
      </span>
      <input type="range" min={min} max={max} step={step} value={Number(voice[key])} onChange={(e) => onChange({ ...voice, [key]: Number(e.target.value) })} />
    </label>
  )
  return (
    <div className="panel">
      <div className="panel-head">
        <MicrophoneIcon size={18} /> Stimme
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <select className="input" value={voice.name} onChange={(e) => onChange({ ...voice, name: e.target.value })}>
          <option value="">Automatisch (erste deutsche Stimme)</option>
          {!known && <option value={voice.name}>{voice.name} (hier nicht vorhanden)</option>}
          {list.map((v) => (
            <option key={v.name} value={v.name}>
              {v.name} ({v.lang})
            </option>
          ))}
        </select>
        {list.length === 0 && <span className="muted small">Dieser Browser hat keine Sprachausgabe (oder noch keine Stimmen geladen).</span>}
        <div className="voice-sliders">
          {slider('Tempo', 'rate', 0.5, 2, 0.05)}
          {slider('Tonhöhe', 'pitch', 0, 2, 0.05)}
          {slider('Lautstärke', 'volume', 0, 1, 0.05)}
        </div>
        <button className="btn btn-secondary" style={{ alignSelf: 'flex-start' }} onClick={() => previewTemplate('Pilot {pilot} hat eine neue Bestzeit erzielt: {time}', sampleVars(), voice)}>
          <PlayIcon size={16} /> Stimme anhören
        </button>
        <span className="muted small">
          Systemstimme: jedes Gerät hat eigene Stimmen; fehlt die gewählte auf dem Lautsprecher, nimmt er die erste deutsche. Mit Piper (Sprachausgabe dieses Geräts) gelten nur Tempo und Lautstärke.
        </span>
      </div>
    </div>
  )
}

/** This browser as a speaker, and how many there are.
 * @param {{state: import('../types').State, profile: Profile | undefined}} props */
export function SpeakerPanel({ state, profile }) {
  const speaker = useSpeaker()
  const [delay, setDelay] = useState(getDelayMs)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const n = state.speakers
  /** @param {string} event */
  function test(event) {
    setTesting(true)
    setError('')
    api('/announce/test', { body: { event } })
      .catch((e) => setError(e.message))
      .finally(() => setTimeout(() => setTesting(false), 1500))
  }
  const best = profile?.events.best?.variants[0]
  return (
    <div className="panel">
      <div className="panel-head">
        <SpeakerHighIcon size={18} /> Lautsprecher
        <span className="end muted small">
          {n === 0 ? (
            <span className="warn-text">
              <WarningIcon size={14} /> keiner verbunden
            </span>
          ) : (
            `${n} verbunden`
          )}
        </span>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <button className="row-toggle" onClick={() => setSpeaker(!speaker)}>
          {speaker ? <SpeakerHighIcon size={20} className="row-icon" /> : <SpeakerSlashIcon size={20} className="row-icon" />}
          <span className="text">
            <span>Dieser Browser spielt die Ansagen</span>
            <span className="hint">
              Z. B. am Laptop mit der Bluetooth-Box. Nur Browser, in denen das an ist, spielen sie; die Seite muss dafür offen bleiben (der Bildschirm bleibt an).
            </span>
          </span>
          <span className={speaker ? 'switch on' : 'switch'} />
        </button>
        {speaker && (
          <Stepper
            label="Früher abspielen"
            value={delay}
            unit="ms"
            step={10}
            min={0}
            max={1000}
            hint="Für eine Box, die hinterherhinkt: Startansage und Startton kommen so viel früher."
            onSet={(v) => {
              setDelay(v)
              setDelayMs(v)
            }}
          />
        )}
        <div className="inset" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <span className="muted small">Probe über die Lautsprecher (aktives Profil)</span>
          <span style={{ fontSize: 17, fontWeight: 500 }}>{best ? `„${preview(best)}“` : '–'}</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-primary" disabled={!state.settings.sound || testing || n === 0} onClick={() => test('best')}>
              <PlayIcon size={16} /> {testing ? 'Spielt …' : 'Bestzeit'}
            </button>
            <button
              className="btn btn-secondary"
              disabled={!state.settings.sound || testing || n === 0 || state.active != null}
              onClick={() => test('race_start')}
              title="Die Startansage, als ob jetzt ein Rennen startet"
            >
              <PlayIcon size={16} /> Startansage
            </button>
          </div>
          {error && <span className="error">{error}</span>}
        </div>
      </div>
    </div>
  )
}
