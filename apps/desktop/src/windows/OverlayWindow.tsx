import React, { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { captureFrameUrl, CaptureSessionPayload, ipc } from "../lib/ipc";
import {
  AnnotationShape,
  AnnotationTool,
  compositeAnnotatedPng,
  LogicalRect,
  renderAnnotations,
} from "../canvas/annotations";

const COLORS = ["#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#ffffff"];

interface TextDraft {
  x: number;
  y: number;
  value: string;
}

export function OverlayWindow() {
  const [session, setSession] = useState<CaptureSessionPayload | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [rect, setRect] = useState<LogicalRect | null>(null);
  const [busy, setBusy] = useState(false);

  // Annotation state
  const [tool, setTool] = useState<AnnotationTool>("none");
  const [color, setColor] = useState<string>(COLORS[0]);
  const [shapes, setShapes] = useState<AnnotationShape[]>([]);
  const [draftShape, setDraftShape] = useState<AnnotationShape | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const unlistenPromise = listen<CaptureSessionPayload>("capture://ready", (ev) => {
      setSession(ev.payload);
      setDragStart(null);
      setRect(null);
      setTool("none");
      setShapes([]);
      setDraftShape(null);
      setTextDraft(null);
      setBusy(false);
    });

    return () => {
      void unlistenPromise.then((fn) => fn());
    };
  }, []);

  // Keyboard shortcuts inside overlay
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (textDraft) {
        if (e.key === "Escape") {
          setTextDraft(null);
        }
        return;
      }
      if (e.key === "Escape") {
        void ipc.captureCancel();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        setShapes((prev) => prev.slice(0, -1));
      } else if (e.key === "Enter" && rect && rect.w > 4 && rect.h > 4) {
        e.preventDefault();
        void commit("copy", rect);
      } else if (rect && !dragStart) {
        const k = e.key.toLowerCase();
        if (k === "r") setTool((t) => (t === "rect" ? "none" : "rect"));
        else if (k === "a") setTool((t) => (t === "arrow" ? "none" : "arrow"));
        else if (k === "t") setTool((t) => (t === "text" ? "none" : "text"));
        else if (k === "m") setTool((t) => (t === "mosaic" ? "none" : "mosaic"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Redraw annotation canvas whenever shapes, draftShape, or rect changes
  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !rect || !session || rect.w < 2 || rect.h < 2) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.w * dpr));
    canvas.height = Math.max(1, Math.round(rect.h * dpr));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const scaleX = session.image_width / window.innerWidth;
    const scaleY = session.image_height / window.innerHeight;
    const allShapes = draftShape ? [...shapes, draftShape] : shapes;
    renderAnnotations(ctx, img, rect, scaleX, scaleY, allShapes, dpr);
  }, [shapes, draftShape, rect, session]);

  const commitTextDraft = () => {
    if (!textDraft) return;
    const trimmed = textDraft.value.trim();
    if (trimmed) {
      setShapes((prev) => [
        ...prev,
        {
          id: `txt-${Date.now()}`,
          kind: "text",
          x: textDraft.x,
          y: textDraft.y,
          text: trimmed,
          color,
          fontSize: 18,
        },
      ]);
    }
    setTextDraft(null);
  };

  const handleRootMouseDown = (e: React.MouseEvent) => {
    if (busy || (e.target as HTMLElement).closest(".overlay-toolbar")) return;
    if (textDraft) {
      commitTextDraft();
      return;
    }

    // If an annotation tool is active and click is inside the selection rect, start drawing
    if (
      tool !== "none" &&
      rect &&
      e.clientX >= rect.x &&
      e.clientX <= rect.x + rect.w &&
      e.clientY >= rect.y &&
      e.clientY <= rect.y + rect.h
    ) {
      const lx = e.clientX - rect.x;
      const ly = e.clientY - rect.y;
      if (tool === "text") {
        setTextDraft({ x: lx, y: ly, value: "" });
        return;
      }
      const id = `sh-${Date.now()}`;
      if (tool === "rect") {
        setDraftShape({ id, kind: "rect", x: lx, y: ly, w: 0, h: 0, color, strokeWidth: 3 });
      } else if (tool === "arrow") {
        setDraftShape({ id, kind: "arrow", x1: lx, y1: ly, x2: lx, y2: ly, color, strokeWidth: 3 });
      } else if (tool === "mosaic") {
        setDraftShape({ id, kind: "mosaic", x: lx, y: ly, w: 0, h: 0, blockSize: 12 });
      }
      return;
    }

    // Otherwise start a fresh capture selection
    setTool("none");
    setShapes([]);
    setDraftShape(null);
    setDragStart({ x: e.clientX, y: e.clientY });
    setRect({ x: e.clientX, y: e.clientY, w: 0, h: 0 });
  };

  const handleRootMouseMove = (e: React.MouseEvent) => {
    if (draftShape && rect) {
      const lx = Math.max(0, Math.min(rect.w, e.clientX - rect.x));
      const ly = Math.max(0, Math.min(rect.h, e.clientY - rect.y));
      if (draftShape.kind === "rect" || draftShape.kind === "mosaic") {
        setDraftShape({ ...draftShape, w: lx - draftShape.x, h: ly - draftShape.y });
      } else if (draftShape.kind === "arrow") {
        setDraftShape({ ...draftShape, x2: lx, y2: ly });
      }
      return;
    }

    if (!dragStart) return;
    const x = Math.min(dragStart.x, e.clientX);
    const y = Math.min(dragStart.y, e.clientY);
    const w = Math.abs(e.clientX - dragStart.x);
    const h = Math.abs(e.clientY - dragStart.y);
    setRect({ x, y, w, h });
  };

  const handleRootMouseUp = () => {
    if (draftShape) {
      setShapes((prev) => [...prev, draftShape]);
      setDraftShape(null);
      return;
    }

    if (dragStart) {
      setDragStart(null);
      // Direct-mode hotkeys (e.g. Alt+I for image_translate, Alt+C for silent OCR) commit immediately on release
      if (
        session &&
        rect &&
        rect.w > 12 &&
        rect.h > 12 &&
        (session.mode === "image_translate" || session.mode === "ocr")
      ) {
        void commit(session.mode, rect);
      }
    }
  };

  const commit = async (
    action: "copy" | "pin" | "ocr" | "translate" | "image_translate",
    targetRect?: LogicalRect
  ) => {
    const activeRect = targetRect ?? rect;
    if (!session || !activeRect || activeRect.w < 4 || activeRect.h < 4) return;
    setBusy(true);
    const scaleX = session.image_width / window.innerWidth;
    const scaleY = session.image_height / window.innerHeight;

    let annotatedPng: string | undefined;
    if (shapes.length > 0 && imgRef.current && (action === "copy" || action === "pin")) {
      annotatedPng = compositeAnnotatedPng(imgRef.current, activeRect, scaleX, scaleY, shapes);
    }

    try {
      await ipc.captureCommit(
        session.frame_id,
        {
          x: Math.round(activeRect.x * scaleX),
          y: Math.round(activeRect.y * scaleY),
          width: Math.round(activeRect.w * scaleX),
          height: Math.round(activeRect.h * scaleY),
        },
        action,
        annotatedPng
      );
    } finally {
      setBusy(false);
    }
  };

  if (!session) {
    return null;
  }

  return (
    <div
      className="overlay-root"
      onMouseDown={handleRootMouseDown}
      onMouseMove={handleRootMouseMove}
      onMouseUp={handleRootMouseUp}
    >
      <img
        ref={imgRef}
        src={captureFrameUrl(session.frame_id)}
        crossOrigin="anonymous"
        alt="Frozen screen"
        className="overlay-bg"
        draggable={false}
      />
      <div className="overlay-dim" />

      {rect && rect.w > 2 && rect.h > 2 && (
        <>
          <div
            className="overlay-selection"
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.w,
              height: rect.h,
            }}
          >
            <span className="overlay-size-badge">
              {Math.round(rect.w)} × {Math.round(rect.h)}
              {session.mode !== "area" ? ` · ${session.mode}` : ""}
            </span>
          </div>

          <canvas
            ref={canvasRef}
            className="overlay-annotation-canvas"
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.w,
              height: rect.h,
              pointerEvents: "none",
            }}
          />

          {textDraft && (
            <input
              autoFocus
              className="overlay-text-input"
              style={{
                left: rect.x + textDraft.x,
                top: rect.y + textDraft.y,
                color,
              }}
              value={textDraft.value}
              onChange={(e) => setTextDraft({ ...textDraft, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitTextDraft();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setTextDraft(null);
                }
              }}
              onBlur={commitTextDraft}
              placeholder="输入文字..."
            />
          )}

          {!dragStart && (
            <div
              className="overlay-toolbar"
              style={{
                left: Math.max(12, Math.min(rect.x, window.innerWidth - 740)),
                top: Math.min(rect.y + rect.h + 10, window.innerHeight - 54),
              }}
            >
              <div className="toolbar-group">
                <button
                  className={tool === "rect" ? "active" : ""}
                  onClick={() => setTool((t) => (t === "rect" ? "none" : "rect"))}
                  title="矩形标注 (R)"
                >
                  矩形
                </button>
                <button
                  className={tool === "arrow" ? "active" : ""}
                  onClick={() => setTool((t) => (t === "arrow" ? "none" : "arrow"))}
                  title="箭头标注 (A)"
                >
                  箭头
                </button>
                <button
                  className={tool === "text" ? "active" : ""}
                  onClick={() => setTool((t) => (t === "text" ? "none" : "text"))}
                  title="文字标注 (T)"
                >
                  文字
                </button>
                <button
                  className={tool === "mosaic" ? "active" : ""}
                  onClick={() => setTool((t) => (t === "mosaic" ? "none" : "mosaic"))}
                  title="马赛克打码 (M)"
                >
                  马赛克
                </button>
                <div className="color-swatches">
                  {COLORS.map((c) => (
                    <span
                      key={c}
                      className={`swatch ${color === c ? "selected" : ""}`}
                      style={{ backgroundColor: c }}
                      onClick={() => setColor(c)}
                    />
                  ))}
                </div>
                <button
                  disabled={shapes.length === 0}
                  onClick={() => setShapes((prev) => prev.slice(0, -1))}
                  title="撤销 (Cmd/Ctrl+Z)"
                >
                  撤销
                </button>
              </div>

              <span className="toolbar-sep" />

              <div className="toolbar-group">
                <button disabled={busy} className="primary" onClick={() => void commit("image_translate")}>
                  原图翻译
                </button>
                <button disabled={busy} onClick={() => void commit("ocr")}>
                  OCR
                </button>
                <button disabled={busy} onClick={() => void commit("pin")}>
                  贴图
                </button>
                <button disabled={busy} onClick={() => void commit("copy")}>
                  复制
                </button>
                <button disabled={busy} onClick={() => void ipc.captureCancel()}>
                  取消
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
