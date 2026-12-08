// @ts-check
// Announcement templates (server/src/announce.rs): text with `{variable}`
// for values and `[name]` for an audio file, e.g.
// "[fanfare] Neue Bestzeit für {pilot}: {time}!". Filled in here, in the
// browser: the server only says which event and with which values.

/** @typedef {{text: string} | {clip: string}} Part */

/**
 * The events a profile has texts for, in the order the settings show them.
 * `vars`: what can be used in the texts. `race`/`training`: when it comes.
 * @type {{key: string, label: string, hint: string, vars: string[]}[]}
 */
export const EVENTS = [
  { key: 'training_start', label: 'Training beginnt', hint: 'Beim Start eines Trainings', vars: [] },
  { key: 'lap_tone', label: 'Rundenton', hint: 'Nach jeder Runde, einmal auch wenn mehrere zugleich durchfliegen', vars: [] },
  { key: 'lap', label: 'Runde', hint: 'Nach jeder Runde, pro Pilot', vars: ['pilot', 'time', 'lap', 'next_lap', 'position'] },
  { key: 'best', label: 'Neue Bestzeit', hint: 'Training: statt der Runden-Ansage', vars: ['pilot', 'time', 'lap', 'position'] },
  { key: 'last_lap', label: 'Letzte Runde', hint: 'Rennen nach Runden: statt der Runden-Ansage', vars: ['pilot', 'time', 'lap', 'next_lap', 'position'] },
  { key: 'finished', label: 'Pilot im Ziel', hint: 'Rennen: statt der Runden-Ansage', vars: ['pilot', 'position', 'laps', 'total'] },
  { key: 'race_over', label: 'Rennen beendet', hint: 'Rennen: wenn alle im Ziel sind', vars: ['winner'] },
  { key: 'time_left', label: 'Restzeit', hint: 'Rennen nach Zeit: an den eingestellten Marken', vars: ['time_left', 'seconds'] },
  { key: 'lead_change', label: 'Führungswechsel', hint: 'Rennen: jemand anderes liegt vorn', vars: ['pilot', 'previous'] },
  { key: 'session_stopped', label: 'Session gestoppt', hint: 'Von Hand gestoppt', vars: [] },
  { key: 'session_aborted', label: 'Session abgebrochen', hint: 'Abgebrochen (wird gelöscht)', vars: [] },
]

/** What the variables are, for the editor. @type {Record<string, string>} */
export const VAR_LABELS = {
  pilot: 'Pilot',
  time: 'Rundenzeit („13,7“)',
  lap: 'Runden geflogen',
  next_lap: 'Runde, die jetzt beginnt',
  position: 'Platz',
  laps: 'Runden',
  total: 'Gesamtzeit',
  winner: 'Sieger',
  time_left: 'Restzeit („1 Minute“)',
  seconds: 'Restzeit in Sekunden',
  previous: 'Bisher vorn',
  countdown: 'Countdown in Sekunden',
}

/** Made-up values for samples (as `announce::sample_vars` on the server). @param {string} pilot */
export function sampleVars(pilot = 'Nitro') {
  return {
    pilot,
    time: '13,7',
    lap: 2,
    next_lap: 3,
    position: 1,
    laps: 3,
    total: '45,2',
    winner: pilot,
    time_left: '1 Minute',
    seconds: 60,
    previous: 'Rookie',
    countdown: 5,
  }
}

const TOKEN = /\[([A-Za-z0-9_-]{1,40})\]|\{([a-z_]+)\}/g

/**
 * The parts of a filled-in template: texts (said by the speech synthesis)
 * and audio files, in order. Neighbouring texts become one (it sounds
 * smoother). Unknown variables are left out.
 * @param {string} template @param {Record<string, unknown>} vars @returns {Part[]}
 */
export function render(template, vars) {
  /** @type {Part[]} */
  const parts = []
  let text = ''
  let last = 0
  const flush = () => {
    const t = text.replace(/\s+/g, ' ').trim()
    // Only punctuation left (e.g. "," between two files): nothing to say.
    if (/[\p{L}\p{N}]/u.test(t)) parts.push({ text: t })
    text = ''
  }
  for (const m of template.matchAll(TOKEN)) {
    text += template.slice(last, m.index)
    last = (m.index ?? 0) + m[0].length
    if (m[1]) {
      flush()
      parts.push({ clip: m[1] })
    } else {
      const v = vars[m[2]]
      text += v == null ? '' : String(v)
    }
  }
  text += template.slice(last)
  flush()
  return parts
}

/** The audio files a template uses. @param {string} template */
export function clipsIn(template) {
  return [...template.matchAll(TOKEN)].filter((m) => m[1]).map((m) => m[1])
}

/** Every audio file a profile uses. @param {import('./types').Profile} p */
export function profileClips(p) {
  const names = new Set()
  for (const e of Object.values(p.events)) for (const v of e.variants) for (const c of clipsIn(v)) names.add(c)
  for (const v of p.start.variants) for (const it of v) for (const c of clipsIn(it.say)) names.add(c)
  return names
}

/** How a template reads, with the sample values (for lists). @param {string} template */
export function preview(template) {
  return render(template, sampleVars())
    .map((p) => ('clip' in p ? `[${p.clip}]` : p.text))
    .join(' ')
}
