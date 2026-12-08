// @ts-check
// The audio files for the announcements (Settings → Ansagen): upload, listen,
// edit (cut, start mark, volume: AudioEditor), delete. Own uploads first;
// the ones that come with the program below, folded. An upload with the
// name of a built-in file replaces it (deleting the upload brings it back).
// In texts a file is used as `[name]`.

import { useRef, useState } from 'react'
import { CaretDownIcon, CaretRightIcon, FlagIcon, PencilSimpleIcon, PlayIcon, TrashIcon, UploadSimpleIcon, WaveformIcon } from '@phosphor-icons/react'
import { api } from '../api.js'
import { playClip, stopAll, unblock } from '../announcer.js'
import { profileClips } from '../templates.js'
import AudioEditor from './AudioEditor.jsx'

/** @param {number} n */
const size = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`)

/** @param {{clips: import('../types').Clip[], profiles: import('../types').Profile[]}} props */
export default function AudioLibrary({ clips, profiles }) {
  const [editing, setEditing] = useState(/** @type {string | null} */ (null))
  const [showBuiltin, setShowBuiltin] = useState(false)
  const [confirm, setConfirm] = useState(/** @type {string | null} */ (null))
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  const [progress, setProgress] = useState(/** @type {number | null} */ (null))
  const file = useRef(/** @type {HTMLInputElement | null} */ (null))
  const own = clips.filter((c) => c.custom)
  const builtin = clips.filter((c) => !c.custom)
  const clip = clips.find((c) => c.name === editing)

  /** Profiles that use a file, by name. @param {string} n */
  const usedBy = (n) => profiles.filter((p) => profileClips(p).has(n)).map((p) => p.name)

  /** @param {File} f */
  function upload(f) {
    setError('')
    const form = new FormData()
    form.append('file', f)
    if (name.trim()) form.append('name', name.trim())
    // XHR for the progress (a few MB over WLAN take a moment).
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/audio')
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(e.loaded / e.total)
    xhr.onload = () => {
      setProgress(null)
      let data = {}
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        // not JSON
      }
      if (xhr.status >= 400) setError(/** @type {any} */ (data).error ?? xhr.statusText)
      else setName('')
    }
    xhr.onerror = () => {
      setProgress(null)
      setError('Upload fehlgeschlagen.')
    }
    xhr.send(form)
  }

  /** @param {string} n */
  function remove(n) {
    setError('')
    api(`/audio/files/${encodeURIComponent(n)}`, { method: 'DELETE' })
      .catch((e) => setError(e.message))
      .finally(() => setConfirm(null))
  }

  /** @param {import('../types').Clip} c */
  const row = (c) => {
    const used = usedBy(c.name)
    const replaced = c.custom && c.builtin
    return (
      <div key={c.name} className="clip-row">
        <button
          className="btn btn-ghost btn-icon"
          title="Anhören (mit Schnitt und Lautstärke)"
          onClick={() => {
            unblock()
            stopAll()
            playClip(c.name)
          }}
        >
          <PlayIcon size={18} />
        </button>
        <span className="clip-name">
          <span>
            [{c.name}] {c.meta.marker_s != null && <FlagIcon size={13} className="clip-flag" weight="fill" />}
          </span>
          <span className="hint">
            {size(c.size)}
            {replaced ? ' · ersetzt die mitgelieferte' : ''}
            {used.length ? ` · in ${used.join(', ')}` : ''}
          </span>
        </span>
        <button className="btn btn-ghost btn-icon" title="Bearbeiten: Schnitt, Startmarke, Lautstärke" onClick={() => setEditing(c.name)}>
          <PencilSimpleIcon size={18} />
        </button>
        {c.custom &&
          (confirm === c.name ? (
            <button className="btn btn-danger" onClick={() => remove(c.name)} title={used.length ? `Wird benutzt in: ${used.join(', ')}` : undefined}>
              {used.length ? 'Benutzt – trotzdem?' : replaced ? 'Zurück zur mitgelieferten?' : 'Löschen?'}
            </button>
          ) : (
            <button className="btn btn-ghost btn-icon" title="Löschen" onClick={() => setConfirm(c.name)}>
              <TrashIcon size={18} />
            </button>
          ))}
      </div>
    )
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <WaveformIcon size={18} /> Audiodateien
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="profile-name">
          <input className="input" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Name (leer: aus dem Dateinamen)" />
          <button className="btn btn-primary" disabled={progress != null} onClick={() => file.current?.click()}>
            <UploadSimpleIcon size={16} /> {progress != null ? `${Math.round(progress * 100)} %` : 'Hochladen'}
          </button>
          <input
            ref={file}
            type="file"
            accept="audio/*,.mp3,.ogg,.wav,.m4a,.webm,.flac,.opus"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) upload(f)
            }}
          />
        </div>
        {error && <span className="error">{error}</span>}
        <span className="muted small">mp3, ogg, wav, m4a, webm, flac, opus bis 20 MB. In Texten als [name]. Gleicher Name wie eine mitgelieferte: ersetzt sie.</span>
        {own.length > 0 && <div className="clip-list">{own.map(row)}</div>}
        <button className="event-name" onClick={() => setShowBuiltin(!showBuiltin)}>
          {showBuiltin ? <CaretDownIcon size={16} className="row-icon" /> : <CaretRightIcon size={16} className="row-icon" />}
          <span className="text">
            <span>Mitgeliefert ({builtin.length})</span>
            <span className="hint">Töne, Startsignal, Zahlen und Sprachbausteine</span>
          </span>
        </button>
        {showBuiltin && <div className="clip-list">{builtin.map(row)}</div>}
      </div>
      {clip && <AudioEditor key={clip.url} clip={clip} onClose={() => setEditing(null)} />}
    </div>
  )
}
