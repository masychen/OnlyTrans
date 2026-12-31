import React, { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize, PhysicalSize } from "@tauri-apps/api/window";
import { captureFrameUrl, ChatMessage, ipc, TranslatedImageState } from "../lib/ipc";
import {
  compositeTranslatedImagePng,
  computeAutoFitFontSize,
} from "../lib/overlayRenderer";
import { speakText, stopSpeaking } from "../lib/tts";

interface TranslateChunkEvent {
  task_id: string;
  chunk: string;
  done: boolean;
  error: string | null;
}

const QUICK_PROMPTS = ["解释这段内容", "总结要点", "润色成更地道的表达"];

export function TranslatedWindow({ imageId }: { imageId: string }) {
  const [activeImageId, setActiveImageId] = useState(imageId);
  const [data, setData] = useState<TranslatedImageState | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [viewMode, setViewMode] = useState<"overlay" | "text" | "chat">("overlay");
  const [opacity, setOpacity] = useState(1);
  const [toast, setToast] = useState<string | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [imgNatural, setImgNatural] = useState<{ w: number; h: number }>({ w: 1, h: 1 });
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 1, h: 1 });

  // Multi-turn follow-up AI chat state
  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatStreaming, setChatStreaming] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const activeIdRef = useRef(activeImageId);
  const chatTaskIdRef = useRef<string | null>(null);
  const savedOverlaySizeRef = useRef<PhysicalSize | null>(null);
  activeIdRef.current = activeImageId;

  const flashToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 1800);
  };

  useEffect(() => {
    const currentWin = getCurrentWindow();
    const unlistenInit = currentWin.listen<string>("translated://init", (ev) => {
      const nextId = ev.payload;
      activeIdRef.current = nextId;
      chatTaskIdRef.current = null;
      savedOverlaySizeRef.current = null;
      setActiveImageId(nextId);
      setData(null);
      setShowOriginal(false);
      setViewMode("overlay");
      setOpacity(1);
      setToast(null);
      stopSpeaking();
      setSpeaking(false);
      setChatHistory([]);
      setChatInput("");
      setChatStreaming(false);
      void ipc.getTranslatedResult(nextId).then((res) => {
        if (res && activeIdRef.current === nextId) setData(res);
      });
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const win = getCurrentWindow();
          void win.show().then(() => {
            void win.setFocus();
            window.focus();
            window.setTimeout(() => {
              void win.setFocus();
              window.focus();
            }, 60);
          });
        });
      });
    });

    const unlistenReady = listen<TranslatedImageState>("translated://ready", (ev) => {
      if (ev.payload.image_id === activeIdRef.current) {
        setData(ev.payload);
      }
    });

    const unlistenChunk = listen<TranslateChunkEvent>("translate://chunk", (ev) => {
      if (!chatTaskIdRef.current || ev.payload.task_id !== chatTaskIdRef.current) {
        return;
      }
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
    });

    if (imageId) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const win = getCurrentWindow();
          void win.show().then(() => {
            void win.setFocus();
            window.focus();
            window.setTimeout(() => {
              void win.setFocus();
              window.focus();
            }, 60);
          });
        });
      });
      void ipc.getTranslatedResult(imageId).then((res) => {
        if (res) setData(res);
      });
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA";
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        void getCurrentWindow().close();
      } else if (e.code === "Space" && !inInput) {
        e.preventDefault();
        setShowOriginal(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        setShowOriginal(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp);

    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp);
      void unlistenInit.then((fn) => fn());
      void unlistenReady.then((fn) => fn());
      void unlistenChunk.then((fn) => fn());
    };
  }, [imageId]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setStageSize({ w: r.width, h: r.height });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeImageId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatHistory]);

  if (!activeImageId) {
    return null;
  }

  const switchMode = async (next: "overlay" | "text" | "chat") => {
    const win = getCurrentWindow();
    if (next === "chat" && viewMode !== "chat") {
      try {
        const cur = await win.innerSize();
        const scale = await win.scaleFactor();
        if (!savedOverlaySizeRef.current) {
          savedOverlaySizeRef.current = cur;
        }
        const curLogW = cur.width / scale;
        const curLogH = cur.height / scale;
        if (curLogW < 440 || curLogH < 400) {
          await win.setSize(new LogicalSize(Math.max(curLogW, 440), Math.max(curLogH, 400)));
        }
      } catch {
        // ignore resize error
      }
    } else if (next === "overlay" && viewMode === "chat" && savedOverlaySizeRef.current) {
      try {
        await win.setSize(savedOverlaySizeRef.current);
      } catch {
        // ignore
      }
    }
    setViewMode(next);
  };

  const sendChat = async (promptText: string) => {
    const question = promptText.trim();
    if (!question || chatStreaming || !data) return;

    const allSrc = data.translated_blocks.map((b) => b.src).join("\n") || data.ocr_text;
    const allDst = data.translated_blocks.map((b) => b.dst).join("\n");

    const systemMsg: ChatMessage = {
      role: "system",
      content: `You are OnlyTrans, a concise, helpful bilingual AI assistant. The user just captured and translated a screenshot.\n\n[Original OCR Text]\n${allSrc}\n\n[Translated Text]\n${allDst}\n\nAnswer the user's follow-up questions clearly and concisely in the user's language.`,
    };

    const userMsg: ChatMessage = { role: "user", content: question };
    const nextHistory: ChatMessage[] = [
      ...chatHistory,
      userMsg,
      { role: "assistant", content: "" },
    ];
    setChatHistory(nextHistory);
    setChatInput("");
    setChatStreaming(true);

    try {
      const apiMessages: ChatMessage[] = [systemMsg, ...chatHistory, userMsg];
      const taskId = await ipc.aiChat(apiMessages);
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

  const handleWheel = (e: React.WheelEvent) => {
    if (e.shiftKey) {
      setOpacity((prev) => Math.max(0.3, Math.min(1, prev - Math.sign(e.deltaY) * 0.08)));
    }
  };

  const buildPng = (): string | null => {
    const img = imgRef.current;
    if (!img || !data) return null;
    const png = compositeTranslatedImagePng(img, data.translated_blocks);
    return png || null;
  };

  const handleCopyImage = async () => {
    const png = buildPng();
    if (!png) return;
    try {
      await ipc.copyPngBase64(png);
      flashToast("已复制译图");
    } catch {
      flashToast("复制失败");
    }
  };

  const handleCopyText = async () => {
    if (!data) return;
    const text = data.translated_blocks.map((b) => b.dst).join("\n") || data.ocr_text;
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      flashToast("已复制译文");
    } catch {
      flashToast("复制失败");
    }
  };

  const handleSave = async () => {
    const png = buildPng();
    if (!png) return;
    try {
      await ipc.savePngBase64(png);
      flashToast("已保存到 图片/OnlyTrans");
    } catch {
      flashToast("保存失败");
    }
  };

  const isLoading = !data || data.status === "loading";
  const allTranslatedText = data?.translated_blocks.map((b) => b.dst).join("\n") ?? "";

  return (
    <div
      className="trans-widget-root"
      style={{ opacity }}
      onMouseEnter={() => {
        void getCurrentWindow().setFocus();
        window.focus();
      }}
      onWheel={handleWheel}
      onMouseDown={(e) => {
        if (
          e.button !== 0 ||
          (e.target as HTMLElement).closest("button, input, textarea") ||
          (e.target as HTMLElement).closest(".seamless-text-line") ||
          (e.target as HTMLElement).closest(".trans-text-card") ||
          (e.target as HTMLElement).closest(".trans-chat-card")
        ) {
          return;
        }
        void getCurrentWindow().startDragging();
      }}
    >
      {/* Pure transparent content area: only the translated text lines float over your live desktop! */}
      <div className="trans-widget-canvas">
        <div className="trans-frameless-stage" ref={stageRef}>
          <img
            ref={imgRef}
            src={captureFrameUrl(activeImageId)}
            crossOrigin="anonymous"
            alt="Translated capture"
            draggable={false}
            style={{
              opacity: showOriginal && viewMode === "overlay" ? 1 : 0,
              ...(imgNatural.w > 1 && imgNatural.h > 1
                ? {
                    width: `${imgNatural.w / (window.devicePixelRatio || 1)}px`,
                    height: `${imgNatural.h / (window.devicePixelRatio || 1)}px`,
                  }
                : {}),
            }}
            onLoad={(e) => {
              const img = e.currentTarget;
              const nw = img.naturalWidth || 1;
              const nh = img.naturalHeight || 1;
              const dpr = window.devicePixelRatio || 1;
              setImgNatural({ w: nw, h: nh });
              setStageSize({ w: nw / dpr, h: nh / dpr });
            }}
          />

          {!isLoading &&
            viewMode === "overlay" &&
            !showOriginal &&
            data?.translated_blocks.map((blk) => {
              const [br, bg, bb, ba] = blk.bg_rgba;
              const [fr, fg, fb, fa] = blk.fg_rgba;
              const boxW = (blk.bbox.width / imgNatural.w) * stageSize.w;
              const boxH = (blk.bbox.height / imgNatural.h) * stageSize.h;
              const leftPx = (blk.bbox.x / imgNatural.w) * stageSize.w;
              const userFontSize = Math.max(12, Math.min(26, data.font_size || 15));
              const fitted = computeAutoFitFontSize(blk.dst, boxW, boxH, userFontSize, 36);
              const fontSize = Math.max(userFontSize, fitted);

              // Prevent overlapping a separate table column to the right on the same row
              let rightLimit = window.innerWidth - 12;
              for (const other of data.translated_blocks) {
                if (other.id === blk.id) continue;
                const overlapTop = Math.max(blk.bbox.y, other.bbox.y);
                const overlapBot = Math.min(
                  blk.bbox.y + blk.bbox.height,
                  other.bbox.y + other.bbox.height
                );
                const minH = Math.min(blk.bbox.height, other.bbox.height) || 1;
                if ((overlapBot - overlapTop) / minH >= 0.3 && other.bbox.x > blk.bbox.x + 8) {
                  const otherLeftPx = (other.bbox.x / imgNatural.w) * stageSize.w;
                  rightLimit = Math.min(rightLimit, otherLeftPx - 8);
                }
              }
              const maxAvailW = Math.max(boxW, rightLimit - leftPx);

              const bgSolid = `rgba(${br},${bg},${bb},${Math.min(1, ba / 255 + 0.08)})`;
              const feather = `0 0 8px 3px rgba(${br},${bg},${bb},0.94)`;

              return (
                <div
                  key={blk.id}
                  className="seamless-text-line"
                  style={{
                    left: `${(blk.bbox.x / imgNatural.w) * 100}%`,
                    top: `${(blk.bbox.y / imgNatural.h) * 100}%`,
                    minWidth: `${(blk.bbox.width / imgNatural.w) * 100}%`,
                    minHeight: `${(blk.bbox.height / imgNatural.h) * 100}%`,
                    maxWidth: `${maxAvailW}px`,
                    backgroundColor: bgSolid,
                    boxShadow: feather,
                    color: `rgba(${fr},${fg},${fb},${fa / 255})`,
                    fontSize: `${fontSize}px`,
                  }}
                  title={`原文: ${blk.src}\n点击复制译文`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void navigator.clipboard?.writeText(blk.dst);
                    flashToast("已复制该句译文");
                  }}
                >
                  {blk.dst}
                </div>
              );
            })}
        </div>

        {/* Loading, toast, note, text card, and AI chat card live in full canvas */}
        {isLoading && (
          <div className="trans-loading-pill">
            <span className="mini-spinner" />
            <span>正在翻译...</span>
          </div>
        )}

        {toast && <div className="trans-toast-pill">{toast}</div>}

        {!isLoading && data?.note && (
          <div className="trans-note-pill">{data.note}</div>
        )}

        {!isLoading && viewMode === "text" && (
          <div className="trans-text-card">
            <div className="trans-text-content">
              {allTranslatedText || data?.ocr_text || "未识别到文本"}
            </div>
          </div>
        )}

        {!isLoading && viewMode === "chat" && (
          <div className="trans-chat-card">
            <div className="chat-context-preview" title={allTranslatedText}>
              <strong>当前译文：</strong>
              <span>{allTranslatedText || data?.ocr_text}</span>
            </div>

            <div className="chat-messages">
              {chatHistory.length === 0 ? (
                <div className="chat-quick-wrap">
                  <div className="chat-empty-hint">基于当前截图内容，向 AI 继续追问：</div>
                  <div className="chat-quick-chips">
                    {QUICK_PROMPTS.map((q) => (
                      <button
                        key={q}
                        className="chip-btn"
                        disabled={chatStreaming}
                        onClick={() => void sendChat(q)}
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                chatHistory.map((m, idx) => (
                  <div key={idx} className={`chat-bubble ${m.role}`}>
                    {m.content || (chatStreaming && idx === chatHistory.length - 1 ? "..." : "")}
                  </div>
                ))
              )}
              <div ref={chatEndRef} />
            </div>

            <form
              className="chat-input-bar"
              onSubmit={(e) => {
                e.preventDefault();
                void sendChat(chatInput);
              }}
            >
              <input
                autoFocus
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="继续向 AI 提问...（回车发送）"
                disabled={chatStreaming}
              />
              <button type="submit" className="dock-btn active" disabled={chatStreaming || !chatInput.trim()}>
                {chatStreaming ? "..." : "发送"}
              </button>
            </form>
          </div>
        )}
      </div>

      {/* Tiny floating frosted-glass capsule hovering on transparent space below the text */}
      <div className="trans-pill-row">
        <div
          className="trans-pill-dock"
          data-tauri-drag-region
          onMouseDown={(e) => {
            if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
            void getCurrentWindow().startDragging();
          }}
          title="拖动移动 · Shift+滚轮调透明度 · Esc 关闭"
        >
          <button
            className={viewMode === "text" ? "dock-btn active" : "dock-btn"}
            onClick={() => void switchMode(viewMode === "text" ? "overlay" : "text")}
            title="切换原位浮字 / 纯文本卡片"
          >
            {viewMode === "text" ? "浮字" : "文本"}
          </button>
          <button
            className={viewMode === "chat" ? "dock-btn active" : "dock-btn"}
            disabled={isLoading}
            onClick={() => void switchMode(viewMode === "chat" ? "overlay" : "chat")}
            title="基于当前截图与 AI 多轮续聊"
          >
            问 AI
          </button>
          <button
            className={showOriginal ? "dock-btn active" : "dock-btn"}
            onMouseDown={() => setShowOriginal(true)}
            onMouseUp={() => setShowOriginal(false)}
            onMouseLeave={() => setShowOriginal(false)}
            title="按住看原图（或按住 Space 键）"
          >
            原图
          </button>
          <span className="dock-sep" />
          <button className="dock-btn" disabled={isLoading} onClick={() => void handleCopyImage()}>
            复制图
          </button>
          <button className="dock-btn" disabled={isLoading} onClick={() => void handleCopyText()}>
            复制字
          </button>
          <button
            className={speaking ? "dock-btn active" : "dock-btn"}
            disabled={isLoading}
            onClick={() => {
              if (speaking) {
                stopSpeaking();
                setSpeaking(false);
                return;
              }
              const txt = (showOriginal ? data?.ocr_text : allTranslatedText || data?.ocr_text) ?? "";
              if (!txt.trim()) {
                flashToast("没有可朗读的文字");
                return;
              }
              setSpeaking(true);
              speakText(txt, () => setSpeaking(false));
            }}
            title={speaking ? "停止朗读" : "朗读译文"}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
              {speaking && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
            </svg>
          </button>
          <button className="dock-btn" disabled={isLoading} onClick={() => void handleSave()}>
            保存
          </button>
          <span className="dock-sep" />
          <button
            className="dock-btn dock-close"
            onClick={() => {
              stopSpeaking();
              void getCurrentWindow().close();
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
    </div>
  );
}
