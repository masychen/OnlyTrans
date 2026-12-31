import React, { useEffect, useState } from "react";
import { getCurrentWindow, PhysicalSize } from "@tauri-apps/api/window";
import { captureFrameUrl, ipc, LiveTextResult } from "../lib/ipc";
import { LiveTextLayer } from "../components/LiveTextLayer";

interface CtxPos {
  x: number;
  y: number;
}

export function PinWindow({ imageId }: { imageId: string }) {
  const [activeImageId, setActiveImageId] = useState(imageId);
  const [opacity, setOpacity] = useState(1);
  const [ctxMenu, setCtxMenu] = useState<CtxPos | null>(null);
  const [liveText, setLiveText] = useState<LiveTextResult | null>(null);
  const [imgNatural, setImgNatural] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [winSize, setWinSize] = useState<{ w: number; h: number }>({
    w: window.innerWidth,
    h: window.innerHeight,
  });
  const [toast, setToast] = useState<string | null>(null);

  const flashToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 1500);
  };

  useEffect(() => {
    const onResize = () => {
      setWinSize({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Silently run local OCR in background whenever a pinned image loads
  useEffect(() => {
    if (!activeImageId) return;
    let cancelled = false;
    setLiveText(null);
    void ipc
      .ocrCachedImage(activeImageId)
      .then((res) => {
        if (!cancelled && res.blocks.length > 0) {
          setLiveText(res);
        }
      })
      .catch(() => {
        // Silent fallback if OCR unavailable or image has no text
      });
    return () => {
      cancelled = true;
    };
  }, [activeImageId]);

  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.listen<string>("pin://load", (ev) => {
      setOpacity(1);
      setCtxMenu(null);
      setActiveImageId(ev.payload);
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (ctxMenu) {
          setCtxMenu(null);
        } else {
          void getCurrentWindow().close();
        }
      }
    };
    const onGlobalClick = () => setCtxMenu(null);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("click", onGlobalClick);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("click", onGlobalClick);
      void unlisten.then((fn) => fn());
    };
  }, [ctxMenu]);

  if (!activeImageId) {
    return null;
  }

  const handleWheel = async (e: React.WheelEvent) => {
    if (e.shiftKey) {
      setOpacity((prev) => Math.max(0.25, Math.min(1, prev - Math.sign(e.deltaY) * 0.08)));
      return;
    }
    const win = getCurrentWindow();
    try {
      const size = await win.innerSize();
      const ratio = size.height > 0 ? size.width / size.height : 1;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      let newW = Math.round(size.width * factor);
      let newH = Math.round(newW / ratio);
      // Only enforce a tiny minimum size (32px); no upper limit on zooming in
      const minSide = 32;
      if (newW < minSide) {
        newW = minSide;
        newH = Math.max(minSide, Math.round(newW / ratio));
      } else if (newH < minSide) {
        newH = minSide;
        newW = Math.max(minSide, Math.round(newH * ratio));
      }
      await win.setSize(new PhysicalSize(newW, newH));
    } catch {
      // ignore resize error
    }
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const menuW = 136;
    const menuH = 104;
    const x = Math.max(6, Math.min(e.clientX, window.innerWidth - menuW - 6));
    const y = Math.max(6, Math.min(e.clientY, window.innerHeight - menuH - 6));
    setCtxMenu({ x, y });
  };

  // Compute exact rendered image bounds for object-fit: contain
  const imgRenderRect = (() => {
    const natW = imgNatural.w || liveText?.img_width || winSize.w;
    const natH = imgNatural.h || liveText?.img_height || winSize.h;
    const scale = Math.min(winSize.w / Math.max(1, natW), winSize.h / Math.max(1, natH));
    const rw = natW * scale;
    const rh = natH * scale;
    return {
      left: (winSize.w - rw) / 2,
      top: (winSize.h - rh) / 2,
      width: rw,
      height: rh,
    };
  })();

  return (
    <div
      className="pin-root"
      style={{ opacity }}
      onMouseEnter={() => {
        void getCurrentWindow().setFocus();
        window.focus();
      }}
      onWheel={(e) => void handleWheel(e)}
      onContextMenu={handleContextMenu}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest(".live-text-span, .live-text-popup, button, .pin-ctx-menu")) {
          return;
        }
        void getCurrentWindow().close();
      }}
      onMouseDown={(e) => {
        if (
          e.button !== 0 ||
          (e.target as HTMLElement).closest(".live-text-span, .live-text-popup, button, .pin-ctx-menu")
        ) {
          return;
        }
        window.getSelection()?.removeAllRanges();
        setCtxMenu(null);
        void getCurrentWindow().startDragging();
      }}
      title="空白处拖动移动 · 图上文字可直接滑动选字复制/翻译 · 滚轮缩放 · Shift+滚轮调透明度 · 双击空白或 Esc 关闭"
    >
      <img
        src={captureFrameUrl(activeImageId)}
        alt="Pinned capture"
        draggable={false}
        onLoad={(e) => {
          const img = e.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            setImgNatural({ w: img.naturalWidth, h: img.naturalHeight });
          }
          const reveal = () => {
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
          };
          if (typeof img.decode === "function") {
            void img.decode().then(reveal, reveal);
          } else {
            reveal();
          }
        }}
      />

      {liveText && imgRenderRect.width > 8 && imgRenderRect.height > 8 && (
        <LiveTextLayer
          data={liveText}
          containerRect={imgRenderRect}
          onTranslate={(text) => {
            void ipc.openSelectionWithText(text);
          }}
          onCopied={() => flashToast("已复制选中文字")}
        />
      )}

      {toast && <div className="pin-toast-pill">{toast}</div>}

      {ctxMenu && (
        <div
          className="pin-ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="pin-ctx-item"
            onClick={() => {
              setCtxMenu(null);
              void ipc.copyCachedImage(activeImageId);
            }}
          >
            复制图像
          </button>
          <button
            className="pin-ctx-item"
            onClick={() => {
              setCtxMenu(null);
              void ipc.saveCachedImage(activeImageId);
            }}
          >
            将图像另存为
          </button>
          <div className="pin-ctx-sep" />
          <button
            className="pin-ctx-item danger"
            onClick={() => {
              setCtxMenu(null);
              void getCurrentWindow().close();
            }}
          >
            关闭贴图
          </button>
        </div>
      )}

      <div className="pin-hover-dock">
        <button className="dock-btn" onClick={() => void ipc.copyCachedImage(activeImageId)}>
          复制
        </button>
        <button className="dock-btn" onClick={() => void ipc.saveCachedImage(activeImageId)}>
          保存
        </button>
        <span className="dock-sep" />
        <button
          className="dock-btn dock-close"
          onClick={() => void getCurrentWindow().close()}
          title="关闭 (Esc)"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
    </div>
  );
}
