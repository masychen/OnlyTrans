import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AppSettings, ipc, UpdateCheckResult } from "../lib/ipc";
import { speakText, stopSpeaking } from "../lib/tts";
import logoUrl from "../assets/logo.svg";

function codeToShortcutKey(code: string): string | null {
  if (!code) return null;
  // Ignore standalone modifier keys
  if (
    code === "ControlLeft" ||
    code === "ControlRight" ||
    code === "AltLeft" ||
    code === "AltRight" ||
    code === "ShiftLeft" ||
    code === "ShiftRight" ||
    code === "MetaLeft" ||
    code === "MetaRight"
  ) {
    return null;
  }
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (/^Numpad([0-9])$/.test(code)) return code;
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  const specialMap: Record<string, string> = {
    Space: "Space",
    Minus: "Minus",
    Equal: "Equal",
    BracketLeft: "BracketLeft",
    BracketRight: "BracketRight",
    Backslash: "Backslash",
    Semicolon: "Semicolon",
    Quote: "Quote",
    Comma: "Comma",
    Period: "Period",
    Slash: "Slash",
    Backquote: "Backquote",
    Tab: "Tab",
    ArrowUp: "ArrowUp",
    ArrowDown: "ArrowDown",
    ArrowLeft: "ArrowLeft",
    ArrowRight: "ArrowRight",
    Insert: "Insert",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
  };
  return specialMap[code] ?? null;
}

function formatHotkeyFromEvent(e: React.KeyboardEvent): string | null {
  const key = codeToShortcutKey(e.code);
  if (!key) return null;

  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Super");

  // Require at least one modifier unless it's a Function key (F1-F12)
  const isFKey = /^F([1-9]|1[0-2])$/.test(key);
  if (parts.length === 0 && !isFKey) return null;

  parts.push(key);
  return parts.join("+");
}

type ViewMode = "onboarding" | "text" | "settings";

interface TranslateChunkEvent {
  task_id: string;
  chunk: string;
  done: boolean;
  error: string | null;
}

interface SelectionEventPayload {
  text: string;
  auto_translate: boolean;
}

const TARGET_LANGS = [
  { code: "auto", label: "智能互译（中 ↔ 英）" },
  { code: "zh-CN", label: "简体中文" },
  { code: "en", label: "English" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "zh-TW", label: "繁體中文" },
  { code: "fr", label: "Français" },
  { code: "de", label: "Deutsch" },
];

const PROVIDER_PRESETS = [
  { name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-7B-Instruct" },
  { name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash" },
  { name: "本地 Ollama", baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" },
];

function isLocalEndpointUrl(url?: string): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return lower.includes("localhost") || lower.includes("127.0.0.1") || lower.includes("::1");
}

function IconClose() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function IconSparkle() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3z" />
    </svg>
  );
}

function IconSettings() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function IconSpeaker({ active }: { active?: boolean }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
      {active && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
    </svg>
  );
}

export function MainWindow() {
  const [view, setView] = useState<ViewMode>("onboarding");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [keyChecked, setKeyChecked] = useState(false);
  const [skipAiGuide, setSkipAiGuide] = useState(false);
  const [savingAi, setSavingAi] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState("0.1.0");
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [downloadPercent, setDownloadPercent] = useState(0);

  const [inputText, setInputText] = useState("");
  const [translatedText, setTranslatedText] = useState("");
  const [translating, setTranslating] = useState(false);
  const [speakingKey, setSpeakingKey] = useState<"src" | "dst" | null>(null);
  const [recordingField, setRecordingField] = useState<keyof AppSettings | null>(null);

  const toggleSpeak = (key: "src" | "dst", text: string) => {
    const clean = text.trim();
    if (!clean) return;
    if (speakingKey === key) {
      stopSpeaking();
      setSpeakingKey(null);
      return;
    }
    setSpeakingKey(key);
    speakText(clean, () => {
      setSpeakingKey((cur) => (cur === key ? null : cur));
    });
  };
  const recordingFieldRef = useRef<keyof AppSettings | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  const startRecordingHotkey = (field: keyof AppSettings) => {
    if (recordingFieldRef.current !== field) {
      recordingFieldRef.current = field;
      setRecordingField(field);
      void ipc.pauseHotkeys();
    }
  };

  const stopRecordingHotkey = (resume = true) => {
    if (recordingFieldRef.current !== null) {
      recordingFieldRef.current = null;
      setRecordingField(null);
      if (resume) {
        void ipc.resumeHotkeys();
      }
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      const res = await ipc.checkForUpdates();
      setUpdateInfo(res);
      if (!res.has_update) {
        setNotice(`当前已是最新版本 v${res.current_version}`);
      }
    } catch (e) {
      setUpdateError(String(e));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (!updateInfo) return;
    if (!updateInfo.download_url) {
      void ipc.openExternalUrl(updateInfo.release_url);
      return;
    }
    setDownloadingUpdate(true);
    setDownloadPercent(0);
    setUpdateError(null);
    try {
      await ipc.downloadAndInstallUpdate(
        updateInfo.download_url,
        updateInfo.asset_name ?? `OnlyTrans-${updateInfo.latest_version}-setup.exe`
      );
    } catch (e) {
      setDownloadingUpdate(false);
      setUpdateError(String(e));
    }
  };

  useEffect(() => {
    void ipc.getAppVersion().then(setAppVersion).catch(() => {});
    void Promise.all([ipc.getSettings(), ipc.hasApiKey("openai_compat")]).then(([cfg, savedKey]) => {
      setSettings(cfg);
      setHasKey(savedKey);
      setKeyChecked(true);
      const needsAi = !savedKey && !isLocalEndpointUrl(cfg.openai_base_url);
      setView(cfg.onboarding_done && !needsAi ? "text" : "onboarding");
    });

    const unlistenNav = listen<string>("main://navigate", (ev) => {
      if (ev.payload === "updates") {
        setView("settings");
        void handleCheckUpdates();
        return;
      }
      if (ev.payload === "onboarding" || ev.payload === "text" || ev.payload === "settings") {
        setView(ev.payload);
      }
    });

    const unlistenUpdateProg = listen<{ downloaded: number; total: number; percent: number }>(
      "update://progress",
      (ev) => {
        setDownloadPercent(ev.payload.percent);
      }
    );

    const unlistenChunk = listen<TranslateChunkEvent>("translate://chunk", (ev) => {
      if (!activeTaskIdRef.current || ev.payload.task_id !== activeTaskIdRef.current) {
        return;
      }
      if (ev.payload.error) {
        setNotice(`翻译失败：${ev.payload.error}`);
        setTranslating(false);
        return;
      }
      if (ev.payload.chunk) {
        setTranslatedText((prev) => prev + ev.payload.chunk);
      }
      if (ev.payload.done) {
        setTranslating(false);
      }
    });

    const unlistenSelection = listen<SelectionEventPayload>("selection://captured", (ev) => {
      setView("text");
      setInputText(ev.payload.text);
      if (ev.payload.auto_translate && ev.payload.text.trim()) {
        setTranslatedText("");
        setTranslating(true);
        void ipc
          .getSettings()
          .then((cfg) => ipc.translateText(ev.payload.text, "auto", cfg.target_lang))
          .catch((e) => {
            setTranslating(false);
            setNotice(String(e));
          });
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !recordingFieldRef.current) {
        stopSpeaking();
        setSpeakingKey(null);
        void getCurrentWindow().hide();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      stopSpeaking();
      window.removeEventListener("keydown", onKeyDown);
      if (recordingFieldRef.current !== null) {
        recordingFieldRef.current = null;
        void ipc.resumeHotkeys();
      }
      void unlistenNav.then((f) => f());
      void unlistenUpdateProg.then((f) => f());
      void unlistenChunk.then((f) => f());
      void unlistenSelection.then((f) => f());
    };
  }, []);

  const triggerCapture = async (mode: "area" | "pin" | "image_translate" | "ocr") => {
    try {
      await ipc.captureStart(mode);
    } catch (e) {
      setNotice(`截屏失败：${String(e)}`);
    }
  };

  const triggerTranslate = async () => {
    if (!inputText.trim() || !settings) return;
    setTranslatedText("");
    setTranslating(true);
    setNotice(null);
    try {
      const taskId = await ipc.translateText(inputText, "auto", settings.target_lang);
      activeTaskIdRef.current = taskId;
    } catch (e) {
      setTranslating(false);
      setNotice(String(e));
    }
  };

  const handleSaveSettings = async () => {
    if (!settings) return;
    try {
      const warnings = await ipc.saveSettings(settings);
      if (apiKeyInput.trim()) {
        await ipc.setApiKey("openai_compat", apiKeyInput.trim());
        setApiKeyInput("");
        setHasKey(true);
      }
      if (warnings.length > 0) {
        setNotice(`已保存，但快捷键有冲突：${warnings.join("；")}`);
      } else {
        setNotice("设置已保存并立即生效");
      }
    } catch (e) {
      setNotice(`保存失败：${String(e)}`);
    }
  };

  const handleTestConnection = async () => {
    if (!settings) return;
    setTestingConn(true);
    setNotice("正在测试连接...");
    try {
      const msg = await ipc.testTranslationConnection(
        settings.openai_base_url,
        settings.openai_model,
        settings.target_lang,
        apiKeyInput
      );
      setNotice(msg);
    } catch (e) {
      setNotice(`连接失败：${String(e)}`);
    } finally {
      setTestingConn(false);
    }
  };

  const handleFinishOnboarding = async () => {
    try {
      await ipc.completeOnboarding();
      setSettings((prev) => (prev ? { ...prev, onboarding_done: true } : prev));
    } catch (e) {
      setNotice(String(e));
    }
  };

  const handleQuickAiSave = async () => {
    if (!settings) return;
    const isLocal = isLocalEndpointUrl(settings.openai_base_url);
    if (!isLocal && !apiKeyInput.trim() && !hasKey) {
      setNotice("请先填入 API Key（本地 Ollama 无需填写）");
      return;
    }
    setSavingAi(true);
    setNotice(null);
    try {
      await ipc.saveSettings({ ...settings, engine_mode: "openai" });
      if (apiKeyInput.trim()) {
        await ipc.setApiKey("openai_compat", apiKeyInput.trim());
        setApiKeyInput("");
        setHasKey(true);
      }
      setSkipAiGuide(false);
      setNotice("AI 模型已配置完成，现在可以直接试用快捷键啦");
    } catch (e) {
      setNotice(`保存失败：${String(e)}`);
    } finally {
      setSavingAi(false);
    }
  };

  // ==================== Transparent Floating Desktop Widget (Onboarding) ====================
  if (view === "onboarding") {
    const needsAiSetup =
      keyChecked && !hasKey && !isLocalEndpointUrl(settings?.openai_base_url) && !skipAiGuide;

    if (needsAiSetup && settings) {
      return (
        <div className="widget-onboarding-shell">
          <div
            className="widget-onboarding"
            data-tauri-drag-region
            onMouseDown={(e) => {
              if (e.button !== 0 || (e.target as HTMLElement).closest("button, input")) return;
              void getCurrentWindow().startDragging();
            }}
          >
            <div className="widget-hero" data-tauri-drag-region>
              <span className="onboard-step-badge" data-tauri-drag-region>第 1 步 · 配置 AI 翻译引擎</span>
              <img src={logoUrl} alt="OnlyTrans" className="widget-logo" draggable={false} data-tauri-drag-region />
              <div className="widget-title widget-title-sm" data-tauri-drag-region>先连接你的 AI 模型</div>
              <div className="widget-subtitle" data-tauri-drag-region>
                选择服务商并填入 API Key，即可开始原图翻译与 AI 追问
              </div>
            </div>

            {notice && (
              <div className="notice-banner onboard-notice">
                <span>{notice}</span>
                <button className="notice-close" onClick={() => setNotice(null)}>
                  <IconClose />
                </button>
              </div>
            )}

            <div className="onboard-ai-form">
              <div className="preset-row onboard-presets">
                {PROVIDER_PRESETS.map((p) => (
                  <button
                    key={p.name}
                    type="button"
                    className={`chip-btn ${settings.openai_base_url === p.baseUrl ? "active" : ""}`}
                    onClick={() =>
                      setSettings({
                        ...settings,
                        engine_mode: "openai",
                        openai_base_url: p.baseUrl,
                        openai_model: p.model,
                      })
                    }
                  >
                    {p.name}
                  </button>
                ))}
              </div>

              <label className="field">
                <span>API Key（仅保存在本机凭据库 · 本地 Ollama 可留空）</span>
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="sk-..."
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleQuickAiSave();
                  }}
                />
              </label>

              <div className="onboard-model-meta">
                <span>模型：{settings.openai_model}</span>
                <button type="button" className="onboard-link-btn" onClick={() => setView("settings")}>
                  高级设置
                </button>
              </div>
            </div>

            <div className="widget-actions">
              <button
                className="float-btn primary"
                disabled={savingAi}
                onClick={() => void handleQuickAiSave()}
              >
                {savingAi ? "保存中..." : "保存并继续"}
              </button>
              <button
                className="float-btn"
                disabled={testingConn}
                onClick={() => void handleTestConnection()}
              >
                {testingConn ? "测试中..." : "测试连接"}
              </button>
              <button className="onboard-skip-btn" onClick={() => setSkipAiGuide(true)}>
                稍后再配
              </button>
            </div>

            <div className="widget-drag-hint" data-tauri-drag-region>
              按住空白处拖动 · 随时可右键托盘图标打开设置
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="widget-onboarding-shell">
        <div
          className="widget-onboarding"
          data-tauri-drag-region
          onMouseDown={(e) => {
            if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
            void getCurrentWindow().startDragging();
          }}
        >
          <div className="widget-hero" data-tauri-drag-region>
            <img src={logoUrl} alt="OnlyTrans" className="widget-logo" draggable={false} data-tauri-drag-region />
            <div className="widget-title" data-tauri-drag-region>OnlyTrans</div>
            <div className="widget-subtitle" data-tauri-drag-region>框一下，外文原地变中文</div>
            <div className="widget-status" data-tauri-drag-region>
              <i className={hasKey ? "dot-ready" : "dot-warn"} />
              <span>
                {hasKey
                  ? `AI 翻译已就绪 · ${settings?.openai_model ?? "OpenAI"}`
                  : "点下方「配置 AI」填入 Key 即可使用"}
              </span>
            </div>
          </div>

          <div className="widget-pills">
            <button
              className="widget-pill primary-pill"
              onClick={() => void triggerCapture("image_translate")}
            >
              <kbd>{settings?.hotkey_image_translate ?? "Alt+I"}</kbd>
              <span>截图原图翻译</span>
              <em>试一下</em>
            </button>

            <button
              className="widget-pill"
              onClick={() => setView("text")}
            >
              <kbd>{settings?.hotkey_selection_translate ?? "Alt+D"}</kbd>
              <span>划词悬浮翻译</span>
              <em>随选随译</em>
            </button>

            <button
              className="widget-pill"
              onClick={() => void triggerCapture("area")}
            >
              <kbd>{settings?.hotkey_capture ?? "Alt+1"}</kbd>
              <span>截图标注</span>
              <em>含标注/贴图</em>
            </button>

            <button
              className="widget-pill"
              onClick={() => void triggerCapture("pin")}
            >
              <kbd>{settings?.hotkey_pin ?? "Alt+2"}</kbd>
              <span>屏幕贴图</span>
              <em>松手即贴</em>
            </button>

            <button
              className="widget-pill"
              onClick={() => void triggerCapture("ocr")}
            >
              <kbd>{settings?.hotkey_silent_ocr ?? "Alt+C"}</kbd>
              <span>静默提取文字</span>
              <em>试一下</em>
            </button>
          </div>

          <div className="widget-actions">
            <button className="float-btn primary" onClick={() => void handleFinishOnboarding()}>
              知道了，藏到托盘
            </button>
            <button className="float-btn" onClick={() => setView("settings")}>
              <IconSettings />
              <span>配置 AI</span>
            </button>
            <button className="float-btn" onClick={() => setView("text")}>
              文字翻译
            </button>
          </div>

          <div className="widget-drag-hint" data-tauri-drag-region>
            按住空白处拖动 · 右键托盘图标随时打开设置 · Esc 隐藏
          </div>
        </div>
      </div>
    );
  }

  // ==================== Frameless Glass Window (Settings & Text Translator) ====================
  return (
    <div className="glass-window-shell">
      <div className="glass-window">
      <header
        className="glass-top"
        data-tauri-drag-region
        onMouseDown={(e) => {
          if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
          void getCurrentWindow().startDragging();
        }}
      >
        <div className="brand-lockup">
          <img src={logoUrl} alt="OnlyTrans" className="brand-logo-img" draggable={false} />
          <span className="brand-name">OnlyTrans</span>
        </div>

        <div className="header-right">
          <nav className="segmented-nav">
            <button
              className="seg-btn"
              onClick={() => setView("onboarding")}
            >
              悬浮引导
            </button>
            <button
              className={view === "text" ? "seg-btn active" : "seg-btn"}
              onClick={() => setView("text")}
            >
              文字翻译
            </button>
            <button
              className={view === "settings" ? "seg-btn active" : "seg-btn"}
              onClick={() => setView("settings")}
            >
              <IconSettings />
              <span>设置</span>
            </button>
          </nav>
          <button
            className="win-close-btn"
            onClick={() => void getCurrentWindow().hide()}
            title="隐藏到托盘 (Esc)"
          >
            <IconClose />
          </button>
        </div>
      </header>

      {notice && (
        <div className="notice-banner">
          <span>{notice}</span>
          <button className="notice-close" onClick={() => setNotice(null)}>
            <IconClose />
          </button>
        </div>
      )}

      {view === "text" && (
        <div className="text-workspace">
          <div className="workspace-bar">
            <div className="row">
              <button className="btn-primary btn-sm" onClick={() => void triggerCapture("image_translate")}>
                <IconSparkle />
                <span>截图原图翻译</span>
              </button>
              <button
                className="btn-ghost btn-sm"
                onClick={async () => {
                  try {
                    const txt = await ipc.selectionRead();
                    setInputText(txt);
                    if (!txt) setNotice("未检测到选中文本");
                  } catch (e) {
                    setNotice(String(e));
                  }
                }}
              >
                读取划词
              </button>
            </div>
            {settings && (
              <select
                className="select-pill"
                value={settings.target_lang}
                onChange={(e) => {
                  const next = { ...settings, target_lang: e.target.value };
                  setSettings(next);
                  void ipc.saveSettings(next);
                }}
              >
                {TARGET_LANGS.map((l) => (
                  <option key={l.code} value={l.code}>
                    目标：{l.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          <textarea
            className="text-input-area"
            rows={4}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            placeholder="粘贴或输入要翻译的内容..."
          />

          <div className="row">
            <button className="btn-primary" disabled={translating} onClick={() => void triggerTranslate()}>
              {translating ? "翻译中..." : "立即翻译"}
            </button>
            <button
              className="btn-ghost"
              disabled={!translatedText}
              onClick={() => {
                void navigator.clipboard?.writeText(translatedText);
                setNotice("已复制译文");
              }}
            >
              复制译文
            </button>
            <button
              className={`btn-ghost btn-tts ${speakingKey === "src" ? "speaking" : ""}`}
              disabled={!inputText.trim()}
              onClick={() => toggleSpeak("src", inputText)}
              title="朗读原文"
            >
              <IconSpeaker active={speakingKey === "src"} />
              <span>{speakingKey === "src" ? "停止" : "朗读原文"}</span>
            </button>
            <button
              className={`btn-ghost btn-tts ${speakingKey === "dst" ? "speaking" : ""}`}
              disabled={!translatedText.trim()}
              onClick={() => toggleSpeak("dst", translatedText)}
              title="朗读译文"
            >
              <IconSpeaker active={speakingKey === "dst"} />
              <span>{speakingKey === "dst" ? "停止" : "朗读译文"}</span>
            </button>
          </div>

          <div className="text-output-area">
            {translatedText || <span className="placeholder-text">译文将显示在这里...</span>}
          </div>
        </div>
      )}

      {view === "settings" && settings && (
        <div className="settings-stack">
          <section className="panel-card">
            <div className="panel-title">AI 翻译引擎（点击一键填充预设）</div>
            <div className="preset-row">
              {PROVIDER_PRESETS.map((p) => (
                <button
                  key={p.name}
                  type="button"
                  className={`chip-btn ${settings.openai_base_url === p.baseUrl ? "active" : ""}`}
                  onClick={() =>
                    setSettings({
                      ...settings,
                      engine_mode: "openai",
                      openai_base_url: p.baseUrl,
                      openai_model: p.model,
                    })
                  }
                >
                  {p.name}
                </button>
              ))}
            </div>
            <div className="hotkey-grid">
              <label className="field">
                <span>接口地址（Base URL）</span>
                <input
                  value={settings.openai_base_url}
                  onChange={(e) =>
                    setSettings({ ...settings, openai_base_url: e.target.value })
                  }
                />
              </label>
              <label className="field">
                <span>模型名称</span>
                <input
                  value={settings.openai_model}
                  onChange={(e) =>
                    setSettings({ ...settings, openai_model: e.target.value })
                  }
                />
              </label>
            </div>
            <div className="hotkey-grid">
              <label className="field">
                <span>API Key（{hasKey ? "已保存" : "未填写 · Ollama 可留空"}）</span>
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="sk-..."
                />
              </label>
              <label className="field">
                <span>默认目标语言</span>
                <select
                  className="select-pill full-w"
                  value={settings.target_lang}
                  onChange={(e) =>
                    setSettings({ ...settings, target_lang: e.target.value })
                  }
                >
                  {TARGET_LANGS.map((l) => (
                    <option key={l.code} value={l.code}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="row font-size-row">
              <button className="btn-ghost btn-sm" disabled={testingConn} onClick={() => void handleTestConnection()}>
                {testingConn ? "测试中..." : "测试连接"}
              </button>
              <label className="font-slider-label">
                <span>原图译文字号：<strong>{settings.overlay_font_size || 15}px</strong></span>
                <input
                  type="range"
                  min={12}
                  max={24}
                  step={1}
                  value={settings.overlay_font_size || 15}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      overlay_font_size: Number(e.target.value),
                    })
                  }
                />
              </label>
            </div>
          </section>

          <section className="panel-card">
            <div className="panel-title">全局快捷键（点击输入框直接按组合键录制，自动保存生效 · Backspace 清空）</div>
            <div className="hotkey-grid">
              {(
                [
                  ["hotkey_image_translate", "截图原图翻译"],
                  ["hotkey_selection_translate", "划词悬浮翻译"],
                  ["hotkey_capture", "截图标注"],
                  ["hotkey_pin", "屏幕贴图"],
                  ["hotkey_silent_ocr", "静默提取文字"],
                ] as const
              ).map(([field, label]) => {
                const isRec = recordingField === field;
                return (
                  <label key={field} className="field">
                    <span>{label}</span>
                    <input
                      readOnly
                      className={isRec ? "hotkey-input recording" : "hotkey-input"}
                      value={isRec ? "请按下组合键 (Esc 取消)..." : String(settings[field] || "未设置")}
                      onFocus={() => startRecordingHotkey(field)}
                      onClick={() => startRecordingHotkey(field)}
                      onBlur={() => stopRecordingHotkey(true)}
                      onKeyDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.key === "Escape") {
                          stopRecordingHotkey(true);
                          e.currentTarget.blur();
                          return;
                        }
                        if (e.key === "Backspace" || e.key === "Delete") {
                          const next = { ...settings, [field]: "" };
                          setSettings(next);
                          stopRecordingHotkey(false);
                          e.currentTarget.blur();
                          void ipc
                            .saveSettings(next)
                            .then(() => setNotice(`已清空「${label}」快捷键`))
                            .catch((err) => setNotice(`保存失败：${String(err)}`));
                          return;
                        }
                        const combo = formatHotkeyFromEvent(e);
                        if (combo) {
                          const next = { ...settings, [field]: combo };
                          setSettings(next);
                          stopRecordingHotkey(false);
                          e.currentTarget.blur();
                          void ipc
                            .saveSettings(next)
                            .then((warnings) => {
                              if (warnings.length > 0) {
                                setNotice(`快捷键冲突：${warnings.join("；")}`);
                              } else {
                                setNotice(`已更新「${label}」为 ${combo} 并立即生效`);
                              }
                            })
                            .catch((err) => setNotice(`保存失败：${String(err)}`));
                        }
                      }}
                    />
                  </label>
                );
              })}
            </div>
            <div className="row">
              <button className="btn-primary" onClick={() => void handleSaveSettings()}>
                保存设置
              </button>
              <label className="autostart-toggle">
                <input
                  type="checkbox"
                  checked={settings.auto_start ?? true}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    const next = { ...settings, auto_start: checked };
                    setSettings(next);
                    void ipc
                      .saveSettings(next)
                      .then(() =>
                        setNotice(
                          checked ? "已开启开机自动静默启动" : "已关闭开机自启动"
                        )
                      )
                      .catch((err) => setNotice(`设置失败：${String(err)}`));
                  }}
                />
                <span>开机自动静默启动到托盘</span>
              </label>
            </div>
          </section>

          <section className="panel-card">
            <div className="update-head">
              <div>
                <div className="panel-title">版本与更新</div>
                <div className="update-sub">当前版本：v{appVersion}</div>
              </div>
              <div className="row">
                <button
                  className="btn-ghost btn-sm"
                  disabled={checkingUpdate || downloadingUpdate}
                  onClick={() => void handleCheckUpdates()}
                >
                  {checkingUpdate ? "检查中..." : "检查更新"}
                </button>
                {updateInfo?.has_update && (
                  <button
                    className="btn-primary btn-sm"
                    disabled={downloadingUpdate}
                    onClick={() => void handleInstallUpdate()}
                  >
                    {downloadingUpdate
                      ? `下载中 ${downloadPercent}%`
                      : updateInfo.download_url
                      ? `立即更新至 v${updateInfo.latest_version}`
                      : "前往下载"}
                  </button>
                )}
              </div>
            </div>

            {downloadingUpdate && (
              <div className="update-prog-track">
                <div className="update-prog-fill" style={{ width: `${downloadPercent}%` }} />
              </div>
            )}

            {updateError && <div className="update-error">{updateError}</div>}

            {updateInfo && (
              <div className="update-meta">
                {updateInfo.has_update ? (
                  <>
                    <div className="update-meta-row">
                      <span className="update-badge">发现新版本 v{updateInfo.latest_version}</span>
                      <button
                        type="button"
                        className="onboard-link-btn"
                        onClick={() => void ipc.openExternalUrl(updateInfo.release_url)}
                      >
                        查看完整发布页
                      </button>
                    </div>
                    {updateInfo.release_notes.trim() && (
                      <div className="update-notes">{updateInfo.release_notes.trim()}</div>
                    )}
                  </>
                ) : (
                  <div className="update-latest">已是最新版本（v{updateInfo.current_version}）</div>
                )}
              </div>
            )}
          </section>
        </div>
      )}
      </div>
    </div>
  );
}
