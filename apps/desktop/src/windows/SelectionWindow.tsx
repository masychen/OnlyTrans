import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { ChatMessage, ipc } from "../lib/ipc";
import { speakText, stopSpeaking } from "../lib/tts";

function IconSpeaker({ active }: { active?: boolean }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
      {active && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
    </svg>
  );
}

interface SelectionOpenEvent {
  text: string;
  target_lang: string;
}

interface TranslateChunkEvent {
  task_id: string;
  chunk: string;
  done: boolean;
  error: string | null;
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

const QUICK_CHIPS = ["解释一下", "更地道表达", "举个例句"];

export function SelectionWindow() {
  const [sourceText, setSourceText] = useState("");
  const [targetLang, setTargetLang] = useState("auto");
  const [translated, setTranslated] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const [copied, setCopied] = useState(false);
  const [speakingKey, setSpeakingKey] = useState<"src" | "dst" | null>(null);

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

  // Follow-up AI chat inside selection popup
  const [chatOpen, setChatOpen] = useState(false);
  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatStreaming, setChatStreaming] = useState(false);

  const activeTaskIdRef = useRef<string | null>(null);
  const chatTaskIdRef = useRef<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(false);
  pinnedRef.current = pinned;

  const runTranslate = async (text: string, lang: string) => {
    if (!text.trim()) return;
    setTranslated("");
    setError(null);
    setLoading(true);
    setCopied(false);
    try {
      const taskId = await ipc.translateText(text, "auto", lang);
      activeTaskIdRef.current = taskId;
    } catch (e) {
      setLoading(false);
      setError(String(e));
    }
  };

  useEffect(() => {
    const unlistenOpen = listen<SelectionOpenEvent>("selection://open", (ev) => {
      const lang = ev.payload.target_lang || "auto";
      stopSpeaking();
      setSpeakingKey(null);
      chatTaskIdRef.current = null;
      setSourceText(ev.payload.text);
      setTargetLang(lang);
      setChatOpen(false);
      setChatHistory([]);
      setChatInput("");
      setChatStreaming(false);
      void getCurrentWindow().setSize(new LogicalSize(400, 260));
      void runTranslate(ev.payload.text, lang);
    });

    const unlistenChunk = listen<TranslateChunkEvent>("translate://chunk", (ev) => {
      if (activeTaskIdRef.current && ev.payload.task_id === activeTaskIdRef.current) {
        if (ev.payload.error) {
          setError(ev.payload.error);
          setLoading(false);
          return;
        }
        if (ev.payload.chunk) {
          setTranslated((prev) => prev + ev.payload.chunk);
        }
        if (ev.payload.done) {
          setLoading(false);
        }
        return;
      }

      if (chatTaskIdRef.current && ev.payload.task_id === chatTaskIdRef.current) {
        if (ev.payload.error) {
          setChatHistory((prev) => {
            const next = [...prev];
            if (next.length > 0 && next[next.length - 1].role === "assistant") {
              next[next.length - 1] = {
                role: "assistant",
                content: `请求失败：${ev.payload.error}`,
              };
            }
            return next;
          });
          setChatStreaming(false);
          return;
        }
        if (ev.payload.chunk) {
          setChatHistory((prev) => {
            const next = [...prev];
            if (next.length > 0 && next[next.length - 1].role === "assistant") {
              next[next.length - 1] = {
                role: "assistant",
                content: next[next.length - 1].content + ev.payload.chunk,
              };
            }
            return next;
          });
        }
        if (ev.payload.done) {
          setChatStreaming(false);
        }
      }
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        stopSpeaking();
        setSpeakingKey(null);
        void getCurrentWindow().hide();
      }
    };

    const onBlur = () => {
      if (!pinnedRef.current) {
        stopSpeaking();
        setSpeakingKey(null);
        void getCurrentWindow().hide();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);

    return () => {
      stopSpeaking();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
      void unlistenOpen.then((fn) => fn());
      void unlistenChunk.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatHistory]);

  const toggleChat = async () => {
    const nextOpen = !chatOpen;
    setChatOpen(nextOpen);
    if (nextOpen) {
      setPinned(true);
      try {
        await getCurrentWindow().setSize(new LogicalSize(420, 420));
      } catch {
        // ignore
      }
    } else {
      try {
        await getCurrentWindow().setSize(new LogicalSize(400, 260));
      } catch {
        // ignore
      }
    }
  };

  const sendFollowUp = async (prompt: string) => {
    const q = prompt.trim();
    if (!q || chatStreaming) return;

    const systemMsg: ChatMessage = {
      role: "system",
      content: `You are OnlyTrans, a concise bilingual AI assistant. The user selected text and translated it.\n\n[Selected Text]\n${sourceText}\n\n[Translation]\n${translated}\n\nAnswer follow-up questions concisely in the user's language.`,
    };
    const userMsg: ChatMessage = { role: "user", content: q };
    setChatHistory((prev) => [...prev, userMsg, { role: "assistant", content: "" }]);
    setChatInput("");
    setChatStreaming(true);

    try {
      const taskId = await ipc.aiChat([systemMsg, ...chatHistory, userMsg]);
      chatTaskIdRef.current = taskId;
    } catch (e) {
      setChatHistory((prev) => {
        const next = [...prev];
        if (next.length > 0) {
          next[next.length - 1] = { role: "assistant", content: `发送失败：${String(e)}` };
        }
        return next;
      });
      setChatStreaming(false);
    }
  };

  const handleCopy = async () => {
    if (!translated.trim()) return;
    try {
      await navigator.clipboard.writeText(translated);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="selection-card">
      <div
        className="selection-bar"
        data-tauri-drag-region
        onMouseDown={(e) => {
          if (e.button !== 0 || (e.target as HTMLElement).closest("button, select")) return;
          void getCurrentWindow().startDragging();
        }}
      >
        <div className="selection-bar-left">
          <span className="selection-dot" />
          <select
            className="selection-lang-select"
            value={targetLang}
            onChange={(e) => {
              const lang = e.target.value;
              setTargetLang(lang);
              void runTranslate(sourceText, lang);
            }}
          >
            {TARGET_LANGS.map((l) => (
              <option key={l.code} value={l.code}>
                → {l.label}
              </option>
            ))}
          </select>
        </div>

        <div className="selection-bar-right">
          <button
            className={pinned ? "sel-icon-btn active" : "sel-icon-btn"}
            onClick={() => setPinned((p) => !p)}
            title={pinned ? "已固定（点击取消失焦隐藏）" : "固定窗口（不随点击外部隐藏）"}
          >
            {pinned ? "已固定" : "固定"}
          </button>
          <button
            className="sel-icon-btn close"
            onClick={() => {
              stopSpeaking();
              setSpeakingKey(null);
              void getCurrentWindow().hide();
            }}
            title="关闭 (Esc)"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>

      <div className="selection-source selection-source-row" title={sourceText}>
        <span className="selection-source-text">{sourceText}</span>
        {sourceText.trim() && (
          <button
            type="button"
            className={`tts-btn ${speakingKey === "src" ? "speaking" : ""}`}
            onClick={() => toggleSpeak("src", sourceText)}
            title={speakingKey === "src" ? "停止朗读" : "朗读原文"}
          >
            <IconSpeaker active={speakingKey === "src"} />
          </button>
        )}
      </div>

      <div className="selection-body">
        {error ? (
          <div className="selection-error">{error}</div>
        ) : translated ? (
          <div className="selection-result">{translated}</div>
        ) : loading ? (
          <div className="selection-loading">
            <span className="mini-spinner" />
            <span>正在翻译...</span>
          </div>
        ) : null}

        {chatOpen && (
          <div className="selection-chat-section">
            {chatHistory.length === 0 ? (
              <div className="chat-quick-chips">
                {QUICK_CHIPS.map((c) => (
                  <button
                    key={c}
                    className="chip-btn"
                    disabled={chatStreaming}
                    onClick={() => void sendFollowUp(c)}
                  >
                    {c}
                  </button>
                ))}
              </div>
            ) : (
              <div className="selection-chat-list">
                {chatHistory.map((m, idx) => (
                  <div key={idx} className={`chat-bubble ${m.role}`}>
                    {m.content || (chatStreaming && idx === chatHistory.length - 1 ? "..." : "")}
                  </div>
                ))}
              </div>
            )}
            <div ref={chatEndRef} />
          </div>
        )}
      </div>

      {chatOpen && (
        <form
          className="chat-input-bar compact"
          onSubmit={(e) => {
            e.preventDefault();
            void sendFollowUp(chatInput);
          }}
        >
          <input
            autoFocus
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            placeholder="继续追问 AI...（回车发送）"
            disabled={chatStreaming}
          />
          <button type="submit" className="dock-btn active" disabled={chatStreaming || !chatInput.trim()}>
            {chatStreaming ? "..." : "发送"}
          </button>
        </form>
      )}

      <div className="selection-footer">
        <span className="selection-hint">
          {pinned ? "已固定 · Esc 隐藏" : "点外部或 Esc 自动隐藏"}
        </span>
        <div className="row">
          <button
            type="button"
            className={`dock-btn tts-dock-btn ${speakingKey === "dst" ? "active speaking" : ""}`}
            disabled={!translated}
            onClick={() => toggleSpeak("dst", translated)}
            title={speakingKey === "dst" ? "停止朗读译文" : "朗读译文"}
          >
            <IconSpeaker active={speakingKey === "dst"} />
            <span>{speakingKey === "dst" ? "停止" : "朗读"}</span>
          </button>
          <button
            className={chatOpen ? "dock-btn active" : "dock-btn"}
            disabled={!sourceText}
            onClick={() => void toggleChat()}
          >
            问 AI
          </button>
          <button
            className="dock-btn"
            disabled={loading || !sourceText}
            onClick={() => void runTranslate(sourceText, targetLang)}
          >
            重试
          </button>
          <button
            className="dock-btn active"
            disabled={!translated}
            onClick={() => void handleCopy()}
          >
            {copied ? "已复制" : "复制译文"}
          </button>
        </div>
      </div>
    </div>
  );
}
