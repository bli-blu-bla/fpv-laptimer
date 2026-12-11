//! Piper voices for the browsers. The speech of the announcements comes from
//! the browser (`frontend/src/announcer.js`); a browser can speak with its
//! system voice (`speechSynthesis`) or compute the speech itself with Piper
//! (`frontend/src/tts.js`). Firefox clicks at the end of every utterance of
//! its system voice; Piper's audio goes through Web Audio and does not.
//!
//! The server keeps the voice files in `<data>/voices` (kept across updates;
//! too big for the release packages, ~63 MB each) and hands them to the
//! browsers, which download a voice once and keep it (IndexedDB). A voice is
//! `<id>.onnx` + `<id>.onnx.json` (as in rhasspy/piper-voices), optional
//! `<id>.MODEL_CARD`.
//!
//! - `GET /api/voices` → `{voices, catalog, download}`: the voices here, the
//!   CC0 voices that can be fetched, a download in progress or its error
//! - `POST /api/voices/download {id}`: fetch a catalog voice from
//!   HuggingFace (with `curl`, checked against its sha256), in the background
//! - `POST /api/voices` (multipart `model` = .onnx, `config` = .onnx.json):
//!   add another voice by hand (also possible: copy the files into the folder)
//! - `DELETE /api/voices/{id}`
//! - the files: `/api/voices/files/<id>.onnx`, `…/<id>.onnx.json`

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, bail};
use axum::extract::{DefaultBodyLimit, Multipart, Path as UrlPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::server::App;

type St = State<Arc<App>>;

/// Largest voice file accepted by upload (the "high" voices are ~115 MB).
const MAX_MODEL_BYTES: usize = 200 * 1024 * 1024;

/// Where the catalog voices come from.
const SOURCE: &str = "https://huggingface.co/rhasspy/piper-voices/resolve/main";

/// A voice that can be fetched: German, dataset license CC0 (MODEL_CARD of
/// each, checked 2026-12-11).
struct CatalogVoice {
    id: &'static str,
    /// Path below `SOURCE`, without the file name.
    path: &'static str,
    label: &'static str,
    size: u64,
    sha256: &'static str,
}

const CATALOG: &[CatalogVoice] = &[
    CatalogVoice {
        id: "de_DE-thorsten-medium",
        path: "de/de_DE/thorsten/medium",
        label: "Thorsten (männlich), mittlere Qualität",
        size: 63_221_984,
        sha256: "fd270eb3d1ebf91d763f8a0f949b1b1bebdfefaea18c3aaf8577dd34536e064f",
    },
    CatalogVoice {
        id: "de_DE-kerstin-medium",
        path: "de/de_DE/kerstin/medium",
        label: "Kerstin (weiblich), mittlere Qualität",
        size: 63_221_984,
        sha256: "c56d70475fb99248a20e60dafbcd107475e60d7e01deec18ba65201d288d015d",
    },
    CatalogVoice {
        id: "de_DE-thorsten-low",
        path: "de/de_DE/thorsten/low",
        label: "Thorsten (männlich), einfache Qualität, schneller",
        size: 63_104_526,
        sha256: "9ac27fad17cec5c1a791161976a64f026f16fc058b400b1fea62565b8b2cf375",
    },
    CatalogVoice {
        id: "de_DE-kerstin-low",
        path: "de/de_DE/kerstin/low",
        label: "Kerstin (weiblich), einfache Qualität, schneller",
        size: 63_104_526,
        sha256: "d352a7641892cebf2903859af94e9ba81a141110215fe3943bcda7f7da401b7a",
    },
];

/// A download in progress, or how the last one ended.
#[derive(Clone)]
struct Download {
    id: String,
    total: u64,
    /// The file being written (its size is the progress).
    tmp: PathBuf,
    done: bool,
    error: Option<String>,
}

pub struct Voices {
    dir: PathBuf,
    download: Arc<Mutex<Option<Download>>>,
}

impl Voices {
    pub fn new(data_dir: &Path) -> Voices {
        Voices { dir: data_dir.join("voices"), download: Arc::new(Mutex::new(None)) }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The voices in the folder: each `.onnx` with its `.onnx.json`.
    fn list(&self) -> Vec<Value> {
        let Ok(entries) = fs::read_dir(&self.dir) else { return Vec::new() };
        let mut out = Vec::new();
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Some(id) = name.strip_suffix(".onnx") else { continue };
            if !valid_id(id) {
                continue;
            }
            let Ok(text) = fs::read_to_string(self.dir.join(format!("{id}.onnx.json"))) else { continue };
            let Ok(config) = serde_json::from_str::<Value>(&text) else { continue };
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            let catalog = CATALOG.iter().find(|c| c.id == id);
            let card = fs::read_to_string(self.dir.join(format!("{id}.MODEL_CARD"))).unwrap_or_default();
            out.push(json!({
                "id": id,
                "label": catalog.map_or_else(|| label_of(id, &config), |c| c.label.to_string()),
                "language": config["language"]["code"].as_str().or(config["espeak"]["voice"].as_str()),
                "quality": config["audio"]["quality"],
                "sample_rate": config["audio"]["sample_rate"],
                "speakers": config["num_speakers"],
                "size": size,
                "license": license_of(&card).or(catalog.map(|_| "CC0".to_string())),
                "catalog": catalog.is_some(),
            }));
        }
        out.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        out
    }

    fn status(&self) -> Value {
        let have: Vec<String> = self.list().iter().filter_map(|v| v["id"].as_str().map(String::from)).collect();
        let catalog: Vec<Value> = CATALOG
            .iter()
            .map(|c| json!({ "id": c.id, "label": c.label, "size": c.size, "license": "CC0", "installed": have.iter().any(|h| h == c.id) }))
            .collect();
        let download = self.download.lock().unwrap().clone().map(|d| {
            let loaded = if d.done { d.total } else { fs::metadata(&d.tmp).map(|m| m.len()).unwrap_or(0) };
            json!({ "id": d.id, "total": d.total, "loaded": loaded, "done": d.done, "error": d.error })
        });
        json!({ "voices": self.list(), "catalog": catalog, "download": download })
    }

    /// Fetches a catalog voice in the background (`status` shows how far).
    fn start_download(&self, id: &str) -> Result<()> {
        let Some(c) = CATALOG.iter().find(|c| c.id == id) else { bail!("Unbekannte Stimme: {id}") };
        let mut dl = self.download.lock().unwrap();
        if dl.as_ref().is_some_and(|d| !d.done) {
            bail!("Es lädt schon eine Stimme.");
        }
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(format!(".{id}.onnx.download"));
        *dl = Some(Download { id: id.into(), total: c.size, tmp: tmp.clone(), done: false, error: None });
        drop(dl);
        let dir = self.dir.clone();
        let state = Arc::clone(&self.download);
        let (id, path, sha) = (c.id, c.path, c.sha256);
        std::thread::spawn(move || {
            let result = fetch(&dir, id, path, sha, &tmp);
            let _ = fs::remove_file(&tmp);
            if let Some(d) = state.lock().unwrap().as_mut() {
                d.done = true;
                d.error = result.err().map(|e| format!("{e:#}"));
            }
        });
        Ok(())
    }

    fn delete(&self, id: &str) -> Result<()> {
        if !valid_id(id) {
            bail!("Ungültiger Name.");
        }
        let model = self.dir.join(format!("{id}.onnx"));
        if !model.exists() {
            bail!("Diese Stimme gibt es nicht.");
        }
        fs::remove_file(model)?;
        for ext in ["onnx.json", "MODEL_CARD"] {
            let _ = fs::remove_file(self.dir.join(format!("{id}.{ext}")));
        }
        Ok(())
    }
}

/// Download of one catalog voice: config, card, then the model (checked).
fn fetch(dir: &Path, id: &str, path: &str, sha256: &str, tmp: &Path) -> Result<()> {
    let base = format!("{SOURCE}/{path}");
    let config = curl(&format!("{base}/{id}.onnx.json"), None)?;
    serde_json::from_slice::<Value>(&config).context("Die Stimm-Einstellungen (.onnx.json) sind kein JSON")?;
    let card = curl(&format!("{base}/MODEL_CARD"), None).unwrap_or_default();
    curl(&format!("{base}/{id}.onnx"), Some(tmp))?;
    let mut hasher = Sha256::new();
    let mut file = fs::File::open(tmp)?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let got = format!("{:x}", hasher.finalize());
    if got != sha256 {
        bail!("Prüfsumme falsch (die Datei bei HuggingFace hat sich geändert?): {got}");
    }
    fs::write(dir.join(format!("{id}.onnx.json")), config)?;
    if !card.is_empty() {
        fs::write(dir.join(format!("{id}.MODEL_CARD")), card)?;
    }
    fs::rename(tmp, dir.join(format!("{id}.onnx")))?;
    Ok(())
}

/// `curl` (as for the updates, `update.rs`): into `out`, or the body back.
fn curl(url: &str, out: Option<&Path>) -> Result<Vec<u8>> {
    let mut cmd = Command::new("curl");
    cmd.args(["-fsSL", "--retry", "2", "--connect-timeout", "15"]);
    if let Some(out) = out {
        cmd.arg("-o").arg(out);
    }
    cmd.arg(url);
    let output = cmd.output().context("curl nicht gefunden")?;
    if !output.status.success() {
        let msg = String::from_utf8_lossy(&output.stderr).trim().to_string();
        bail!("Download fehlgeschlagen ({url}): {msg}");
    }
    Ok(output.stdout)
}

/// "de_DE-thorsten-medium": letters, digits, `-`, `_`, `.`; no path.
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && !id.starts_with('.')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// A name for a voice added by hand: "de_DE-thorsten-medium" → "thorsten (de_DE, medium)".
fn label_of(id: &str, config: &Value) -> String {
    let mut parts = id.splitn(3, '-');
    let (lang, name, quality) = (parts.next(), parts.next(), parts.next());
    match (lang, name, quality.or(config["audio"]["quality"].as_str())) {
        (Some(l), Some(n), Some(q)) => format!("{n} ({l}, {q})"),
        _ => id.to_string(),
    }
}

/// The dataset license from a MODEL_CARD ("* License: CC0").
fn license_of(card: &str) -> Option<String> {
    card.lines().find_map(|l| {
        let l = l.trim_start_matches(['*', '-', ' ']);
        l.strip_prefix("License:").map(|s| s.trim().to_string())
    })
}

pub fn routes() -> Router<Arc<App>> {
    Router::new()
        .route(
            "/voices",
            get(get_status).post(upload).layer(DefaultBodyLimit::max(MAX_MODEL_BYTES + 1024 * 1024)),
        )
        .route("/voices/download", post(download))
        .route("/voices/{id}", delete(delete_voice))
}

fn reply(r: Result<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": format!("{e:#}") }))).into_response(),
    }
}

async fn get_status(State(app): St) -> Response {
    reply(Ok(app.voices.status()))
}

#[derive(Deserialize)]
struct DownloadRequest {
    id: String,
}

async fn download(State(app): St, Json(req): Json<DownloadRequest>) -> Response {
    reply(app.voices.start_download(&req.id).map(|_| app.voices.status()))
}

async fn delete_voice(State(app): St, UrlPath(id): UrlPath<String>) -> Response {
    reply(app.voices.delete(&id).map(|_| app.voices.status()))
}

/// Upload of a voice: `model` (`<id>.onnx`) and `config` (`<id>.onnx.json`).
async fn upload(State(app): St, mut form: Multipart) -> Response {
    let dir = app.voices.dir().to_path_buf();
    let result = save_upload(&mut form, &dir).await;
    reply(result.map(|_| app.voices.status()))
}

async fn save_upload(form: &mut Multipart, dir: &Path) -> Result<()> {
    tokio::fs::create_dir_all(dir).await?;
    let tmp = dir.join(format!(".upload_{}.tmp", crate::core::unix_now_us()));
    let mut id: Option<String> = None;
    let mut config: Option<Vec<u8>> = None;
    let result: Result<()> = async {
        while let Some(mut field) = form.next_field().await.context("Upload abgebrochen")? {
            let fname = field.file_name().unwrap_or("").to_string();
            match field.name() {
                Some("model") => {
                    let Some(stem) = fname.strip_suffix(".onnx") else { bail!("Die Stimme muss eine .onnx-Datei sein.") };
                    let mut out = tokio::fs::File::create(&tmp).await?;
                    let mut size = 0usize;
                    while let Some(chunk) = field.chunk().await.context("Upload abgebrochen")? {
                        size += chunk.len();
                        if size > MAX_MODEL_BYTES {
                            bail!("Die Datei ist zu groß (höchstens {} MB).", MAX_MODEL_BYTES / 1024 / 1024);
                        }
                        out.write_all(&chunk).await?;
                    }
                    out.flush().await?;
                    id = Some(stem.to_string());
                }
                Some("config") => {
                    if !fname.ends_with(".json") {
                        bail!("Die Einstellungen der Stimme müssen die .onnx.json-Datei sein.");
                    }
                    config = Some(field.bytes().await.context("Upload abgebrochen")?.to_vec());
                }
                _ => {}
            }
        }
        Ok(())
    }
    .await;
    let cleanup = || async {
        let _ = tokio::fs::remove_file(&tmp).await;
    };
    if let Err(e) = result {
        cleanup().await;
        return Err(e);
    }
    let (Some(id), Some(config)) = (id, config) else {
        cleanup().await;
        bail!("Bitte beide Dateien wählen: <stimme>.onnx und <stimme>.onnx.json.");
    };
    if !valid_id(&id) {
        cleanup().await;
        bail!("Ungültiger Dateiname (Buchstaben, Ziffern, - _ .).");
    }
    let parsed: Value = match serde_json::from_slice(&config) {
        Ok(v) => v,
        Err(_) => {
            cleanup().await;
            bail!("Die .onnx.json-Datei ist kein JSON.");
        }
    };
    if parsed["espeak"]["voice"].as_str().is_none() || parsed["audio"]["sample_rate"].as_u64().is_none() {
        cleanup().await;
        bail!("Das ist keine Piper-Stimme (es fehlen espeak.voice oder audio.sample_rate).");
    }
    tokio::fs::write(dir.join(format!("{id}.onnx.json")), &config).await?;
    tokio::fs::rename(&tmp, dir.join(format!("{id}.onnx"))).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_labels() {
        assert!(valid_id("de_DE-thorsten-medium"));
        assert!(!valid_id("../x"));
        assert!(!valid_id(".hidden"));
        assert_eq!(label_of("de_DE-eva_k-x_low", &json!({})), "eva_k (de_DE, x_low)");
        assert_eq!(license_of("# Model card\n\n* License: CC0\n"), Some("CC0".into()));
    }
}
