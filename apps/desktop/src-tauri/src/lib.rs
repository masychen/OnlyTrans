mod autostart;
mod hotkeys;
mod scroll_capture;
mod tray;
mod updater;

use base64::Engine as _;
use image::RgbaImage;
use image_ops::{crop_rgba, decode_qr_codes, encode_bmp, encode_png, sample_block_style, Rect};
use ocr_engine::{merge_same_line_blocks, BBox, OcrWorkerClient};
use platform_capture::{
    capture_all_monitors, list_monitors, list_visible_windows, monitor_at_point, MonitorInfo,
    WindowInfo,
};
use platform_selection::{get_selected_text, write_clipboard_rgba, write_clipboard_text};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use storage::{
    get_secret, load_settings, persist_settings, save_exported_png, set_secret, AppSettings,
};
use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use translator_core::{
    chat_openai_stream, is_local_endpoint, test_openai_connection, translate_blocks_batch,
    translate_openai_stream, BatchBlockInput, ChatMessage, OpenAiCompatConfig, TranslateRequest,
};
use uuid::Uuid;

pub(crate) struct CachedImage {
    pub(crate) rgba: RgbaImage,
    pub(crate) bytes: Vec<u8>,
    pub(crate) mime: &'static str,
    pub(crate) monitor: Option<MonitorInfo>,
}

#[derive(Debug, Clone, Serialize)]
struct TranslatedImageState {
    image_id: String,
    status: String, // "loading" | "ready" | "error"
    ocr_text: String,
    translated_blocks: Vec<OverlayTranslatedBlock>,
    font_size: u32,
    note: Option<String>,
}

pub(crate) struct AppState {
    pub(crate) frames: Mutex<HashMap<String, CachedImage>>,
    capture_sessions: Mutex<HashMap<String, CaptureSessionPayload>>,
    translated_results: Mutex<HashMap<String, TranslatedImageState>>,
    standby_pin: Mutex<Option<String>>,
    standby_trans: Mutex<Option<String>>,
    ocr_client: Mutex<Option<OcrWorkerClient>>,
    pub(crate) settings: Mutex<AppSettings>,
    pub(crate) scroll_session: Mutex<Option<scroll_capture::ScrollSession>>,
}

impl AppState {
    fn new() -> Self {
        Self {
            frames: Mutex::new(HashMap::new()),
            capture_sessions: Mutex::new(HashMap::new()),
            translated_results: Mutex::new(HashMap::new()),
            standby_pin: Mutex::new(None),
            standby_trans: Mutex::new(None),
            ocr_client: Mutex::new(None),
            settings: Mutex::new(load_settings()),
            scroll_session: Mutex::new(None),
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
    is_cursor_monitor: bool,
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
struct CaptureProcessingPayload {
    action: String,
    message: String,
}

#[derive(Debug, Clone, Serialize)]
struct CaptureWindowsPayload {
    frame_id: String,
    windows: Vec<WindowInfo>,
}

#[derive(Debug, Clone, Serialize)]
struct SelectionOpenPayload {
    text: String,
    target_lang: String,
}

#[derive(Debug, Clone, Serialize)]
struct ToastPayload {
    kind: String, // "info" | "success" | "warn" | "error"
    message: String,
    action_label: Option<String>,
    action_view: Option<String>,
}

pub(crate) fn show_top_toast(
    app: &AppHandle,
    monitor: Option<&MonitorInfo>,
    kind: &str,
    message: impl Into<String>,
    action_label: Option<&str>,
    action_view: Option<&str>,
) {
    if let Some(toast_win) = app.get_webview_window("toast") {
        let toast_w_logical = 520.0;
        let toast_h_logical = 64.0;
        if let Some(mon) = monitor {
            let scale = if mon.scale_factor > 0.0 {
                mon.scale_factor as f64
            } else {
                1.0
            };
            #[cfg(target_os = "windows")]
            {
                let phys_w = (toast_w_logical * scale).round() as i32;
                let phys_h = (toast_h_logical * scale).round() as i32;
                let phys_x = mon.x + ((mon.width as i32 - phys_w) / 2);
                let phys_y = mon.y + (24.0 * scale).round() as i32;
                let _ = toast_win.set_position(tauri::PhysicalPosition::new(phys_x, phys_y));
                let _ = toast_win.set_size(tauri::PhysicalSize::new(phys_w as u32, phys_h as u32));
            }
            #[cfg(not(target_os = "windows"))]
            {
                let pos_x = (mon.x as f64) + ((mon.width as f64 - toast_w_logical) / 2.0);
                let pos_y = (mon.y as f64) + 28.0;
                let _ = toast_win.set_position(tauri::LogicalPosition::new(pos_x, pos_y));
            }
        }
        let payload = ToastPayload {
            kind: kind.to_string(),
            message: message.into(),
            action_label: action_label.map(|s| s.to_string()),
            action_view: action_view.map(|s| s.to_string()),
        };
        let _ = toast_win.emit("toast://show", &payload);
        let _ = toast_win.show();
    }
}

fn decode_png_data_url(b64: &str) -> Result<(RgbaImage, Vec<u8>), String> {
    let raw_b64 = b64.split_once(',').map(|(_, data)| data).unwrap_or(b64);
    let png_bytes = base64::engine::general_purpose::STANDARD
        .decode(raw_b64)
        .map_err(|e| format!("invalid PNG base64: {e}"))?;
    let rgba = image::load_from_memory(&png_bytes)
        .map_err(|e| format!("failed to decode PNG: {e}"))?
        .to_rgba8();
    Ok((rgba, png_bytes))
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

#[cfg(target_os = "windows")]
pub(crate) fn disable_dwm_transitions(win: &tauri::WebviewWindow) {
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: isize,
            dw_attribute: u32,
            pv_attribute: *const std::ffi::c_void,
            cb_attribute: u32,
        ) -> i32;
    }
    const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWCP_DONOTROUND: i32 = 1;
    const DWMWA_COLOR_NONE: u32 = 0xFFFFFFFE;
    if let Ok(hwnd) = win.hwnd() {
        let disable: i32 = 1;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0 as isize,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                (&disable as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd.0 as isize,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&DWMWCP_DONOTROUND as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd.0 as isize,
                DWMWA_BORDER_COLOR,
                (&DWMWA_COLOR_NONE as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn disable_dwm_transitions(_win: &tauri::WebviewWindow) {}

fn spawn_standby_pin(app: &AppHandle, state: &Arc<AppState>) {
    let label = format!("pin-pool-{}", &Uuid::new_v4().to_string()[..8]);
    if let Ok(win) = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html?window=pin".into()))
        .title("OnlyTrans Pin")
        .inner_size(240.0, 160.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
    {
        disable_dwm_transitions(&win);
        if let Ok(mut guard) = state.standby_pin.lock() {
            *guard = Some(label);
        }
    }
}

fn spawn_standby_trans(app: &AppHandle, state: &Arc<AppState>) {
    let label = format!("trans-pool-{}", &Uuid::new_v4().to_string()[..8]);
    if let Ok(win) = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::App("index.html?window=translated".into()),
    )
    .title("OnlyTrans 译图")
    .inner_size(360.0, 180.0)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible(false)
    .build()
    {
        disable_dwm_transitions(&win);
        if let Ok(mut guard) = state.standby_trans.lock() {
            *guard = Some(label);
        }
    }
}

fn replenish_pin_pool_async(app: &AppHandle, state: &Arc<AppState>) {
    let app_c = app.clone();
    let state_c = state.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        spawn_standby_pin(&app_c, &state_c);
    });
}

fn replenish_trans_pool_async(app: &AppHandle, state: &Arc<AppState>) {
    let app_c = app.clone();
    let state_c = state.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        spawn_standby_trans(&app_c, &state_c);
    });
}

fn prewarm_windows(app: &AppHandle, state: &Arc<AppState>) {
    if let Ok(monitors) = list_monitors() {
        for (idx, mon) in monitors.into_iter().enumerate() {
            let label = if idx == 0 {
                "overlay".to_string()
            } else {
                format!("overlay-{idx}")
            };
            let ov = if let Some(existing) = app.get_webview_window(&label) {
                Some(existing)
            } else {
                WebviewWindowBuilder::new(
                    app,
                    &label,
                    WebviewUrl::App("index.html?window=overlay".into()),
                )
                .title("OnlyTrans Capture")
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .visible(false)
                .build()
                .ok()
            };
            if let Some(ov) = ov {
                disable_dwm_transitions(&ov);
                #[cfg(target_os = "windows")]
                {
                    let _ = ov.set_position(tauri::PhysicalPosition::new(mon.x, mon.y));
                    let _ = ov.set_size(tauri::PhysicalSize::new(mon.width, mon.height));
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = ov.set_position(tauri::LogicalPosition::new(mon.x as f64, mon.y as f64));
                    let _ = ov.set_size(tauri::LogicalSize::new(mon.width as f64, mon.height as f64));
                }
            }
        }
    }
    if let Some(tw) = app.get_webview_window("toast") {
        disable_dwm_transitions(&tw);
    }
    if let Some(sw) = app.get_webview_window("selection") {
        disable_dwm_transitions(&sw);
    }
    spawn_standby_pin(app, state);
    spawn_standby_trans(app, state);
}

pub(crate) fn hide_all_overlays(app: &AppHandle, schedule_clear: bool) -> bool {
    let mut hid_any = false;
    let mut hidden_labels = Vec::new();
    for (label, win) in app.webview_windows() {
        if label == "overlay" || label.starts_with("overlay-") {
            if win.is_visible().unwrap_or(false) {
                let _ = win.hide();
                hid_any = true;
                if schedule_clear {
                    hidden_labels.push(label);
                }
            }
        }
    }
    // Defer clearing frontend DOM only when hiding an actually-visible overlay on cancel/commit,
    // never when starting a new capture session!
    if schedule_clear && !hidden_labels.is_empty() {
        let app_c = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            for lbl in hidden_labels {
                if let Some(w) = app_c.get_webview_window(&lbl) {
                    if !w.is_visible().unwrap_or(false) {
                        let _ = w.emit("capture://clear", ());
                    }
                }
            }
        });
    }
    hid_any
}

static CAPTURE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct CaptureGuard;
impl Drop for CaptureGuard {
    fn drop(&mut self) {
        CAPTURE_IN_PROGRESS.store(false, Ordering::Release);
    }
}

pub(crate) fn trigger_capture_with_mode(
    app: &AppHandle,
    mode: &str,
) -> Result<CaptureSessionPayload, String> {
    if CAPTURE_IN_PROGRESS
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("截图正在进行中，请稍候".to_string());
    }
    let _capture_guard = CaptureGuard;

    let state = app.state::<Arc<AppState>>();
    // Guard against re-entrant capture: hide any visible overlays or toast before grabbing screens,
    // without scheduling a delayed clear that could race with the new capture://ready!
    let mut hid_ui = hide_all_overlays(app, false);
    if let Some(tw) = app.get_webview_window("toast") {
        if tw.is_visible().unwrap_or(false) {
            let _ = tw.hide();
            hid_ui = true;
        }
    }
    if hid_ui {
        std::thread::sleep(std::time::Duration::from_millis(35));
    }

    let cursor_pos = app
        .cursor_position()
        .ok()
        .map(|p| (p.x.round() as i32, p.y.round() as i32));
    let frames = capture_all_monitors().map_err(|e| e.to_string())?;
    let mut first_payload: Option<CaptureSessionPayload> = None;
    let mut monitor_targets: Vec<(String, String, MonitorInfo)> = Vec::new();

    // Determine which monitor currently holds the cursor so ONLY that one steals focus (zero dual-monitor jolt!)
    let cursor_mon_idx = cursor_pos
        .and_then(|(cx, cy)| {
            frames.iter().position(|f| {
                let x0 = f.monitor.x;
                let y0 = f.monitor.y;
                let x1 = x0.saturating_add(f.monitor.width as i32);
                let y1 = y0.saturating_add(f.monitor.height as i32);
                cx >= x0 && cx < x1 && cy >= y0 && cy < y1
            })
        })
        .unwrap_or(0);

    for (idx, frame) in frames.into_iter().enumerate() {
        let img_w = frame.image.width();
        let img_h = frame.image.height();
        let frame_id = frame.frame_id.clone();

        {
            let mut map = state.frames.lock().map_err(|e| e.to_string())?;
            if map.len() > 16 {
                map.clear();
            }
            map.insert(
                frame_id.clone(),
                CachedImage {
                    rgba: frame.image,
                    bytes: frame.png_bytes,
                    mime: "image/bmp",
                    monitor: Some(frame.monitor.clone()),
                },
            );
        }

        let payload = CaptureSessionPayload {
            frame_id: frame_id.clone(),
            mode: mode.to_string(),
            monitor: frame.monitor.clone(),
            windows: Vec::new(),
            image_width: img_w,
            image_height: img_h,
            is_cursor_monitor: idx == cursor_mon_idx,
        };

        if let Ok(mut sessions) = state.capture_sessions.lock() {
            if sessions.len() > 16 {
                sessions.clear();
            }
            sessions.insert(frame_id.clone(), payload.clone());
        }

        let label = if idx == 0 {
            "overlay".to_string()
        } else {
            format!("overlay-{idx}")
        };

        let existing = app.get_webview_window(&label);
        let overlay = if let Some(win) = existing {
            Some(win)
        } else {
            let url = format!("index.html?window=overlay&frameId={frame_id}");
            WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
                .title("OnlyTrans Capture")
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .visible(false)
                .build()
                .ok()
        };

        if let Some(ov) = overlay {
            disable_dwm_transitions(&ov);
            #[cfg(target_os = "windows")]
            {
                let _ = ov.set_position(tauri::PhysicalPosition::new(
                    frame.monitor.x,
                    frame.monitor.y,
                ));
                let _ = ov.set_size(tauri::PhysicalSize::new(
                    frame.monitor.width,
                    frame.monitor.height,
                ));
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = ov.set_position(tauri::LogicalPosition::new(
                    frame.monitor.x as f64,
                    frame.monitor.y as f64,
                ));
                let _ = ov.set_size(tauri::LogicalSize::new(
                    frame.monitor.width as f64,
                    frame.monitor.height as f64,
                ));
            }
            let _ = app.emit_to(&label, "capture://ready", &payload);
            monitor_targets.push((label, frame_id, frame.monitor.clone()));
        }

        if first_payload.is_none() {
            first_payload = Some(payload);
        }
    }

    // Asynchronously enumerate visible windows across all captured monitors for snap-to-window
    let app_bg = app.clone();
    std::thread::spawn(move || {
        if let Ok(all_wins) = list_visible_windows() {
            for (label, bg_frame_id, mon_bounds) in monitor_targets {
                let mon_x1 = mon_bounds.x.saturating_add(mon_bounds.width as i32);
                let mon_y1 = mon_bounds.y.saturating_add(mon_bounds.height as i32);
                let filtered: Vec<WindowInfo> = all_wins
                    .iter()
                    .filter(|w| {
                        let title_l = w.title.to_ascii_lowercase();
                        let app_l = w.app_name.to_ascii_lowercase();
                        if title_l.contains("onlytrans") || app_l.contains("onlytrans") {
                            return false;
                        }
                        let wx1 = w.x.saturating_add(w.width as i32);
                        let wy1 = w.y.saturating_add(w.height as i32);
                        wx1 > mon_bounds.x && w.x < mon_x1 && wy1 > mon_bounds.y && w.y < mon_y1
                    })
                    .cloned()
                    .collect();
                if let Some(ov) = app_bg.get_webview_window(&label) {
                    let _ = ov.emit(
                        "capture://windows",
                        CaptureWindowsPayload {
                            frame_id: bg_frame_id,
                            windows: filtered,
                        },
                    );
                }
            }
        }
    });

    first_payload.ok_or_else(|| "failed to capture any monitor".to_string())
}

fn open_selection_card(
    app: &AppHandle,
    mon: Option<&MonitorInfo>,
    cursor_pos: Option<(i32, i32)>,
    selected: String,
    target_lang: String,
) {
    if let Some(sel_win) = app.get_webview_window("selection") {
        let card_w_logical = 400.0;
        let card_h_logical = 260.0;
        if let Some(m) = mon {
            let scale = if m.scale_factor > 0.0 {
                m.scale_factor as f64
            } else {
                1.0
            };
            #[cfg(target_os = "windows")]
            {
                let phys_w = (card_w_logical * scale).round() as i32;
                let phys_h = (card_h_logical * scale).round() as i32;
                let taskbar_margin = (56.0 * scale).round() as i32;
                let (cx, cy) = cursor_pos.unwrap_or((
                    m.x + (m.width as i32) / 2,
                    m.y + (m.height as i32) / 2,
                ));
                let desired_x = cx + (14.0 * scale).round() as i32;
                let desired_y = cy + (18.0 * scale).round() as i32;
                let max_x = (m.x + m.width as i32 - phys_w - 12).max(m.x + 8);
                let max_y = (m.y + m.height as i32 - phys_h - taskbar_margin).max(m.y + 8);
                let final_x = desired_x.clamp(m.x + 8, max_x);
                let final_y = desired_y.clamp(m.y + 8, max_y);
                let _ = sel_win.set_position(tauri::PhysicalPosition::new(final_x, final_y));
                let _ = sel_win.set_size(tauri::PhysicalSize::new(phys_w as u32, phys_h as u32));
                let _ = sel_win.set_position(tauri::PhysicalPosition::new(final_x, final_y));
            }
            #[cfg(not(target_os = "windows"))]
            {
                let (cx, cy) = cursor_pos.unwrap_or((
                    m.x + (m.width as i32) / 2,
                    m.y + (m.height as i32) / 2,
                ));
                let pos_x = ((cx as f64) / scale + 14.0)
                    .clamp(m.x as f64 + 8.0, (m.x as f64 + m.width as f64 - card_w_logical - 12.0).max(8.0));
                let pos_y = ((cy as f64) / scale + 18.0)
                    .clamp(m.y as f64 + 8.0, (m.y as f64 + m.height as f64 - card_h_logical - 56.0).max(8.0));
                let _ = sel_win.set_position(tauri::LogicalPosition::new(pos_x, pos_y));
            }
        }
        let _ = app.emit_to(
            "selection",
            "selection://open",
            SelectionOpenPayload {
                text: selected,
                target_lang,
            },
        );
        let _ = sel_win.show();
        let _ = sel_win.set_focus();
    }
}

pub(crate) fn trigger_selection_translate(app: &AppHandle) {
    let app_clone = app.clone();
    let cursor_pos = app
        .cursor_position()
        .ok()
        .map(|p| (p.x.round() as i32, p.y.round() as i32));

    std::thread::spawn(move || {
        let mon = monitor_at_point(cursor_pos).ok();
        let state = app_clone.state::<Arc<AppState>>();
        let settings = state
            .settings
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default();
        let api_key = get_secret("openai_compat").ok().flatten().unwrap_or_default();
        if api_key.trim().is_empty() && !is_local_endpoint(&settings.openai_base_url) {
            show_top_toast(
                &app_clone,
                mon.as_ref(),
                "warn",
                "尚未配置 AI API Key，请先配置",
                Some("去设置"),
                Some("settings"),
            );
            return;
        }

        // Tier 1 (Windows UIA) -> Tier 2 (Hardened Ctrl+C) -> Tier 3 (Seamless OCR selection box!)
        match get_selected_text() {
            Ok(res) if !res.text.trim().is_empty() => {
                open_selection_card(
                    &app_clone,
                    mon.as_ref(),
                    cursor_pos,
                    res.text.trim().to_string(),
                    settings.target_lang,
                );
            }
            _ => {
                let _ = trigger_capture_with_mode(&app_clone, "selection_ocr");
            }
        }
    });
}

#[tauri::command]
async fn capture_start(
    app: AppHandle,
    mode: Option<String>,
) -> Result<CaptureSessionPayload, String> {
    let mode_str = mode.unwrap_or_else(|| "area".to_string());
    tauri::async_runtime::spawn_blocking(move || trigger_capture_with_mode(&app, &mode_str))
        .await
        .map_err(|e| format!("capture task join failed: {e}"))?
}

#[tauri::command]
fn capture_cancel(app: AppHandle) -> Result<(), String> {
    hide_all_overlays(&app, true);
    Ok(())
}

#[tauri::command]
fn get_capture_session(
    state: tauri::State<'_, Arc<AppState>>,
    frame_id: String,
) -> Result<Option<CaptureSessionPayload>, String> {
    let sessions = state.capture_sessions.lock().map_err(|e| e.to_string())?;
    Ok(sessions.get(&frame_id).cloned())
}

#[tauri::command]
async fn capture_commit(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    req: CommitRequest,
) -> Result<CommitResponse, String> {
    hide_all_overlays(&app, true);

    let source_monitor = {
        state
            .frames
            .lock()
            .ok()
            .and_then(|map| map.get(&req.frame_id).and_then(|f| f.monitor.clone()))
    };

    // If the user drew vector annotations (arrow/rect/text/mosaic) and is copying or pinning,
    // use the 1:1 physical-pixel composited PNG from the frontend canvas.
    let (cropped, img_bytes, img_mime) = if let Some(b64) = req
        .annotated_png_base64
        .as_deref()
        .filter(|s| !s.is_empty() && matches!(req.action.as_str(), "copy" | "pin"))
    {
        let (rgba, png_bytes) = decode_png_data_url(b64)?;
        (rgba, png_bytes, "image/png")
    } else {
        let rgba = {
            let map = state.frames.lock().map_err(|e| e.to_string())?;
            let frame = map
                .get(&req.frame_id)
                .ok_or_else(|| "captured frame expired".to_string())?;
            crop_rgba(&frame.rgba, req.rect).map_err(|e| e.to_string())?
        };
        let bmp_bytes = encode_bmp(&rgba).map_err(|e| e.to_string())?;
        (rgba, bmp_bytes, "image/bmp")
    };

    let image_id = Uuid::new_v4().to_string();
    let qr_codes = if matches!(req.action.as_str(), "ocr" | "translate") {
        decode_qr_codes(&cropped).unwrap_or_default()
    } else {
        Vec::new()
    };

    {
        let mut map = state.frames.lock().map_err(|e| e.to_string())?;
        map.insert(
            image_id.clone(),
            CachedImage {
                rgba: cropped.clone(),
                bytes: img_bytes.clone(),
                mime: img_mime,
                monitor: source_monitor.clone(),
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
            show_top_toast(
                &app,
                source_monitor.as_ref(),
                "success",
                "已复制截图到剪贴板",
                None,
                None,
            );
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
        "save" => {
            let png_bytes = if img_mime == "image/png" {
                img_bytes.clone()
            } else {
                encode_png(&cropped).map_err(|e| e.to_string())?
            };
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let filename = format!("onlytrans-capture-{ts}.png");
            let path = save_exported_png(&filename, &png_bytes).map_err(|e| e.to_string())?;
            let path_str = path.to_string_lossy().to_string();
            show_top_toast(
                &app,
                source_monitor.as_ref(),
                "success",
                format!("已保存截图：{filename}"),
                None,
                None,
            );
            let resp = CommitResponse {
                image_id,
                action: req.action,
                ocr_text: None,
                qr_codes,
                translated_blocks: Vec::new(),
                note: Some(format!("已保存到 {path_str}")),
            };
            let _ = app.emit("capture://result", &resp);
            Ok(resp)
        }
        "pin" => {
            let scale = source_monitor
                .as_ref()
                .map(|m| if m.scale_factor > 0.0 { m.scale_factor as f64 } else { 1.0 })
                .unwrap_or(1.0);
            let w = ((cropped.width() as f64) / scale).clamp(160.0, 1280.0);
            let h = ((cropped.height() as f64) / scale).clamp(100.0, 900.0);

            // Claim pre-warmed standby pin window for <20ms instant pin (zero WebView2 cold start!)
            let prewarmed = state
                .standby_pin
                .lock()
                .ok()
                .and_then(|mut g| g.take())
                .and_then(|lbl| app.get_webview_window(&lbl));

            let (win, is_prewarmed) = if let Some(existing) = prewarmed {
                replenish_pin_pool_async(&app, state.inner());
                (existing, true)
            } else {
                let label = format!("pin-{}", &image_id[..8]);
                let url = format!("index.html?window=pin&imageId={image_id}");
                let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
                    .title("OnlyTrans Pin")
                    .inner_size(w, h)
                    .decorations(false)
                    .transparent(true)
                    .shadow(false)
                    .always_on_top(true)
                    .skip_taskbar(true)
                    .visible(false)
                    .build()
                    .map_err(|e| e.to_string())?;
                disable_dwm_transitions(&built);
                replenish_pin_pool_async(&app, state.inner());
                (built, false)
            };

            if let Some(mon) = &source_monitor {
                #[cfg(target_os = "windows")]
                {
                    let phys_x = mon.x.saturating_add(req.rect.x as i32);
                    let phys_y = mon.y.saturating_add(req.rect.y as i32);
                    // Keep exact 1:1 physical pixel size of the captured selection (never stretch or shrink)
                    let phys_w = cropped.width().clamp(24, mon.width.max(24));
                    let phys_h = cropped.height().clamp(24, mon.height.max(24));
                    // Move to target monitor FIRST so Windows applies target monitor DPI, set size, then re-pin position
                    let _ = win.set_position(tauri::PhysicalPosition::new(phys_x, phys_y));
                    let _ = win.set_size(tauri::PhysicalSize::new(phys_w, phys_h));
                    let _ = win.set_position(tauri::PhysicalPosition::new(phys_x, phys_y));
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let pos_x = (mon.x as f64) + (req.rect.x as f64 / scale);
                    let pos_y = (mon.y as f64) + (req.rect.y as f64 / scale);
                    let exact_w = (cropped.width() as f64 / scale).max(24.0);
                    let exact_h = (cropped.height() as f64 / scale).max(24.0);
                    let _ = win.set_position(tauri::LogicalPosition::new(pos_x, pos_y));
                    let _ = win.set_size(tauri::LogicalSize::new(exact_w, exact_h));
                }
            }
            if is_prewarmed {
                let _ = app.emit_to(win.label(), "pin://load", &image_id);
            }
            // PinWindow shows itself after image decodes + double rAF for zero flash.

            Ok(CommitResponse {
                image_id,
                action: req.action,
                ocr_text: None,
                qr_codes,
                translated_blocks: Vec::new(),
                note: Some("已创建置顶贴图".into()),
            })
        }
        "ocr" | "translate" | "image_translate" | "selection_ocr" => {
            let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
            let api_key = get_secret("openai_compat").ok().flatten().unwrap_or_default();

            // If user triggered image_translate without configuring an AI API key, show a clean top-center
            // system toast with a 1-click "去设置" button instead of opening a translation widget!
            if req.action == "image_translate"
                && api_key.trim().is_empty()
                && !is_local_endpoint(&settings.openai_base_url)
            {
                show_top_toast(
                    &app,
                    source_monitor.as_ref(),
                    "warn",
                    "尚未配置 AI API Key，请先配置",
                    Some("去设置"),
                    Some("settings"),
                );
                return Ok(CommitResponse {
                    image_id,
                    action: req.action,
                    ocr_text: None,
                    qr_codes,
                    translated_blocks: Vec::new(),
                    note: Some("尚未配置 AI API Key".into()),
                });
            }

            // For image_translate, open a frameless transparent widget right over the selected area
            let font_size = settings.overlay_font_size.clamp(12, 26);
            let trans_win_label = if req.action == "image_translate" {
                let initial_state = TranslatedImageState {
                    image_id: image_id.clone(),
                    status: "loading".into(),
                    ocr_text: String::new(),
                    translated_blocks: Vec::new(),
                    font_size,
                    note: Some("正在识别并翻译...".into()),
                };
                if let Ok(mut results) = state.translated_results.lock() {
                    if results.len() > 16 {
                        results.clear();
                    }
                    results.insert(image_id.clone(), initial_state);
                }

                // Give generous transparent breathing room (right + bottom) so expanded Chinese translations
                // never clip at the edge, plus 46px below for the floating glass pill!
                let extra_w_logical = 120.0;
                let extra_h_logical = 64.0;
                let scale = source_monitor
                    .as_ref()
                    .map(|m| if m.scale_factor > 0.0 { m.scale_factor as f64 } else { 1.0 })
                    .unwrap_or(1.0);
                let init_w = ((req.rect.width as f64) / scale + extra_w_logical).clamp(320.0, 1280.0);
                let init_h = ((req.rect.height as f64) / scale + extra_h_logical).clamp(130.0, 860.0);

                // Claim pre-warmed standby translated window for instant zero-cold-start appearance!
                let prewarmed = state
                    .standby_trans
                    .lock()
                    .ok()
                    .and_then(|mut g| g.take())
                    .and_then(|lbl| app.get_webview_window(&lbl).map(|w| (lbl, w)));

                let win_info = if let Some((lbl, existing)) = prewarmed {
                    replenish_trans_pool_async(&app, state.inner());
                    Some((lbl, existing, true))
                } else {
                    let label = format!("trans-{}", &image_id[..8]);
                    let url = format!("index.html?window=translated&imageId={image_id}");
                    let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
                        .title("OnlyTrans 译图")
                        .inner_size(init_w, init_h)
                        .decorations(false)
                        .transparent(true)
                        .shadow(false)
                        .resizable(false)
                        .always_on_top(true)
                        .skip_taskbar(true)
                        .visible(false)
                        .build()
                        .ok();
                    if let Some(ref b) = built {
                        disable_dwm_transitions(b);
                    }
                    replenish_trans_pool_async(&app, state.inner());
                    built.map(|w| (label, w, false))
                };

                if let Some((lbl, win, is_prewarmed)) = win_info {
                    if let Some(mon) = &source_monitor {
                        #[cfg(target_os = "windows")]
                        {
                            let extra_w_phys = (extra_w_logical * scale).round() as u32;
                            let extra_h_phys = (extra_h_logical * scale).round() as u32;
                            let min_w_phys = (320.0 * scale).round() as u32;
                            let max_w_phys = (mon.width.saturating_sub(24)).max(min_w_phys);
                            let max_h_phys = (mon.height.saturating_sub(24)).max(160);
                            let phys_w = req.rect.width.saturating_add(extra_w_phys).clamp(min_w_phys, max_w_phys);
                            let phys_h = req.rect.height.saturating_add(extra_h_phys).clamp(130, max_h_phys);
                            let phys_x = mon
                                .x
                                .saturating_add(req.rect.x as i32)
                                .clamp(mon.x + 4, (mon.x + (mon.width as i32) - (phys_w as i32) - 4).max(mon.x + 4));
                            let phys_y = mon
                                .y
                                .saturating_add(req.rect.y as i32)
                                .clamp(mon.y + 4, (mon.y + (mon.height as i32) - (phys_h as i32) - 4).max(mon.y + 4));
                            // IMPORTANT: set_position BEFORE set_size so WM_DPICHANGED fires first, then re-pin exact physical position
                            let _ = win.set_position(tauri::PhysicalPosition::new(phys_x, phys_y));
                            let _ = win.set_size(tauri::PhysicalSize::new(phys_w, phys_h));
                            let _ = win.set_position(tauri::PhysicalPosition::new(phys_x, phys_y));
                        }
                        #[cfg(not(target_os = "windows"))]
                        {
                            let pos_x = (mon.x as f64) + (req.rect.x as f64 / scale);
                            let pos_y = (mon.y as f64) + (req.rect.y as f64 / scale);
                            let _ = win.set_position(tauri::LogicalPosition::new(pos_x, pos_y));
                            let _ = win.set_size(tauri::LogicalSize::new(init_w, init_h));
                        }
                    }
                    if is_prewarmed {
                        let _ = app.emit_to(&lbl, "translated://init", &image_id);
                    }
                    Some(lbl)
                } else {
                    None
                }
            } else {
                if req.action == "translate" {
                    let _ = app.emit(
                        "capture://processing",
                        CaptureProcessingPayload {
                            action: req.action.clone(),
                            message: "正在识别选区文字...".into(),
                        },
                    );
                    tray::open_main_view(&app, "text");
                }
                None
            };

            // Upscale + pad tiny crops so Windows.Media.Ocr accurately detects single-line / small UI text
            let (ocr_bytes, ocr_ext, ocr_scale, ocr_pad) = if cropped.width() < 260 || cropped.height() < 90 {
                let scale: u32 = 2;
                let pad: u32 = 20;
                let up_w = cropped.width() * scale;
                let up_h = cropped.height() * scale;
                let resized = image::imageops::resize(
                    &cropped,
                    up_w,
                    up_h,
                    image::imageops::FilterType::CatmullRom,
                );
                let bg_px = *cropped.get_pixel(0, 0);
                let mut canvas = RgbaImage::from_pixel(up_w + pad * 2, up_h + pad * 2, bg_px);
                image::imageops::overlay(&mut canvas, &resized, pad as i64, pad as i64);
                let bytes = encode_bmp(&canvas).map_err(|e| e.to_string())?;
                (bytes, "bmp", scale as f32, pad as f32)
            } else {
                let ext = if img_mime == "image/bmp" { "bmp" } else { "png" };
                (img_bytes.clone(), ext, 1.0f32, 0.0f32)
            };

            let tmp_path = std::env::temp_dir().join(format!("onlytrans_{image_id}.{ocr_ext}"));
            std::fs::write(&tmp_path, &ocr_bytes).map_err(|e| e.to_string())?;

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
            let mut ocr_result = match ocr_result {
                Ok(res) => res,
                Err(e) => {
                    if let Some(label) = &trans_win_label {
                        if let Some(w) = app.get_webview_window(label) {
                            let _ = w.close();
                        }
                    }
                    show_top_toast(
                        &app,
                        source_monitor.as_ref(),
                        "error",
                        format!("文字识别失败：{e}"),
                        None,
                        None,
                    );
                    return Err(e);
                }
            };

            // Map upscaled/padded OCR coordinates back to the original cropped image space
            if ocr_scale > 1.0 || ocr_pad > 0.0 {
                let max_w = cropped.width() as f32;
                let max_h = cropped.height() as f32;
                let remap = |b: &mut ocr_engine::OcrBlock| {
                    b.bbox.x = ((b.bbox.x - ocr_pad) / ocr_scale).clamp(0.0, max_w);
                    b.bbox.y = ((b.bbox.y - ocr_pad) / ocr_scale).clamp(0.0, max_h);
                    b.bbox.width = (b.bbox.width / ocr_scale).clamp(1.0, (max_w - b.bbox.x).max(1.0));
                    b.bbox.height = (b.bbox.height / ocr_scale).clamp(1.0, (max_h - b.bbox.y).max(1.0));
                };
                for b in &mut ocr_result.blocks {
                    remap(b);
                }
                for b in &mut ocr_result.merged_blocks {
                    remap(b);
                }
            }

            if req.action == "ocr" {
                if ocr_result.full_text.trim().is_empty() {
                    show_top_toast(
                        &app,
                        source_monitor.as_ref(),
                        "warn",
                        "未在选区内识别到文字",
                        None,
                        None,
                    );
                } else {
                    let _ = write_clipboard_text(&ocr_result.full_text);
                    show_top_toast(
                        &app,
                        source_monitor.as_ref(),
                        "success",
                        "已识别文字并复制到剪贴板",
                        None,
                        None,
                    );
                }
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

            if req.action == "selection_ocr" {
                let text = ocr_result.full_text.trim().to_string();
                if text.is_empty() {
                    show_top_toast(
                        &app,
                        source_monitor.as_ref(),
                        "warn",
                        "未在选区内识别到文字",
                        None,
                        None,
                    );
                } else {
                    let anchor = source_monitor.as_ref().map(|m| {
                        (
                            m.x.saturating_add(req.rect.x as i32),
                            m.y.saturating_add(req.rect.y.saturating_add(req.rect.height) as i32),
                        )
                    });
                    open_selection_card(
                        &app,
                        source_monitor.as_ref(),
                        anchor,
                        text.clone(),
                        settings.target_lang.clone(),
                    );
                }
                let resp = CommitResponse {
                    image_id,
                    action: req.action,
                    ocr_text: Some(text),
                    qr_codes,
                    translated_blocks: Vec::new(),
                    note: None,
                };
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
                tray::open_main_view(&app, "text");
                return Ok(resp);
            }

            // Merge inline fragments on the same horizontal line (e.g. code badges inside a sentence)
            // while keeping separate table columns distinct, so translations never collide mid-sentence!
            let visual_blocks = if ocr_result.blocks.is_empty() {
                ocr_result.merged_blocks
            } else {
                merge_same_line_blocks(ocr_result.blocks)
            };

            if visual_blocks.is_empty() {
                if let Some(label) = &trans_win_label {
                    if let Some(w) = app.get_webview_window(label) {
                        let _ = w.close();
                    }
                }
                show_top_toast(
                    &app,
                    source_monitor.as_ref(),
                    "warn",
                    "未在选区内识别到文字",
                    None,
                    None,
                );
                return Ok(CommitResponse {
                    image_id,
                    action: req.action,
                    ocr_text: Some(String::new()),
                    qr_codes,
                    translated_blocks: Vec::new(),
                    note: Some("未在选区内识别到文字".into()),
                });
            }

            let mut styles = Vec::with_capacity(visual_blocks.len());
            for blk in &visual_blocks {
                let r = Rect {
                    x: blk.bbox.x.max(0.0) as u32,
                    y: blk.bbox.y.max(0.0) as u32,
                    width: blk.bbox.width.max(1.0) as u32,
                    height: blk.bbox.height.max(1.0) as u32,
                };
                styles.push(sample_block_style(&cropped, r));
            }

            let mut translated_map: HashMap<String, String> = HashMap::new();
            let inputs: Vec<BatchBlockInput> = visual_blocks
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
            if let Err(e) = translate_blocks_batch(&cfg, &inputs, &settings.target_lang)
                .await
                .map(|outputs| {
                    for item in outputs {
                        translated_map.insert(item.id, item.translated);
                    }
                })
            {
                if let Some(label) = &trans_win_label {
                    if let Some(w) = app.get_webview_window(label) {
                        let _ = w.close();
                    }
                }
                show_top_toast(
                    &app,
                    source_monitor.as_ref(),
                    "error",
                    format!("AI 翻译失败：{e}"),
                    Some("检查设置"),
                    Some("settings"),
                );
                return Err(e.to_string());
            }

            let note: Option<String> = None;

            let translated_blocks: Vec<OverlayTranslatedBlock> = visual_blocks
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

            let final_state = TranslatedImageState {
                image_id: image_id.clone(),
                status: "ready".into(),
                ocr_text: ocr_result.full_text.clone(),
                translated_blocks: translated_blocks.clone(),
                font_size,
                note: note.clone(),
            };
            if let Ok(mut results) = state.translated_results.lock() {
                results.insert(image_id.clone(), final_state.clone());
            }
            if let Some(label) = &trans_win_label {
                if let Some(w) = app.get_webview_window(label) {
                    let _ = w.emit("translated://ready", &final_state);
                }
            }

            let resp = CommitResponse {
                image_id,
                action: req.action,
                ocr_text: Some(ocr_result.full_text),
                qr_codes,
                translated_blocks,
                note,
            };
            let _ = app.emit("capture://result", &resp);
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
    if api_key.trim().is_empty() && !is_local_endpoint(&settings.openai_base_url) {
        return Err("请先在「设置」中配置 AI API Key（本地 Ollama 除外）".into());
    }

    let app_clone = app.clone();
    let tid = task_id.clone();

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
async fn ai_chat(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    messages: Vec<ChatMessage>,
) -> Result<String, String> {
    let task_id = Uuid::new_v4().to_string();
    let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
    let api_key = get_secret("openai_compat").ok().flatten().unwrap_or_default();
    if api_key.trim().is_empty() && !is_local_endpoint(&settings.openai_base_url) {
        return Err("请先在「设置」中配置 AI API Key（本地 Ollama 除外）".into());
    }

    let cfg = OpenAiCompatConfig {
        provider_id: "openai_compat".into(),
        base_url: settings.openai_base_url,
        api_key,
        model: settings.openai_model,
    };

    let app_clone = app.clone();
    let tid = task_id.clone();
    tauri::async_runtime::spawn(async move {
        let res = chat_openai_stream(&cfg, &messages, |chunk| {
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
    if !cfg!(debug_assertions) {
        let _ = autostart::sync_autostart(settings.auto_start);
    }
    persist_settings(&settings).map_err(|e| e.to_string())?;
    *state.settings.lock().map_err(|e| e.to_string())? = settings;
    Ok(warnings)
}

#[tauri::command]
fn pause_hotkeys(app: AppHandle) {
    hotkeys::unregister_all_hotkeys(&app);
}

#[tauri::command]
fn resume_hotkeys(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<Vec<String>, String> {
    let settings = state.settings.lock().map_err(|e| e.to_string())?.clone();
    Ok(hotkeys::register_hotkeys(&app, &settings))
}

#[tauri::command]
fn set_api_key(provider_id: String, api_key: String) -> Result<(), String> {
    set_secret(&provider_id, &api_key).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_translated_result(
    state: tauri::State<'_, Arc<AppState>>,
    image_id: String,
) -> Result<Option<TranslatedImageState>, String> {
    let results = state.translated_results.lock().map_err(|e| e.to_string())?;
    Ok(results.get(&image_id).cloned())
}

#[tauri::command]
fn complete_onboarding(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
) -> Result<(), String> {
    let mut settings = state.settings.lock().map_err(|e| e.to_string())?;
    settings.onboarding_done = true;
    persist_settings(&settings).map_err(|e| e.to_string())?;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    Ok(())
}

#[tauri::command]
fn open_main_view(app: AppHandle, view: String) -> Result<(), String> {
    tray::open_main_view(&app, &view);
    Ok(())
}

#[tauri::command]
fn trigger_selection_translate_cmd(app: AppHandle) {
    trigger_selection_translate(&app);
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn copy_cached_image(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    image_id: String,
) -> Result<(), String> {
    let (rgba, monitor) = {
        let map = state.frames.lock().map_err(|e| e.to_string())?;
        let entry = map
            .get(&image_id)
            .ok_or_else(|| "图片缓存已过期".to_string())?;
        (entry.rgba.clone(), entry.monitor.clone())
    };
    write_clipboard_rgba(rgba.width() as usize, rgba.height() as usize, rgba.as_raw())
        .map_err(|e| e.to_string())?;
    show_top_toast(&app, monitor.as_ref(), "success", "已复制贴图到剪贴板", None, None);
    Ok(())
}

#[cfg(target_os = "windows")]
fn pick_save_png_path(initial_dir: &str, default_filename: &str) -> Option<PathBuf> {
    #[repr(C)]
    struct OpenFileNameW {
        l_struct_size: u32,
        hwnd_owner: isize,
        h_instance: isize,
        lpstr_filter: *const u16,
        lpstr_custom_filter: *mut u16,
        n_max_cust_filter: u32,
        n_filter_index: u32,
        lpstr_file: *mut u16,
        n_max_file: u32,
        lpstr_file_title: *mut u16,
        n_max_file_title: u32,
        lpstr_initial_dir: *const u16,
        lpstr_title: *const u16,
        flags: u32,
        n_file_offset: u16,
        n_file_extension: u16,
        lpstr_def_ext: *const u16,
        l_cust_data: isize,
        lpfn_hook: isize,
        lp_template_name: *const u16,
        pv_reserved: *mut core::ffi::c_void,
        dw_reserved: u32,
        flags_ex: u32,
    }
    #[link(name = "comdlg32")]
    extern "system" {
        fn GetSaveFileNameW(lpofn: *mut OpenFileNameW) -> i32;
    }

    const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;

    let mut file_buf = vec![0u16; 1024];
    let default_u16: Vec<u16> = default_filename.encode_utf16().collect();
    let copy_len = default_u16.len().min(file_buf.len() - 1);
    file_buf[..copy_len].copy_from_slice(&default_u16[..copy_len]);

    let filter: Vec<u16> = "PNG 图像 (*.png)\0*.png\0所有文件 (*.*)\0*.*\0\0"
        .encode_utf16()
        .collect();
    let title: Vec<u16> = "保存截图\0".encode_utf16().collect();
    let def_ext: Vec<u16> = "png\0".encode_utf16().collect();
    let init_dir_vec: Option<Vec<u16>> = if !initial_dir.trim().is_empty() && PathBuf::from(initial_dir).is_dir() {
        Some(format!("{initial_dir}\0").encode_utf16().collect())
    } else {
        None
    };

    let mut ofn = OpenFileNameW {
        l_struct_size: std::mem::size_of::<OpenFileNameW>() as u32,
        hwnd_owner: 0,
        h_instance: 0,
        lpstr_filter: filter.as_ptr(),
        lpstr_custom_filter: std::ptr::null_mut(),
        n_max_cust_filter: 0,
        n_filter_index: 1,
        lpstr_file: file_buf.as_mut_ptr(),
        n_max_file: file_buf.len() as u32,
        lpstr_file_title: std::ptr::null_mut(),
        n_max_file_title: 0,
        lpstr_initial_dir: init_dir_vec.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()),
        lpstr_title: title.as_ptr(),
        flags: OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        n_file_offset: 0,
        n_file_extension: 0,
        lpstr_def_ext: def_ext.as_ptr(),
        l_cust_data: 0,
        lpfn_hook: 0,
        lp_template_name: std::ptr::null(),
        pv_reserved: std::ptr::null_mut(),
        dw_reserved: 0,
        flags_ex: 0,
    };

    let ok = unsafe { GetSaveFileNameW(&mut ofn) };
    if ok == 0 {
        return None;
    }
    let end = file_buf.iter().position(|&c| c == 0).unwrap_or(file_buf.len());
    let path_str = String::from_utf16_lossy(&file_buf[..end]);
    if path_str.trim().is_empty() {
        None
    } else {
        Some(PathBuf::from(path_str))
    }
}

#[cfg(target_os = "macos")]
fn pick_save_png_path(initial_dir: &str, default_filename: &str) -> Option<PathBuf> {
    let dir = if !initial_dir.trim().is_empty() && PathBuf::from(initial_dir).is_dir() {
        PathBuf::from(initial_dir)
    } else {
        dirs::picture_dir()
            .or_else(dirs::desktop_dir)
            .unwrap_or_else(std::env::temp_dir)
    };
    let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        "POSIX path of (choose file name with prompt \"保存截图\" default name \"{}\" default location POSIX file \"{}\")",
        esc(default_filename),
        esc(&dir.to_string_lossy())
    );
    let output = std::process::Command::new("osascript")
        .args(["-e", &script])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if raw.is_empty() {
        return None;
    }
    let mut path = PathBuf::from(raw);
    if path.extension().is_none() {
        path.set_extension("png");
    }
    Some(path)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn pick_save_png_path(initial_dir: &str, default_filename: &str) -> Option<PathBuf> {
    let dir = if !initial_dir.trim().is_empty() {
        PathBuf::from(initial_dir)
    } else {
        dirs::picture_dir()
            .or_else(dirs::desktop_dir)
            .unwrap_or_else(std::env::temp_dir)
            .join("OnlyTrans")
    };
    let _ = std::fs::create_dir_all(&dir);
    Some(dir.join(default_filename))
}

fn set_overlays_always_on_top(app: &AppHandle, on_top: bool) {
    for (label, win) in app.webview_windows() {
        if label == "overlay" || label.starts_with("overlay-") {
            let _ = win.set_always_on_top(on_top);
        }
    }
}

pub(crate) async fn save_png_bytes_with_dialog(
    app: &AppHandle,
    state: &Arc<AppState>,
    png_bytes: Vec<u8>,
    default_filename: String,
    monitor: Option<MonitorInfo>,
    close_overlay: bool,
) -> Result<Option<String>, String> {
    let last_dir = state
        .settings
        .lock()
        .map(|s| s.last_save_dir.clone())
        .unwrap_or_default();

    if close_overlay {
        set_overlays_always_on_top(app, false);
    }

    let picked = tokio::task::spawn_blocking(move || pick_save_png_path(&last_dir, &default_filename))
        .await
        .map_err(|e| format!("打开保存对话框失败: {e}"))?;

    let Some(dest_path) = picked else {
        if close_overlay {
            set_overlays_always_on_top(app, true);
        }
        return Ok(None);
    };

    if let Some(parent) = dest_path.parent() {
        let _ = std::fs::create_dir_all(parent);
        let dir_str = parent.to_string_lossy().to_string();
        if let Ok(mut cfg) = state.settings.lock() {
            if cfg.last_save_dir != dir_str {
                cfg.last_save_dir = dir_str;
                let _ = persist_settings(&cfg);
            }
        }
    }

    std::fs::write(&dest_path, &png_bytes).map_err(|e| format!("保存图片失败: {e}"))?;

    if close_overlay {
        set_overlays_always_on_top(app, true);
        hide_all_overlays(app, true);
    }

    let fname = dest_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "图片".into());
    show_top_toast(
        app,
        monitor.as_ref(),
        "success",
        format!("已保存：{fname}"),
        None,
        None,
    );
    Ok(Some(dest_path.to_string_lossy().to_string()))
}

#[tauri::command]
async fn save_cached_image(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    image_id: String,
) -> Result<Option<String>, String> {
    let (rgba, monitor) = {
        let map = state.frames.lock().map_err(|e| e.to_string())?;
        let entry = map
            .get(&image_id)
            .ok_or_else(|| "图片缓存已过期".to_string())?;
        (entry.rgba.clone(), entry.monitor.clone())
    };
    let png = encode_png(&rgba).map_err(|e| e.to_string())?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let filename = format!("onlytrans-pin-{ts}.png");
    save_png_bytes_with_dialog(&app, state.inner(), png, filename, monitor, false).await
}

#[tauri::command]
fn has_api_key(provider_id: String) -> Result<bool, String> {
    Ok(get_secret(&provider_id)
        .map_err(|e| e.to_string())?
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false))
}

#[tauri::command]
fn copy_png_base64(png_base64: String) -> Result<(), String> {
    let (rgba, _) = decode_png_data_url(&png_base64)?;
    write_clipboard_rgba(rgba.width() as usize, rgba.height() as usize, rgba.as_raw())
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pin_png_base64(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    png_base64: String,
) -> Result<String, String> {
    let state_arc = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let (rgba, png) = decode_png_data_url(&png_base64)?;
        let image_id = Uuid::new_v4().to_string();
        let w = (rgba.width() as f64 / 1.5).clamp(200.0, 1080.0);
        let h = (rgba.height() as f64 / 1.5).clamp(140.0, 800.0);

        {
            let mut map = state_arc.frames.lock().map_err(|e| e.to_string())?;
            if map.len() > 16 {
                map.clear();
            }
            map.insert(
                image_id.clone(),
                CachedImage {
                    rgba,
                    bytes: png,
                    mime: "image/png",
                    monitor: None,
                },
            );
        }

        let label = format!("pin-{}", &image_id[..8]);
        let url = format!("index.html?window=pin&imageId={image_id}");
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title("OnlyTrans Pin")
            .inner_size(w, h)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .build()
            .map_err(|e| e.to_string())?;

        Ok(image_id)
    })
    .await
    .map_err(|e| format!("pin task join failed: {e}"))?
}

#[tauri::command]
async fn save_png_base64(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    png_base64: String,
) -> Result<Option<String>, String> {
    let (_, png) = decode_png_data_url(&png_base64)?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let filename = format!("onlytrans-translated-{ts}.png");
    save_png_bytes_with_dialog(&app, state.inner(), png, filename, None, false).await
}

#[tauri::command]
async fn save_png_with_dialog(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    png_base64: String,
    default_name: String,
    close_overlay: bool,
) -> Result<Option<String>, String> {
    let (_, png) = decode_png_data_url(&png_base64)?;
    save_png_bytes_with_dialog(&app, state.inner(), png, default_name, None, close_overlay).await
}

#[tauri::command]
async fn test_translation_connection(
    base_url: String,
    model: String,
    target_lang: String,
    api_key_override: Option<String>,
) -> Result<String, String> {
    let api_key = match api_key_override.as_deref().map(str::trim) {
        Some(k) if !k.is_empty() => k.to_string(),
        _ => get_secret("openai_compat").ok().flatten().unwrap_or_default(),
    };
    if api_key.trim().is_empty() && !is_local_endpoint(&base_url) {
        return Err("请先输入或保存 API Key 再测试连接（本地 Ollama 除外）".into());
    }
    let cfg = OpenAiCompatConfig {
        provider_id: "openai_compat".into(),
        base_url,
        api_key,
        model,
    };
    let start = std::time::Instant::now();
    let sample = test_openai_connection(&cfg, &target_lang)
        .await
        .map_err(|e| e.to_string())?;
    let ms = start.elapsed().as_millis();
    Ok(format!("连接成功（{ms}ms）· Hello → {sample}"))
}

#[tauri::command]
fn scroll_capture_start(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    frame_id: String,
    rect: Rect,
    direction: String,
) -> Result<(), String> {
    scroll_capture::start_scroll_capture(&app, state.inner(), frame_id, rect, direction)
}

#[tauri::command]
fn scroll_capture_set_direction(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    direction: String,
) -> Result<(), String> {
    scroll_capture::set_scroll_direction(&app, state.inner(), direction)
}

#[tauri::command]
fn scroll_capture_toggle_auto(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<(), String> {
    scroll_capture::toggle_scroll_auto(&app, state.inner(), enabled)
}

#[tauri::command]
async fn scroll_capture_finish(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    action: String,
) -> Result<(), String> {
    scroll_capture::finish_scroll_capture(app, Arc::clone(state.inner()), action).await
}

#[tauri::command]
fn scroll_capture_cancel(app: AppHandle, state: tauri::State<'_, Arc<AppState>>) {
    scroll_capture::cancel_scroll_capture(&app, state.inner());
}

#[derive(Debug, Clone, Serialize)]
struct LiveTextBlock {
    text: String,
    bbox: BBox,
}

#[derive(Debug, Clone, Serialize)]
struct LiveTextResult {
    img_width: u32,
    img_height: u32,
    blocks: Vec<LiveTextBlock>,
}

fn run_live_text_ocr(
    state: &Arc<AppState>,
    rgba: &RgbaImage,
) -> Result<LiveTextResult, String> {
    let img_w = rgba.width();
    let img_h = rgba.height();
    let png = encode_png(rgba).map_err(|e| e.to_string())?;
    let tmp_path = std::env::temp_dir().join(format!("onlytrans-livetext-{}.png", Uuid::new_v4()));
    std::fs::write(&tmp_path, &png).map_err(|e| e.to_string())?;
    let ocr_res = {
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
    let ocr = ocr_res?;
    let raw_blocks = if ocr.blocks.is_empty() {
        ocr.merged_blocks
    } else {
        ocr.blocks
    };
    let blocks = raw_blocks
        .into_iter()
        .filter(|b| !b.text.trim().is_empty())
        .map(|b| LiveTextBlock {
            text: b.text,
            bbox: b.bbox,
        })
        .collect();
    Ok(LiveTextResult {
        img_width: img_w,
        img_height: img_h,
        blocks,
    })
}

#[tauri::command]
async fn ocr_cached_image(
    state: tauri::State<'_, Arc<AppState>>,
    image_id: String,
) -> Result<LiveTextResult, String> {
    let rgba = {
        let map = state.frames.lock().map_err(|e| e.to_string())?;
        map.get(&image_id)
            .map(|c| c.rgba.clone())
            .ok_or_else(|| "图片缓存已过期".to_string())?
    };
    let state_arc = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || run_live_text_ocr(&state_arc, &rgba))
        .await
        .map_err(|e| format!("ocr task join failed: {e}"))?
}

#[tauri::command]
async fn ocr_frame_rect(
    state: tauri::State<'_, Arc<AppState>>,
    frame_id: String,
    rect: Rect,
) -> Result<LiveTextResult, String> {
    let cropped = {
        let map = state.frames.lock().map_err(|e| e.to_string())?;
        let entry = map
            .get(&frame_id)
            .ok_or_else(|| "截屏帧已过期".to_string())?;
        crop_rgba(&entry.rgba, rect).map_err(|e| e.to_string())?
    };
    let state_arc = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || run_live_text_ocr(&state_arc, &cropped))
        .await
        .map_err(|e| format!("ocr task join failed: {e}"))?
}

#[tauri::command]
fn open_selection_with_text(
    app: AppHandle,
    state: tauri::State<'_, Arc<AppState>>,
    text: String,
) -> Result<(), String> {
    let clean = text.trim().to_string();
    if clean.is_empty() {
        return Ok(());
    }
    let cursor_pos = app
        .cursor_position()
        .ok()
        .map(|p| (p.x.round() as i32, p.y.round() as i32));
    let mon = monitor_at_point(cursor_pos).ok();
    let settings = state
        .settings
        .lock()
        .map(|s| s.clone())
        .unwrap_or_default();
    let api_key = get_secret("openai_compat").ok().flatten().unwrap_or_default();
    if api_key.trim().is_empty() && !is_local_endpoint(&settings.openai_base_url) {
        show_top_toast(
            &app,
            mon.as_ref(),
            "warn",
            "尚未配置 AI API Key，请先配置",
            Some("去设置"),
            Some("settings"),
        );
        return Ok(());
    }
    open_selection_card(&app, mon.as_ref(), cursor_pos, clean, settings.target_lang);
    Ok(())
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
async fn check_for_updates() -> Result<updater::UpdateCheckResult, String> {
    updater::check_latest_release().await
}

#[tauri::command]
async fn download_and_install_update(
    app: AppHandle,
    download_url: String,
    asset_name: String,
) -> Result<(), String> {
    updater::download_and_install(app, download_url, asset_name).await
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    updater::open_external_url(&url)
}

#[cfg(target_os = "windows")]
fn acquire_single_instance_guard() -> Option<isize> {
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(
            lp_mutex_attributes: *const core::ffi::c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> isize;
        fn GetLastError() -> u32;
    }
    const ERROR_ALREADY_EXISTS: u32 = 183;
    let name: Vec<u16> = "Local\\OnlyTransSingleInstanceMutex\0"
        .encode_utf16()
        .collect();
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if handle == 0 {
            return Some(0);
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            return None;
        }
        Some(handle)
    }
}

#[cfg(not(target_os = "windows"))]
fn acquire_single_instance_guard() -> Option<isize> {
    Some(0)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _instance_guard = match acquire_single_instance_guard() {
        Some(h) => h,
        None => {
            // Another OnlyTrans instance is already running; exit cleanly so hotkeys never conflict.
            return;
        }
    };

    let shared_state = Arc::new(AppState::new());
    let protocol_state = shared_state.clone();
    let setup_state = shared_state.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(shared_state)
        .setup(move |app| {
            let handle = app.handle();
            tray::setup_tray(handle)?;
            // Strip Windows 11 default 1px DWM gray border & corner chrome on all frameless transparent windows
            for label in [
                "main",
                "overlay",
                "toast",
                "selection",
                "tray-menu",
                "splash",
                "scroll-frame",
                "scroll-bar",
                "scroll-preview",
            ] {
                if let Some(w) = handle.get_webview_window(label) {
                    disable_dwm_transitions(&w);
                }
            }
            let launched_via_autostart = autostart::is_autostart_launch();
            let (show_onboarding, img_hotkey) = if let Ok(mut settings) = setup_state.settings.lock() {
                let warnings = hotkeys::register_hotkeys(handle, &settings);
                for w in warnings {
                    eprintln!("[onlytrans][hotkey] {w}");
                }
                // Register user-level autostart automatically for installed release builds (default: enabled)
                if !cfg!(debug_assertions) {
                    let _ = autostart::sync_autostart(settings.auto_start);
                }
                let has_key = get_secret("openai_compat")
                    .ok()
                    .flatten()
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                let needs_ai_setup = !has_key && !is_local_endpoint(&settings.openai_base_url);
                let current_exe = std::env::current_exe()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default();
                let is_fresh_install =
                    !current_exe.is_empty() && settings.last_install_path != current_exe;
                if is_fresh_install {
                    settings.last_install_path = current_exe;
                    let _ = persist_settings(&settings);
                }
                (
                    !launched_via_autostart && (!settings.onboarding_done || needs_ai_setup || is_fresh_install),
                    settings.hotkey_image_translate.clone(),
                )
            } else {
                (!launched_via_autostart, "Alt+I".to_string())
            };

            if launched_via_autostart {
                // Silent boot: immediately close splash so desktop isn't disturbed on login
                let _ = handle.emit_to("splash", "splash://close", ());
                if let Some(splash) = handle.get_webview_window("splash") {
                    let _ = splash.hide();
                }
            }

            // Pre-warm secondary monitor overlays and standby pin/trans windows while the splash plays
            // so even the very first shortcut press is instantaneous (<30ms).
            let warm_handle = handle.clone();
            let warm_state = setup_state.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(280)).await;
                prewarm_windows(&warm_handle, &warm_state);

                let hold_ms = if show_onboarding { 620 } else { 480 };
                tokio::time::sleep(std::time::Duration::from_millis(hold_ms)).await;
                let _ = warm_handle.emit_to("splash", "splash://close", ());
                tokio::time::sleep(std::time::Duration::from_millis(240)).await;
                if let Some(splash) = warm_handle.get_webview_window("splash") {
                    let _ = splash.hide();
                }

                if show_onboarding {
                    tray::open_main_view(&warm_handle, "onboarding");
                } else {
                    let mon = list_monitors().ok().and_then(|mut list| {
                        list.iter()
                            .position(|m| m.is_primary)
                            .map(|i| list.remove(i))
                            .or_else(|| list.into_iter().next())
                    });
                    let hk = if img_hotkey.trim().is_empty() {
                        "Alt+I"
                    } else {
                        img_hotkey.trim()
                    };
                    show_top_toast(
                        &warm_handle,
                        mon.as_ref(),
                        "success",
                        format!("OnlyTrans 已就绪 · 按 {hk} 截图原图翻译"),
                        None,
                        None,
                    );
                }

                // Silent background update check 4.5s after launch
                tokio::time::sleep(std::time::Duration::from_millis(4500)).await;
                if let Ok(res) = updater::check_latest_release().await {
                    if res.has_update {
                        let mon = list_monitors().ok().and_then(|mut list| {
                            list.iter()
                                .position(|m| m.is_primary)
                                .map(|i| list.remove(i))
                                .or_else(|| list.into_iter().next())
                        });
                        show_top_toast(
                            &warm_handle,
                            mon.as_ref(),
                            "info",
                            format!("发现新版本 v{}，支持一键更新", res.latest_version),
                            Some("去更新"),
                            Some("updates"),
                        );
                    }
                }
            });
            eprintln!("[onlytrans] initialized (tray + hotkeys ready)");
            Ok(())
        })
        .on_window_event(|window, event| {
            // Keep app resident in tray/menu bar when closing main window.
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            } else if window.label() == "tray-menu" {
                if let WindowEvent::Focused(false) = event {
                    let _ = window.hide();
                }
            }
        })
        .register_uri_scheme_protocol("capture", move |_ctx, req| {
            let path = req.uri().path();
            let frame_id = path.trim_start_matches("/frame/").trim_matches('/');
            let entry = protocol_state
                .frames
                .lock()
                .ok()
                .and_then(|m| m.get(frame_id).map(|c| (c.bytes.clone(), c.mime)));

            match entry {
                Some((bytes, mime)) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", mime)
                    .header("Cache-Control", "no-store")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(bytes)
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
            get_capture_session,
            selection_read,
            translate_text,
            ai_chat,
            get_settings,
            save_settings,
            pause_hotkeys,
            resume_hotkeys,
            set_api_key,
            has_api_key,
            copy_png_base64,
            pin_png_base64,
            save_png_base64,
            save_png_with_dialog,
            scroll_capture_start,
            scroll_capture_set_direction,
            scroll_capture_toggle_auto,
            scroll_capture_finish,
            scroll_capture_cancel,
            ocr_cached_image,
            ocr_frame_rect,
            open_selection_with_text,
            test_translation_connection,
            get_translated_result,
            complete_onboarding,
            open_main_view,
            trigger_selection_translate_cmd,
            quit_app,
            get_app_version,
            check_for_updates,
            download_and_install_update,
            open_external_url,
            copy_cached_image,
            save_cached_image,
        ])
        .run(tauri::generate_context!())
        .expect("error while running OnlyTrans");
}
