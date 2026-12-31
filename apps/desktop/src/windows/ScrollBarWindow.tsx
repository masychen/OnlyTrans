import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ipc } from "../lib/ipc";

interface ScrollStatusPayload {
  frames_count: number;
  width: number;
  height: number;
  direction: "vertical" | "horizontal";
  auto_scrolling: boolean;
  status: string;
  preview_rev: number;
}

export function ScrollBarWindow() {
  const [info, setInfo] = useState<ScrollStatusPayload>({
    frames_count: 1,
    width: 0,
    height: 0,
    direction: "vertical",
    auto_scrolling: false,
    status: "请滚动滚轮或点自动滚动",
    preview_rev: 0,
  });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.listen<ScrollStatusPayload>("scroll://update", (ev) => {
      setInfo(ev.payload);
      setBusy(false);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        void ipc.scrollCaptureCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      void unlisten.then((fn) => fn());
    };
  }, []);

  const handleFinish = async (action: "copy" | "pin" | "save") => {
    if (busy) return;
    setBusy(true);
    try {
      await ipc.scrollCaptureFinish(action);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="scroll-bar-shell">
      <div
        className="scroll-bar-pill"
        onMouseDown={(e) => {
          if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
          void getCurrentWindow().startDragging();
        }}
      >
        <div className="sb-seg">
          <button
            className={info.direction === "vertical" ? "sb-seg-btn active" : "sb-seg-btn"}
            onClick={() => void ipc.scrollCaptureSetDirection("vertical")}
            title="上下纵向长截图"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 3v18" />
              <polyline points="8 7 12 3 16 7" />
              <polyline points="8 17 12 21 16 17" />
            </svg>
            <span>上下</span>
          </button>
          <button
            className={info.direction === "horizontal" ? "sb-seg-btn active" : "sb-seg-btn"}
            onClick={() => void ipc.scrollCaptureSetDirection("horizontal")}
            title="左右横向长截图"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 12h18" />
              <polyline points="7 8 3 12 7 16" />
              <polyline points="17 8 21 12 17 16" />
            </svg>
            <span>左右</span>
          </button>
        </div>

        <button
          className={`sb-btn ${info.auto_scrolling ? "sb-auto-on" : ""}`}
          onClick={() => void ipc.scrollCaptureToggleAuto(!info.auto_scrolling)}
          title="自动向下/向右滚动并拼接（也可随时手动滚动鼠标滚轮）"
        >
          <i className={info.auto_scrolling ? "sb-dot live" : "sb-dot"} />
          <span>{info.auto_scrolling ? "暂停" : "自动滚"}</span>
        </button>

        <div className="sb-meta" title={info.status}>
          <strong>{info.frames_count} 屏</strong>
          <span>
            {info.width > 0 ? `${info.width}×${info.height}` : info.status}
          </span>
        </div>

        <span className="dock-sep" />

        <button
          className="sb-btn primary"
          disabled={busy}
          onClick={() => void handleFinish("copy")}
          title="完成并复制长图到剪贴板"
        >
          复制
        </button>
        <button
          className="sb-btn"
          disabled={busy}
          onClick={() => void handleFinish("pin")}
          title="完成并置顶贴图"
        >
          贴图
        </button>
        <button
          className="sb-btn"
          disabled={busy}
          onClick={() => void handleFinish("save")}
          title="完成并另存为 PNG"
        >
          保存
        </button>
        <button
          className="sb-btn sb-close"
          disabled={busy}
          onClick={() => void ipc.scrollCaptureCancel()}
          title="取消长截图 (Esc)"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
    </div>
  );
}
