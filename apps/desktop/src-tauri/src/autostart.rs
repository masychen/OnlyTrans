/// Cross-platform user-level auto-start on boot (Windows HKCU Run + macOS LaunchAgent).
/// Launches silently with `--autostart` so boot never flashes a splash window.

pub fn is_autostart_launch() -> bool {
    std::env::args().any(|a| a == "--autostart")
}

#[cfg(target_os = "windows")]
pub fn sync_autostart(enabled: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    const VALUE_NAME: &str = "OnlyTrans";

    if enabled {
        let exe = std::env::current_exe()
            .map_err(|e| format!("无法获取程序路径: {e}"))?
            .to_string_lossy()
            .to_string();
        let cmd_val = format!("\"{exe}\" --autostart");
        let status = std::process::Command::new("reg.exe")
            .args(["ADD", RUN_KEY, "/v", VALUE_NAME, "/t", "REG_SZ", "/d", &cmd_val, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("写入开机自启失败: {e}"))?;
        if !status.success() {
            return Err("写入开机自启注册表项失败".into());
        }
    } else {
        let _ = std::process::Command::new("reg.exe")
            .args(["DELETE", RUN_KEY, "/v", VALUE_NAME, "/f"])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn sync_autostart(enabled: bool) -> Result<(), String> {
    let home = dirs::home_dir().ok_or_else(|| "无法获取用户主目录".to_string())?;
    let agents_dir = home.join("Library").join("LaunchAgents");
    let plist_path = agents_dir.join("com.onlytrans.desktop.plist");

    if enabled {
        std::fs::create_dir_all(&agents_dir)
            .map_err(|e| format!("创建 LaunchAgents 目录失败: {e}"))?;
        let exe = std::env::current_exe()
            .map_err(|e| format!("无法获取程序路径: {e}"))?
            .to_string_lossy()
            .to_string();
        let esc = |s: &str| {
            s.replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        };
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.onlytrans.desktop</string>
  <key>ProgramArguments</key>
  <array>
    <string>{}</string>
    <string>--autostart</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
"#,
            esc(&exe)
        );
        std::fs::write(&plist_path, plist)
            .map_err(|e| format!("写入 macOS 开机自启配置失败: {e}"))?;
    } else if plist_path.exists() {
        let _ = std::fs::remove_file(&plist_path);
    }
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub fn sync_autostart(_enabled: bool) -> Result<(), String> {
    Ok(())
}
