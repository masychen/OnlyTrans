mod hotkeys;
mod tray;

use base64::Engine as _;
use image::RgbaImage;
use image_ops::{crop_rgba, decode_qr_codes, encode_png, sample_block_style, Rect};
use ocr_engine::{BBox, OcrWorkerClient};
use platform_capture::{capture_primary_monitor, list_visible_windows, MonitorInfo, WindowInfo};
use platform_selection::{get_selected_text, write_clipboard_rgba, write_clipboard_text};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use storage::{get_secret, load_settings, persist_settings, set_secret, AppSettings};
use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use translator_core::{
    translate_blocks_batch, translate_openai_stream, BatchBlockInput, OpenAiCompatConfig,
    TranslateRequest,
};
use uuid::Uuid;

struct CachedImage {
    rgba: RgbaImage,
    png: Vec<u8>,
}

pub(crate) struct AppState {
    frames: Mutex<HashMap<String, CachedImage>>,
    ocr_client: Mutex<Option<OcrWorkerClient>>,
    settings: Mutex<AppSettings>,
}

impl AppState {
    fn new() -> Self {
        Self {
            frames: Mutex::new(HashMap::new()),
            ocr_client: Mutex::new(None),
            settings: Mutex::new(load_settings()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct CaptureSessionPayload {
    frame_id: String,
    mode: String,
    monitor: MonitorInfo,
    windows: Vec<WindowInfo>,
    image_width: u32,
    image_height: u32,
}

#[derive(Debug, Deserialize)]
struct CommitRequest {
    frame_id: String,
    rect: Rect,
    action: String, // "copy" | "pin" | "ocr" | "image_translate" | "translate"
    annotated_png_base64: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct OverlayTranslatedBlock {
    id: String,
    bbox: BBox,
    src: String,
    dst: String,
    bg_rgba: [u8; 4],
    fg_rgba: [u8; 4],
    is_complex_bg: bool,
}

#[derive(Debug, Clone, Serialize)]
struct CommitResponse {
    image_id: String,
    action: String,
    ocr_text: Option<String>,
    qr_codes: Vec<String>,
    translated_blocks: Vec<OverlayTranslatedBlock>,
    note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct TranslateChunkEvent {
    task_id: String,
    chunk: String,
    done: bool,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct SelectionEventPayload {
    text: String,
    auto_translate: bool,
}

fn locate_ocr_worker() -> Option<PathBuf> {
    let exe_name = if cfg!(target_os = "windows") {
        "ocr-worker.exe"
    } else {
        "ocr-worker"
    };
    if let Ok(curr) = std::env::current_exe() {
        if let Some(dir) = curr.parent() {
            let candidate = dir.join(exe_name);
            if candidate.exists() {
                return Some(candidate);
            }
            if let Some(parent) = dir.parent() {
                let ws_candidate = parent.join(exe_name);
                if ws_candidate.exists() {
                    return Some(ws_candidate);
                }
            }
        }
    }
    None
}

pub(crate) fn trigger_capture_with_mode(
    app: &AppHandle,
    mode: &str,
) -> Result<CaptureSessionPayload, String> {
    let state = app.state::<Arc<AppState>>();
    let frame = capture_primary_monitor().map_err(|e| e.to_string())?;
    let windows = list_visible_windows().unwrap_or_default();
    let img_w = frame.image.width();
    let img_h = frame.image.height();
    let frame_id = frame.frame_id.clone();

    {
        let mut map = state.frames.lock().map_err(|e| e.to_string())?;
        if map.len() > 8 {
            map.clear();
        }
        map.insert(
            frame_id.clone(),
            CachedImage {
                rgba: frame.image,
                png: frame.png_bytes,
            },
        );
    }

    let payload = CaptureSessionPayload {
        frame_id,
        mode: mode.to_string(),
        monitor: frame.monitor.clone(),
        windows,
        image_width: img_w,
        image_height: img_h,
    };

    if let Some(overlay) = app.get_webview_window("overlay") {
        #[cfg(target_os = "windows")]
        {
            let _ = overlay.set_position(tauri::PhysicalPosition::new(
                frame.monitor.x,
                frame.monitor.y,
            ));
            let _ = overlay.set_size(tauri::PhysicalSize::new(
                frame.monitor.width,
                frame.monitor.height,
            ));
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = overlay.set_position(tauri::LogicalPosition::new(
                frame.monitor.x as f64,
                frame.monitor.y as f64,
            ));
            let _ = overlay.set_size(tauri::LogicalSize::new(
                frame.monitor.width as f64,
                frame.monitor.height as f64,
            ));
        }
        let _ = overlay.emit("capture://ready", &payload);
        let _ = overlay.show();
        let _ = overlay.set_focus();
    }

    Ok(payload)
}

pub(crate) fn trigger_selection_translate(app: &AppHandle) {
    let app_clone = app.clone();
    std::thread::spawn(move || {
        if let Ok(res) = get_selected_text() {
            if !res.text.trim().is_empty() {
                let _ = app_clone.emit(
                    "selection://captured",
                    SelectionEventPayload {
                        text: res.text,
                        auto_translate: true,
                    },
                );
                if let Some(w) = app_clone.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
        }
    });
}

#[tauri::command]
fn capture_start(app: AppHandle, mode: Option<String>) -> Result<CaptureSessionPayload, String> {
    trigger_capture_with_mode(&app, mode.as_deref().unwrap_or("area"))
}

#[tauri::command]
fn capture_cancel(app: AppHandle) -> Result<(), String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.hide();
    }
    Ok(())
}

#[tauri::command]
async fn capture_commit(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    req: CommitRequest,
) -> Result<CommitResponse, String> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.hide();
    }

    // If the user drew vector annotations (arrow/rect/text/mosaic) and is copying or pinning,
    // use the 1:1 physical-pixel composited PNG from the frontend canvas.
    let (cropped, png) = if let Some(b64) = req
        .annotated_png_base64
        .as_deref()
        .filter(|s| !s.is_empty() && matches!(req.action.as_str(), "copy" | "pin"))
    {
        let raw_b64 = b64
            .split_once(',')
            .map(|(_, data)| data)
            .unwrap_or(b64);
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode(raw_b64)
            .map_err(|e| format!("invalid annotated PNG base64: {e}"))?;
        let rgba = image::load_from_memory(&png_bytes)
            .map_err(|e| format!("failed to decode annotated PNG: {e}"))?
            .to_rgba8();
        (rgba, png_bytes)
    } else {
        let rgba = {
            let map = state.frames.lock().map_err(|e| e.to_string())?;
            let frame = map
                .get(&req.frame_id)
                .ok_or_else(|| "captured frame expired".to_string())?;
            crop_rgba(&frame.rgba, req.rect).map_err(|e| e.to_string())?
        };
        let png_bytes = encode_png(&rgba).map_err(|e| e.to_string())?;
        (rgba, png_bytes)
    };

    let image_id = Uuid::new_v4().to_string();
    let qr_codes = decode_qr_codes(&cropped).unwrap_or_default();

    {
        let mut map = state.frames.lock().map_err(|e| e.to_string())?;
        map.insert(
            image_id.clone(),
            CachedImage {
                rgba: cropped.clone(),
                png: png.clone(),
            },
        );
    }

    match req.action.as_str() {
        "copy" => {
            write_clipboard_rgba(
                cropped.width() as usize,
                cropped.height() as usize,
                cropped.as_raw(),
            )
            .map_err(|e| e.to_string())?;
            let resp = CommitResponse {
                image_id,
                action: req.action,
                ocr_text: None,
                qr_codes,
                translated_blocks: Vec::new(),
                note: Some("已复制截图到剪贴板".into()),
            };
            let _ = app.emit("capture://result", &resp);
            Ok(resp)
        }
        "pin" => {
            let label = format!("pin-{}", &image_id[..8]);
            let url = format!("index.html?window=pin&imageId={image_id}");
            let w = (cropped.width() as f64 / 2.0).clamp(160.0, 960.0);
            let h = (cropped.height() as f64 / 2.0).clamp(120.0, 720.0);
            WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
                .title("OnlyTrans Pin")
                .inner_size(w, h)
                .decorations(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .build()
                .map_err(|e| e.to_string())?;

            Ok(CommitResponse {
                image_id,
                action: req.action,
                ocr_text: None,
                qr_codes,
                translated_blocks: Vec::new(),
                note: Some("已创建置顶贴图".into()),
            })
        }
        "ocr" | "translate" | "image_translate" => {
            let tmp_path = std::env::temp_dir().join(format!("onlytrans_{image_id}.png"));
            std::fs::write(&tmp_path, &png).map_err(|e| e.to_string())?;

            let ocr_result = {
                let mut guard = state.ocr_client.lock().map_err(|e| e.to_string())?;
                if guard.is_none() {
                    let bin = locate_ocr_worker().ok_or_else(|| {
                        "ocr-worker 二进制未找到，请先运行 cargo build --bin ocr-worker".to_string()
                    })?;
                    *guard = Some(OcrWorkerClient::new(bin));
                }
                guard
                    .as_mut()
                    .unwrap()
                    .recognize(&tmp_path, vec!["zh-Hans".into(), "en-US".into()])
                    .map_err(|e| e.to_string())
            };
            let _ = std::fs::remove_file(&tmp_path);
            let ocr_result = ocr_result?;

            if req.action == "ocr" {
                let _ = write_clipboard_text(&ocr_result.full_text);
                let resp = CommitResponse {
                    image_id,
                    action: req.action,
                    ocr_text: Some(ocr_result.full_text),
                    qr_codes,
                    translated_blocks: Vec::new(),
                    note: Some("OCR 识别完成并已复制到剪贴板".into()),
                };
                let _ = app.emit("capture://result", &resp);
                return Ok(resp);
            }

            if req.action == "translate" {
                let resp = CommitResponse {
                    image_id,
                    action: req.action,
                    ocr_text: Some(ocr_result.full_text),
                    qr_codes,
                    translated_blocks: Vec::new(),
                    note: None,
                };
                let _ = app.emit("capture://result", &resp);
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.show();
                    let _ = main_win.set_focus();
                }
                return Ok(resp);
            }

            let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
            let api_key = get_secret("openai_compat").ok().flatten().unwrap_or_default();

            let mut styles = Vec::with_capacity(ocr_result.merged_blocks.len());
            for blk in &ocr_result.merged_blocks {
                let r = Rect {
                    x: blk.bbox.x.max(0.0) as u32,
                    y: blk.bbox.y.max(0.0) as u32,
                    width: blk.bbox.width.max(1.0) as u32,
                    height: blk.bbox.height.max(1.0) as u32,
                };
                styles.push(sample_block_style(&cropped, r));
            }

            let mut translated_map: HashMap<String, String> = HashMap::new();
            let mut note = None;

            if api_key.trim().is_empty() {
                note = Some(
                    "未配置 API Key：当前展示 OCR 块与背景采样预览，配置后将自动覆盖译文".into(),
                );
            } else {
                let inputs: Vec<BatchBlockInput> = ocr_result
                    .merged_blocks
                    .iter()
                    .map(|b| BatchBlockInput {
                        id: b.id.clone(),
                        text: b.text.clone(),
                    })
                    .collect();
                let cfg = OpenAiCompatConfig {
                    provider_id: "openai_compat".into(),
                    base_url: settings.openai_base_url,
                    api_key,
                    model: settings.openai_model,
                };
                match translate_blocks_batch(&cfg, &inputs, &settings.target_lang).await {
                    Ok(outputs) => {
                        for item in outputs {
                            translated_map.insert(item.id, item.translated);
                        }
                    }
                    Err(e) => {
                        note = Some(format!("批量翻译失败，回退显示 OCR 原文：{e}"));
                    }
                }
            }

            let translated_blocks: Vec<OverlayTranslatedBlock> = ocr_result
                .merged_blocks
                .into_iter()
                .zip(styles.into_iter())
                .map(|(blk, st)| {
                    let dst = translated_map
                        .remove(&blk.id)
                        .unwrap_or_else(|| blk.text.clone());
                    OverlayTranslatedBlock {
                        id: blk.id,
                        bbox: blk.bbox,
                        src: blk.text,
                        dst,
                        bg_rgba: st.bg_rgba,
                        fg_rgba: st.fg_rgba,
                        is_complex_bg: st.is_complex_bg,
                    }
                })
                .collect();

            let resp = CommitResponse {
                image_id,
                action: req.action,
                ocr_text: Some(ocr_result.full_text),
                qr_codes,
                translated_blocks,
                note,
            };
            let _ = app.emit("capture://result", &resp);
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = main_win.show();
                let _ = main_win.set_focus();
            }
            Ok(resp)
        }
        other => Err(format!("unsupported action: {other}")),
    }
}

#[tauri::command]
fn selection_read() -> Result<String, String> {
    let res = get_selected_text().map_err(|e| e.to_string())?;
    Ok(res.text)
}

#[tauri::command]
async fn translate_text(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    text: String,
    source_lang: String,
    target_lang: String,
) -> Result<String, String> {
    let task_id = Uuid::new_v4().to_string();
    let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
    let api_key = get_secret("openai_compat").ok().flatten().unwrap_or_default();
    if api_key.trim().is_empty() {
        return Err("请先在设置中配置 OpenAI 兼容 API Key".into());
    }

    let cfg = OpenAiCompatConfig {
        provider_id: "openai_compat".into(),
        base_url: settings.openai_base_url,
        api_key,
        model: settings.openai_model,
    };
    let req = TranslateRequest {
        text,
        source_lang,
        target_lang,
        split_identifier: true,
    };

    let app_clone = app.clone();
    let tid = task_id.clone();
    tauri::async_runtime::spawn(async move {
        let res = translate_openai_stream(&cfg, &req, |chunk| {
            let _ = app_clone.emit(
                "translate://chunk",
                TranslateChunkEvent {
                    task_id: tid.clone(),
                    chunk: chunk.to_string(),
                    done: false,
                    error: None,
                },
            );
        })
        .await;

        let done_evt = match res {
            Ok(_) => TranslateChunkEvent {
                task_id: tid,
                chunk: String::new(),
                done: true,
                error: None,
            },
            Err(e) => TranslateChunkEvent {
                task_id: tid,
                chunk: String::new(),
                done: true,
                error: Some(e.to_string()),
            },
        };
        let _ = app_clone.emit("translate://chunk", done_evt);
    });

    Ok(task_id)
}

#[tauri::command]
fn get_settings(state: tauri::State<Arc<AppState>>) -> Result<AppSettings, String> {
    Ok(state.settings.lock().map_err(|e| e.to_string())?.clone())
}

#[tauri::command]
fn save_settings(
    app: AppHandle,
    state: tauri::State<Arc<AppState>>,
    settings: AppSettings,
) -> Result<Vec<String>, String> {
    let warnings = hotkeys::register_hotkeys(&app, &settings);
    persist_settings(&settings).map_err(|e| e.to_string())?;
    *state.settings.lock().map_err(|e| e.to_string())? = settings;
    Ok(warnings)
}

#[tauri::command]
fn set_api_key(provider_id: String, api_key: String) -> Result<(), String> {
    set_secret(&provider_id, &api_key).map_err(|e| e.to_string())
}

#[tauri::command]
fn has_api_key(provider_id: String) -> Result<bool, String> {
    Ok(get_secret(&provider_id)
        .map_err(|e| e.to_string())?
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared_state = Arc::new(AppState::new());
    let protocol_state = shared_state.clone();
    let setup_state = shared_state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(shared_state)
        .setup(move |app| {
            let handle = app.handle();
            tray::setup_tray(handle)?;
            if let Ok(settings) = setup_state.settings.lock() {
                let warnings = hotkeys::register_hotkeys(handle, &settings);
                for w in warnings {
                    eprintln!("[onlytrans][hotkey] {w}");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Keep app resident in tray/menu bar when closing main window.
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .register_uri_scheme_protocol("capture", move |_ctx, req| {
            let path = req.uri().path();
            let frame_id = path.trim_start_matches("/frame/").trim_matches('/');
            let bytes = protocol_state
                .frames
                .lock()
                .ok()
                .and_then(|m| m.get(frame_id).map(|c| c.png.clone()));

            match bytes {
                Some(png) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", "image/png")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(png)
                    .unwrap(),
                None => tauri::http::Response::builder()
                    .status(404)
                    .body(Vec::new())
                    .unwrap(),
            }
        })
        .invoke_handler(tauri::generate_handler![
            capture_start,
            capture_cancel,
            capture_commit,
            selection_read,
            translate_text,
            get_settings,
            save_settings,
            set_api_key,
            has_api_key,
        ])
        .run(tauri::generate_context!())
        .expect("error while running OnlyTrans");
}
