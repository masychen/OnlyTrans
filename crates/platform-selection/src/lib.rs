use anyhow::{Context, Result};
use arboard::Clipboard;
use serde::{Deserialize, Serialize};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelectionResult {
    pub text: String,
    pub source: SelectionSource,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SelectionSource {
    Accessibility,
    ClipboardFallback,
}

/// Read currently selected text from the frontmost application.
/// Tier 1: Windows UI Automation (TextPattern.GetSelection) — zero keystrokes, zero clipboard touch.
/// Tier 2: Hardened clipboard snapshot -> modifier-safe staged Ctrl+C -> read -> restore.
pub fn get_selected_text() -> Result<SelectionResult> {
    if let Ok(Some(text)) = try_read_accessibility_selection() {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Ok(SelectionResult {
                text: trimmed.to_string(),
                source: SelectionSource::Accessibility,
            });
        }
    }

    let text = read_via_clipboard_fallback()?;
    Ok(SelectionResult {
        text,
        source: SelectionSource::ClipboardFallback,
    })
}

#[cfg(target_os = "windows")]
fn try_read_accessibility_selection() -> Result<Option<String>> {
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationTextPattern, UIA_TextPattern2Id,
        UIA_TextPatternId,
    };

    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let should_uninit = hr.is_ok();

        let result = (|| -> Option<String> {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let focused = automation.GetFocusedElement().ok()?;

            let text_pattern: IUIAutomationTextPattern = focused
                .GetCurrentPatternAs(UIA_TextPatternId)
                .or_else(|_| focused.GetCurrentPatternAs(UIA_TextPattern2Id))
                .ok()?;

            let ranges = text_pattern.GetSelection().ok()?;
            let count = ranges.Length().ok()?;
            if count <= 0 {
                return None;
            }

            let mut parts = Vec::new();
            for i in 0..count {
                if let Ok(range) = ranges.GetElement(i) {
                    if let Ok(bstr) = range.GetText(-1) {
                        let s = bstr.to_string();
                        if !s.trim().is_empty() {
                            parts.push(s);
                        }
                    }
                }
            }

            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        })();

        if should_uninit {
            CoUninitialize();
        }
        Ok(result)
    }
}

#[cfg(target_os = "macos")]
fn try_read_accessibility_selection() -> Result<Option<String>> {
    use std::ffi::c_void;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_AX_ERROR_SUCCESS: i32 = 0;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementCreateSystemWide() -> *const c_void;
        fn AXUIElementCopyAttributeValue(
            element: *const c_void,
            attribute: *const c_void,
            value: *mut *const c_void,
        ) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external: u8,
        ) -> *const c_void;
        fn CFGetTypeID(cf: *const c_void) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFStringGetLength(s: *const c_void) -> isize;
        fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            s: *const c_void,
            buf: *mut u8,
            buf_size: isize,
            encoding: u32,
        ) -> u8;
        fn CFRelease(cf: *const c_void);
    }

    unsafe fn make_cf_string(s: &str) -> *const c_void {
        CFStringCreateWithBytes(
            std::ptr::null(),
            s.as_ptr(),
            s.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            0,
        )
    }

    unsafe fn cf_string_to_rust(cf_str: *const c_void) -> Option<String> {
        if cf_str.is_null() || CFGetTypeID(cf_str) != CFStringGetTypeID() {
            return None;
        }
        let len = CFStringGetLength(cf_str);
        if len <= 0 {
            return None;
        }
        let max_bytes = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
        if max_bytes <= 1 {
            return None;
        }
        let mut buf = vec![0u8; max_bytes as usize];
        let ok = CFStringGetCString(
            cf_str,
            buf.as_mut_ptr(),
            max_bytes,
            K_CF_STRING_ENCODING_UTF8,
        );
        if ok == 0 {
            return None;
        }
        let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8(buf[..nul].to_vec()).ok()
    }

    unsafe {
        let system_wide = AXUIElementCreateSystemWide();
        if system_wide.is_null() {
            return Ok(None);
        }

        let attr_focused = make_cf_string("AXFocusedUIElement");
        let mut focused: *const c_void = std::ptr::null();
        let err1 = AXUIElementCopyAttributeValue(system_wide, attr_focused, &mut focused);
        if !attr_focused.is_null() {
            CFRelease(attr_focused);
        }
        CFRelease(system_wide);

        if err1 != K_AX_ERROR_SUCCESS || focused.is_null() {
            return Ok(None);
        }

        let attr_selected = make_cf_string("AXSelectedText");
        let mut selected: *const c_void = std::ptr::null();
        let err2 = AXUIElementCopyAttributeValue(focused, attr_selected, &mut selected);
        if !attr_selected.is_null() {
            CFRelease(attr_selected);
        }
        CFRelease(focused);

        if err2 != K_AX_ERROR_SUCCESS || selected.is_null() {
            return Ok(None);
        }

        let text = cf_string_to_rust(selected);
        CFRelease(selected);
        Ok(text.filter(|s| !s.trim().is_empty()))
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn try_read_accessibility_selection() -> Result<Option<String>> {
    Ok(None)
}

fn read_via_clipboard_fallback() -> Result<String> {
    let mut clipboard = Clipboard::new().context("failed to access system clipboard")?;
    let prev_text = clipboard.get_text().ok();
    let sentinel = format!("__onlytrans_probe_{}__", std::process::id());
    let _ = clipboard.set_text(sentinel.clone());

    trigger_system_copy()?;

    let deadline = Instant::now() + Duration::from_millis(450);
    let mut captured = String::new();
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(15));
        if let Ok(current) = clipboard.get_text() {
            if current != sentinel && !current.trim().is_empty() {
                captured = current;
                break;
            }
        }
    }

    // Restore previous clipboard text so user's clipboard is not clobbered.
    if let Some(prev) = prev_text {
        thread::sleep(Duration::from_millis(30));
        let _ = clipboard.set_text(prev);
    }

    Ok(captured.trim().to_string())
}

#[cfg(target_os = "macos")]
fn trigger_system_copy() -> Result<()> {
    use std::process::Command;
    let status = Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to keystroke \"c\" using command down",
        ])
        .status()
        .context("failed to invoke osascript for Cmd+C")?;
    if !status.success() {
        anyhow::bail!("osascript Cmd+C failed (check Accessibility permission)");
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn trigger_system_copy() -> Result<()> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
        VK_CONTROL, VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RCONTROL, VK_RMENU,
        VK_RSHIFT, VK_RWIN, VK_SHIFT,
    };

    fn key_input(vk: u16, key_up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    fn send_keys(keys: &[INPUT]) -> Result<()> {
        let sent = unsafe {
            SendInput(
                keys.len() as u32,
                keys.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        if sent != keys.len() as u32 {
            anyhow::bail!("SendInput sent {sent}/{} events", keys.len());
        }
        Ok(())
    }

    fn is_key_down(vk: u16) -> bool {
        unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
    }

    // 1. Wait briefly for user to release Alt/Shift/Win from the triggering hotkey (e.g. Alt+S / Alt+D)
    //    so browsers (Chrome/Edge) don't misread Ctrl+C as Alt+Ctrl+C or focus the menu bar.
    let wait_until = Instant::now() + Duration::from_millis(240);
    while Instant::now() < wait_until {
        let any_mod = is_key_down(VK_LMENU)
            || is_key_down(VK_RMENU)
            || is_key_down(VK_LSHIFT)
            || is_key_down(VK_RSHIFT)
            || is_key_down(VK_LWIN)
            || is_key_down(VK_RWIN);
        if !any_mod {
            break;
        }
        thread::sleep(Duration::from_millis(12));
    }

    // 2. Press Ctrl down FIRST before releasing any still-held Alt/Shift so Chromium never activates
    //    the browser menu bar on Alt key-up.
    let prep = [
        key_input(VK_CONTROL, false),
        key_input(VK_LMENU, true),
        key_input(VK_RMENU, true),
        key_input(VK_MENU, true),
        key_input(VK_LSHIFT, true),
        key_input(VK_RSHIFT, true),
        key_input(VK_SHIFT, true),
    ];
    send_keys(&prep)?;
    thread::sleep(Duration::from_millis(18));

    // 3. Staged C down -> C up -> Ctrl up so Chromium renderer reliably processes standard Ctrl+C.
    send_keys(&[key_input(b'C' as u16, false)])?;
    thread::sleep(Duration::from_millis(15));
    send_keys(&[key_input(b'C' as u16, true)])?;
    thread::sleep(Duration::from_millis(15));
    send_keys(&[
        key_input(VK_CONTROL, true),
        key_input(VK_LCONTROL, true),
        key_input(VK_RCONTROL, true),
    ])?;

    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn trigger_system_copy() -> Result<()> {
    Ok(())
}

/// Write plain text to the system clipboard.
pub fn write_clipboard_text(text: &str) -> Result<()> {
    let mut clipboard = Clipboard::new().context("failed to open clipboard")?;
    clipboard
        .set_text(text.to_string())
        .context("failed to write text to clipboard")
}

/// Write RGBA image data to the system clipboard.
pub fn write_clipboard_rgba(width: usize, height: usize, bytes: &[u8]) -> Result<()> {
    let mut clipboard = Clipboard::new().context("failed to open clipboard")?;
    clipboard
        .set_image(arboard::ImageData {
            width,
            height,
            bytes: std::borrow::Cow::Borrowed(bytes),
        })
        .context("failed to write image to clipboard")
}
