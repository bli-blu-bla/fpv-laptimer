// @ts-check
// Settings → Ansagen: which events are announced (the active profile), and
// this browser as a speaker (on/off, delay for a Bluetooth box). The
// announcements are played only by browsers switched on as speakers
// (`announcer.js`); the server sends what happened.

import { useState } from 'react'
import { MicrophoneIcon, PlayIcon, SpeakerHighIcon, SpeakerSlashIcon, WarningIcon } from '@phosphor-icons/react'
import { api } from '../api.js'
import { getDelayMs, previewTemplate, setDelayMs, setSpeaker, useAnnounceConfig, useSpeaker } from '../announcer.js'
import { EVENTS, preview, sampleVars } from '../templates.js'
import Stepper from './Stepper.jsx'

/** @param {{state: import('../types').State, save: (patch: Partial<import('../types').Settings>) => void}} props */
export default function AnnouncePanel({ state, save }) {
  const s = state.settings
  const config = useAnnounceConfig()
  const profile = config?.profiles.find((p) => p.id === s.announce.profile) ?? config?.profiles.find((p) => p.id === 'standard')
  const [error, setError] = useState('')

  /** @param {import('../types').Profile} p */
  function saveProfile(p) {
    setError('')
    api(`/announce/profiles/${encodeURIComponent(p.id)}`, { method: 'PUT', body: p }).catch((e) => setError(e.message))
  }

  return (
    <div className="settings-grid">
      <div className="panel">
        <div className="panel-head">
          <SpeakerHighIcon size={18} /> Was wird angesagt
        </div>
        {error && <p className="error">{error}</p>}
        <div className="toggle-list">
          <button className="row-toggle" onClick={() => save({ sound: !s.sound })}>
            <SpeakerHighIcon size={20} className="row-icon" />
            <span className="text">
              <span>Ansagen und Töne</span>
              <span className="hint">Alle an oder aus (auch oben rechts)</span>
            </span>
            <span className={s.sound ? 'switch on' : 'switch'} />
          </button>
          {profile && (
            <button
              className="row-toggle"
              disabled={!s.sound}
              onClick={() => saveProfile({ ...profile, start: { ...profile.start, enabled: !profile.start.enabled } })}
            >
              <span className="text">
                <span>Startansage</span>
                <span className="hint">Rennen: Countdown bis zum Startsignal</span>
              </span>
              <span className={profile.start.enabled ? 'switch on' : 'switch'} />
            </button>
          )}
          {profile &&
            EVENTS.map((ev) => {
              const t = profile.events[ev.key]
              if (!t) return null
              return (
                <button
                  key={ev.key}
                  className="row-toggle"
                  disabled={!s.sound}
                  onClick={() => saveProfile({ ...profile, events: { ...profile.events, [ev.key]: { ...t, enabled: !t.enabled } } })}
                >
                  <span className="text">
                    <span>{ev.label}</span>
                    <span className="hint">{t.variants[0] ? `„${preview(t.variants[0])}“ · ${ev.hint}` : ev.hint}</span>
                  </span>
                  <span className={t.enabled ? 'switch on' : 'switch'} />
                </button>
              )
            })}
        </div>
      </div>

      <SpeakerPanel state={state} profile={profile} />
    </div>
  )
}

/** This browser as a speaker, and how many there are.
 * @param {{state: import('../types').State, profile: import('../types').Profile | undefined}} props */
export function SpeakerPanel({ state, profile }) {
  const speaker = useSpeaker()
  const [delay, setDelay] = useState(getDelayMs)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const n = state.speakers
  function test() {
    setTesting(true)
    setError('')
    api('/announce/test', { body: { event: 'best' } })
      .catch((e) => setError(e.message))
      .finally(() => setTimeout(() => setTesting(false), 1500))
  }
  const best = profile?.events.best?.variants[0]
  return (
    <div className="panel">
      <div className="panel-head">
        <MicrophoneIcon size={18} /> Lautsprecher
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
          <span className="muted small">Probe-Ansage</span>
          <span style={{ fontSize: 17, fontWeight: 500 }}>{best ? `„${preview(best)}“` : '–'}</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-primary" disabled={!state.settings.sound || testing || n === 0} onClick={test}>
              <PlayIcon size={16} /> {testing ? 'Spielt …' : 'Über die Lautsprecher'}
            </button>
            <button className="btn btn-secondary" disabled={!best} onClick={() => best && previewTemplate(best, sampleVars(), profile?.voice)}>
              <PlayIcon size={16} /> Hier anhören
            </button>
          </div>
          {error && <span className="error">{error}</span>}
        </div>
      </div>
    </div>
  )
}
