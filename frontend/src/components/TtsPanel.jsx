// @ts-check
// Settings → Ansagen: how this device speaks (tts.js). System voice or
// Piper; Piper's voices come from the laptimer and are downloaded once onto
// the device. Below, folded: the voices on the laptimer (fetch the CC0
// voices from the internet, add one by hand, delete), with login.

import { useEffect, useRef, useState } from 'react'
import { CaretDownIcon, CaretRightIcon, CheckCircleIcon, CloudArrowDownIcon, DownloadSimpleIcon, MicrophoneIcon, TrashIcon, UploadSimpleIcon } from '@phosphor-icons/react'
import { api } from '../api.js'
import { useAuth } from '../auth.js'
import { downloadVoice, removeVoice, setChoice, useTts } from '../tts.js'

/** @typedef {{id: string, label: string, language?: string, quality?: string, size: number, license?: string | null, catalog: boolean}} ServerVoice */
/** @typedef {{id: string, label: string, size: number, license: string, installed: boolean}} CatalogVoice */
/** @typedef {{id: string, total: number, loaded: number, done: boolean, error: string | null}} ServerDownload */
/** @typedef {{voices: ServerVoice[], catalog: CatalogVoice[], download: ServerDownload | null}} VoicesStatus */

/** @param {number} n */
const mb = (n) => `${Math.round(n / 1024 / 1024)} MB`
/** @param {number} loaded @param {number} total */
const pct = (loaded, total) => (total > 0 ? `${Math.floor((loaded / total) * 100)} %` : mb(loaded))

export default function TtsPanel() {
  const tts = useTts()
  const { canEdit } = useAuth()
  const [status, setStatus] = useState(/** @type {VoicesStatus | null} */ (null))
  const [error, setError] = useState('')
  const [manage, setManage] = useState(false)

  async function load() {
    try {
      setStatus(await api('/voices'))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  useEffect(() => {
    load()
  }, [])
  // While the laptimer downloads a voice: ask every second how far.
  const serverBusy = status?.download != null && !status.download.done
  useEffect(() => {
    if (!serverBusy) return
    const t = setInterval(load, 1000)
    return () => clearInterval(t)
  }, [serverBusy])

  const piper = tts.choice.engine === 'piper'
  const voices = status?.voices ?? []
  const has = (/** @type {string} */ id) => tts.stored.some((v) => v.id === id)
  // Voices on this device that the laptimer no longer has still work.
  const onlyHere = tts.stored.filter((v) => !voices.some((s) => s.id === v.id))

  return (
    <div className="panel">
      <div className="panel-head">
        <MicrophoneIcon size={18} /> Sprachausgabe dieses Geräts
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="seg" role="radiogroup">
          <button className={piper ? '' : 'on'} onClick={() => setChoice({ engine: 'system' })}>
            System
          </button>
          <button className={piper ? 'on' : ''} onClick={() => setChoice({ engine: 'piper' })}>
            Piper
          </button>
        </div>
        <span className="muted small">
          {piper
            ? 'Der Browser rechnet die Sprache selbst (Piper). Klingt auf allen Geräten gleich und knackt nicht. Die Stimme wird einmal vom Laptimer geladen und bleibt im Browser. Tempo und Lautstärke gelten, die Tonhöhe nicht.'
            : 'Die Sprachausgabe des Betriebssystems. Firefox knackt damit am Ende jeder Ansage: dann besser Piper.'}
        </span>

        {piper && (
          <div className="tts-list">
            {voices.length === 0 && onlyHere.length === 0 && (
              <span className="muted small">
                Auf dem Laptimer ist noch keine Piper-Stimme.{canEdit ? ' Unten unter „Stimmen auf dem Laptimer“ holen.' : ''}
              </span>
            )}
            {[...voices.map((v) => ({ id: v.id, label: v.label, size: v.size })), ...onlyHere.map((v) => ({ id: v.id, label: `${v.id} (nur noch hier)`, size: v.size }))].map((v) => {
              const here = has(v.id)
              const chosen = tts.choice.voice === v.id
              const loading = tts.download?.id === v.id
              return (
                <div key={v.id} className={chosen && here ? 'tts-row on' : 'tts-row'}>
                  <button className="tts-pick" disabled={!here} onClick={() => setChoice({ voice: v.id })} title={here ? 'Diese Stimme nehmen' : 'Erst laden'}>
                    <span className={chosen && here ? 'radio on' : 'radio'} />
                    <span className="text">
                      <span>{v.label}</span>
                      <span className="hint">{here ? (chosen && tts.loading ? 'Wird geladen …' : 'Auf diesem Gerät') : mb(v.size)}</span>
                    </span>
                  </button>
                  {here ? (
                    <button className="btn btn-ghost btn-icon" title="Von diesem Gerät löschen" onClick={() => removeVoice(v.id)}>
                      <TrashIcon size={16} />
                    </button>
                  ) : (
                    <button className="btn btn-secondary" disabled={tts.download != null} onClick={() => downloadVoice(v.id)}>
                      <DownloadSimpleIcon size={16} /> {loading && tts.download ? pct(tts.download.loaded, tts.download.total) : 'Laden'}
                    </button>
                  )}
                </div>
              )
            })}
            {piper && tts.choice.voice && !has(tts.choice.voice) && voices.length > 0 && (
              <span className="muted small">Bis eine Stimme geladen ist, spricht die Systemstimme.</span>
            )}
          </div>
        )}
        {tts.error && <span className="error">{tts.error}</span>}
        {error && <span className="error">{error}</span>}

        {canEdit && (
          <>
            <button className="event-name" onClick={() => setManage(!manage)}>
              {manage ? <CaretDownIcon size={16} className="row-icon" /> : <CaretRightIcon size={16} className="row-icon" />}
              <span className="text">
                <span>Stimmen auf dem Laptimer ({status?.voices.length ?? 0})</span>
                <span className="hint">Holen, hochladen, löschen</span>
              </span>
            </button>
            {manage && status && <ServerVoices status={status} onChange={setStatus} />}
          </>
        )}
      </div>
    </div>
  )
}

/** The voices on the laptimer: fetch, upload, delete.
 * @param {{status: VoicesStatus, onChange: (s: VoicesStatus) => void}} props */
function ServerVoices({ status, onChange }) {
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState('')
  const [progress, setProgress] = useState(/** @type {number | null} */ (null))
  const files = useRef(/** @type {HTMLInputElement | null} */ (null))
  const dl = status.download

  /** @param {string} path @param {object} [opts] */
  async function call(path, opts) {
    setError('')
    try {
      onChange(await api(path, opts))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  /** Upload: the .onnx and the .onnx.json together. @param {FileList} list */
  function upload(list) {
    setError('')
    const all = [...list]
    const model = all.find((f) => f.name.endsWith('.onnx'))
    const config = all.find((f) => f.name.endsWith('.onnx.json'))
    if (!model || !config) {
      setError('Bitte beide Dateien zusammen wählen: <stimme>.onnx und <stimme>.onnx.json.')
      return
    }
    const form = new FormData()
    form.append('config', config)
    form.append('model', model)
    // XHR for the progress (60 MB and more over WLAN).
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/voices')
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(e.loaded / e.total)
    xhr.onload = () => {
      setProgress(null)
      let data = /** @type {any} */ ({})
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        // not JSON
      }
      if (xhr.status >= 400) setError(data.error ?? xhr.statusText)
      else onChange(data)
    }
    xhr.onerror = () => {
      setProgress(null)
      setError('Upload fehlgeschlagen.')
    }
    xhr.send(form)
  }

  return (
    <div className="inset" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {status.voices.map((v) => (
        <div key={v.id} className="tts-row">
          <span className="text">
            <span>{v.label}</span>
            <span className="hint">
              {v.id} · {mb(v.size)}
              {v.license ? ` · Lizenz ${v.license}` : ''}
            </span>
          </span>
          {confirm === v.id ? (
            <button className="btn btn-danger" onClick={() => call(`/voices/${encodeURIComponent(v.id)}`, { method: 'DELETE' }).then(() => setConfirm(''))}>
              Wirklich löschen
            </button>
          ) : (
            <button className="btn btn-ghost btn-icon" title="Vom Laptimer löschen (Geräte, die sie geladen haben, behalten sie)" onClick={() => setConfirm(v.id)}>
              <TrashIcon size={16} />
            </button>
          )}
        </div>
      ))}
      <span className="muted small">Aus dem Internet holen (deutsche Stimmen mit freier Lizenz CC0, von HuggingFace; geht nur, wo der Laptimer Internet hat):</span>
      {status.catalog.map((c) => (
        <div key={c.id} className="tts-row">
          <span className="text">
            <span>{c.label}</span>
            <span className="hint">
              {mb(c.size)} · {c.license}
            </span>
          </span>
          {c.installed ? (
            <span className="muted small">
              <CheckCircleIcon size={16} /> da
            </span>
          ) : (
            <button className="btn btn-secondary" disabled={dl != null && !dl.done} onClick={() => call('/voices/download', { body: { id: c.id } })}>
              <CloudArrowDownIcon size={16} /> {dl && !dl.done && dl.id === c.id ? pct(dl.loaded, dl.total) : 'Holen'}
            </button>
          )}
        </div>
      ))}
      {dl?.done && dl.error && <span className="error">{dl.error}</span>}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn-secondary" disabled={progress != null} onClick={() => files.current?.click()}>
          <UploadSimpleIcon size={16} /> {progress != null ? `${Math.floor(progress * 100)} %` : 'Eigene Stimme hochladen'}
        </button>
        <span className="muted small">Piper-Stimme: .onnx und .onnx.json zusammen wählen (z. B. von huggingface.co/rhasspy/piper-voices; Lizenz beachten).</span>
      </div>
      <input
        ref={files}
        type="file"
        multiple
        accept=".onnx,.json"
        hidden
        onChange={(e) => {
          if (e.target.files?.length) upload(e.target.files)
          e.target.value = ''
        }}
      />
      {error && <span className="error">{error}</span>}
    </div>
  )
}
