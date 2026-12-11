// @ts-check
// The frame: navigation (a sidebar on wide screens, a tab bar at the bottom
// on phones), the top bar, and the pages. "?view=zuschauer" shows only the
// spectator view, full screen. The page is part 0 of the hash ("#sessions",
// see route.js), so a reload stays on it and the back button works.

import { useEffect, useState } from 'react'
import {
  ArrowSquareOutIcon,
  ClockCounterClockwiseIcon,
  CodeIcon,
  FlagCheckeredIcon,
  LockIcon,
  LockOpenIcon,
  MonitorPlayIcon,
  SlidersHorizontalIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  TimerIcon,
  UsersThreeIcon,
  WarningIcon,
} from '@phosphor-icons/react'
import { api, saveSettings, useServer } from './api.js'
import { onBlocked, unblock } from './announcer.js'
import { checkAuth, logout, showLogin, useAuth } from './auth.js'
import { useHashPart } from './route.js'
import LoginDialog, { Locked } from './components/LoginDialog.jsx'
import ApiPage from './pages/Api.jsx'
import Control from './pages/Control.jsx'
import Pilots from './pages/Pilots.jsx'
import Sessions from './pages/Sessions.jsx'
import SettingsPage from './pages/Settings.jsx'
import Watch from './pages/Watch.jsx'

/** [id, title, short label for the phone's tab bar, icon]. At most five on
 * the phone: the best times are part of the pilots, the boards a tab of the
 * settings (until 2026-12 pages of their own, see `OLD_PAGES`). */
const PAGES = /** @type {const} */ ([
  ['control', 'Rennleitung', 'Leitung', FlagCheckeredIcon],
  ['watch', 'Zuschauer', 'Zuschauer', MonitorPlayIcon],
  ['sessions', 'Sessions', 'Sessions', ClockCounterClockwiseIcon],
  ['pilots', 'Piloten', 'Piloten', UsersThreeIcon],
  ['settings', 'Einstellungen', 'Setup', SlidersHorizontalIcon],
  ['api', 'API & Hooks', 'API', CodeIcon],
])
/** Not in the phone's tab bar (no room; reached from the settings). */
const DESKTOP_ONLY = ['api']
/** Only for the race control: hidden without a login (when a password is set). */
const CONTROL_ONLY = ['control', 'settings', 'api']

/** Pages that moved: old links and bookmarks ("#best/all", "#boards/debug")
 * land where they are now. */
const OLD_PAGES = new Map([
  ['best', 'pilots'],
  ['boards', 'settings/boards'],
])
redirectOldPage()

function redirectOldPage() {
  const [first, ...rest] = decodeURIComponent(location.hash.slice(1)).split('/')
  const now = OLD_PAGES.get(first)
  if (now) history.replaceState(null, '', '#' + [now, ...rest].join('/'))
}

const PAGE_IDS = PAGES.map((p) => p[0])

const FULL_SCREEN_WATCH = new URLSearchParams(location.search).get('view') === 'zuschauer'

export default function App() {
  const server = useServer()
  const { state, connected, changed } = server
  const [page, setPage] = useHashPart(0, PAGE_IDS, 'control')
  const stats = useStats(state, changed)
  const [soundBlocked, setSoundBlocked] = useState(false)
  useEffect(() => onBlocked(setSoundBlocked), [])
  const auth = useAuth()
  useEffect(() => {
    checkAuth()
  }, [])
  // Not before the server answered whether we are logged in: no flicker.
  const hideControl = auth.checked && !auth.canEdit
  // A page that went away (not logged in, logged out) shows the spectators;
  // `page` stays, so after the login it is back.
  const shown = hideControl && CONTROL_ONLY.includes(page) ? 'watch' : page

  const boards = state?.boards ?? []
  const failed = boards.filter((b) => b.failed).length
  const lost = boards.reduce((n, b) => n + (b.stats?.lost ?? 0), 0)
  const ok = connected && boards.length > 0 && !failed
  const replay = connected && state?.replay != null
  const dot = replay ? 'status-dot warn' : ok ? 'status-dot' : 'status-dot bad'
  const boardText = !connected
    ? 'Keine Verbindung'
    : replay
      ? 'Wiedergabe statt Boards'
      : `${boards.length} Board${boards.length === 1 ? '' : 's'}${failed ? `, ${failed} ausgefallen` : ''}`
  const raceCount = `Heute · ${stats?.today_races ?? 0} Rennen`

  if (FULL_SCREEN_WATCH) {
    return (
      <div className="main">
        <header className="topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="brand-icon">
              <TimerIcon size={18} />
            </div>
            <span className="kicker">{raceCount}</span>
          </div>
          {!connected && <span className="right error">Keine Verbindung</span>}
        </header>
        <main className="content">{state ? <Watch server={server} state={state} /> : <p className="muted">Verbinde …</p>}</main>
      </div>
    )
  }

  /** @param {boolean} short */
  const nav = (short) =>
    PAGES.filter(([id]) => !(short && DESKTOP_ONLY.includes(id)) && !(hideControl && CONTROL_ONLY.includes(id))).map(([id, title, label, Icon]) => (
      <button key={id} className={shown === id ? 'nav-btn on' : 'nav-btn'} onClick={() => setPage(id)}>
        <span className="nav-icon">
          <Icon size={22} />
          {/* A session runs: seen from every page. */}
          {id === 'control' && state?.active && <span className="nav-live" title="Session läuft" />}
        </span>
        <span>{short ? label : title}</span>
      </button>
    ))

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <TimerIcon size={18} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.15 }}>
            <span style={{ fontWeight: 600 }}>Laptimer</span>
            <span className="muted" style={{ fontSize: 11 }}>
              FPV Zeitmessung
            </span>
          </div>
        </div>
        {nav(false)}
        <div className="board-box">
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className={dot} />
            {boardText}
          </span>
          <span className="muted">{lost} Messungen verloren</span>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            <span className="kicker">{raceCount}</span>
            <span className="title">{PAGES.find((p) => p[0] === shown)?.[1]}</span>
          </div>
          <div className="right">
            <span className="narrow-only board-status" title={boardText}>
              <span className={dot} style={{ flex: 'none' }} />
              <span>{boardText}</span>
            </span>
            {shown === 'watch' && (
              <a className="btn btn-ghost btn-icon" href="?view=zuschauer" target="_blank" title="Als Vollbild in neuem Fenster (für Fernseher/Tablet)">
                <ArrowSquareOutIcon size={20} />
              </a>
            )}
            {soundBlocked && (
              <button className="btn btn-primary" onClick={unblock} title="Der Browser spielt Ton erst nach einem Tipp auf die Seite">
                Ton freigeben
              </button>
            )}
            {state && auth.canEdit && state.settings.sound && state.speakers === 0 && (
              <a
                className="btn btn-ghost speaker-warn"
                href="#settings/announce"
                title="Kein Browser spielt die Ansagen: in den Einstellungen → Ansagen einen als Lautsprecher einschalten"
              >
                <WarningIcon size={18} /> <span className="wide-only">Kein Lautsprecher</span>
              </a>
            )}
            {auth.enabled &&
              (auth.loggedIn ? (
                <button className="btn btn-ghost btn-icon" title="Angemeldet (antippen zum Abmelden)" onClick={() => logout().catch(() => {})}>
                  <LockOpenIcon size={20} />
                </button>
              ) : (
                <button className="btn btn-secondary" onClick={() => showLogin(true)} title="Zum Ändern anmelden">
                  <LockIcon size={18} /> Anmelden
                </button>
              ))}
            {state && auth.canEdit && (
              <button
                className="btn btn-ghost btn-icon"
                title={state.settings.sound ? 'Ansagen aus' : 'Ansagen an'}
                onClick={() => saveSettings(state.settings, { sound: !state.settings.sound })}
              >
                {state.settings.sound ? <SpeakerHighIcon size={20} /> : <SpeakerSlashIcon size={20} />}
              </button>
            )}
          </div>
        </header>
        <main className="content">
          {!state ? (
            <p className="muted">Verbinde mit dem Server …</p>
          ) : shown === 'control' ? (
            <Control server={server} state={state} stats={stats} />
          ) : shown === 'watch' ? (
            <Watch server={server} state={state} />
          ) : shown === 'sessions' ? (
            <Sessions changed={changed} state={state} />
          ) : shown === 'pilots' ? (
            <Pilots state={state} stats={stats} />
          ) : shown === 'api' ? (
            auth.canEdit ? <ApiPage /> : <Locked what="API-Schlüssel und Hooks" />
          ) : auth.canEdit ? (
            <SettingsPage state={state} live={server.live} flash={server.flash} onOpenApi={() => setPage('api')} />
          ) : (
            <Locked what="Die Einstellungen" />
          )}
        </main>
      </div>

      <nav className="bottom-nav">{nav(true)}</nav>
      {auth.dialog && <LoginDialog />}
    </div>
  )
}

/** /api/stats, fetched again when sessions or passes change.
 * @param {import('./types').State | null} state @param {number} changed */
function useStats(state, changed) {
  const [stats, setStats] = useState(/** @type {import('./types').Stats | null} */ (null))
  const activeId = state?.active?.session.id
  const passes = state?.active?.passes.length
  const consecutive = state?.settings.consecutive
  useEffect(() => {
    api('/stats')
      .then(setStats)
      .catch(() => {})
  }, [activeId, passes, changed, consecutive])
  return stats
}
