import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { captureFrameUrl } from "../lib/ipc";

interface ScrollPreviewPayload {
  frames_count: number;
  width: number;
  height: number;
  direction: "vertical" | "horizontal";
  preview_rev: number;
}

export function ScrollPreviewWindow() {
  const [info, setInfo] = useState<ScrollPreviewPayload>({
    frames_count: 1,
    width: 0,
    height: 0,
    direction: "vertical",
    preview_rev: 0,
  });

  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.listen<ScrollPreviewPayload>("scroll://preview", (ev) => {
      setInfo(ev.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  if (info.preview_rev <= 0) {
    return null;
  }

  return (
    <div className="scroll-preview-shell">
      <div
        className="scroll-preview-card"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          void getCurrentWindow().startDragging();
        }}
      >
        <div className="scroll-preview-head">
          <span>预览 · {info.frames_count} 屏</span>
          {info.width > 0 && (
            <small>
              {info.width}×{info.height}
            </small>
          )}
        </div>
        <div className="scroll-preview-stage">
          <img
            src={`${captureFrameUrl("scroll-preview")}?rev=${info.preview_rev}`}
            alt="Full stitched preview"
            draggable={false}
          />
        </div>
      </div>
    </div>
  );
}
