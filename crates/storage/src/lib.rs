use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;

const KEYRING_SERVICE: &str = "com.onlytrans.desktop";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaptureRecord {
    pub id: String,
    pub created_at: i64,
    pub width: u32,
    pub height: u32,
    pub file_path: String,
    pub thumb_path: String,
    pub annotations: Option<String>,
    pub ocr_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslateRecord {
    pub id: String,
    pub created_at: i64,
    pub source_text: String,
    pub source_lang: String,
    pub target_lang: String,
    pub results_json: String,
    pub is_favorite: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub target_lang: String,
    pub engine_mode: String, // "free" | "openai"
    pub onboarding_done: bool,
    #[serde(default = "default_true")]
    pub auto_start: bool,
    pub last_install_path: String,
    pub last_save_dir: String,
    pub overlay_font_size: u32,
    pub double_copy_translate: bool,
    pub openai_base_url: String,
    pub openai_model: String,
    pub hotkey_capture: String,
    pub hotkey_pin: String,
    pub hotkey_image_translate: String,
    pub hotkey_selection_translate: String,
    pub hotkey_silent_ocr: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            target_lang: "auto".into(),
            engine_mode: "openai".into(),
            onboarding_done: false,
            auto_start: true,
            last_install_path: String::new(),
            last_save_dir: String::new(),
            overlay_font_size: 15,
            double_copy_translate: false,
            openai_base_url: "https://api.openai.com/v1".into(),
            openai_model: "gpt-4o-mini".into(),
            hotkey_capture: "Alt+1".into(),
            hotkey_pin: "Alt+2".into(),
            hotkey_image_translate: "Alt+I".into(),
            hotkey_selection_translate: "Alt+D".into(),
            hotkey_silent_ocr: "Alt+C".into(),
        }
    }
}

pub struct HistoryDb {
    conn: Connection,
}

impl HistoryDb {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let conn = Connection::open(path).context("failed to open SQLite database")?;
        let db = Self { conn };
        db.migrate()?;
        Ok(db)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        let db = Self { conn };
        db.migrate()?;
        Ok(db)
    }

    fn migrate(&self) -> Result<()> {
        self.conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS capture_history (
                id          TEXT PRIMARY KEY,
                created_at  INTEGER NOT NULL,
                width       INTEGER NOT NULL,
                height      INTEGER NOT NULL,
                file_path   TEXT NOT NULL,
                thumb_path  TEXT NOT NULL,
                annotations TEXT,
                ocr_text    TEXT
            );
            CREATE TABLE IF NOT EXISTS translate_history (
                id           TEXT PRIMARY KEY,
                created_at   INTEGER NOT NULL,
                source_text  TEXT NOT NULL,
                source_lang  TEXT NOT NULL,
                target_lang  TEXT NOT NULL,
                results_json TEXT NOT NULL,
                is_favorite  INTEGER NOT NULL DEFAULT 0
            );
            ",
        )?;
        Ok(())
    }

    pub fn insert_capture(&self, r: &CaptureRecord) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO capture_history
             (id, created_at, width, height, file_path, thumb_path, annotations, ocr_text)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                r.id,
                r.created_at,
                r.width,
                r.height,
                r.file_path,
                r.thumb_path,
                r.annotations,
                r.ocr_text
            ],
        )?;
        Ok(())
    }

    pub fn list_captures(&self, limit: usize) -> Result<Vec<CaptureRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, created_at, width, height, file_path, thumb_path, annotations, ocr_text
             FROM capture_history ORDER BY created_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |row| {
            Ok(CaptureRecord {
                id: row.get(0)?,
                created_at: row.get(1)?,
                width: row.get(2)?,
                height: row.get(3)?,
                file_path: row.get(4)?,
                thumb_path: row.get(5)?,
                annotations: row.get(6)?,
                ocr_text: row.get(7)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn insert_translation(&self, r: &TranslateRecord) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO translate_history
             (id, created_at, source_text, source_lang, target_lang, results_json, is_favorite)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                r.id,
                r.created_at,
                r.source_text,
                r.source_lang,
                r.target_lang,
                r.results_json,
                if r.is_favorite { 1 } else { 0 }
            ],
        )?;
        Ok(())
    }
}

pub fn settings_file_path() -> Result<std::path::PathBuf> {
    let base = dirs::config_dir()
        .or_else(dirs::data_local_dir)
        .context("unable to resolve OS config directory")?;
    Ok(base.join("OnlyTrans").join("settings.json"))
}

pub fn load_settings() -> AppSettings {
    let Ok(path) = settings_file_path() else {
        return AppSettings::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return AppSettings::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn persist_settings(settings: &AppSettings) -> Result<()> {
    let path = settings_file_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("failed to create config dir {}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(settings)?;
    std::fs::write(&path, json)
        .with_context(|| format!("failed to write settings to {}", path.display()))?;
    Ok(())
}

pub fn default_export_dir() -> Result<std::path::PathBuf> {
    let base = dirs::picture_dir()
        .or_else(dirs::desktop_dir)
        .or_else(dirs::download_dir)
        .context("unable to resolve OS pictures/desktop directory")?;
    Ok(base.join("OnlyTrans"))
}

pub fn save_exported_png(filename: &str, png_bytes: &[u8]) -> Result<std::path::PathBuf> {
    let dir = default_export_dir()?;
    std::fs::create_dir_all(&dir)
        .with_context(|| format!("failed to create export dir {}", dir.display()))?;
    let path = dir.join(filename);
    std::fs::write(&path, png_bytes)
        .with_context(|| format!("failed to write exported PNG to {}", path.display()))?;
    Ok(path)
}

pub fn set_secret(provider_id: &str, secret: &str) -> Result<()> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, provider_id)?;
    entry.set_password(secret)?;
    Ok(())
}

pub fn get_secret(provider_id: &str) -> Result<Option<String>> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, provider_id)?;
    match entry.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_capture_history() {
        let db = HistoryDb::open_in_memory().unwrap();
        let rec = CaptureRecord {
            id: "c1".into(),
            created_at: 1700000000,
            width: 1920,
            height: 1080,
            file_path: "/tmp/c1.png".into(),
            thumb_path: "/tmp/c1_thumb.png".into(),
            annotations: None,
            ocr_text: Some("hello".into()),
        };
        db.insert_capture(&rec).unwrap();
        let list = db.list_captures(10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "c1");
    }

    #[test]
    fn deserializes_partial_settings_with_defaults() {
        let parsed: AppSettings = serde_json::from_str(r#"{"openai_model":"gpt-4.1"}"#).unwrap();
        assert_eq!(parsed.openai_model, "gpt-4.1");
        assert_eq!(parsed.target_lang, "auto");
        assert_eq!(parsed.hotkey_capture, "Alt+1");
        assert_eq!(parsed.hotkey_pin, "Alt+2");
    }
}
