//! The server's state and what happens to it: levels come in from the
//! boards, passes go into the database, laps are computed, announcements
//! played, and every change goes out to the browsers as JSON.
//!
//! One `Core` lives behind a mutex (`server.rs`). Everything here runs while
//! that lock is held, so it must be quick: no waiting for boards or audio.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::debug::{self, Analysis, DebugBoard, DetectSetup, Recording};
use crate::db::{By, Db, Pilot, Preset, PresetValues, Seat, SessionConfig, SessionRow};
use crate::detect::{ChannelStatus, DetectConfig, DetectionSettings, Detector, Event as DetectEvent, Thresholds};
use crate::esp::board::{Event as BoardEvent, Level, LinkStats};
use crate::events::Events;
use crate::laps::{self, EndRule, PassRecord, PilotResult, Rejected, StartMode};
use crate::announce::{self, Announcer, Legacy, spoken_duration, spoken_seconds};
use crate::stats;

/// Live levels go out this often, µs.
const LIVE_EVERY_US: i64 = 100_000;

/// The settings, kept in the database (key "settings") and edited in the
/// browser.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    pub channels: Vec<ChannelSetting>,
    /// Who flies on each channel (same order as `channels`).
    pub seats: Vec<SeatSetting>,
    /// RX gain of the boards.
    pub gain: u8,
    pub race: RaceSettings,
    pub min_lap_s: f64,
    pub consecutive: u32,
    /// Announcements on (all of them; the header's speaker button).
    #[serde(default = "yes")]
    pub sound: bool,
    /// Which announcement profile.
    #[serde(default)]
    pub announce: AnnounceSettings,
    /// Auto or classic (fixed) thresholds.
    #[serde(default)]
    pub detection: DetectionSettings,
    /// Which gate each board watches, by its id (USB serial number). Boards
    /// not listed watch the finish gate.
    #[serde(default)]
    pub board_roles: BTreeMap<String, BoardRole>,
}

/// Which announcement profile is used (`announce.rs`). The rest are the
/// settings from before the profiles: read once to set up the profile
/// "Standard", never written again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AnnounceSettings {
    /// The id of the active profile (a session can have another one).
    pub profile: String,
    #[serde(skip_serializing)]
    pub start: Option<bool>,
    #[serde(skip_serializing)]
    pub lap: Option<String>,
    #[serde(skip_serializing)]
    pub best: Option<bool>,
    #[serde(skip_serializing)]
    pub finished: Option<bool>,
    #[serde(skip_serializing)]
    pub race_over: Option<bool>,
}

impl Default for AnnounceSettings {
    fn default() -> Self {
        AnnounceSettings {
            profile: announce::STANDARD.into(),
            start: None,
            lap: None,
            best: None,
            finished: None,
            race_over: None,
        }
    }
}

impl AnnounceSettings {
    fn legacy(&self) -> Legacy {
        Legacy {
            start: self.start,
            lap: self.lap.clone(),
            best: self.best,
            finished: self.finished,
            race_over: self.race_over,
        }
    }
}

/// Which gate a board watches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoardRole {
    /// The gate that counts laps.
    #[default]
    Finish,
    /// A pass at the finish only counts after one here (since the last
    /// counted pass).
    Arming,
    /// Not used.
    Off,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChannelSetting {
    pub name: String,
    pub mhz: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeatSetting {
    pub pilot_id: Option<i64>,
    /// Free text; empty: the pilot's callsign, or else the channel name.
    pub label: String,
    /// Off: nobody flies on this channel; left out of sessions.
    #[serde(default = "yes")]
    pub enabled: bool,
    /// The pilot's preset last copied into this channel's detection
    /// (`Core::apply_presets`). The channel keeps its values without one.
    #[serde(default)]
    pub preset_id: Option<i64>,
}

impl Default for SeatSetting {
    fn default() -> Self {
        SeatSetting {
            pilot_id: None,
            label: String::new(),
            enabled: true,
            preset_id: None,
        }
    }
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RaceSettings {
    pub start_mode: StartMode,
    pub end_rule: EndRule,
    pub countdown_s: u32,
}

impl Default for Settings {
    fn default() -> Self {
        let channels = [("R1", 5658), ("R3", 5732), ("R6", 5843), ("R8", 5917)]
            .into_iter()
            .map(|(name, mhz)| ChannelSetting { name: name.into(), mhz })
            .collect::<Vec<_>>();
        Settings {
            seats: vec![SeatSetting::default(); channels.len()],
            channels,
            gain: 30,
            race: RaceSettings {
                start_mode: StartMode::Holeshot,
                end_rule: EndRule::Laps(3),
                countdown_s: 5,
            },
            min_lap_s: 3.0,
            consecutive: 3,
            sound: true,
            announce: AnnounceSettings::default(),
            detection: DetectionSettings::default(),
            board_roles: BTreeMap::new(),
        }
    }
}

/// What the browser shows per board.
#[derive(Debug, Clone, Default, Serialize)]
pub struct BoardView {
    pub port: String,
    /// USB serial number (MAC), stable across plugging.
    pub id: String,
    pub info: String,
    /// The name saved on the board (`NAME`), if any.
    pub name: Option<String>,
    pub levels_per_s: f64,
    pub stats: Option<LinkStats>,
    pub failed: Option<String>,
    pub role: BoardRole,
    /// The board's current level (highest envelope of its channels), dBFS:
    /// to tell the boards apart when assigning their roles.
    pub level_db: Option<f32>,
    /// Replay: the role the board had in the recording, while the page
    /// sets none for it.
    #[serde(skip)]
    pub default_role: Option<BoardRole>,
    #[serde(skip)]
    count: u64,
}

impl BoardView {
    pub fn new(port: String, id: String, info: String, name: Option<String>) -> BoardView {
        BoardView {
            port,
            id,
            info,
            name,
            ..Default::default()
        }
    }
}

/// The session in progress.
struct Active {
    row: SessionRow,
    passes: Vec<PassRecord>,
    results: Vec<PilotResult>,
    /// Channels already announced as finished.
    announced: Vec<bool>,
    best_lap_us: Option<i64>,
    levels_out: Option<BufWriter<File>>,
    /// Passes already sent as `pilot_pass` events.
    reported: HashSet<i64>,
    /// The next countdown second to send as an event (0: done), and whether
    /// `start_signal` went out.
    countdown_next: i64,
    started: bool,
    /// The announcement profile of this session.
    profile: String,
    /// Race: the seat in the lead (for "lead_change").
    leader: Option<usize>,
    /// Race over time: the "time left" marks already announced (seconds).
    time_left_done: Vec<u32>,
    /// The start announcement's variant (None: not announced), for a
    /// speaker that connects during the countdown.
    start_variant: Option<usize>,
}

pub struct Core {
    pub db: Db,
    pub settings: Settings,
    /// The detection of the finish gate (laps) and of the arming gate.
    finish: Detector,
    arming: Detector,
    /// Per channel: the last arming-gate pass, and the last pass that counted
    /// at the finish (wall µs), for the arming rule.
    armed_at: Vec<Option<i64>>,
    last_counted: Vec<Option<i64>>,
    /// Per channel: the last finish pass rejected for the arming rule (id,
    /// wall µs). An arming pass reported later can still let it count.
    unarmed: Vec<Option<(i64, i64)>>,
    /// Host time (µs since `origin`) → wall clock: origin_unix_us + host_us.
    /// All session times come from this one clock (`now_us`), not from the
    /// system clock: a Pi without a battery clock boots with an old time and
    /// NTP later jumps it, sometimes by a day. With two clocks the passes
    /// would then land before the session's start and be dropped.
    origin: Instant,
    origin_unix_us: i64,
    active: Option<Active>,
    pub boards: Vec<BoardView>,
    /// Announcements: profiles, audio files, the messages to the browsers.
    pub announce: Announcer,
    /// How many browsers are switched on as speakers (`server.rs`).
    pub speakers: usize,
    tx: broadcast::Sender<String>,
    /// To the API WebSocket and the hooks (`events.rs`).
    pub events: Events,
    data_dir: PathBuf,
    /// Board debugging: every board's detection of the last minute
    /// (`debug.rs`), and the recording in progress.
    pub debug: Analysis,
    pub recording: Option<Recording>,
    /// The sensor test (Boards → Sensortest), running or the last result.
    pub board_test: Option<crate::boardtest::BoardTest>,
    /// The recording played instead of the boards (`server.rs`, `/api/source`):
    /// `{source, label, channels}`, in the `state` message.
    pub replay: Option<serde_json::Value>,
    /// The replay's rewind flag (`source.rs`): a session start plays the
    /// recording from the beginning. `None` with the boards.
    pub replay_rewind: Option<Arc<AtomicBool>>,
    next_live_us: i64,
    next_rate_us: i64,
}

impl Core {
    pub fn new(
        db: Db,
        data_dir: PathBuf,
        origin: Instant,
        sounds_dir: PathBuf,
        tx: broadcast::Sender<String>,
        events: Events,
    ) -> Core {
        let settings: Settings = db.get_setting("settings").ok().flatten().unwrap_or_default();
        if let Ok(n) = db.close_open_sessions()
            && n > 0
        {
            eprintln!("closed {n} session(s) left open by an earlier run");
        }
        let (finish, arming) = detectors(&settings);
        // The uploaded audio files live next to the database.
        let mut announce = Announcer::new(
            &db,
            sounds_dir,
            data_dir.join("sounds"),
            tx.clone(),
            &settings.announce.legacy(),
        );
        announce.set_enabled(settings.sound);
        let now = unix_now_us();
        let origin_unix_us = now - origin.elapsed().as_micros() as i64;
        Core {
            debug: Analysis::new(debug_setup(&settings), Vec::new(), origin_unix_us, Some(debug::LIVE_KEEP_US)),
            recording: None,
            board_test: None,
            replay: None,
            replay_rewind: None,
            db,
            finish,
            arming,
            armed_at: Vec::new(),
            last_counted: Vec::new(),
            unarmed: Vec::new(),
            settings,
            origin,
            origin_unix_us,
            active: None,
            boards: Vec::new(),
            announce,
            speakers: 0,
            tx,
            events,
            data_dir,
            next_live_us: now,
            next_rate_us: now + 1_000_000,
        }
    }

    fn wall_us(&self, host_us: i64) -> i64 {
        self.origin_unix_us + host_us
    }

    /// Now on the session clock (see `origin`).
    pub fn now_us(&self) -> i64 {
        self.wall_us(self.origin.elapsed().as_micros() as i64)
    }

    /// Follows the system clock again if it jumped (NTP after booting).
    /// Only between sessions: during one, all its times stay on one clock.
    fn resync_clock(&mut self) {
        let host_us = self.origin.elapsed().as_micros() as i64;
        let fresh = unix_now_us() - host_us;
        let jump = fresh - self.origin_unix_us;
        if jump.abs() > 1_000_000 {
            eprintln!("system clock jumped by {:.1} s, following it", jump as f64 / 1e6);
            self.origin_unix_us = fresh;
            self.rebuild_debug();
        }
    }

    /// The boards are (re)started: new board list, fresh detectors.
    pub fn boards_started(&mut self, boards: Vec<BoardView>) {
        self.boards = boards;
        // Board numbers may have changed: an old test result no longer fits.
        self.board_test = None;
        self.apply_roles();
        (self.finish, self.arming) = detectors(&self.settings);
        self.rebuild_debug();
        self.broadcast_state();
    }

    /// Fresh debug detectors (new boards, roles or detection settings).
    fn rebuild_debug(&mut self) {
        let roles = self.boards.iter().map(|b| b.role).collect();
        self.debug = Analysis::new(
            debug_setup(&self.settings),
            roles,
            self.origin_unix_us,
            Some(debug::LIVE_KEEP_US),
        );
    }

    /// The boards for the debug page.
    pub fn debug_boards(&self) -> Vec<DebugBoard> {
        self.boards
            .iter()
            .enumerate()
            .map(|(i, b)| DebugBoard {
                index: i,
                id: b.id.clone(),
                name: b.name.clone(),
                role: b.role,
            })
            .collect()
    }

    /// Starts recording every board's levels (Boards → Debug). Returns the
    /// file name.
    pub fn start_recording(&mut self) -> Result<String> {
        if self.recording.is_some() {
            bail!("Es läuft schon eine Aufnahme.");
        }
        if self.boards.is_empty() {
            bail!("Keine Boards – nichts aufzunehmen.");
        }
        let channels: Vec<String> = self.settings.channels.iter().map(|c| format!("{}@{}", c.name, c.mhz)).collect();
        let r = Recording::start(
            &self.data_dir.join("recordings"),
            self.now_us(),
            self.origin_unix_us,
            &channels,
            self.settings.gain,
            &self.debug_boards(),
            &debug_setup(&self.settings),
        )?;
        let name = r.name.clone();
        self.recording = Some(r);
        Ok(name)
    }

    pub fn stop_recording(&mut self) -> Result<String> {
        let r = self.recording.take().context("Es läuft keine Aufnahme.")?;
        let name = r.name.clone();
        r.finish()?;
        Ok(name)
    }

    /// Writes out the recording's buffered levels (before its file is read).
    pub fn flush_recording(&mut self) {
        if let Some(r) = self.recording.as_mut() {
            let _ = r.flush();
        }
    }

    /// Each board's role from the settings.
    fn apply_roles(&mut self) {
        for b in &mut self.boards {
            b.role = self.settings.board_roles.get(&b.id).copied().or(b.default_role).unwrap_or_default();
        }
    }

    /// True when a working board watches the arming gate: then the arming
    /// rule applies.
    fn has_arming(&self) -> bool {
        self.boards
            .iter()
            .any(|b| b.role == BoardRole::Arming && b.failed.is_none())
    }

    pub fn origin(&self) -> Instant {
        self.origin
    }

    /// Starts the sensor test: `seconds` of every board's levels.
    pub fn start_board_test(&mut self, kind: crate::boardtest::TestKind, seconds: f64) -> Result<()> {
        if self.active.is_some() {
            bail!("Erst die laufende Session beenden.");
        }
        if self.boards.iter().all(|b| b.failed.is_some()) {
            bail!("Keine Boards – nichts zu testen.");
        }
        if !(3.0..=120.0).contains(&seconds) {
            bail!("Die Testdauer muss zwischen 3 und 120 s liegen.");
        }
        let host_us = self.origin.elapsed().as_micros() as i64;
        let stats = self.boards.iter().map(|b| b.stats).collect();
        self.board_test = Some(crate::boardtest::BoardTest::new(kind, host_us, seconds, self.settings.channels.len(), stats));
        Ok(())
    }

    /// The sensor test's progress and numbers; null before the first.
    pub fn board_test_json(&self) -> serde_json::Value {
        let Some(t) = &self.board_test else { return serde_json::Value::Null };
        let host_us = self.origin.elapsed().as_micros() as i64;
        let boards: Vec<_> = self
            .boards
            .iter()
            .map(|b| (b.id.clone(), b.name.clone(), serde_json::to_value(b.role).unwrap_or_default(), b.failed.clone()))
            .collect();
        let channels: Vec<(String, u32)> = self.settings.channels.iter().map(|c| (c.name.clone(), c.mhz)).collect();
        t.json(host_us, &boards, &channels)
    }

    pub fn session_running(&self) -> bool {
        self.active.is_some()
    }

    // --- input from the boards ---

    pub fn on_board_event(&mut self, ev: BoardEvent) -> Result<()> {
        match ev {
            BoardEvent::Levels { board, levels } => {
                if let Some(b) = self.boards.get_mut(board) {
                    b.count += levels.len() as u64;
                }
                self.write_levels(board, &levels)?;
                if let Some(t) = self.board_test.as_mut() {
                    t.push(board, &levels);
                }
                self.debug.push(board, &levels);
                self.debug.advance();
                if let Some(r) = self.recording.as_mut()
                    && let Err(e) = r.write(board, &levels)
                {
                    eprintln!("recording: {e:#}");
                    self.recording = None;
                }
                match self.boards.get(board).map(|b| b.role).unwrap_or_default() {
                    BoardRole::Finish => {
                        self.finish.push(board, &levels);
                        for e in self.finish.advance() {
                            self.on_detect(e)?;
                        }
                    }
                    BoardRole::Arming => {
                        self.arming.push(board, &levels);
                        for e in self.arming.advance() {
                            self.on_arming(e)?;
                        }
                    }
                    BoardRole::Off => {}
                }
            }
            BoardEvent::Stats { board, stats } => {
                if let Some(b) = self.boards.get_mut(board) {
                    b.stats = Some(stats);
                }
                if let Some(t) = self.board_test.as_mut() {
                    t.stats(board, stats);
                }
            }
            BoardEvent::Failed { board, error } => {
                if let Some(b) = self.boards.get_mut(board) {
                    b.failed = Some(error);
                }
                self.broadcast_state();
            }
        }
        Ok(())
    }

    fn write_levels(&mut self, board: usize, levels: &[Level]) -> Result<()> {
        let Some(out) = self.active.as_mut().and_then(|a| a.levels_out.as_mut()) else {
            return Ok(());
        };
        for l in levels {
            writeln!(
                out,
                "{board},{},{},{},{},{}",
                l.channel, l.host_us, l.board_us, l.rssi, l.flags
            )?;
        }
        Ok(())
    }

    fn on_detect(&mut self, e: DetectEvent) -> Result<()> {
        let Some(session_id) = self.active.as_ref().map(|a| a.row.id) else {
            return Ok(());
        };
        match e {
            DetectEvent::Pass(p) => {
                let time_us = self.wall_us(p.time_us);
                let row = &self.active.as_ref().unwrap().row;
                if time_us < row.created_us {
                    return Ok(()); // from before Start was pressed
                }
                let t0 = if row.config.race { row.start_us } else { row.created_us };
                // The arming rule: after the first counted pass, a pass only
                // counts if the arming gate saw the pilot since the last one
                // (`arms`).
                let c = p.channel as usize;
                let last = self.last_counted.get(c).copied().flatten();
                let armed = self.armed_at.get(c).copied().flatten();
                let counts = !self.has_arming() || last.is_none() || armed.is_some_and(|a| arms(a, last, time_us));
                let id = self.db.add_pass(session_id, p.channel, time_us, p.peak_db, false)?;
                if let Some(u) = self.unarmed.get_mut(c) {
                    *u = (!counts).then_some((id, time_us));
                }
                if !counts {
                    // Kept as deleted, with the reason: the page says why,
                    // and the pass editor can restore it. `on_arming` still
                    // lets it count if the arming pass is only late.
                    self.db.reject_pass(id, Rejected::NoArming, self.now_us())?;
                } else if time_us >= t0
                    && let Some(l) = self.last_counted.get_mut(c)
                {
                    *l = Some(time_us);
                }
                self.refresh(counts)?;
            }
            DetectEvent::Retract(p) => {
                let time_us = self.wall_us(p.time_us);
                self.db.remove_auto_pass(session_id, p.channel, time_us)?;
                // A pass taken back mid-session (step 6b: replaced by a
                // stronger one right after it) must not stay the "last
                // counted" of the arming rule: the pass replacing it would be
                // rejected. Back to the counted pass before it, if any.
                let c = p.channel as usize;
                if self.last_counted.get(c).copied().flatten() == Some(time_us) {
                    let row = &self.active.as_ref().unwrap().row;
                    let t0 = if row.config.race { row.start_us } else { row.created_us };
                    let before = self
                        .db
                        .passes(session_id)?
                        .into_iter()
                        .filter(|q| q.channel == p.channel && q.gate == 0 && !q.deleted && q.time_us >= t0 && q.time_us < time_us)
                        .map(|q| q.time_us)
                        .max();
                    self.last_counted[c] = before;
                }
                if self.unarmed.get(c).copied().flatten().is_some_and(|(_, t)| t == time_us) {
                    self.unarmed[c] = None;
                }
                self.refresh(false)?;
                self.events.emit("passes_changed", json!({ "session_id": session_id }));
            }
        }
        Ok(())
    }

    /// A pass at the arming gate: remembered for the arming rule, and stored
    /// (the pass editor shows it).
    fn on_arming(&mut self, e: DetectEvent) -> Result<()> {
        let DetectEvent::Pass(p) = e else {
            if let (DetectEvent::Retract(p), Some(a)) = (e, &self.active) {
                let id = a.row.id;
                self.db.remove_auto_pass(id, p.channel, self.wall_us(p.time_us))?;
            }
            return Ok(());
        };
        let time_us = self.wall_us(p.time_us);
        let c = p.channel as usize;
        if let Some(a) = self.armed_at.get_mut(c) {
            *a = Some(time_us);
        }
        let Some(a) = &self.active else { return Ok(()) };
        if time_us < a.row.created_us {
            return Ok(());
        }
        let session_id = a.row.id;
        let (race, start_us, created_us) = (a.row.config.race, a.row.start_us, a.row.created_us);
        self.db.add_arming_pass(session_id, p.channel, time_us, p.peak_db)?;
        // The finish detector may report its pass before this one: both wait
        // 1 s after the crossing ended, and the arming hump can end later.
        // Then the finish pass was rejected, but the pilot was armed.
        let last = self.last_counted.get(c).copied().flatten();
        let late = match self.unarmed.get(c).copied().flatten() {
            Some((id, t)) if arms(time_us, last, t) => Some((id, t)),
            _ => None,
        };
        let Some((id, t)) = late else {
            self.refresh(false)?;
            return Ok(());
        };
        // Only if it is still rejected (not edited by hand meanwhile).
        let rejected = self.active.as_ref().unwrap().passes.iter().any(|p| p.id == id && p.rejected == Some(Rejected::NoArming));
        self.unarmed[c] = None;
        if !rejected {
            self.refresh(false)?;
            return Ok(());
        }
        self.db.set_pass_deleted(id, false, By { origin: "server", at_us: self.now_us() })?;
        if t >= if race { start_us } else { created_us } {
            self.last_counted[c] = Some(t);
        }
        self.refresh(true)?;
        self.events.emit("passes_changed", json!({ "session_id": session_id }));
        Ok(())
    }

    /// Reloads the active session's passes, recomputes the laps and tells
    /// the browsers. `announce`: play the sounds for what changed.
    fn refresh(&mut self, announce: bool) -> Result<()> {
        // A pass right after the start must not be reported before the
        // `start_signal` (that one otherwise waits for the next `tick`).
        self.countdown_events(self.now_us());
        let Some(a) = self.active.as_mut() else { return Ok(()) };
        a.passes = self.db.passes(a.row.id)?;
        let new = results(&a.row, &a.passes);
        report_passes(a, &new, &self.events);
        if announce {
            let race = a.row.config.race;
            let profile = a.profile.clone();
            let best = new.iter().filter_map(|r| r.best_lap_us).min();
            // A new best lap of the session (training only, and only once
            // there was one before).
            let new_best = !race && best.is_some() && a.best_lap_us.is_some_and(|b| best.unwrap() < b);
            if best.is_some() {
                a.best_lap_us = best;
            }
            let pos = positions(race, &new);
            let laps_goal = match a.row.config.end_rule {
                EndRule::Laps(n) => Some(n as usize),
                _ => None,
            };
            let on = |event: &str| self.announce.on(&profile, event);
            let labels: Vec<String> = a.row.seats.iter().map(|s| s.label.clone()).collect();
            let label = |i: usize| labels[i].clone();
            // One tone however many pilots passed together.
            let mut tone = false;
            let mut calls: Vec<(&str, Value)> = Vec::new();
            let mut finished_now = false;
            for (i, r) in new.iter().enumerate() {
                let old_laps = a.results.get(i).map_or(0, |o| o.laps.len());
                let finished = r.finished_us.is_some();
                if finished && !a.announced[i] {
                    a.announced[i] = true;
                    finished_now = true;
                    if on("finished") {
                        tone |= r.laps.len() > old_laps;
                        calls.push((
                            "finished",
                            json!({
                                "pilot": label(i), "position": pos[i], "laps": r.laps.len(),
                                "total": r.total_us.map(spoken_seconds),
                            }),
                        ));
                        continue;
                    }
                }
                let Some(lap) = r.laps.last().filter(|_| r.laps.len() > old_laps) else {
                    continue;
                };
                tone = true;
                // After n laps the pilot flies lap n + 1.
                let vars = json!({
                    "pilot": label(i), "time": spoken_seconds(lap.duration_us), "lap": r.laps.len(),
                    "next_lap": r.laps.len() + 1, "position": pos[i],
                });
                if new_best && r.best_lap_us == best && on("best") {
                    calls.push(("best", vars));
                } else if finished {
                    // Flies no more lap: just the tone.
                } else if race && laps_goal.is_some_and(|n| n >= 2 && r.laps.len() + 1 == n) && on("last_lap") {
                    calls.push(("last_lap", vars));
                } else if on("lap") {
                    calls.push(("lap", vars));
                }
            }
            // A new leader (not the first one).
            let leader = if race { pos.iter().position(|p| *p == Some(1)) } else { None };
            if let (Some(old), Some(now)) = (a.leader, leader)
                && old != now
            {
                if on("lead_change") {
                    calls.push(("lead_change", json!({ "pilot": label(now), "previous": label(old) })));
                }
                let mut data = seat_json(&a.row.seats[now]);
                data["session_id"] = json!(a.row.id);
                data["previous"] = seat_json(&a.row.seats[old]);
                self.events.emit("lead_change", data);
            }
            if leader.is_some() {
                a.leader = leader;
            }
            if race && finished_now && a.announced.iter().all(|&x| x) && on("race_over") {
                let winner = pos.iter().position(|p| *p == Some(1)).map(label);
                calls.push(("race_over", json!({ "winner": winner })));
            }
            if tone {
                self.announce.event(&profile, "lap_tone", json!({}));
            }
            for (event, vars) in calls {
                self.announce.event(&profile, event, vars);
            }
        }
        // Finished pilots, as events (announced or not).
        let positions = positions(a.row.config.race, &new);
        for (i, r) in new.iter().enumerate() {
            let was = a.results.get(i).is_some_and(|o| o.finished_us.is_some());
            if r.finished_us.is_some() && !was {
                let mut data = seat_json(&a.row.seats[i]);
                data["session_id"] = json!(a.row.id);
                data["laps"] = json!(r.laps.len());
                data["total_us"] = json!(r.total_us);
                data["total_s"] = json!(r.total_us.map(seconds));
                data["best_lap_us"] = json!(r.best_lap_us);
                data["best_lap_s"] = json!(r.best_lap_us.map(seconds));
                data["position"] = json!(positions[i]);
                self.events.emit("pilot_finished", data);
            }
        }
        a.results = new;
        // A race is over when everybody has finished.
        let all_done = a.row.config.race && !a.results.is_empty() && a.results.iter().all(|r| r.finished_us.is_some());
        if all_done {
            self.end_session("finished")?;
        } else {
            self.broadcast_state();
        }
        Ok(())
    }

    // --- sessions ---

    /// `profile`: the announcement profile for this session (None: the
    /// active one).
    pub fn start_session(&mut self, race: bool, profile: Option<String>) -> Result<i64> {
        if self.active.is_some() {
            bail!("Es läuft schon eine Session – erst stoppen.");
        }
        if self.db.unconfirmed_race()?.is_some() {
            bail!("Erst das Ergebnis des letzten Rennens bestätigen (oder verwerfen).");
        }
        self.resync_clock();
        if let Some(rewind) = &self.replay_rewind {
            rewind.store(true, Ordering::Relaxed);
        }
        let profile = match profile.filter(|p| !p.is_empty()) {
            Some(p) if !self.announce.exists(&p) => bail!("Das Ansage-Profil „{p}“ gibt es nicht."),
            Some(p) => p,
            None => self.settings.announce.profile.clone(),
        };
        let s = &self.settings;
        let mut config = if race {
            SessionConfig {
                race: true,
                start_mode: s.race.start_mode,
                end_rule: s.race.end_rule,
                countdown_s: s.race.countdown_s,
                min_lap_s: s.min_lap_s,
                consecutive: s.consecutive,
                detection: Some(s.detection.clone()),
            }
        } else {
            SessionConfig {
                race: false,
                start_mode: StartMode::Flying,
                end_rule: EndRule::Open,
                countdown_s: 0,
                min_lap_s: s.min_lap_s,
                consecutive: s.consecutive,
                detection: Some(s.detection.clone()),
            }
        };
        let pilots = self.db.pilots()?;
        let seats: Vec<Seat> = s
            .channels
            .iter()
            .enumerate()
            .filter(|(i, _)| s.seats.get(*i).is_none_or(|seat| seat.enabled))
            .map(|(i, ch)| {
                let seat = s.seats.get(i).cloned().unwrap_or_default();
                let pilot_name = seat
                    .pilot_id
                    .and_then(|id| pilots.iter().find(|p| p.id == id))
                    .map(|p| p.name.clone());
                let label = if !seat.label.trim().is_empty() {
                    seat.label.trim().to_string()
                } else {
                    pilot_name.unwrap_or_else(|| ch.name.clone())
                };
                Seat {
                    channel: i as u8,
                    channel_name: ch.name.clone(),
                    mhz: ch.mhz,
                    pilot_id: seat.pilot_id,
                    label,
                }
            })
            .collect();

        // The start announcement may need a longer countdown (a start mark
        // late in an audio file).
        let start_plan = if race { self.announce.plan_start(&profile) } else { None };
        if let Some((_, lead)) = start_plan {
            config.countdown_s = config.countdown_s.max(lead);
        }
        let created_us = self.now_us();
        let start_us = created_us + config.countdown_s as i64 * 1_000_000;
        let levels_dir = self.data_dir.join("levels");
        fs::create_dir_all(&levels_dir)?;
        let id = self.db.create_session(&config, created_us, start_us, &seats, None)?;
        let levels_path = levels_dir.join(format!("session_{id}.csv"));
        let mut out = BufWriter::new(File::create(&levels_path)?);
        writeln!(out, "# laptimer session {id}")?;
        let chans: Vec<String> = s
            .channels
            .iter()
            .enumerate()
            .map(|(i, c)| format!("{i}={}@{}", c.name, c.mhz))
            .collect();
        writeln!(out, "# channels: {}", chans.join(" "))?;
        writeln!(
            out,
            "# gain: {}; host_us + {} = wall clock µs",
            s.gain, self.origin_unix_us
        )?;
        let roles: Vec<String> = self
            .boards
            .iter()
            .enumerate()
            .map(|(i, b)| {
                format!(
                    "{i}={}",
                    serde_json::to_value(b.role).unwrap().as_str().unwrap_or("finish")
                )
            })
            .collect();
        writeln!(out, "# roles: {}", roles.join(" "))?;
        // Which board was which (MAC, name), as in a recording.
        for b in self.debug_boards() {
            writeln!(out, "# board {} {}", b.index, serde_json::to_string(&b)?)?;
        }
        writeln!(out, "board,channel,host_us,board_us,rssi,flags")?;
        // Remember the file (the row was made before we knew the id).
        self.db.set_levels_file(id, &levels_path.to_string_lossy())?;

        match start_plan {
            Some((variant, _)) => self.announce.send_start(&profile, variant, config.countdown_s, start_us),
            None if !race => self.announce.event(&profile, "training_start", json!({})),
            None => {}
        }

        let row = self.db.session(id)?.expect("just created");
        let n = row.seats.len();
        let n_channels = self.settings.channels.len();
        self.armed_at = vec![None; n_channels];
        self.last_counted = vec![None; n_channels];
        self.unarmed = vec![None; n_channels];
        self.active = Some(Active {
            row,
            passes: Vec::new(),
            results: Vec::new(),
            announced: vec![false; n],
            best_lap_us: None,
            levels_out: Some(out),
            reported: HashSet::new(),
            countdown_next: config.countdown_s as i64,
            started: false,
            profile,
            leader: None,
            time_left_done: Vec::new(),
            start_variant: start_plan.map(|(v, _)| v),
        });
        let row = &self.active.as_ref().unwrap().row;
        let (end, end_value) = match config.end_rule {
            EndRule::Open => ("open", None),
            EndRule::Laps(n) => ("laps", Some(n)),
            EndRule::Seconds(n) => ("seconds", Some(n)),
        };
        self.events.emit(
            "session_started",
            json!({
                "session_id": id,
                "race": race,
                "start_mode": config.start_mode,
                "end": end,
                "end_value": end_value,
                "countdown_s": config.countdown_s,
                "created_us": created_us,
                "start_us": start_us,
                "pilot_count": row.seats.len(),
                "seats": row.seats.iter().map(seat_json).collect::<Vec<_>>(),
            }),
        );
        self.refresh(false)?;
        Ok(id)
    }

    /// A sample announcement through the speakers (settings page): `event`
    /// with made-up values and the first slot's pilot, from the active
    /// profile, also when the event is switched off.
    pub fn announce_test(&mut self, event: &str) -> Result<()> {
        let pilots = self.db.pilots().unwrap_or_default();
        let name = self
            .settings
            .seats
            .iter()
            .find_map(|s| {
                let label = s.label.trim();
                if !label.is_empty() {
                    return Some(label.to_string());
                }
                s.pilot_id
                    .and_then(|id| pilots.iter().find(|p| p.id == id))
                    .map(|p| p.name.clone())
            })
            .unwrap_or_else(|| "Nitro".into());
        let profile = self.settings.announce.profile.clone();
        if event == "race_start" {
            // As if a race started now.
            let Some((variant, lead)) = self.announce.plan_start(&profile) else {
                bail!("Die Startansage ist aus (oder die Ansagen sind aus).");
            };
            let countdown = self.settings.race.countdown_s.max(lead);
            let start_us = self.now_us() + countdown as i64 * 1_000_000;
            self.announce.send_start(&profile, variant, countdown, start_us);
            return Ok(());
        }
        self.announce.force(&profile, event, announce::sample_vars(event, &name), true, true)
    }

    pub fn stop_session(&mut self) -> Result<()> {
        self.end_session("stopped")
    }

    /// Ends the active session. `reason` (for the event): "stopped" (by
    /// hand), "finished" (everybody in the race finished), "cancelled"
    /// (stopped to be deleted).
    pub fn end_session(&mut self, reason: &str) -> Result<()> {
        let Some(mut a) = self.active.take() else { return Ok(()) };
        if let Some(mut out) = a.levels_out.take() {
            out.flush()?;
        }
        let ended_us = self.now_us();
        self.db.end_session(a.row.id, ended_us)?;
        // Stopped by hand: a start announcement still running in the
        // browsers must not go on (and nothing else that is waiting).
        if reason != "finished" {
            self.announce.stop();
            let event = if reason == "cancelled" { "session_aborted" } else { "session_stopped" };
            self.announce.event(&a.profile, event, json!({}));
        }
        let mut data = result_json(&a.row, &a.results);
        data["reason"] = json!(reason);
        data["ended_us"] = json!(ended_us);
        data["needs_confirmation"] = json!(a.row.config.race && reason != "cancelled");
        self.events.emit("session_stopped", data);
        self.broadcast_state();
        Ok(())
    }

    /// Deletes an ended session with its passes and levels.
    pub fn delete_session(&mut self, id: i64) -> Result<()> {
        let s = self.db.session(id)?.context("Diese Session gibt es nicht.")?;
        if s.ended_us.is_none() {
            bail!("Die Session läuft noch.");
        }
        if let Some(f) = &s.levels_file {
            let _ = fs::remove_file(f);
        }
        self.db.delete_session(id)?;
        let _ = self.tx.send(json!({ "type": "session_changed", "id": id }).to_string());
        self.events
            .emit("session_deleted", json!({ "session_id": id, "race": s.config.race }));
        self.broadcast_state(); // an unconfirmed race may be gone
        Ok(())
    }

    /// Cuts an ended session `TRIM_AFTER_US` after its last pass (finish
    /// gate, not deleted): the levels after it, passes there and the end.
    /// For sessions that ran on after the flying (pilot landed, Stop
    /// forgotten). Rewrites the level file under the core lock, so no one
    /// reads it half done. Returns (cut wall µs, levels removed).
    pub fn trim_session(&mut self, id: i64) -> Result<(i64, usize)> {
        let s = self.db.session(id)?.context("Diese Session gibt es nicht.")?;
        if s.ended_us.is_none() {
            bail!("Die Session läuft noch.");
        }
        let path = s
            .levels_file
            .context("Für diese Session sind keine Pegel aufgezeichnet.")?;
        let last = self
            .db
            .passes(id)?
            .iter()
            .filter(|p| p.gate == 0 && !p.deleted)
            .map(|p| p.time_us)
            .max()
            .context("Die Session hat keinen Durchflug – nichts zum Kürzen.")?;
        let cut_us = last + TRIM_AFTER_US;
        let removed = crate::trace::trim_file(Path::new(&path), cut_us)?;
        if removed == 0 {
            bail!("Die Pegel enden schon spätestens 10 s nach dem letzten Durchflug – nichts zum Kürzen.");
        }
        self.db.trim_session(id, cut_us)?;
        self.session_changed(id)?;
        Ok((cut_us, removed))
    }

    /// Sessions came in from another laptimer (`transfer.rs`): the pages
    /// load their lists again.
    pub fn sessions_imported(&mut self) {
        let _ = self.tx.send(json!({ "type": "session_changed" }).to_string());
        self.broadcast_state();
    }

    /// Deletes every session with its passes and level files (pilots,
    /// settings, keys and hooks stay). Refused while a session runs.
    /// Returns how many were deleted.
    pub fn reset_sessions(&mut self) -> Result<usize> {
        if self.active.is_some() {
            bail!("Es läuft eine Session – erst stoppen.");
        }
        let files: Vec<String> = self
            .db
            .sessions(u32::MAX)?
            .into_iter()
            .filter_map(|s| s.levels_file)
            .collect();
        let n = self.db.delete_all_sessions()?;
        for f in files {
            let _ = fs::remove_file(f);
        }
        let _ = self.tx.send(json!({ "type": "session_changed" }).to_string());
        self.events.emit("sessions_reset", json!({ "deleted": n }));
        self.broadcast_state();
        Ok(n)
    }

    /// The folder of the database and the level files.
    pub fn data_dir(&self) -> &std::path::Path {
        &self.data_dir
    }

    /// The id of the session in progress.
    pub fn active_id(&self) -> Option<i64> {
        self.active.as_ref().map(|a| a.row.id)
    }

    /// Confirms an ended race's result; only then can the next session start.
    pub fn confirm_session(&mut self, id: i64) -> Result<()> {
        let s = self.db.session(id)?.context("Diese Session gibt es nicht.")?;
        if s.ended_us.is_none() {
            bail!("Die Session läuft noch.");
        }
        if s.confirmed_us.is_none() {
            let now = self.now_us();
            self.db.confirm_session(id, now)?;
            let passes = self.db.passes(id)?;
            let mut data = result_json(&s, &results(&s, &passes));
            data["confirmed_us"] = json!(now);
            self.events.emit("race_confirmed", data);
        }
        let _ = self.tx.send(json!({ "type": "session_changed", "id": id }).to_string());
        self.broadcast_state();
        Ok(())
    }

    /// Writes out the active session's buffered levels (before its file is read).
    pub fn flush_levels(&mut self, session_id: i64) -> Result<()> {
        if let Some(a) = self.active.as_mut()
            && a.row.id == session_id
            && let Some(out) = a.levels_out.as_mut()
        {
            out.flush()?;
        }
        Ok(())
    }

    /// Something changed a stored session (a correction): recompute.
    pub fn session_changed(&mut self, session_id: i64) -> Result<()> {
        self.events.emit("passes_changed", json!({ "session_id": session_id }));
        if self.active.as_ref().is_some_and(|a| a.row.id == session_id) {
            self.refresh(false)?;
        } else {
            let _ = self
                .tx
                .send(json!({ "type": "session_changed", "id": session_id }).to_string());
        }
        Ok(())
    }

    /// A pass added by hand that counts like a detected one (API: a button
    /// at the gate): in the running session announced and reported as
    /// `pilot_pass`; otherwise a correction.
    pub fn pass_added(&mut self, session_id: i64) -> Result<()> {
        if self.active_id() == Some(session_id) {
            self.refresh(true)
        } else {
            self.session_changed(session_id)
        }
    }

    /// Saves the settings. Channels and gain only take effect when the
    /// boards are restarted (`server.rs` does that).
    pub fn set_settings(&mut self, mut s: Settings) -> Result<()> {
        if self.active.is_some() && s.channels != self.settings.channels {
            bail!("Kanäle lassen sich erst nach dem Stoppen der Session ändern.");
        }
        self.apply_presets(&mut s)?;
        if !self.announce.exists(&s.announce.profile) {
            s.announce.profile = announce::STANDARD.into();
        }
        self.db.set_setting("settings", &s)?;
        let channels_changed = s.channels != self.settings.channels || s.seats != self.settings.seats;
        self.announce.set_enabled(s.sound);
        let redetect = s.min_lap_s != self.settings.min_lap_s || s.board_roles != self.settings.board_roles;
        let retune = s.detection != self.settings.detection;
        self.settings = s;
        if redetect {
            self.apply_roles();
            (self.finish, self.arming) = detectors(&self.settings);
            self.rebuild_debug();
        } else if retune {
            // Only thresholds or modes: the detectors keep what they learned
            // and the pass in progress, so the race director can adjust a
            // channel between two laps.
            self.finish.set_detection(&self.settings.detection, false);
            self.arming.set_detection(&self.settings.detection, true);
            self.debug.set_detection(&self.settings.detection);
        }
        if channels_changed {
            self.events
                .emit("channels_changed", json!({ "channels": self.channel_list() }));
        }
        self.broadcast_state();
        Ok(())
    }

    /// The channels with who flies on them (the API's view of the settings).
    pub fn channel_list(&self) -> Vec<Value> {
        let pilots = self.db.pilots().unwrap_or_default();
        self.settings
            .channels
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let seat = self.settings.seats.get(i).cloned().unwrap_or_default();
                let pilot = seat.pilot_id.and_then(|id| pilots.iter().find(|p| p.id == id));
                let shown = if !seat.label.trim().is_empty() {
                    seat.label.trim().to_string()
                } else {
                    pilot.map_or(c.name.clone(), |p| p.name.clone())
                };
                json!({
                    "index": i,
                    "name": c.name,
                    "mhz": c.mhz,
                    "enabled": seat.enabled,
                    "pilot_id": seat.pilot_id,
                    "pilot": pilot.map(|p| &p.name),
                    "label": seat.label,
                    "shown": shown,
                })
            })
            .collect()
    }

    /// Presets in new settings `s`, per seat: a seat whose pilot changed gets
    /// the pilot's preset if they have exactly one (none otherwise, also for
    /// free text); a seat whose preset changed gets its values copied into
    /// the finish gate's detection of that channel. Without a preset the
    /// channel keeps what it has (guests, free text).
    fn apply_presets(&self, s: &mut Settings) -> Result<()> {
        let presets = self.db.presets()?;
        for i in 0..s.seats.len() {
            let old = self.settings.seats.get(i).cloned().unwrap_or_default();
            let seat = &mut s.seats[i];
            // Who flies: free text means no pilot (and no preset).
            let flying = |x: &SeatSetting| if x.label.trim().is_empty() { x.pilot_id } else { None };
            let pilot = flying(seat);
            let old_pilot = flying(&old);
            let theirs: Vec<&Preset> = presets.iter().filter(|p| Some(p.pilot_id) == pilot).collect();
            if pilot != old_pilot {
                // A swap may bring the preset along (the page does that).
                if !seat.preset_id.is_some_and(|id| theirs.iter().any(|p| p.id == id)) {
                    seat.preset_id = match theirs.as_slice() {
                        [only] => Some(only.id),
                        _ => None,
                    };
                }
            } else if !seat.preset_id.is_some_and(|id| theirs.iter().any(|p| p.id == id)) {
                seat.preset_id = None; // deleted, or not this pilot's
            }
            // Unchanged: the channel's values may have been tuned since.
            if seat.preset_id == old.preset_id {
                continue;
            }
            let Some(p) = seat.preset_id.and_then(|id| presets.iter().find(|p| p.id == id)) else {
                continue;
            };
            let list = &mut s.detection.finish;
            while list.len() <= i {
                list.push(Thresholds::default());
            }
            list[i] = Thresholds {
                enter_db: p.values.enter_db,
                exit_db: p.values.exit_db,
                mode: Some(p.values.mode),
                min_rise_db: Some(p.values.min_rise_db),
            };
        }
        Ok(())
    }

    /// The finish gate's detection of channel `slot` as preset values (its
    /// mode and minimum swing resolved: what it uses right now).
    fn preset_values(&self, slot: usize) -> Result<PresetValues> {
        if slot >= self.settings.channels.len() {
            bail!("Diesen Slot gibt es nicht.");
        }
        let d = &self.settings.detection;
        let t = d.finish.get(slot).copied().unwrap_or_default();
        Ok(PresetValues {
            mode: t.mode.unwrap_or(d.finish_mode),
            enter_db: t.enter_db,
            exit_db: t.exit_db,
            min_rise_db: t.min_rise_db.unwrap_or(d.min_rise_db),
            gain: self.settings.gain,
        })
    }

    // --- presets ---

    /// A new preset for `pilot_id` from slot `slot`'s current detection; the
    /// slot then uses it.
    pub fn add_preset(&mut self, pilot_id: i64, name: &str, slot: usize) -> Result<i64> {
        let name = name.trim();
        if name.is_empty() {
            bail!("Das Preset braucht einen Namen.");
        }
        self.pilot(pilot_id)?;
        let values = self.preset_values(slot)?;
        let id = self.db.add_preset(pilot_id, name, &values)?;
        self.set_seat_preset(slot, pilot_id, id)?; // broadcasts
        Ok(id)
    }

    /// Renames a preset, and with `slot` overwrites its values with that
    /// slot's current detection.
    pub fn update_preset(&mut self, id: i64, name: Option<&str>, slot: Option<usize>) -> Result<()> {
        let Some(p) = self.db.presets()?.into_iter().find(|p| p.id == id) else {
            bail!("Dieses Preset gibt es nicht.");
        };
        let name = name.map_or(p.name.clone(), |n| n.trim().to_string());
        if name.is_empty() {
            bail!("Das Preset braucht einen Namen.");
        }
        let values = match slot {
            Some(slot) => self.preset_values(slot)?,
            None => p.values,
        };
        self.db.update_preset(id, &name, &values)?;
        match slot {
            Some(slot) => self.set_seat_preset(slot, p.pilot_id, id)?,
            None => self.broadcast_state(),
        }
        Ok(())
    }

    /// Seats using it keep their values.
    pub fn delete_preset(&mut self, id: i64) -> Result<()> {
        self.db.delete_preset(id)?;
        if self.settings.seats.iter().any(|s| s.preset_id == Some(id)) {
            let s = self.settings.clone();
            self.set_settings(s)?; // apply_presets clears it; broadcasts
        } else {
            self.broadcast_state();
        }
        Ok(())
    }

    /// Slot `slot` uses preset `id` (just saved from it, so its values are
    /// already the channel's), if `pilot_id` flies there.
    fn set_seat_preset(&mut self, slot: usize, pilot_id: i64, id: i64) -> Result<()> {
        let mut s = self.settings.clone();
        match s.seats.get_mut(slot) {
            Some(seat) if seat.pilot_id == Some(pilot_id) && seat.label.trim().is_empty() => {
                seat.preset_id = Some(id);
                // Saved directly: the values are the channel's already.
                self.db.set_setting("settings", &s)?;
                self.settings = s;
            }
            _ => {}
        }
        self.broadcast_state();
        Ok(())
    }

    // --- pilots (here, so every change is an event) ---

    pub fn add_pilot(&mut self, name: &str, full_name: &str) -> Result<i64> {
        let id = self.db.add_pilot(name, full_name)?;
        self.events.emit(
            "pilot_added",
            json!({ "pilot_id": id, "name": name, "full_name": full_name }),
        );
        self.broadcast_state();
        Ok(id)
    }

    pub fn update_pilot(&mut self, id: i64, name: &str, full_name: &str) -> Result<()> {
        if !self.db.pilots()?.iter().any(|p| p.id == id) {
            bail!("Diesen Piloten gibt es nicht.");
        }
        self.db.update_pilot(id, name, full_name)?;
        self.events.emit(
            "pilot_updated",
            json!({ "pilot_id": id, "name": name, "full_name": full_name }),
        );
        self.broadcast_state();
        Ok(())
    }

    /// Also takes the pilot out of their slot.
    pub fn delete_pilot(&mut self, id: i64) -> Result<()> {
        let Some(p) = self.db.pilots()?.into_iter().find(|p| p.id == id) else {
            bail!("Diesen Piloten gibt es nicht.");
        };
        self.db.delete_pilot(id)?;
        self.events
            .emit("pilot_deleted", json!({ "pilot_id": id, "name": p.name }));
        if self.settings.seats.iter().any(|s| s.pilot_id == Some(id)) {
            let mut s = self.settings.clone();
            for seat in &mut s.seats {
                if seat.pilot_id == Some(id) {
                    seat.pilot_id = None;
                }
            }
            self.set_settings(s)?; // broadcasts
        } else {
            self.broadcast_state();
        }
        Ok(())
    }

    pub fn pilot(&self, id: i64) -> Result<Pilot> {
        self.db
            .pilots()?
            .into_iter()
            .find(|p| p.id == id)
            .context("Diesen Piloten gibt es nicht.")
    }

    // --- output ---

    /// Called often (every ~10 ms): due announcements, live levels.
    pub fn tick(&mut self) {
        let now = self.now_us();
        self.time_left(now);
        self.countdown_events(now);
        if now >= self.next_rate_us {
            for b in &mut self.boards {
                b.levels_per_s = b.count as f64;
                b.count = 0;
            }
            self.next_rate_us = now + 1_000_000;
        }
        if now >= self.next_live_us {
            self.next_live_us = now + LIVE_EVERY_US;
            for (i, b) in self.boards.iter_mut().enumerate() {
                b.level_db = match b.role {
                    BoardRole::Finish => self.finish.board_level(i),
                    BoardRole::Arming => self.arming.board_level(i),
                    BoardRole::Off => None,
                };
            }
            let n = self.settings.channels.len();
            let arming: Option<Vec<ChannelStatus>> = self
                .has_arming()
                .then(|| (0..n).map(|c| self.arming.status(c)).collect());
            let channels: Vec<ChannelStatus> = (0..self.settings.channels.len())
                .map(|c| self.finish.status(c))
                .collect();
            // Per channel, each board's level (index as in `boards`): to look
            // at one board alone in the detection panel.
            let finish_boards: Vec<Vec<Option<f32>>> = (0..n).map(|c| self.finish.board_levels(c)).collect();
            let arming_boards: Option<Vec<Vec<Option<f32>>>> =
                self.has_arming().then(|| (0..n).map(|c| self.arming.board_levels(c)).collect());
            // Mode "auto_relative": per channel, how far each board is shifted
            // up (dB; null: not in that mode or the board doesn't count). The
            // channel's level and thresholds are on the shifted scale; one
            // board's own thresholds are the channel's minus its shift.
            let finish_shifts: Vec<Vec<Option<f32>>> = (0..n).map(|c| self.finish.board_shifts(c)).collect();
            let arming_shifts: Option<Vec<Vec<Option<f32>>>> =
                self.has_arming().then(|| (0..n).map(|c| self.arming.board_shifts(c)).collect());
            let msg = json!({
                "type": "live", "now_us": now, "channels": channels, "arming": arming, "boards": self.boards,
                "finish_boards": finish_boards, "arming_boards": arming_boards,
                "finish_shifts": finish_shifts, "arming_shifts": arming_shifts,
            });
            let _ = self.tx.send(msg.to_string());
        }
    }

    /// The start announcement of a race still in its countdown, as sent at
    /// its start: for a speaker that connects now (it plays what is ahead).
    pub fn start_announcement(&self) -> Option<String> {
        let a = self.active.as_ref()?;
        let variant = a.start_variant?;
        if a.started || !self.settings.sound {
            return None;
        }
        let msg = json!({
            "type": "announce", "event": "race_start", "variant": variant, "profile": a.profile,
            "start_us": a.row.start_us, "countdown_s": a.row.config.countdown_s,
            "vars": { "countdown": a.row.config.countdown_s },
        });
        Some(msg.to_string())
    }

    /// Race over time: "noch 1 Minute" at the profile's marks (and the
    /// event `time_left` for the hooks, at the same marks).
    fn time_left(&mut self, now: i64) {
        let Some(a) = self.active.as_mut() else { return };
        let EndRule::Seconds(total) = a.row.config.end_rule else { return };
        if !a.row.config.race || now < a.row.start_us {
            return;
        }
        let left_us = a.row.start_us + total as i64 * 1_000_000 - now;
        if left_us <= 0 {
            return;
        }
        let marks = self.announce.profile(&a.profile).time_left.clone();
        // Only the smallest mark that is due (after a pause all of them are).
        let due = marks
            .iter()
            .copied()
            .filter(|&m| m < total && left_us <= m as i64 * 1_000_000 && !a.time_left_done.contains(&m))
            .min();
        let Some(m) = due else { return };
        // The larger ones are past too.
        a.time_left_done.extend(marks.iter().copied().filter(|&x| x >= m));
        let profile = a.profile.clone();
        let id = a.row.id;
        self.announce.event(
            &profile,
            "time_left",
            json!({ "time_left": spoken_duration(m), "seconds": m }),
        );
        self.events.emit("time_left", json!({ "session_id": id, "seconds_left": m }));
    }

    /// `countdown` (every second before the start signal) and
    /// `start_signal` events of the active session.
    fn countdown_events(&mut self, now: i64) {
        let Some(a) = self.active.as_mut() else { return };
        if a.started {
            return;
        }
        let start_us = a.row.start_us;
        while a.countdown_next > 0 && now >= start_us - a.countdown_next * 1_000_000 {
            self.events.emit(
                "countdown",
                json!({ "session_id": a.row.id, "race": a.row.config.race, "seconds_left": a.countdown_next }),
            );
            a.countdown_next -= 1;
        }
        if now >= start_us {
            a.started = true;
            self.events.emit(
                "start_signal",
                json!({ "session_id": a.row.id, "race": a.row.config.race, "start_us": start_us }),
            );
        }
    }

    /// Everything the browser needs to draw the page.
    pub fn state_json(&self) -> serde_json::Value {
        let pilots = self.db.pilots().unwrap_or_default();
        let active = self.active.as_ref().map(|a| {
            json!({
                "session": a.row,
                "passes": a.passes,
                "results": a.results,
            })
        });
        json!({
            "type": "state",
            "now_us": self.now_us(),
            "version": crate::VERSION,
            "settings": self.settings,
            "pilots": pilots,
            "presets": self.db.presets().unwrap_or_default(),
            "boards": self.boards,
            "replay": self.replay,
            "active": active,
            // The ended race still waiting for its result to be confirmed.
            "unconfirmed": self.db.unconfirmed_race().ok().flatten(),
            // Browsers switched on as speakers.
            "speakers": self.speakers,
        })
    }

    pub fn broadcast_state(&self) {
        let _ = self.tx.send(self.state_json().to_string());
    }
}

/// Laps of every seat of a session.
pub fn results(row: &SessionRow, passes: &[PassRecord]) -> Vec<PilotResult> {
    let c = &row.config;
    // Training counts from Start; a race from its start signal.
    let start = if c.race { row.start_us } else { row.created_us };
    row.seats
        .iter()
        .map(|s| laps::compute(s.channel, passes, c.start_mode, c.end_rule, start, c.consecutive))
        .collect()
}

/// Places of the seats: a race by laps, then total time; a training by the
/// best lap. None: no lap yet.
pub fn positions(race: bool, results: &[PilotResult]) -> Vec<Option<usize>> {
    let order: Vec<usize> = if race {
        stats::race_order(results)
    } else {
        let mut o: Vec<usize> = (0..results.len())
            .filter(|&i| results[i].best_lap_us.is_some())
            .collect();
        o.sort_by_key(|&i| results[i].best_lap_us);
        o
    };
    let mut pos = vec![None; results.len()];
    for (place, &i) in order.iter().enumerate() {
        pos[i] = Some(place + 1);
    }
    pos
}

/// µs → seconds, rounded to ms (13.712).
pub fn seconds(us: i64) -> f64 {
    (us as f64 / 1000.0).round() / 1000.0
}

/// Who flies on a seat, for events and the API.
pub fn seat_json(s: &Seat) -> Value {
    json!({
        "channel": s.channel,
        "channel_name": s.channel_name,
        "mhz": s.mhz,
        "pilot_id": s.pilot_id,
        "pilot": s.label,
    })
}

/// Every seat's result in a simple form (API and events), in seat order.
pub fn standings(row: &SessionRow, results: &[PilotResult]) -> Vec<Value> {
    let pos = positions(row.config.race, results);
    row.seats
        .iter()
        .zip(results)
        .enumerate()
        .map(|(i, (seat, r))| {
            let mut v = seat_json(seat);
            let laps: Vec<i64> = r.laps.iter().map(|l| l.duration_us).collect();
            v["position"] = json!(pos[i]);
            v["laps"] = json!(laps.len());
            v["lap_times_us"] = json!(laps);
            v["last_lap_us"] = json!(laps.last());
            v["best_lap_us"] = json!(r.best_lap_us);
            v["best_consecutive_us"] = json!(r.best_consecutive.map(|(sum, _)| sum));
            v["total_us"] = json!(r.total_us);
            v["holeshot_us"] = json!(r.holeshot_us);
            v["finished"] = json!(r.finished_us.is_some());
            v
        })
        .collect()
}

/// A session's result for the `session_stopped` and `race_confirmed`
/// events: the standings and, for a race, the winner.
pub fn result_json(row: &SessionRow, results: &[PilotResult]) -> Value {
    let standings = standings(row, results);
    let winner = standings
        .iter()
        .find(|s| s["position"] == json!(1))
        .map(|s| s["pilot"].clone());
    json!({
        "session_id": row.id,
        "race": row.config.race,
        "winner": if row.config.race { winner } else { None },
        "results": standings,
    })
}

/// New passes of the active session (not deleted, not reported yet) as
/// `pilot_pass` events: which lap they ended, or that they were the
/// holeshot, the first pass of a flying start or didn't count.
fn report_passes(a: &mut Active, new: &[PilotResult], events: &Events) {
    let best = new.iter().filter_map(|r| r.best_lap_us).min();
    let pos = positions(a.row.config.race, new);
    for p in &a.passes {
        if p.gate != 0 || p.deleted || !a.reported.insert(p.id) {
            continue; // `insert` is false: reported before
        }
        let Some(i) = a.row.seats.iter().position(|s| s.channel == p.channel) else {
            continue;
        };
        let r = &new[i];
        let lap = r.laps.iter().find(|l| l.pass_id == p.id);
        let ignored = r.ignored.contains(&p.id);
        let kind = if lap.is_some() {
            "lap"
        } else if ignored {
            "ignored"
        } else if a.row.config.start_mode == StartMode::Holeshot {
            "holeshot"
        } else {
            "start"
        };
        let mut data = seat_json(&a.row.seats[i]);
        let obj = data.as_object_mut().unwrap();
        let lap_us = lap.map(|l| l.duration_us);
        for (k, v) in [
            ("session_id", json!(a.row.id)),
            ("race", json!(a.row.config.race)),
            ("pass_id", json!(p.id)),
            ("time_us", json!(p.time_us)),
            ("manual", json!(p.manual)),
            ("kind", json!(kind)),
            ("reason", json!(ignored.then(|| r.ignored_reason(p.time_us)))),
            ("lap", json!(lap.map(|l| l.number))),
            ("lap_time_us", json!(lap_us)),
            ("lap_time_s", json!(lap_us.map(seconds))),
            ("laps", json!(r.laps.len())),
            ("best_lap_us", json!(r.best_lap_us)),
            ("best_lap_s", json!(r.best_lap_us.map(seconds))),
            ("personal_best", json!(lap_us.is_some() && lap_us == r.best_lap_us)),
            ("session_best", json!(lap_us.is_some() && lap_us == best)),
            ("holeshot_us", json!(r.holeshot_us)),
            ("finished", json!(r.finished_us == Some(p.time_us))),
            ("position", json!(pos[i])),
        ] {
            obj.insert(k.to_string(), v);
        }
        events.emit("pilot_pass", data);
    }
}

/// Both gates time a pass by the middle of a broad hump (±0.3–0.4 s), so an
/// arming pass this close to a finish pass belongs to it, even a little
/// after it: an arming gate right before the finish (or at the same place).
const ARM_SLACK_US: i64 = 1_000_000;

/// The arming rule: does an arming pass at `armed` let the finish pass at
/// `time` count, after the last counted one at `last`? Yes if it came after
/// that one (and not within `ARM_SLACK_US` after it: then it was that pass's)
/// and not later than `ARM_SLACK_US` after this one. The first pass always counts.
fn arms(armed: i64, last: Option<i64>, time: i64) -> bool {
    let Some(last) = last else { return true };
    armed > last + ARM_SLACK_US && armed <= time + ARM_SLACK_US
}

/// Fresh detectors for the finish and the arming gate.
fn detectors(s: &Settings) -> (Detector, Detector) {
    let n = s.channels.len();
    let mut finish = Detector::new(n, detect_config(s));
    finish.set_detection(&s.detection, false);
    let mut arming = Detector::new(n, detect_config(s));
    arming.set_detection(&s.detection, true);
    (finish, arming)
}

/// The debug detectors' settings: the same as for the laps.
fn debug_setup(s: &Settings) -> DetectSetup {
    DetectSetup {
        n_channels: s.channels.len(),
        min_lap_us: (s.min_lap_s * 1e6) as i64,
        detection: s.detection.clone(),
    }
}

fn detect_config(s: &Settings) -> DetectConfig {
    DetectConfig {
        min_lap_us: (s.min_lap_s * 1e6) as i64,
        min_rise_db: s.detection.min_rise_db,
    }
}

/// A lap time as it is spoken: "13,7" (seconds, German decimal comma).
/// `trim_session` keeps this much after the last pass.
const TRIM_AFTER_US: i64 = 10_000_000;

pub fn unix_now_us() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detect::DetectMode;

    /// A core with an in-memory database and its files in a temp folder.
    fn core() -> Core {
        core_in("core")
    }

    /// Same, with a folder of its own (tests run in parallel).
    fn core_in(name: &str) -> Core {
        let dir = std::env::temp_dir().join(format!("laptimer-core-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("clips")).unwrap();
        let (tx, _) = broadcast::channel(16);
        let (hooks, _) = std::sync::mpsc::channel();
        Core::new(
            Db::open(":memory:").unwrap(),
            dir.clone(),
            Instant::now(),
            dir.join("clips"),
            tx.clone(),
            Events::new(tx, hooks),
        )
    }

    /// The announcements sent to the browsers so far.
    fn announced(rx: &mut broadcast::Receiver<String>) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(m) = rx.try_recv() {
            let v: Value = serde_json::from_str(&m).unwrap();
            if v["type"] == "announce" {
                out.push(v);
            }
        }
        out
    }

    #[test]
    fn start_mark_extends_the_countdown() {
        let mut c = core_in("start");
        fs::write(c.data_dir.join("clips").join("los.wav"), b"RIFF").unwrap();
        let meta = announce::ClipMeta {
            start_s: 0.5,
            marker_s: Some(6.2),
            ..Default::default()
        };
        c.announce.set_meta(&c.db, "los", meta).unwrap();
        let mut p = c.announce.profile(announce::STANDARD).clone();
        p.start.variants = vec![vec![announce::StartItem {
            at_s: 0.0,
            say: "[los]".into(),
            extend: true,
        }]];
        c.announce.save_profile(&c.db, p).unwrap();
        let mut s = c.settings.clone();
        s.race.countdown_s = 3;
        c.set_settings(s).unwrap();
        let mut rx = c.tx.subscribe();
        c.start_session(true, None).unwrap();
        // The mark is 5.7 s into the cut: 6 s countdown instead of 3.
        let row = c.active.as_ref().unwrap().row.clone();
        assert_eq!(row.config.countdown_s, 6);
        assert_eq!(row.start_us - row.created_us, 6_000_000);
        let start: Vec<Value> = announced(&mut rx).into_iter().filter(|m| m["event"] == "race_start").collect();
        assert_eq!(start.len(), 1);
        assert_eq!(start[0]["countdown_s"], 6);
        assert_eq!(start[0]["start_us"], row.start_us);
        // A speaker joining now gets it too; stopping tells the browsers.
        assert!(c.start_announcement().is_some());
        c.stop_session().unwrap();
        assert!(c.start_announcement().is_none());
        let mut stop = false;
        while let Ok(m) = rx.try_recv() {
            stop |= m.contains("announce_stop");
        }
        assert!(stop);
    }

    #[test]
    fn time_left_and_lead_change() {
        let mut c = core_in("race");
        let mut p = c.announce.profile(announce::STANDARD).clone();
        for e in ["time_left", "lead_change", "lap"] {
            p.events.get_mut(e).unwrap().enabled = true;
        }
        p.time_left = vec![60, 30];
        c.announce.save_profile(&c.db, p).unwrap();
        let mut s = c.settings.clone();
        s.race.countdown_s = 0;
        s.race.end_rule = EndRule::Seconds(120);
        c.set_settings(s).unwrap();
        let mut rx = c.tx.subscribe();
        let id = c.start_session(true, None).unwrap();
        let t0 = c.active.as_ref().unwrap().row.start_us;
        let sec = 1_000_000;
        // 61 s left: nothing; 59 s: "1 Minute"; once only; 29 s: "30 Sekunden".
        c.time_left(t0 + 59 * sec);
        c.time_left(t0 + 61 * sec);
        c.time_left(t0 + 62 * sec);
        c.time_left(t0 + 91 * sec);
        let left: Vec<String> = announced(&mut rx)
            .into_iter()
            .filter(|m| m["event"] == "time_left")
            .map(|m| m["vars"]["time_left"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(left, vec!["1 Minute", "30 Sekunden"]);

        // Holeshots, then slot 1 is ahead (silently: the first leader), then slot 0.
        let by = By { origin: "server", at_us: t0 };
        let pass = |c: &mut Core, ch: u8, t: i64| {
            c.db.add_manual_pass(id, ch, t0 + t, -20.0, by).unwrap();
            c.refresh(true).unwrap();
        };
        pass(&mut c, 0, sec);
        pass(&mut c, 1, sec + 200_000);
        pass(&mut c, 1, 19 * sec);
        pass(&mut c, 0, 20 * sec);
        let lead = |rx: &mut broadcast::Receiver<String>| -> Vec<(String, String)> {
            announced(rx)
                .into_iter()
                .filter(|m| m["event"] == "lead_change")
                .map(|m| (m["vars"]["pilot"].as_str().unwrap().to_string(), m["vars"]["previous"].as_str().unwrap().to_string()))
                .collect()
        };
        assert!(lead(&mut rx).is_empty());
        pass(&mut c, 0, 35 * sec);
        let labels: Vec<String> = c.active.as_ref().unwrap().row.seats.iter().map(|s| s.label.clone()).collect();
        assert_eq!(lead(&mut rx), vec![(labels[0].clone(), labels[1].clone())]);
    }

    fn seat(pilot_id: Option<i64>, preset_id: Option<i64>) -> SeatSetting {
        SeatSetting {
            pilot_id,
            preset_id,
            ..Default::default()
        }
    }

    #[test]
    fn arming_rule() {
        let s = 1_000_000;
        // The first pass counts without arming.
        assert!(arms(0, None, 10 * s));
        // Armed during the lap, or a little before or after the finish pass.
        assert!(arms(20 * s, Some(10 * s), 30 * s));
        assert!(arms(30 * s - 150_000, Some(10 * s), 30 * s));
        assert!(arms(30 * s + 700_000, Some(10 * s), 30 * s));
        // Just after the last counted pass: that one's arming pass.
        assert!(!arms(10 * s + 700_000, Some(10 * s), 30 * s));
        // Before the last pass, or long after this one.
        assert!(!arms(9 * s, Some(10 * s), 30 * s));
        assert!(!arms(32 * s, Some(10 * s), 30 * s));
    }

    #[test]
    fn presets_follow_the_pilot() {
        let mut c = core();
        let anna = c.add_pilot("Anna", "").unwrap();
        let ben = c.add_pilot("Ben", "").unwrap();
        // Slot 0 manual at -20/-26 with 10 dB: saved as Anna's preset.
        let mut s = c.settings.clone();
        s.seats[0] = seat(Some(anna), None);
        s.detection.finish = vec![Thresholds {
            enter_db: -20.0,
            exit_db: -26.0,
            mode: Some(DetectMode::Classic),
            min_rise_db: Some(10.0),
        }];
        c.set_settings(s).unwrap();
        let whoop = c.add_preset(anna, "Whoop", 0).unwrap();
        assert_eq!(c.settings.seats[0].preset_id, Some(whoop));

        // Anna moves to slot 2 (swap with nobody): her only preset comes along.
        let mut s = c.settings.clone();
        s.seats[0] = seat(Some(ben), None);
        s.seats[2] = seat(Some(anna), None);
        c.set_settings(s).unwrap();
        assert_eq!(c.settings.seats[2].preset_id, Some(whoop));
        assert_eq!(c.settings.detection.finish[2].enter_db, -20.0);
        assert_eq!(c.settings.detection.finish[2].mode, Some(DetectMode::Classic));
        assert_eq!(c.settings.detection.min_rise(false, 3)[2], 10.0);
        // Ben has none: slot 0 keeps its values.
        assert_eq!(c.settings.seats[0].preset_id, None);
        assert_eq!(c.settings.detection.finish[0].enter_db, -20.0);

        // Tuned by hand afterwards: stays, the preset is not applied again.
        let mut s = c.settings.clone();
        s.detection.finish[2].enter_db = -18.0;
        c.set_settings(s).unwrap();
        assert_eq!(c.settings.detection.finish[2].enter_db, -18.0);

        // Two presets: none is picked on its own, one can be chosen.
        let race = c.add_preset(anna, "5 Zoll", 2).unwrap();
        assert!(c.add_preset(anna, "5 Zoll", 2).is_err()); // names are unique per pilot
        let mut s = c.settings.clone();
        s.seats[2] = seat(None, None);
        s.seats[3] = seat(Some(anna), None);
        c.set_settings(s).unwrap();
        assert_eq!(c.settings.seats[3].preset_id, None);
        let mut s = c.settings.clone();
        s.seats[3].preset_id = Some(race);
        c.set_settings(s).unwrap();
        assert_eq!(c.settings.detection.finish[3].enter_db, -18.0);

        // Free text: no preset. A deleted preset leaves the values.
        let mut s = c.settings.clone();
        s.seats[3].label = "Gast".into();
        c.set_settings(s).unwrap();
        assert_eq!(c.settings.seats[3].preset_id, None);
        let mut s = c.settings.clone();
        s.seats[1] = seat(Some(anna), Some(whoop));
        c.set_settings(s).unwrap();
        c.delete_preset(whoop).unwrap();
        assert_eq!(c.settings.seats[1].preset_id, None);
        assert_eq!(c.settings.detection.finish[1].enter_db, -20.0);
    }
}
