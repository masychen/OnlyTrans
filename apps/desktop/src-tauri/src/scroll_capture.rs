use crate::{
    disable_dwm_transitions, hide_all_overlays, save_png_bytes_with_dialog, show_top_toast,
    AppState, CachedImage,
};
use image::RgbaImage;
use image_ops::{
    crop_rgba, encode_bmp, encode_png, stitch_horizontal_tail, stitch_vertical_tail, Rect,
    StitchOutcome,
};
use platform_capture::{capture_monitor_region, inject_scroll, MonitorInfo};
use platform_selection::write_clipboard_rgba;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

const MAX_STITCH_FRAMES: u32 = 40;
const MAX_LONG_SIDE: u32 = 20_000;
static NEXT_PREVIEW_REV: AtomicU32 = AtomicU32::new(1);

fn next_preview_rev() -> u32 {
    NEXT_PREVIEW_REV.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrollDirection {
    Vertical,
    Horizontal,
}

impl ScrollDirection {
    pub fn from_str(s: &str) -> Self {
        if s.eq_ignore_ascii_case("horizontal") {
            Self::Horizontal
        } else {
            Self::Vertical
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Vertical => "vertical",
            Self::Horizontal => "horizontal",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ScrollStatusPayload {
    pub frames_count: u32,
    pub width: u32,
    pub height: u32,
    pub direction: String,
    pub auto_scrolling: bool,
    pub status: String,
    pub preview_rev: u32,
}

fn update_scroll_preview(state: &Arc<AppState>, stitched: &RgbaImage, direction: ScrollDirection) {
    let (tw, th) = match direction {
        ScrollDirection::Vertical => {
            let max_w = 240u32;
            if stitched.width() <= max_w {
                (stitched.width(), stitched.height().min(1600))
            } else {
                let scale = max_w as f32 / stitched.width() as f32;
                (max_w, ((stitched.height() as f32) * scale).round().clamp(24.0, 1600.0) as u32)
            }
        }
        ScrollDirection::Horizontal => {
            let max_h = 110u32;
            if stitched.height() <= max_h {
                (stitched.width().min(1600), stitched.height())
            } else {
                let scale = max_h as f32 / stitched.height() as f32;
                (((stitched.width() as f32) * scale).round().clamp(24.0, 1600.0) as u32, max_h)
            }
        }
    };
    let thumb = image::imageops::resize(stitched, tw.max(1), th.max(1), image::imageops::FilterType::Triangle);
    if let Ok(bmp) = encode_bmp(&thumb) {
        if let Ok(mut map) = state.frames.lock() {
            map.insert(
                "scroll-preview".to_string(),
                CachedImage {
                    rgba: thumb,
                    bytes: bmp,
                    mime: "image/bmp",
                    monitor: None,
                },
            );
        }
    }
}

pub struct ScrollSession {
    pub monitor: MonitorInfo,
    pub rect: Rect,
    pub direction: ScrollDirection,
    pub auto_scrolling: bool,
    pub stitched: RgbaImage,
    pub tail_frame: RgbaImage,
    pub frames_count: u32,
    pub stop_flag: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScrollPreviewPayload {
    pub frames_count: u32,
    pub width: u32,
    pub height: u32,
    pub direction: String,
    pub preview_rev: u32,
}

fn hide_scroll_windows(app: &AppHandle) {
    for label in ["scroll-frame", "scroll-bar", "scroll-preview"] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.hide();
        }
    }
}

fn position_scroll_preview(
    app: &AppHandle,
    monitor: &MonitorInfo,
    rect: Rect,
    direction: ScrollDirection,
) {
    let Some(win) = app.get_webview_window("scroll-preview") else {
        return;
    };
    disable_dwm_transitions(&win);

    let scale = if monitor.scale_factor > 0.0 {
        monitor.scale_factor as f64
    } else {
        1.0
    };

    #[cfg(target_os = "windows")]
    {
        let gap = (10.0 * scale).round() as i32;
        let edge = (8.0 * scale).round() as i32;
        let taskbar = (48.0 * scale).round() as i32;
        let rx = monitor.x.saturating_add(rect.x as i32);
        let ry = monitor.y.saturating_add(rect.y as i32);
        let rw = rect.width as i32;
        let rh = rect.height as i32;
        let mon_right = monitor.x + monitor.width as i32;
        let mon_bottom = monitor.y + monitor.height as i32 - taskbar;

        let (px, py, pw, ph) = match direction {
            ScrollDirection::Vertical => {
                // Place to the RIGHT of the selection if space permits, otherwise LEFT
                let desired_w = (200.0 * scale).round() as i32;
                let right_space = mon_right - (rx + rw + gap) - edge;
                let left_space = (rx - gap) - (monitor.x + edge);
                let use_right = right_space >= desired_w || right_space >= left_space;
                let avail_w = if use_right { right_space } else { left_space };
                let final_w = desired_w.min(avail_w.max((130.0 * scale).round() as i32));
                let final_h = rh.clamp(
                    (220.0 * scale).round() as i32,
                    (mon_bottom - monitor.y - edge * 2).max((220.0 * scale).round() as i32),
                );
                let final_x = if use_right {
                    (rx + rw + gap).min(mon_right - final_w - edge)
                } else {
                    (rx - gap - final_w).max(monitor.x + edge)
                };
                let final_y = ry.clamp(monitor.y + edge, (mon_bottom - final_h - edge).max(monitor.y + edge));
                (final_x, final_y, final_w, final_h)
            }
            ScrollDirection::Horizontal => {
                // Place ABOVE or BELOW the selection depending on remaining vertical space
                let desired_h = (156.0 * scale).round() as i32;
                let bar_reserve = (76.0 * scale).round() as i32;
                let below_space = mon_bottom - (ry + rh + bar_reserve + gap) - edge;
                let above_space = (ry - gap) - (monitor.y + edge);
                let use_below = below_space >= desired_h || below_space >= above_space;
                let avail_h = if use_below { below_space } else { above_space };
                let final_h = desired_h.min(avail_h.max((110.0 * scale).round() as i32));
                let final_w = rw.clamp(
                    (260.0 * scale).round() as i32,
                    (monitor.width as i32 - edge * 2).max((260.0 * scale).round() as i32),
                );
                let final_x = rx.clamp(monitor.x + edge, (mon_right - final_w - edge).max(monitor.x + edge));
                let final_y = if use_below {
                    (ry + rh + bar_reserve + gap).min(mon_bottom - final_h - edge)
                } else {
                    (ry - gap - final_h).max(monitor.y + edge)
                };
                (final_x, final_y, final_w, final_h)
            }
        };

        let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
        let _ = win.set_size(tauri::PhysicalSize::new(pw.max(100) as u32, ph.max(90) as u32));
        let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
    }

    #[cfg(not(target_os = "windows"))]
    {
        let rx = (monitor.x as f64) + (rect.x as f64 / scale);
        let ry = (monitor.y as f64) + (rect.y as f64 / scale);
        let rw = rect.width as f64 / scale;
        let rh = rect.height as f64 / scale;
        let mon_w = monitor.width as f64 / scale;
        let mon_h = monitor.height as f64 / scale;

        let (px, py, pw, ph) = match direction {
            ScrollDirection::Vertical => {
                let pw = 200.0;
                let ph = rh.clamp(220.0, (mon_h - 80.0).max(220.0));
                let right_space = (monitor.x as f64 + mon_w) - (rx + rw + 10.0);
                let px = if right_space >= pw {
                    rx + rw + 10.0
                } else {
                    (rx - pw - 10.0).max(monitor.x as f64 + 8.0)
                };
                (px, ry.max(monitor.y as f64 + 8.0), pw, ph)
            }
            ScrollDirection::Horizontal => {
                let pw = rw.clamp(260.0, (mon_w - 32.0).max(260.0));
                let ph = 156.0;
                let below_space = (monitor.y as f64 + mon_h) - (ry + rh + 86.0);
                let py = if below_space >= ph {
                    ry + rh + 86.0
                } else {
                    (ry - ph - 10.0).max(monitor.y as f64 + 8.0)
                };
                (rx.max(monitor.x as f64 + 8.0), py, pw, ph)
            }
        };
        let _ = win.set_position(tauri::LogicalPosition::new(px, py));
        let _ = win.set_size(tauri::LogicalSize::new(pw, ph));
    }

    let _ = win.show();
}

fn emit_status(
    app: &AppHandle,
    frames_count: u32,
    width: u32,
    height: u32,
    direction: ScrollDirection,
    auto_scrolling: bool,
    status: impl Into<String>,
    preview_rev: u32,
) {
    let dir_str = direction.as_str().to_string();
    let _ = app.emit_to(
        "scroll-bar",
        "scroll://update",
        ScrollStatusPayload {
            frames_count,
            width,
            height,
            direction: dir_str.clone(),
            auto_scrolling,
            status: status.into(),
            preview_rev,
        },
    );
    let _ = app.emit_to(
        "scroll-preview",
        "scroll://preview",
        ScrollPreviewPayload {
            frames_count,
            width,
            height,
            direction: dir_str,
            preview_rev,
        },
    );
}

pub fn start_scroll_capture(
    app: &AppHandle,
    state: &Arc<AppState>,
    frame_id: String,
    rect: Rect,
    direction_str: String,
) -> Result<(), String> {
    // Cancel any existing scroll session cleanly
    cancel_scroll_capture(app, state);

    let (initial_crop, monitor) = {
        let map = state.frames.lock().map_err(|e| e.to_string())?;
        let entry = map
            .get(&frame_id)
            .ok_or_else(|| "截屏帧已过期，请重新框选".to_string())?;
        let mon = entry
            .monitor
            .clone()
            .ok_or_else(|| "缺少显示器信息".to_string())?;
        let cropped = crop_rgba(&entry.rgba, rect).map_err(|e| e.to_string())?;
        (cropped, mon)
    };

    hide_all_overlays(app, true);

    let direction = ScrollDirection::from_str(&direction_str);
    let init_w = initial_crop.width();
    let init_h = initial_crop.height();
    let stop_flag = Arc::new(AtomicBool::new(false));

    // Position click-through frame right around the selected scroll region (2px outward so border isn't captured!)
    if let Some(frame_win) = app.get_webview_window("scroll-frame") {
        disable_dwm_transitions(&frame_win);
        let _ = frame_win.set_ignore_cursor_events(true);
        let pad = 3i32;
        #[cfg(target_os = "windows")]
        {
            let fx = monitor.x.saturating_add(rect.x as i32) - pad;
            let fy = monitor.y.saturating_add(rect.y as i32) - pad;
            let fw = rect.width.saturating_add((pad * 2) as u32);
            let fh = rect.height.saturating_add((pad * 2) as u32);
            let _ = frame_win.set_position(tauri::PhysicalPosition::new(fx, fy));
            let _ = frame_win.set_size(tauri::PhysicalSize::new(fw, fh));
            let _ = frame_win.set_position(tauri::PhysicalPosition::new(fx, fy));
        }
        #[cfg(not(target_os = "windows"))]
        {
            let scale = if monitor.scale_factor > 0.0 {
                monitor.scale_factor as f64
            } else {
                1.0
            };
            let fx = (monitor.x as f64) + (rect.x as f64 / scale) - 3.0;
            let fy = (monitor.y as f64) + (rect.y as f64 / scale) - 3.0;
            let fw = (rect.width as f64 / scale) + 6.0;
            let fh = (rect.height as f64 / scale) + 6.0;
            let _ = frame_win.set_position(tauri::LogicalPosition::new(fx, fy));
            let _ = frame_win.set_size(tauri::LogicalSize::new(fw, fh));
        }
        let _ = frame_win.show();
    }

    // Position floating control bar just below (or above) the selected scroll region
    if let Some(bar_win) = app.get_webview_window("scroll-bar") {
        disable_dwm_transitions(&bar_win);
        let scale = if monitor.scale_factor > 0.0 {
            monitor.scale_factor as f64
        } else {
            1.0
        };
        let bar_w_log = 560.0;
        let bar_h_log = 68.0;
        #[cfg(target_os = "windows")]
        {
            let bw = (bar_w_log * scale).round() as i32;
            let bh = (bar_h_log * scale).round() as i32;
            let rx = monitor.x.saturating_add(rect.x as i32);
            let ry = monitor.y.saturating_add(rect.y as i32);
            let desired_x = rx + (rect.width as i32 - bw) / 2;
            let min_x = monitor.x + 8;
            let max_x = (monitor.x + monitor.width as i32 - bw - 8).max(min_x);
            let final_x = desired_x.clamp(min_x, max_x);

            let below_y = ry + rect.height as i32 + (8.0 * scale).round() as i32;
            let max_y = monitor.y + monitor.height as i32 - bh - (48.0 * scale).round() as i32;
            let final_y = if below_y <= max_y {
                below_y
            } else {
                (ry - bh - (8.0 * scale).round() as i32).max(monitor.y + 8)
            };
            let _ = bar_win.set_position(tauri::PhysicalPosition::new(final_x, final_y));
            let _ = bar_win.set_size(tauri::PhysicalSize::new(bw as u32, bh as u32));
            let _ = bar_win.set_position(tauri::PhysicalPosition::new(final_x, final_y));
        }
        #[cfg(not(target_os = "windows"))]
        {
            let rx = (monitor.x as f64) + (rect.x as f64 / scale);
            let ry = (monitor.y as f64) + (rect.y as f64 / scale);
            let rw = rect.width as f64 / scale;
            let rh = rect.height as f64 / scale;
            let fx = (rx + (rw - bar_w_log) / 2.0).max(8.0);
            let fy = (ry + rh + 8.0).max(8.0);
            let _ = bar_win.set_position(tauri::LogicalPosition::new(fx, fy));
        }
        let _ = bar_win.show();
    }

    update_scroll_preview(state, &initial_crop, direction);
    position_scroll_preview(app, &monitor, rect, direction);
    let init_rev = next_preview_rev();

    {
        let mut guard = state.scroll_session.lock().map_err(|e| e.to_string())?;
        *guard = Some(ScrollSession {
            monitor: monitor.clone(),
            rect,
            direction,
            auto_scrolling: false,
            tail_frame: initial_crop.clone(),
            stitched: initial_crop,
            frames_count: 1,
            stop_flag: stop_flag.clone(),
        });
    }

    emit_status(
        app,
        1,
        init_w,
        init_h,
        direction,
        false,
        "请滚动滚轮或点「自动滚动」",
        init_rev,
    );

    // Spawn background capture + stitch loop
    let app_bg = app.clone();
    let state_bg = state.clone();
    std::thread::spawn(move || {
        // Let overlay finish hiding cleanly
        std::thread::sleep(Duration::from_millis(180));
        let mut consecutive_dups: u32 = 0;

        while !stop_flag.load(Ordering::Relaxed) {
            let snapshot = {
                let Ok(guard) = state_bg.scroll_session.lock() else {
                    break;
                };
                let Some(sess) = guard.as_ref() else {
                    break;
                };
                (
                    sess.monitor.clone(),
                    sess.rect,
                    sess.direction,
                    sess.auto_scrolling,
                    sess.frames_count,
                )
            };
            let (mon, cap_rect, dir, is_auto, frames_so_far) = snapshot;

            if frames_so_far >= MAX_STITCH_FRAMES {
                if let Ok(mut guard) = state_bg.scroll_session.lock() {
                    if let Some(sess) = guard.as_mut() {
                        sess.auto_scrolling = false;
                        emit_status(
                            &app_bg,
                            sess.frames_count,
                            sess.stitched.width(),
                            sess.stitched.height(),
                            sess.direction,
                            false,
                            "已达最大屏数上限，请点击完成",
                            sess.frames_count,
                        );
                    }
                }
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }

            if is_auto {
                let cx = mon.x.saturating_add((cap_rect.x + cap_rect.width / 2) as i32);
                let cy = mon.y.saturating_add((cap_rect.y + cap_rect.height / 2) as i32);
                let _ = inject_scroll(cx, cy, dir == ScrollDirection::Horizontal, 4);
                std::thread::sleep(Duration::from_millis(210));
            } else {
                std::thread::sleep(Duration::from_millis(220));
            }

            if stop_flag.load(Ordering::Relaxed) {
                break;
            }

            let Ok(next_img) = capture_monitor_region(
                mon.id,
                cap_rect.x,
                cap_rect.y,
                cap_rect.width,
                cap_rect.height,
            ) else {
                continue;
            };

            let Ok(mut guard) = state_bg.scroll_session.lock() else {
                break;
            };
            let Some(sess) = guard.as_mut() else {
                break;
            };

            // WeChat-style tail-anchored matching: ONLY compare `next_img` directly against `tail_frame`
            // (the exact last stitched viewport) using Gradient-NCC + Foreground-MAD + blank-line seam!
            let outcome = match sess.direction {
                ScrollDirection::Vertical => {
                    stitch_vertical_tail(&sess.stitched, &sess.tail_frame, &next_img)
                }
                ScrollDirection::Horizontal => {
                    stitch_horizontal_tail(&sess.stitched, &sess.tail_frame, &next_img)
                }
            };

            match outcome {
                StitchOutcome::Appended { image, delta_px: _ } => {
                    consecutive_dups = 0;
                    if image.width() <= MAX_LONG_SIDE && image.height() <= MAX_LONG_SIDE {
                        sess.stitched = image;
                        sess.tail_frame = next_img;
                        sess.frames_count += 1;
                        let frames_now = sess.frames_count;
                        let rev = next_preview_rev();
                        let dir_now = sess.direction;
                        let stitched_ref = sess.stitched.clone();
                        let w_now = sess.stitched.width();
                        let h_now = sess.stitched.height();
                        let auto_now = sess.auto_scrolling;
                        drop(guard);
                        update_scroll_preview(&state_bg, &stitched_ref, dir_now);
                        emit_status(
                            &app_bg,
                            frames_now,
                            w_now,
                            h_now,
                            dir_now,
                            auto_now,
                            "正在实时拼接...",
                            rev,
                        );
                    } else {
                        sess.auto_scrolling = false;
                        emit_status(
                            &app_bg,
                            sess.frames_count,
                            sess.stitched.width(),
                            sess.stitched.height(),
                            sess.direction,
                            false,
                            "已达最大尺寸上限",
                            next_preview_rev(),
                        );
                    }
                }
                StitchOutcome::Reversed => {
                    // User scrolled backwards; do NOT modify tail_frame or stitched!
                    emit_status(
                        &app_bg,
                        sess.frames_count,
                        sess.stitched.width(),
                        sess.stitched.height(),
                        sess.direction,
                        sess.auto_scrolling,
                        "请向正方向继续滚动",
                        sess.frames_count,
                    );
                }
                StitchOutcome::Duplicate => {
                    if sess.auto_scrolling {
                        consecutive_dups += 1;
                        if consecutive_dups >= 2 {
                            sess.auto_scrolling = false;
                            let end_msg = match sess.direction {
                                ScrollDirection::Vertical => "已滚动到底部",
                                ScrollDirection::Horizontal => "已滚动到最右侧",
                            };
                            emit_status(
                                &app_bg,
                                sess.frames_count,
                                sess.stitched.width(),
                                sess.stitched.height(),
                                sess.direction,
                                false,
                                end_msg,
                                sess.frames_count,
                            );
                        }
                    }
                }
                StitchOutcome::NoMatch => {
                    // Scrolled too fast or jumped away from tail; never stitch garbage!
                    emit_status(
                        &app_bg,
                        sess.frames_count,
                        sess.stitched.width(),
                        sess.stitched.height(),
                        sess.direction,
                        sess.auto_scrolling,
                        "滚动稍快，可稍微回滚衔接",
                        sess.frames_count,
                    );
                }
            }
        }
    });

    Ok(())
}

pub fn set_scroll_direction(
    app: &AppHandle,
    state: &Arc<AppState>,
    direction_str: String,
) -> Result<(), String> {
    let dir = ScrollDirection::from_str(&direction_str);
    let reposition = {
        let mut guard = state.scroll_session.lock().map_err(|e| e.to_string())?;
        if let Some(sess) = guard.as_mut() {
            if sess.direction != dir {
                sess.direction = dir;
                sess.auto_scrolling = false;
                let info = (
                    sess.monitor.clone(),
                    sess.rect,
                    sess.frames_count,
                    sess.stitched.width(),
                    sess.stitched.height(),
                );
                Some(info)
            } else {
                None
            }
        } else {
            None
        }
    };
    if let Some((mon, rect, frames_count, w, h)) = reposition {
        position_scroll_preview(app, &mon, rect, dir);
        emit_status(
            app,
            frames_count,
            w,
            h,
            dir,
            false,
            match dir {
                ScrollDirection::Vertical => "已切换为上下纵向长截图",
                ScrollDirection::Horizontal => "已切换为左右横向长截图",
            },
            next_preview_rev(),
        );
    }
    Ok(())
}

pub fn toggle_scroll_auto(
    app: &AppHandle,
    state: &Arc<AppState>,
    enabled: bool,
) -> Result<(), String> {
    let mut guard = state.scroll_session.lock().map_err(|e| e.to_string())?;
    if let Some(sess) = guard.as_mut() {
        sess.auto_scrolling = enabled;
        emit_status(
            app,
            sess.frames_count,
            sess.stitched.width(),
            sess.stitched.height(),
            sess.direction,
            enabled,
            if enabled {
                "自动滚动拼接中..."
            } else {
                "已暂停自动滚动（可手动滚轮继续）"
            },
            sess.frames_count,
        );
    }
    Ok(())
}

pub fn cancel_scroll_capture(app: &AppHandle, state: &Arc<AppState>) {
    if let Ok(mut guard) = state.scroll_session.lock() {
        if let Some(sess) = guard.take() {
            sess.stop_flag.store(true, Ordering::Relaxed);
        }
    }
    hide_scroll_windows(app);
}

pub async fn finish_scroll_capture(
    app: AppHandle,
    state: Arc<AppState>,
    action: String,
) -> Result<(), String> {
    let session = {
        let mut guard = state.scroll_session.lock().map_err(|e| e.to_string())?;
        guard.take()
    };
    hide_scroll_windows(&app);

    let Some(sess) = session else {
        return Ok(());
    };
    sess.stop_flag.store(true, Ordering::Relaxed);
    let final_img = sess.stitched;
    let mon = sess.monitor;

    match action.as_str() {
        "copy" => {
            write_clipboard_rgba(
                final_img.width() as usize,
                final_img.height() as usize,
                final_img.as_raw(),
            )
            .map_err(|e| e.to_string())?;
            show_top_toast(
                &app,
                Some(&mon),
                "success",
                format!(
                    "长截图已复制（{}×{}，共 {} 屏）",
                    final_img.width(),
                    final_img.height(),
                    sess.frames_count
                ),
                None,
                None,
            );
            Ok(())
        }
        "save" => {
            let png = encode_png(&final_img).map_err(|e| e.to_string())?;
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let filename = format!("onlytrans-long-{ts}.png");
            let _ = save_png_bytes_with_dialog(&app, &state, png, filename, Some(mon), false).await?;
            Ok(())
        }
        "pin" => {
            let bmp = encode_bmp(&final_img).map_err(|e| e.to_string())?;
            let image_id = Uuid::new_v4().to_string();
            let scale = if mon.scale_factor > 0.0 {
                mon.scale_factor as f64
            } else {
                1.0
            };
            // Strict proportional scaling (NEVER independently clamp width/height so wide horizontal
            // or tall vertical long screenshots NEVER stretch or distort!)
            let max_w = (mon.width as f64 / scale) * 0.80;
            let max_h = (mon.height as f64 / scale) * 0.80;
            let raw_w = (final_img.width() as f64 / scale).max(24.0);
            let raw_h = (final_img.height() as f64 / scale).max(24.0);
            let fit = (max_w / raw_w).min(max_h / raw_h).min(1.0);
            let win_w = (raw_w * fit).max(24.0);
            let win_h = (raw_h * fit).max(24.0);

            let mon_for_pos = mon.clone();
            {
                let mut map = state.frames.lock().map_err(|e| e.to_string())?;
                if map.len() > 16 {
                    map.clear();
                }
                map.insert(
                    image_id.clone(),
                    CachedImage {
                        rgba: final_img,
                        bytes: bmp,
                        mime: "image/bmp",
                        monitor: Some(mon),
                    },
                );
            }

            let label = format!("pin-{}", &image_id[..8]);
            let url = format!("index.html?window=pin&imageId={image_id}");
            let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
                .title("OnlyTrans Pin")
                .inner_size(win_w, win_h)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .visible(false)
                .build()
                .map_err(|e| e.to_string())?;
            disable_dwm_transitions(&win);

            #[cfg(target_os = "windows")]
            {
                let phys_w = (win_w * scale).round() as i32;
                let phys_h = (win_h * scale).round() as i32;
                let min_x = mon_for_pos.x + 8;
                let max_x = (mon_for_pos.x + mon_for_pos.width as i32 - phys_w - 8).max(min_x);
                let min_y = mon_for_pos.y + 8;
                let max_y = (mon_for_pos.y + mon_for_pos.height as i32 - phys_h - 48).max(min_y);
                let px = mon_for_pos
                    .x
                    .saturating_add(sess.rect.x as i32)
                    .clamp(min_x, max_x);
                let py = mon_for_pos
                    .y
                    .saturating_add(sess.rect.y as i32)
                    .clamp(min_y, max_y);
                let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
                let _ = win.set_size(tauri::PhysicalSize::new(phys_w.max(24) as u32, phys_h.max(24) as u32));
                let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
            }
            #[cfg(not(target_os = "windows"))]
            {
                let px = (mon_for_pos.x as f64) + (sess.rect.x as f64 / scale);
                let py = (mon_for_pos.y as f64) + (sess.rect.y as f64 / scale);
                let _ = win.set_position(tauri::LogicalPosition::new(px, py));
                let _ = win.set_size(tauri::LogicalSize::new(win_w, win_h));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}
