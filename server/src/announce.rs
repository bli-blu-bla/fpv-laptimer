//! Announcements. The server plays nothing itself: it tells the browsers
//! what happened (WebSocket message `announce`), and every browser switched
//! on as a speaker (`frontend/src/announcer.js`) turns that into speech and
//! sounds. That way the sound comes from where the people are (a laptop
//! with a Bluetooth box), not from the Pi at the first gate.
//!
//! What is said comes from an **announcement profile**: per event a list of
//! texts (variants, one is picked at random, not the same twice in a row)
//! with `{variable}` for values and `[clip]` for an audio file. The profiles
//! are kept in the database (key `announce_profiles`), the one called
//! "Standard" always exists (it can be edited and reset, not deleted). The
//! templates are only filled in in the browser; the server only needs to
//! know which events are switched on and how long a start announcement runs
//! before the start (`start_lead_s`).
//!
//! Audio files: the ones that come with the program (`--sounds`, read only)
//! and the uploaded ones (`<data>/sounds`); an upload with the same name
//! replaces a built-in one. How a file is played (cut, start mark, volume,
//! fades) is kept apart (key `audio_meta`): the file itself is never changed.
//!
//! Messages to the browsers (`type: "announce"`):
//! - `{event, variant, vars, profile}`: an event, e.g. `lap`.
//! - `{event: "race_start", variant, profile, start_us, countdown_s}`: the
//!   start announcement, played so that its items fall on their time
//!   relative to the start (`start_us`, server clock).
//! - `{parts: [{text} | {clip}], interrupt}`: said as it is (API).
//!
//! `{type: "announce_stop"}` empties the browsers' queues,
//! `{type: "announce_config"}` tells them to load profiles and files again.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::db::Db;

/// The id of the profile that always exists.
pub const STANDARD: &str = "standard";

/// The events a profile has texts for. (key, German name for errors)
pub const EVENTS: &[&str] = &[
    "training_start",
    "lap_tone",
    "lap",
    "best",
    "last_lap",
    "finished",
    "race_over",
    "time_left",
    "lead_change",
    "session_stopped",
    "session_aborted",
];

/// Audio files the browsers can play.
pub const AUDIO_EXTENSIONS: &[&str] = &["mp3", "ogg", "oga", "wav", "m4a", "aac", "webm", "flac", "opus"];

/// Largest audio file that can be uploaded.
pub const MAX_AUDIO_BYTES: usize = 20 * 1024 * 1024;

// --- profiles ---

/// One announcement profile.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Profile {
    pub id: String,
    pub name: String,
    /// Speech synthesis in the browser.
    pub voice: Voice,
    /// Per event (keys from `EVENTS`).
    pub events: BTreeMap<String, EventTexts>,
    /// The start of a race.
    pub start: StartTexts,
    /// Race over time: announced this many seconds before the end.
    pub time_left: Vec<u32>,
}

impl Default for Profile {
    fn default() -> Self {
        standard_profile()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Voice {
    /// The browser's voice by name (each device has its own; missing: the
    /// first German one).
    pub name: String,
    /// 0.5–2, 1 = normal.
    pub rate: f32,
    /// 0–2, 1 = normal.
    pub pitch: f32,
    /// 0–1.
    pub volume: f32,
}

impl Default for Voice {
    fn default() -> Self {
        Voice {
            name: String::new(),
            rate: 1.0,
            pitch: 1.0,
            volume: 1.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct EventTexts {
    pub enabled: bool,
    /// Templates: `{pilot}` etc. for values, `[name]` for an audio file.
    pub variants: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct StartTexts {
    pub enabled: bool,
    /// Each variant is a timeline; one is picked per race.
    pub variants: Vec<Vec<StartItem>>,
}

/// One piece of a start announcement.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct StartItem {
    /// When, seconds relative to the start signal (−3: three seconds before).
    /// An item that begins with an audio file with a start mark: the mark
    /// falls on this time.
    pub at_s: f64,
    /// A template like the events' (no variables except `{countdown}`).
    pub say: String,
    /// The countdown is made longer if this item does not fit into it;
    /// otherwise the item is left out then.
    pub extend: bool,
}

fn texts(enabled: bool, variants: &[&str]) -> EventTexts {
    EventTexts {
        enabled,
        variants: variants.iter().map(|s| s.to_string()).collect(),
    }
}

fn item(at_s: f64, say: &str) -> StartItem {
    StartItem {
        at_s,
        say: say.to_string(),
        extend: false,
    }
}

/// "Standard": what the laptimer said before the profiles, spoken by the
/// browser; tones and the start signal are audio files.
pub fn standard_profile() -> Profile {
    let mut events = BTreeMap::new();
    events.insert("training_start".into(), texts(true, &["Training läuft"]));
    events.insert("lap_tone".into(), texts(true, &["[runde]"]));
    events.insert("lap".into(), texts(false, &["{pilot}, {time}"]));
    events.insert(
        "best".into(),
        texts(true, &["Pilot {pilot} hat eine neue Bestzeit erzielt: {time}"]),
    );
    events.insert("last_lap".into(), texts(false, &["{pilot}, letzte Runde"]));
    events.insert("finished".into(), texts(true, &["{pilot} ist im Ziel"]));
    events.insert("race_over".into(), texts(true, &["Rennen beendet"]));
    events.insert("time_left".into(), texts(false, &["Noch {time_left}"]));
    events.insert("lead_change".into(), texts(false, &["{pilot} übernimmt die Führung"]));
    events.insert("session_stopped".into(), texts(false, &["Session beendet"]));
    events.insert("session_aborted".into(), texts(false, &["Session abgebrochen"]));
    Profile {
        id: STANDARD.into(),
        name: "Standard".into(),
        voice: Voice::default(),
        events,
        start: StartTexts {
            enabled: true,
            variants: vec![vec![
                item(-8.0, "Piloten, macht euch bereit"),
                item(-5.0, "Rennen beginnt in"),
                item(-3.0, "3"),
                item(-2.0, "2"),
                item(-1.0, "1"),
                item(0.0, "[start]"),
            ]],
        },
        time_left: vec![60, 30, 10],
    }
}

/// The old settings (before the profiles), for the first Standard profile.
#[derive(Debug, Clone, Default)]
pub struct Legacy {
    pub start: Option<bool>,
    /// off, beep, number, time
    pub lap: Option<String>,
    pub best: Option<bool>,
    pub finished: Option<bool>,
    pub race_over: Option<bool>,
}

impl Legacy {
    fn apply(&self, p: &mut Profile) {
        let mut set = |key: &str, on: Option<bool>| {
            if let (Some(on), Some(e)) = (on, p.events.get_mut(key)) {
                e.enabled = on;
            }
        };
        set("best", self.best);
        set("finished", self.finished);
        set("race_over", self.race_over);
        set("training_start", self.start);
        if let Some(on) = self.start {
            p.start.enabled = on;
        }
        match self.lap.as_deref() {
            Some("off") => {
                set("lap_tone", Some(false));
            }
            Some("number") => {
                set("lap_tone", Some(false));
                if let Some(e) = p.events.get_mut("lap") {
                    *e = texts(true, &["{pilot} ist in Runde {next_lap}"]);
                }
            }
            Some("time") => {
                set("lap_tone", Some(false));
                set("lap", Some(true));
            }
            _ => {}
        }
    }
}

/// Checks a profile from the page or the API and fills in what is missing.
pub fn check_profile(p: &mut Profile) -> Result<()> {
    p.id = p.id.trim().to_string();
    p.name = p.name.trim().to_string();
    if !valid_name(&p.id) {
        bail!("Ungültige Profil-ID (Buchstaben, Ziffern, - und _; höchstens 40 Zeichen).");
    }
    if p.name.is_empty() || p.name.chars().count() > 60 {
        bail!("Das Profil braucht einen Namen (höchstens 60 Zeichen).");
    }
    p.events.retain(|k, _| EVENTS.contains(&k.as_str()));
    let standard = standard_profile();
    for key in EVENTS {
        if !p.events.contains_key(*key) {
            p.events.insert(key.to_string(), standard.events[*key].clone());
        }
    }
    for e in p.events.values_mut() {
        check_variants(&mut e.variants)?;
    }
    if p.start.variants.len() > 20 {
        bail!("Höchstens 20 Varianten pro Ansage.");
    }
    for v in &mut p.start.variants {
        if v.len() > 30 {
            bail!("Eine Startansage hat höchstens 30 Teile.");
        }
        for it in v.iter_mut() {
            if !it.at_s.is_finite() || !(-120.0..=10.0).contains(&it.at_s) {
                bail!("Zeitpunkt einer Startansage: −120 bis 10 s.");
            }
            it.say = it.say.trim().to_string();
            if it.say.chars().count() > 300 {
                bail!("Texte höchstens 300 Zeichen.");
            }
        }
        v.retain(|it| !it.say.is_empty());
        v.sort_by(|a, b| a.at_s.total_cmp(&b.at_s));
    }
    p.start.variants.retain(|v| !v.is_empty());
    p.time_left.retain(|&s| (1..=3600).contains(&s));
    p.time_left.sort_unstable_by(|a, b| b.cmp(a));
    p.time_left.dedup();
    let v = &mut p.voice;
    v.rate = clamp(v.rate, 0.5, 2.0, 1.0);
    v.pitch = clamp(v.pitch, 0.0, 2.0, 1.0);
    v.volume = clamp(v.volume, 0.0, 1.0, 1.0);
    Ok(())
}

fn check_variants(variants: &mut Vec<String>) -> Result<()> {
    for t in variants.iter_mut() {
        *t = t.trim().to_string();
        if t.chars().count() > 300 {
            bail!("Texte höchstens 300 Zeichen.");
        }
    }
    variants.retain(|t| !t.is_empty());
    if variants.len() > 20 {
        bail!("Höchstens 20 Varianten pro Ansage.");
    }
    Ok(())
}

fn clamp(x: f32, lo: f32, hi: f32, default: f32) -> f32 {
    if x.is_finite() { x.clamp(lo, hi) } else { default }
}

/// Ids of profiles and names of audio files.
pub fn valid_name(s: &str) -> bool {
    !s.is_empty() && s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

// --- audio files ---

/// How an audio file is played. Times in seconds from the file's beginning.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ClipMeta {
    /// Cut: played from here …
    pub start_s: f64,
    /// … to here (None: to the end).
    pub end_s: Option<f64>,
    /// The start mark: in a start announcement this point falls on the
    /// item's time (e.g. the first "Los" on the start signal).
    pub marker_s: Option<f64>,
    /// Volume change, dB.
    pub gain_db: f64,
    pub fade_in_s: f64,
    pub fade_out_s: f64,
}

pub fn check_meta(m: &ClipMeta) -> Result<()> {
    let ok = |x: f64| x.is_finite() && (0.0..=3600.0).contains(&x);
    if !ok(m.start_s) || !m.end_s.is_none_or(ok) || !m.marker_s.is_none_or(ok) {
        bail!("Ungültige Zeit (0 bis 3600 s).");
    }
    if m.end_s.is_some_and(|e| e <= m.start_s) {
        bail!("Das Ende muss nach dem Anfang liegen.");
    }
    if !m.gain_db.is_finite() || !(-30.0..=30.0).contains(&m.gain_db) {
        bail!("Lautstärke: −30 bis +30 dB.");
    }
    if !(0.0..=10.0).contains(&m.fade_in_s) || !(0.0..=10.0).contains(&m.fade_out_s) {
        bail!("Ein- und Ausblenden: 0 bis 10 s.");
    }
    Ok(())
}

/// An audio file for the page.
#[derive(Debug, Clone, Serialize)]
pub struct Clip {
    pub name: String,
    /// Where the browser gets it (with the file's time, so a replaced file
    /// is not taken from the cache).
    pub url: String,
    /// Comes with the program.
    pub builtin: bool,
    /// Uploaded (replaces a built-in one of the same name).
    pub custom: bool,
    pub size: u64,
    pub meta: ClipMeta,
}

fn audio_files(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    for e in rd.flatten() {
        let path = e.path();
        let ext = path
            .extension()
            .map(|x| x.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let stem = path
            .file_stem()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_default();
        if path.is_file() && AUDIO_EXTENSIONS.contains(&ext.as_str()) && valid_name(&stem) {
            out.push((stem, path));
        }
    }
    out
}

// --- the announcer ---

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Store {
    profiles: Vec<Profile>,
}

pub struct Announcer {
    tx: broadcast::Sender<String>,
    /// Off: nothing is announced (the header's speaker button).
    enabled: bool,
    profiles: Vec<Profile>,
    meta: BTreeMap<String, ClipMeta>,
    /// Built-in audio files (read only) and uploaded ones.
    builtin_dir: PathBuf,
    custom_dir: PathBuf,
    /// The variant said last, per (profile, event): not twice in a row.
    last: HashMap<(String, String), usize>,
    rng: u64,
}

impl Announcer {
    /// `legacy`: the old announcement settings, used once to set up Standard.
    pub fn new(
        db: &Db,
        builtin_dir: PathBuf,
        custom_dir: PathBuf,
        tx: broadcast::Sender<String>,
        legacy: &Legacy,
    ) -> Announcer {
        let stored: Option<Store> = db.get_setting("announce_profiles").ok().flatten();
        let mut profiles = stored.map(|s| s.profiles).unwrap_or_default();
        if !profiles.iter().any(|p| p.id == STANDARD) {
            let mut p = standard_profile();
            legacy.apply(&mut p);
            profiles.insert(0, p);
            let _ = db.set_setting(
                "announce_profiles",
                &Store {
                    profiles: profiles.clone(),
                },
            );
        }
        let meta = db.get_setting("audio_meta").ok().flatten().unwrap_or_default();
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(1);
        Announcer {
            tx,
            enabled: true,
            profiles,
            meta,
            builtin_dir,
            custom_dir,
            last: HashMap::new(),
            rng: seed | 1,
        }
    }

    pub fn set_enabled(&mut self, on: bool) {
        self.enabled = on;
    }

    pub fn profiles(&self) -> &[Profile] {
        &self.profiles
    }

    /// The profile with this id, or else Standard.
    pub fn profile(&self, id: &str) -> &Profile {
        self.profiles
            .iter()
            .find(|p| p.id == id)
            .or_else(|| self.profiles.iter().find(|p| p.id == STANDARD))
            .unwrap_or(&self.profiles[0])
    }

    pub fn exists(&self, id: &str) -> bool {
        self.profiles.iter().any(|p| p.id == id)
    }

    /// Whether this event would be announced with this profile.
    pub fn on(&self, profile: &str, event: &str) -> bool {
        self.enabled
            && self
                .profile(profile)
                .events
                .get(event)
                .is_some_and(|e| e.enabled && !e.variants.is_empty())
    }

    /// Announces an event (if it is switched on).
    pub fn event(&mut self, profile: &str, event: &str, vars: Value) {
        if !self.on(profile, event) {
            return;
        }
        let p = self.profile(profile);
        let n = p.events[event].variants.len();
        let id = p.id.clone();
        let variant = self.pick(&id, event, n);
        self.send(json!({
            "type": "announce", "event": event, "variant": variant, "vars": vars, "profile": id,
        }));
    }

    /// A sample (settings page), or an event asked for over the API: like
    /// `event`, also when the event is switched off (not when all
    /// announcements are off, unless `test`).
    pub fn force(&mut self, profile: &str, event: &str, vars: Value, interrupt: bool, test: bool) -> Result<()> {
        if !EVENTS.contains(&event) {
            bail!("Unbekanntes Ereignis '{event}'. Bekannt: {}.", EVENTS.join(", "));
        }
        if !self.enabled && !test {
            bail!("Die Ansagen sind aus.");
        }
        let p = self.profile(profile);
        let n = p.events.get(event).map_or(0, |e| e.variants.len());
        if n == 0 {
            bail!("Für dieses Ereignis gibt es keinen Text.");
        }
        let id = p.id.clone();
        let variant = self.pick(&id, event, n);
        self.send(json!({
            "type": "announce", "event": event, "variant": variant, "vars": vars, "profile": id, "interrupt": interrupt,
        }));
        Ok(())
    }

    /// For a race start: (variant, seconds the countdown must at least
    /// have), or None if the start is not announced.
    pub fn plan_start(&mut self, profile: &str) -> Option<(usize, u32)> {
        let p = self.profile(profile);
        if !self.enabled || !p.start.enabled || p.start.variants.is_empty() {
            return None;
        }
        let n = p.start.variants.len();
        let id = p.id.clone();
        let variant = self.pick(&id, "race_start", n);
        let lead = start_lead_s(&self.profile(&id).start.variants[variant], &self.meta);
        Some((variant, lead))
    }

    pub fn send_start(&mut self, profile: &str, variant: usize, countdown_s: u32, start_us: i64) {
        let id = self.profile(profile).id.clone();
        self.send(json!({
            "type": "announce", "event": "race_start", "variant": variant, "profile": id,
            "start_us": start_us, "countdown_s": countdown_s, "vars": { "countdown": countdown_s },
        }));
    }

    /// Said as it is (API, test): `parts` = `[{text} | {clip}]`.
    pub fn say(&self, parts: Vec<Value>, interrupt: bool) {
        if self.enabled && !parts.is_empty() {
            self.send(json!({ "type": "announce", "parts": parts, "interrupt": interrupt }));
        }
    }

    /// Empties the browsers' queues and stops what is playing.
    pub fn stop(&self) {
        self.send(json!({ "type": "announce_stop" }));
    }

    fn send(&self, msg: Value) {
        let _ = self.tx.send(msg.to_string());
    }

    /// Tells the browsers to load profiles and files again.
    pub fn changed(&self) {
        self.send(json!({ "type": "announce_config" }));
    }

    /// A random variant, not the last one again (if there are two or more).
    fn pick(&mut self, profile: &str, event: &str, n: usize) -> usize {
        if n <= 1 {
            return 0;
        }
        // xorshift: enough for picking a text.
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 7;
        self.rng ^= self.rng << 17;
        let key = (profile.to_string(), event.to_string());
        let last = self.last.get(&key).copied();
        let mut v = (self.rng % n as u64) as usize;
        if Some(v) == last {
            v = (v + 1) % n;
        }
        self.last.insert(key, v);
        v
    }

    // --- changing profiles and files (page, API) ---

    pub fn save_profile(&mut self, db: &Db, mut p: Profile) -> Result<()> {
        check_profile(&mut p)?;
        match self.profiles.iter_mut().find(|x| x.id == p.id) {
            Some(x) => *x = p,
            None => {
                if self.profiles.len() >= 50 {
                    bail!("Höchstens 50 Profile.");
                }
                self.profiles.push(p);
            }
        }
        self.store(db)
    }

    pub fn delete_profile(&mut self, db: &Db, id: &str) -> Result<()> {
        if id == STANDARD {
            bail!("Das Profil „Standard“ lässt sich nicht löschen (nur zurücksetzen).");
        }
        let before = self.profiles.len();
        self.profiles.retain(|p| p.id != id);
        if self.profiles.len() == before {
            bail!("Dieses Profil gibt es nicht.");
        }
        self.store(db)
    }

    /// Standard back to how it comes with the program.
    pub fn reset_standard(&mut self, db: &Db) -> Result<()> {
        let p = standard_profile();
        match self.profiles.iter_mut().find(|x| x.id == STANDARD) {
            Some(x) => *x = p,
            None => self.profiles.insert(0, p),
        }
        self.store(db)
    }

    fn store(&self, db: &Db) -> Result<()> {
        db.set_setting(
            "announce_profiles",
            &Store {
                profiles: self.profiles.clone(),
            },
        )?;
        self.changed();
        Ok(())
    }

    pub fn clips(&self) -> Vec<Clip> {
        let mut by_name: BTreeMap<String, Clip> = BTreeMap::new();
        for (dir, custom) in [(&self.builtin_dir, false), (&self.custom_dir, true)] {
            for (name, path) in audio_files(dir) {
                let md = std::fs::metadata(&path).ok();
                let size = md.as_ref().map_or(0, |m| m.len());
                let mtime = md
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_secs());
                let file = path.file_name().unwrap_or_default().to_string_lossy().to_string();
                let url = format!(
                    "/api/audio/{}/{file}?v={mtime}",
                    if custom { "custom" } else { "clips" }
                );
                let builtin = !custom || by_name.get(&name).is_some_and(|c| c.builtin);
                by_name.insert(
                    name.clone(),
                    Clip {
                        meta: self.meta.get(&name).cloned().unwrap_or_default(),
                        name,
                        url,
                        builtin,
                        custom,
                        size,
                    },
                );
            }
        }
        by_name.into_values().collect()
    }

    pub fn custom_dir(&self) -> &Path {
        &self.custom_dir
    }

    pub fn set_meta(&mut self, db: &Db, name: &str, meta: ClipMeta) -> Result<()> {
        if !self.clips().iter().any(|c| c.name == name) {
            bail!("Diese Audiodatei gibt es nicht.");
        }
        check_meta(&meta)?;
        if meta == ClipMeta::default() {
            self.meta.remove(name);
        } else {
            self.meta.insert(name.to_string(), meta);
        }
        db.set_setting("audio_meta", &self.meta)?;
        self.changed();
        Ok(())
    }

    /// An uploaded file was saved (`path`, already in `custom_dir`): other
    /// uploads of the same name (other extension) go, and so do the cut and
    /// marks (they belonged to the old file).
    pub fn uploaded(&mut self, db: &Db, name: &str, path: &Path) -> Result<()> {
        for (n, p) in audio_files(&self.custom_dir) {
            if n == name && p != path {
                let _ = std::fs::remove_file(p);
            }
        }
        if self.meta.remove(name).is_some() {
            db.set_setting("audio_meta", &self.meta)?;
        }
        self.changed();
        Ok(())
    }

    /// Deletes an uploaded file (a built-in one of the same name comes back).
    pub fn delete_clip(&mut self, db: &Db, name: &str) -> Result<()> {
        let files: Vec<PathBuf> = audio_files(&self.custom_dir)
            .into_iter()
            .filter(|(n, _)| n == name)
            .map(|(_, p)| p)
            .collect();
        if files.is_empty() {
            bail!("Mitgelieferte Audiodateien lassen sich nicht löschen, nur durch eine eigene ersetzen.");
        }
        for f in files {
            std::fs::remove_file(f)?;
        }
        if self.meta.remove(name).is_some() {
            db.set_setting("audio_meta", &self.meta)?;
        }
        self.changed();
        Ok(())
    }

    /// Everything the browsers need: `{profiles, clips}`.
    pub fn config_json(&self) -> Value {
        json!({ "profiles": self.profiles, "clips": self.clips() })
    }
}

/// How many whole seconds before the start a start announcement begins,
/// counting only items that may make the countdown longer (`extend`).
pub fn start_lead_s(items: &[StartItem], meta: &BTreeMap<String, ClipMeta>) -> u32 {
    let mut lead = 0.0f64;
    for it in items.iter().filter(|it| it.extend) {
        lead = lead.max(-begin_s(it, meta));
    }
    // A little slack for rounding (a mark at 3.0000001 s is 3 s).
    (lead - 0.001).ceil().max(0.0) as u32
}

/// When an item starts playing, seconds relative to the start: earlier than
/// `at_s` by its start mark if it begins with an audio file that has one.
pub fn begin_s(it: &StartItem, meta: &BTreeMap<String, ClipMeta>) -> f64 {
    let Some(name) = leading_clip(&it.say) else {
        return it.at_s;
    };
    match meta.get(name) {
        Some(m) => match m.marker_s {
            Some(mark) => it.at_s - (mark - m.start_s).max(0.0),
            None => it.at_s,
        },
        None => it.at_s,
    }
}

/// `[name]` at the very beginning of a template.
fn leading_clip(say: &str) -> Option<&str> {
    let rest = say.trim_start().strip_prefix('[')?;
    let end = rest.find(']')?;
    let name = &rest[..end];
    valid_name(name).then_some(name)
}

/// Made-up values for a sample of `event`.
pub fn sample_vars(event: &str, pilot: &str) -> Value {
    match event {
        "lap" | "best" | "last_lap" => {
            json!({ "pilot": pilot, "time": "13,7", "lap": 2, "next_lap": 3, "position": 1 })
        }
        "finished" => json!({ "pilot": pilot, "position": 1, "laps": 3, "total": "45,2" }),
        "race_over" => json!({ "winner": pilot }),
        "time_left" => json!({ "time_left": "1 Minute", "seconds": 60 }),
        "lead_change" => json!({ "pilot": pilot, "previous": "Rookie" }),
        _ => json!({}),
    }
}

/// A time as it is spoken: "13,7".
pub fn spoken_seconds(us: i64) -> String {
    format!("{:.1}", us as f64 / 1e6).replace('.', ",")
}

/// Time left as it is spoken: "1 Minute", "2 Minuten 30 Sekunden", "10 Sekunden".
pub fn spoken_duration(s: u32) -> String {
    let (m, sec) = (s / 60, s % 60);
    let min = match m {
        0 => String::new(),
        1 => "1 Minute".into(),
        n => format!("{n} Minuten"),
    };
    let secs = match sec {
        0 => String::new(),
        1 => "1 Sekunde".into(),
        n => format!("{n} Sekunden"),
    };
    match (min.is_empty(), secs.is_empty()) {
        (false, false) => format!("{min} {secs}"),
        (false, true) => min,
        _ => secs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(start: f64, marker: Option<f64>) -> BTreeMap<String, ClipMeta> {
        let mut m = BTreeMap::new();
        m.insert(
            "los".to_string(),
            ClipMeta {
                start_s: start,
                marker_s: marker,
                ..Default::default()
            },
        );
        m
    }

    #[test]
    fn lead_from_the_start_mark() {
        let it = StartItem {
            at_s: 0.0,
            say: "[los]".into(),
            extend: true,
        };
        // Mark 6.2 s into the file, cut 0.5 s from the beginning: plays 5.7 s before.
        assert_eq!(begin_s(&it, &meta(0.5, Some(6.2))), -5.7);
        assert_eq!(start_lead_s(std::slice::from_ref(&it), &meta(0.5, Some(6.2))), 6);
        // Exactly 3 s stays 3.
        assert_eq!(start_lead_s(std::slice::from_ref(&it), &meta(0.0, Some(3.0))), 3);
        // Without a mark the file starts on the signal.
        assert_eq!(start_lead_s(std::slice::from_ref(&it), &meta(0.0, None)), 0);
        // Items that may not extend do not count.
        let it2 = StartItem {
            extend: false,
            ..it.clone()
        };
        assert_eq!(start_lead_s(&[it2], &meta(0.0, Some(9.0))), 0);
        // Text first: no mark.
        let it3 = StartItem {
            at_s: -4.0,
            say: "Los [los]".into(),
            extend: true,
        };
        assert_eq!(start_lead_s(&[it3], &meta(0.0, Some(9.0))), 4);
    }

    #[test]
    fn profiles_are_checked() {
        let mut p = standard_profile();
        p.id = "mein profil".into();
        assert!(check_profile(&mut p).is_err());
        p.id = "party-1".into();
        p.events.remove("lap");
        p.events.insert("unknown".into(), EventTexts::default());
        p.time_left = vec![10, 60, 0, 60];
        p.start.variants[0][0].at_s = -3.5;
        check_profile(&mut p).unwrap();
        assert!(p.events.contains_key("lap"));
        assert!(!p.events.contains_key("unknown"));
        assert_eq!(p.time_left, vec![60, 10]);
        // Sorted by time.
        assert_eq!(p.start.variants[0][0].at_s, -5.0);
    }

    #[test]
    fn legacy_settings() {
        let mut p = standard_profile();
        Legacy {
            lap: Some("number".into()),
            best: Some(false),
            ..Default::default()
        }
        .apply(&mut p);
        assert!(!p.events["lap_tone"].enabled);
        assert!(p.events["lap"].enabled);
        assert_eq!(p.events["lap"].variants, vec!["{pilot} ist in Runde {next_lap}"]);
        assert!(!p.events["best"].enabled);
    }

    #[test]
    fn durations() {
        assert_eq!(spoken_duration(60), "1 Minute");
        assert_eq!(spoken_duration(150), "2 Minuten 30 Sekunden");
        assert_eq!(spoken_duration(10), "10 Sekunden");
        assert_eq!(spoken_seconds(13_700_000), "13,7");
    }
}
