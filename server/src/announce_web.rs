//! The page's routes for the announcements (`announce.rs`): profiles,
//! audio files, samples and announcements said as they are. Reading is open
//! (a laptop switched on as a speaker needs no login), changing needs the
//! login (`auth.rs`).
//!
//! - `GET /api/announce` → `{profiles, clips}`
//! - `PUT /api/announce/profiles/{id}` (a profile; new or changed),
//!   `DELETE …/{id}`, `POST /api/announce/profiles/standard/reset`
//! - `POST /api/announce/test {event}`: a sample through the speakers
//! - `POST /api/announce/say {text | clip | parts, interrupt}`,
//!   `POST /api/announce/stop`
//! - `POST /api/audio` (multipart `file`, optional `name`): upload
//! - `PUT /api/audio/files/{name}/meta` (cut, mark, volume), `DELETE
//!   /api/audio/files/{name}` (only uploaded ones)
//! - the files: `/api/audio/clips/…` (built-in), `/api/audio/custom/…`

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use axum::extract::{DefaultBodyLimit, Multipart, Path as UrlPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use crate::announce::{self, AUDIO_EXTENSIONS, ClipMeta, MAX_AUDIO_BYTES, Profile};
use crate::server::App;

type St = State<Arc<App>>;

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route("/announce", get(get_config))
        .route("/announce/profiles/{id}", put(put_profile).delete(delete_profile))
        .route("/announce/profiles/standard/reset", post(reset_standard))
        .route("/announce/test", post(test))
        .route("/announce/say", post(say))
        .route("/announce/stop", post(stop))
        // Multipart adds a little around the file.
        .route(
            "/audio",
            post(upload).layer(DefaultBodyLimit::max(MAX_AUDIO_BYTES + 64 * 1024)),
        )
        .route("/audio/files/{name}", axum::routing::delete(delete_clip))
        .route("/audio/files/{name}/meta", put(put_meta))
}

fn reply(r: Result<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": format!("{e:#}") }))).into_response(),
    }
}

async fn get_config(State(app): St) -> Response {
    reply(Ok(app.core.lock().unwrap().announce.config_json()))
}

async fn put_profile(State(app): St, UrlPath(id): UrlPath<String>, Json(mut p): Json<Profile>) -> Response {
    p.id = id;
    let mut core = app.core.lock().unwrap();
    // Two fields of the core at once: the announcer changes, the db is read.
    let c = &mut *core;
    reply(c.announce.save_profile(&c.db, p).map(|_| json!({})))
}

async fn delete_profile(State(app): St, UrlPath(id): UrlPath<String>) -> Response {
    let mut core = app.core.lock().unwrap();
    let c = &mut *core;
    let r = c.announce.delete_profile(&c.db, &id);
    // The active profile is gone: back to Standard.
    if r.is_ok() && c.settings.announce.profile == id {
        let mut s = c.settings.clone();
        s.announce.profile = announce::STANDARD.into();
        if let Err(e) = c.set_settings(s) {
            return reply(Err(e));
        }
        c.broadcast_state();
    }
    reply(r.map(|_| json!({})))
}

async fn reset_standard(State(app): St) -> Response {
    let mut core = app.core.lock().unwrap();
    let c = &mut *core;
    reply(c.announce.reset_standard(&c.db).map(|_| json!({})))
}

async fn test(State(app): St, Json(args): Json<Value>) -> Response {
    let event = args.get("event").and_then(Value::as_str).unwrap_or("best").to_string();
    reply(app.core.lock().unwrap().announce_test(&event).map(|_| json!({})))
}

async fn say(State(app): St, Json(args): Json<Value>) -> Response {
    reply(say_args(&app, &args))
}

async fn stop(State(app): St) -> Response {
    app.core.lock().unwrap().announce.stop();
    reply(Ok(json!({})))
}

/// `{text}`, `{clip}` or `{parts: [{text} | {clip}]}`, and `interrupt`:
/// said by the speakers as it is (also the API's `announce.say`).
pub fn say_args(app: &App, args: &Value) -> Result<Value> {
    let mut parts: Vec<Value> = Vec::new();
    if let Some(t) = args.get("text").filter(|v| !v.is_null()) {
        parts.push(json!({ "text": t.as_str().context("'text' muss ein Text sein.")? }));
    }
    if let Some(c) = args.get("clip").filter(|v| !v.is_null()) {
        parts.push(json!({ "clip": c.as_str().context("'clip' muss ein Text sein.")? }));
    }
    if let Some(list) = args.get("parts").filter(|v| !v.is_null()) {
        for p in list.as_array().context("'parts' muss eine Liste sein.")? {
            match (
                p.get("text").and_then(Value::as_str),
                p.get("clip").and_then(Value::as_str),
            ) {
                (Some(t), None) => parts.push(json!({ "text": t })),
                (None, Some(c)) => parts.push(json!({ "clip": c })),
                _ => bail!("Jeder Teil in 'parts' ist {{\"text\": …}} oder {{\"clip\": …}}."),
            }
        }
    }
    let core = app.core.lock().unwrap();
    let clips = core.announce.clips();
    for p in &mut parts {
        if let Some(t) = p.get("text").and_then(Value::as_str) {
            let t = t.trim();
            if t.is_empty() || t.chars().count() > 500 {
                bail!("Texte: 1 bis 500 Zeichen.");
            }
        }
        if let Some(c) = p.get("clip").and_then(Value::as_str)
            && !clips.iter().any(|x| x.name == c)
        {
            bail!("Die Audiodatei '{c}' gibt es nicht.");
        }
    }
    if parts.is_empty() {
        bail!("Nichts zu sagen: 'text', 'clip' oder 'parts' angeben.");
    }
    let interrupt = match args.get("interrupt") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => bail!("'interrupt' muss true oder false sein."),
    };
    if !core.settings.sound {
        bail!("Die Ansagen sind aus.");
    }
    core.announce.say(parts.clone(), interrupt);
    Ok(json!({ "parts": parts, "interrupt": interrupt, "speakers": core.speakers }))
}

async fn put_meta(State(app): St, UrlPath(name): UrlPath<String>, Json(meta): Json<ClipMeta>) -> Response {
    let mut core = app.core.lock().unwrap();
    let c = &mut *core;
    reply(c.announce.set_meta(&c.db, &name, meta).map(|_| json!({})))
}

async fn delete_clip(State(app): St, UrlPath(name): UrlPath<String>) -> Response {
    let mut core = app.core.lock().unwrap();
    let c = &mut *core;
    reply(c.announce.delete_clip(&c.db, &name).map(|_| json!({})))
}

async fn upload(State(app): St, mut form: Multipart) -> Response {
    let dir = app.core.lock().unwrap().announce.custom_dir().to_path_buf();
    let saved = save_audio(&mut form, &dir).await;
    reply(saved.and_then(|(name, path)| {
        let mut core = app.core.lock().unwrap();
        let c = &mut *core;
        c.announce.uploaded(&c.db, &name, &path)?;
        Ok(json!({ "name": name }))
    }))
}

/// Saves the field `file` as `<dir>/<name>.<ext>`; the name from the field
/// `name` or else from the file's name (made fit for `[name]`).
async fn save_audio(form: &mut Multipart, dir: &Path) -> Result<(String, PathBuf)> {
    tokio::fs::create_dir_all(dir).await?;
    let tmp = dir.join(format!(".upload_{}.tmp", crate::core::unix_now_us()));
    let mut given: Option<String> = None;
    let mut file: Option<(String, String)> = None; // (stem, extension)
    let result: Result<()> = async {
        while let Some(mut field) = form.next_field().await.context("Upload abgebrochen")? {
            match field.name() {
                Some("name") => given = Some(field.text().await.context("Upload abgebrochen")?),
                Some("file") => {
                    let fname = field.file_name().unwrap_or("").to_string();
                    let p = Path::new(&fname);
                    let ext = p
                        .extension()
                        .map(|e| e.to_string_lossy().to_lowercase())
                        .unwrap_or_default();
                    if !AUDIO_EXTENSIONS.contains(&ext.as_str()) {
                        bail!("Nur Audiodateien: {}.", AUDIO_EXTENSIONS.join(", "));
                    }
                    let stem = p
                        .file_stem()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let mut out = tokio::fs::File::create(&tmp).await?;
                    let mut size = 0usize;
                    while let Some(chunk) = field.chunk().await.context("Upload abgebrochen")? {
                        size += chunk.len();
                        if size > MAX_AUDIO_BYTES {
                            bail!(
                                "Die Datei ist zu groß (höchstens {} MB).",
                                MAX_AUDIO_BYTES / 1024 / 1024
                            );
                        }
                        out.write_all(&chunk).await?;
                    }
                    out.flush().await?;
                    file = Some((stem, ext));
                }
                _ => {}
            }
        }
        Ok(())
    }
    .await;
    if let Err(e) = result {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e);
    }
    let Some((stem, ext)) = file else {
        bail!("Bitte eine Audiodatei wählen.")
    };
    let name = clip_name(given.as_deref().filter(|g| !g.trim().is_empty()).unwrap_or(&stem));
    if !announce::valid_name(&name) {
        let _ = tokio::fs::remove_file(&tmp).await;
        bail!("Ungültiger Name (Buchstaben, Ziffern, - und _).");
    }
    let path = dir.join(format!("{name}.{ext}"));
    tokio::fs::rename(&tmp, &path).await?;
    Ok((name, path))
}

/// "Los Los Los!.mp3" → "los_los_los": small letters, digits, - and _.
pub fn clip_name(s: &str) -> String {
    let mut out = String::new();
    for c in s.trim().to_lowercase().chars() {
        match c {
            'ä' => out.push_str("ae"),
            'ö' => out.push_str("oe"),
            'ü' => out.push_str("ue"),
            'ß' => out.push_str("ss"),
            'a'..='z' | '0'..='9' | '-' | '_' => out.push(c),
            _ => {
                if !out.ends_with('_') {
                    out.push('_')
                }
            }
        }
    }
    let out = out.trim_matches('_').to_string();
    out.chars().take(40).collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn clip_names() {
        assert_eq!(super::clip_name("Los Los Los!"), "los_los_los");
        assert_eq!(super::clip_name("Größte Fanfare"), "groesste_fanfare");
        assert_eq!(super::clip_name("start-2"), "start-2");
    }
}
