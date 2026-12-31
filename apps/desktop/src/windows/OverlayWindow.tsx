import React, { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { captureFrameUrl, CaptureSessionPayload, ipc, LiveTextResult, WindowInfo } from "../lib/ipc";
import { LiveTextLayer } from "../components/LiveTextLayer";
import {
  AnnotationShape,
  AnnotationTool,
  applyStyleToShape,
  compositeAnnotatedPng,
  hitTestShape,
  hitTestShapeHandle,
  LogicalRect,
  renderAnnotations,
  resizeShapeWithHandle,
  SIZE_PRESET_MAP,
  SizePreset,
  translateShape,
} from "../canvas/annotations";

const COLORS = ["#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#ffffff"];

type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

type SelectionInteraction =
  | { kind: "create"; startX: number; startY: number; snapCandidate: LogicalRect | null; moved: boolean }
  | { kind: "move"; startX: number; startY: number; orig: LogicalRect }
  | { kind: "resize"; handle: ResizeHandle; startX: number; startY: number; orig: LogicalRect };

interface ShapeMoveState {
  shapeId: string;
  startLx: number;
  startLy: number;
  origShapes: AnnotationShape[];
  moved: boolean;
}

interface ShapeResizeState {
  shapeId: string;
  handleId: string;
  origShape: AnnotationShape;
  origShapes: AnnotationShape[];
  moved: boolean;
}

interface TextDraft {
  x: number;
  y: number;
  value: string;
  color: string;
  fontSize: number;
  editingId?: string;
}

interface SavedAnnotationDraft {
  session: CaptureSessionPayload;
  rect: LogicalRect;
  shapes: AnnotationShape[];
}

const HANDLES: ResizeHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

interface CaptureWindowsEvent {
  frame_id: string;
  windows: WindowInfo[];
}

export function OverlayWindow() {
  const [session, setSession] = useState<CaptureSessionPayload | null>(null);
  const [imageReady, setImageReady] = useState(false);
  const [windows, setWindows] = useState<WindowInfo[]>([]);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [hexColor, setHexColor] = useState<string>("#000000");

  const [interaction, setInteraction] = useState<SelectionInteraction | null>(null);
  const [rect, setRect] = useState<LogicalRect | null>(null);
  const [busy, setBusy] = useState(false);

  // Annotation state + full Undo / Redo history
  const [tool, setTool] = useState<AnnotationTool>("none");
  const [color, setColor] = useState<string>(COLORS[0]);
  const [sizePreset, setSizePreset] = useState<SizePreset>("md");
  const [shapes, setShapes] = useState<AnnotationShape[]>([]);
  const [undoStack, setUndoStack] = useState<AnnotationShape[][]>([]);
  const [redoStack, setRedoStack] = useState<AnnotationShape[][]>([]);
  const [selectedShapeId, setSelectedShapeId] = useState<string | null>(null);
  const [hoverCursor, setHoverCursor] = useState<string>("crosshair");
  const [draftShape, setDraftShape] = useState<AnnotationShape | null>(null);
  const [movingShape, setMovingShape] = useState<ShapeMoveState | null>(null);
  const [resizingShape, setResizingShape] = useState<ShapeResizeState | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);

  // Live Text mode (swipe-to-select text right on top of the screenshot selection)
  const [liveTextMode, setLiveTextMode] = useState(false);
  const [liveTextLoading, setLiveTextLoading] = useState(false);
  const [liveTextData, setLiveTextData] = useState<LiveTextResult | null>(null);
  const liveTextReqRef = useRef(0);

  // Anti-accidental-close + draft recovery
  const [hasSavedDraft, setHasSavedDraft] = useState(false);
  const [exitWarnText, setExitWarnText] = useState<string | null>(null);
  const confirmExitUntilRef = useRef<number>(0);
  const exitWarnTimerRef = useRef<number | null>(null);
  const lastDraftRef = useRef<SavedAnnotationDraft | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const activeFrameIdRef = useRef<string | null>(null);

  const commitShapesChange = (nextShapes: AnnotationShape[], prevSnapshot?: AnnotationShape[]) => {
    setUndoStack((prev) => [...prev.slice(-49), prevSnapshot ?? shapes]);
    setRedoStack([]);
    setShapes(nextShapes);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((r) => [...r, shapes]);
    setShapes(prev);
    setSelectedShapeId(null);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, shapes]);
    setShapes(next);
    setSelectedShapeId(null);
  };

  const saveDraftIfAnnotated = () => {
    if (session && rect && rect.w > 4 && rect.h > 4 && shapes.length > 0) {
      lastDraftRef.current = {
        session,
        rect: { ...rect },
        shapes: shapes.map((s) => ({ ...s })),
      };
      setHasSavedDraft(true);
    }
  };

  const restoreLastDraft = () => {
    const draft = lastDraftRef.current;
    if (!draft) return;
    activeFrameIdRef.current = draft.session.frame_id;
    setSession(draft.session);
    setImageReady(true);
    setRect({ ...draft.rect });
    setShapes(draft.shapes.map((s) => ({ ...s })));
    setUndoStack([]);
    setRedoStack([]);
    setSelectedShapeId(null);
    setTool("none");
    setExitWarnText(null);
    confirmExitUntilRef.current = 0;
  };

  const showExitWarning = (msg: string) => {
    setExitWarnText(msg);
    if (exitWarnTimerRef.current) {
      window.clearTimeout(exitWarnTimerRef.current);
    }
    exitWarnTimerRef.current = window.setTimeout(() => {
      setExitWarnText(null);
      confirmExitUntilRef.current = 0;
    }, 1800);
  };

  useEffect(() => {
    const applySession = (payload: CaptureSessionPayload) => {
      activeFrameIdRef.current = payload.frame_id;
      setImageReady(false);
      setSession(payload);
      setWindows(payload.windows ?? []);
      setInteraction(null);
      setRect(null);
      setTool("none");
      setShapes([]);
      setUndoStack([]);
      setRedoStack([]);
      setSelectedShapeId(null);
      setHoverCursor("crosshair");
      setDraftShape(null);
      setMovingShape(null);
      setResizingShape(null);
      setTextDraft(null);
      setLiveTextMode(false);
      setLiveTextLoading(false);
      setLiveTextData(null);
      setExitWarnText(null);
      confirmExitUntilRef.current = 0;
      setBusy(false);
    };

    const initialFrameId = new URLSearchParams(window.location.search).get("frameId");
    if (initialFrameId) {
      void ipc.getCaptureSession(initialFrameId).then((s) => {
        if (s && !activeFrameIdRef.current) {
          applySession(s);
        }
      });
    }

    const currentWin = getCurrentWindow();
    const unlistenReady = currentWin.listen<CaptureSessionPayload>("capture://ready", (ev) => {
      applySession(ev.payload);
    });

    const unlistenClear = listen("capture://clear", () => {
      activeFrameIdRef.current = null;
      setImageReady(false);
      setSession(null);
      setWindows([]);
      setRect(null);
      setCursor(null);
      setInteraction(null);
      setTool("none");
      setShapes([]);
      setUndoStack([]);
      setRedoStack([]);
      setSelectedShapeId(null);
      setHoverCursor("crosshair");
      setDraftShape(null);
      setMovingShape(null);
      setResizingShape(null);
      setTextDraft(null);
      setLiveTextMode(false);
      setLiveTextLoading(false);
      setLiveTextData(null);
      setExitWarnText(null);
    });

    const unlistenWindows = listen<CaptureWindowsEvent>("capture://windows", (ev) => {
      if (ev.payload.frame_id === activeFrameIdRef.current) {
        setWindows(ev.payload.windows ?? []);
      }
    });

    return () => {
      void unlistenReady.then((f) => f());
      void unlistenClear.then((f) => f());
      void unlistenWindows.then((f) => f());
    };
  }, []);

  const getScale = () => {
    const img = imgRef.current;
    const natW = img?.naturalWidth || session?.image_width || window.innerWidth;
    const natH = img?.naturalHeight || session?.image_height || window.innerHeight;
    return {
      scaleX: natW / Math.max(1, window.innerWidth),
      scaleY: natH / Math.max(1, window.innerHeight),
    };
  };

  // Compute hovered window snap rect (in logical overlay coordinates)
  const hoveredSnapRect: LogicalRect | null = (() => {
    if (!session || !cursor || rect || interaction) return null;
    const { scaleX, scaleY } = getScale();
    const physX = session.monitor.x + cursor.x * scaleX;
    const physY = session.monitor.y + cursor.y * scaleY;
    for (const w of windows) {
      if (
        physX >= w.x &&
        physX <= w.x + w.width &&
        physY >= w.y &&
        physY <= w.y + w.height
      ) {
        const lx = Math.max(0, (w.x - session.monitor.x) / scaleX);
        const ly = Math.max(0, (w.y - session.monitor.y) / scaleY);
        const rx = Math.min(window.innerWidth, (w.x + w.width - session.monitor.x) / scaleX);
        const ry = Math.min(window.innerHeight, (w.y + w.height - session.monitor.y) / scaleY);
        if (rx - lx > 20 && ry - ly > 20) {
          return { x: lx, y: ly, w: rx - lx, h: ry - ly };
        }
      }
    }
    return null;
  })();

  const cancelCapture = (force = false) => {
    if (!force && shapes.length > 0) {
      const now = Date.now();
      if (now > confirmExitUntilRef.current) {
        confirmExitUntilRef.current = now + 1800;
        showExitWarning(`当前有 ${shapes.length} 处标注，再按一次 Esc 退出（草稿会自动保留）`);
        return;
      }
    }
    saveDraftIfAnnotated();
    setRect(null);
    setInteraction(null);
    setTool("none");
    setShapes([]);
    setUndoStack([]);
    setRedoStack([]);
    setSelectedShapeId(null);
    setDraftShape(null);
    setMovingShape(null);
    setTextDraft(null);
    setLiveTextMode(false);
    setLiveTextLoading(false);
    setLiveTextData(null);
    setExitWarnText(null);
    confirmExitUntilRef.current = 0;
    void ipc.captureCancel();
  };

  // Keyboard shortcuts inside overlay
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        e.preventDefault();
        return;
      }
      if (textDraft) {
        if (e.key === "Escape") {
          setTextDraft(null);
        }
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();

      if (e.key === "Escape") {
        e.preventDefault();
        cancelCapture(false);
        return;
      }
      if (mod && k === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
        return;
      }
      if ((mod && k === "y") || (mod && e.shiftKey && k === "z")) {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (mod && k === "r" && !rect && hasSavedDraft) {
        e.preventDefault();
        restoreLastDraft();
        return;
      }
      if (mod && k === "s" && rect && rect.w > 4 && rect.h > 4) {
        e.preventDefault();
        void commit("save", rect);
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selectedShapeId) {
        e.preventDefault();
        const next = shapes.filter((s) => s.id !== selectedShapeId);
        commitShapesChange(next);
        setSelectedShapeId(null);
        return;
      }
      if (e.key === "Enter" && rect && rect.w > 4 && rect.h > 4) {
        e.preventDefault();
        const defaultAction =
          session?.mode === "image_translate"
            ? "image_translate"
            : session?.mode === "selection_ocr"
            ? "selection_ocr"
            : session?.mode === "ocr"
            ? "ocr"
            : session?.mode === "pin"
            ? "pin"
            : "copy";
        void commit(defaultAction, rect);
        return;
      }
      if (rect && !interaction) {
        const step = e.shiftKey ? 10 : 1;
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setRect((r) => (r ? { ...r, x: Math.max(0, r.x - step) } : r));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setRect((r) => (r ? { ...r, x: Math.min(window.innerWidth - r.w, r.x + step) } : r));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setRect((r) => (r ? { ...r, y: Math.max(0, r.y - step) } : r));
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setRect((r) => (r ? { ...r, y: Math.min(window.innerHeight - r.h, r.y + step) } : r));
          return;
        }
        if (k === "r") setTool((t) => (t === "rect" ? "none" : "rect"));
        else if (k === "a") setTool((t) => (t === "arrow" ? "none" : "arrow"));
        else if (k === "p") setTool((t) => (t === "pen" ? "none" : "pen"));
        else if (k === "t") setTool((t) => (t === "text" ? "none" : "text"));
        else if (k === "n") setTool((t) => (t === "step" ? "none" : "step"));
        else if (k === "l") setTool((t) => (t === "magnifier" ? "none" : "magnifier"));
        else if (k === "m") setTool((t) => (t === "mosaic" ? "none" : "mosaic"));
      } else if (!rect && cursor && k === "c") {
        void navigator.clipboard?.writeText(hexColor);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Draw 4x pixel magnifier loupe around cursor
  const showLoupe =
    imageReady &&
    cursor !== null &&
    (!rect || interaction?.kind === "create" || interaction?.kind === "resize");

  useEffect(() => {
    if (!showLoupe || !cursor || !imgRef.current || !loupeCanvasRef.current || !session) return;
    const canvas = loupeCanvasRef.current;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;

    const { scaleX, scaleY } = getScale();
    const srcCx = Math.round(cursor.x * scaleX);
    const srcCy = Math.round(cursor.y * scaleY);
    const sampleSize = 27;
    const half = Math.floor(sampleSize / 2);

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(
      imgRef.current,
      srcCx - half,
      srcCy - half,
      sampleSize,
      sampleSize,
      0,
      0,
      canvas.width,
      canvas.height
    );

    const mid = Math.floor(canvas.width / 2);
    const px = ctx.getImageData(mid, mid, 1, 1).data;
    const hex = `#${[px[0], px[1], px[2]]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()}`;
    setHexColor(hex);

    ctx.strokeStyle = "rgba(99, 130, 255, 0.9)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(mid + 0.5, 0);
    ctx.lineTo(mid + 0.5, canvas.height);
    ctx.moveTo(0, mid + 0.5);
    ctx.lineTo(canvas.width, mid + 0.5);
    ctx.stroke();

    const cell = canvas.width / sampleSize;
    ctx.strokeStyle = "#ffffff";
    ctx.strokeRect(mid - cell / 2, mid - cell / 2, cell, cell);
  }, [showLoupe, cursor, session]);

  // Redraw live annotation preview canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !rect || rect.w < 2 || rect.h < 2) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.w * dpr));
    canvas.height = Math.max(1, Math.round(rect.h * dpr));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const { scaleX, scaleY } = getScale();
    const visibleShapes = textDraft?.editingId
      ? shapes.filter((s) => s.id !== textDraft.editingId)
      : shapes;
    const allShapes = draftShape ? [...visibleShapes, draftShape] : visibleShapes;
    renderAnnotations(ctx, img, rect, scaleX, scaleY, allShapes, dpr, selectedShapeId);
  }, [rect, shapes, draftShape, selectedShapeId, textDraft]);

  const handleImageLoaded = async () => {
    const img = imgRef.current;
    if (img && typeof img.decode === "function") {
      try {
        await img.decode();
      } catch {
        // ignore
      }
    }
    setImageReady(true);
    const shouldFocus = session?.is_cursor_monitor ?? true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const win = getCurrentWindow();
        if (shouldFocus) {
          void win.show().then(() => win.setFocus());
        } else {
          void win.show();
        }
      });
    });
  };

  const commitTextDraft = () => {
    if (!textDraft) return;
    const trimmed = textDraft.value.trim();
    if (textDraft.editingId) {
      if (trimmed) {
        const next = shapes.map((s) =>
          s.id === textDraft.editingId && s.kind === "text"
            ? { ...s, text: trimmed, color: textDraft.color, fontSize: textDraft.fontSize }
            : s
        );
        commitShapesChange(next);
        setSelectedShapeId(textDraft.editingId);
      } else {
        const next = shapes.filter((s) => s.id !== textDraft.editingId);
        commitShapesChange(next);
        setSelectedShapeId(null);
      }
    } else if (trimmed) {
      const id = `txt-${Date.now()}`;
      commitShapesChange([
        ...shapes,
        {
          id,
          kind: "text",
          x: textDraft.x,
          y: textDraft.y,
          text: trimmed,
          color: textDraft.color,
          fontSize: textDraft.fontSize,
        },
      ]);
      setSelectedShapeId(id);
    }
    setTextDraft(null);
  };

  const handleSelectColor = (c: string) => {
    setColor(c);
    if (selectedShapeId) {
      const next = shapes.map((s) =>
        s.id === selectedShapeId ? applyStyleToShape(s, { color: c }) : s
      );
      commitShapesChange(next);
    }
  };

  const handleSelectSizePreset = (preset: SizePreset) => {
    setSizePreset(preset);
    if (selectedShapeId) {
      const next = shapes.map((s) =>
        s.id === selectedShapeId ? applyStyleToShape(s, { sizePreset: preset }) : s
      );
      commitShapesChange(next);
    }
  };

  const startResize = (handle: ResizeHandle, e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy || !rect) return;
    setInteraction({
      kind: "resize",
      handle,
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...rect },
    });
  };

  const nextStepNumber = () => {
    let maxNum = 0;
    for (const s of shapes) {
      if (s.kind === "step" && s.num > maxNum) maxNum = s.num;
    }
    return maxNum + 1;
  };

  const toggleLiveTextMode = async () => {
    if (!session || !rect || rect.w < 8 || rect.h < 8) return;
    if (liveTextMode) {
      setLiveTextMode(false);
      setLiveTextLoading(false);
      window.getSelection()?.removeAllRanges();
      return;
    }
    setTool("none");
    setSelectedShapeId(null);
    setTextDraft(null);
    setLiveTextMode(true);
    setLiveTextLoading(true);
    setLiveTextData(null);
    const reqId = ++liveTextReqRef.current;
    const { scaleX, scaleY } = getScale();
    try {
      const res = await ipc.ocrFrameRect(session.frame_id, {
        x: Math.round(rect.x * scaleX),
        y: Math.round(rect.y * scaleY),
        width: Math.round(rect.w * scaleX),
        height: Math.round(rect.h * scaleY),
      });
      if (liveTextReqRef.current === reqId) {
        setLiveTextData(res);
        setLiveTextLoading(false);
        if (res.blocks.length === 0) {
          showExitWarning("选区内未识别到可选文字");
        }
      }
    } catch (e) {
      if (liveTextReqRef.current === reqId) {
        setLiveTextLoading(false);
        setLiveTextMode(false);
        showExitWarning(`选字识别失败：${String(e)}`);
      }
    }
  };

  const handleRootDoubleClick = (e: React.MouseEvent) => {
    if (
      busy ||
      liveTextMode ||
      !rect ||
      (e.target as HTMLElement).closest(".overlay-toolbar, .overlay-text-input, .live-text-layer, .live-text-popup")
    ) {
      return;
    }
    const lx = e.clientX - rect.x;
    const ly = e.clientY - rect.y;
    const hit = hitTestShape(shapes, lx, ly);
    if (hit && hit.kind === "text") {
      e.preventDefault();
      e.stopPropagation();
      setTextDraft({
        x: hit.x,
        y: hit.y,
        value: hit.text,
        color: hit.color,
        fontSize: hit.fontSize,
        editingId: hit.id,
      });
      requestAnimationFrame(() => {
        textInputRef.current?.focus();
        textInputRef.current?.select();
      });
    }
    // Intentionally do NOT auto-close/commit on double-click when annotations exist (anti-misclick!)
  };

  const handleRootMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (
      busy ||
      (e.target as HTMLElement).closest(
        ".overlay-toolbar, .overlay-text-input, .overlay-hint-pill, .live-text-layer, .live-text-popup"
      )
    ) {
      return;
    }
    if (textDraft) {
      commitTextDraft();
      return;
    }

    const insideRect =
      rect !== null &&
      rect.w > 4 &&
      rect.h > 4 &&
      e.clientX >= rect.x &&
      e.clientX <= rect.x + rect.w &&
      e.clientY >= rect.y &&
      e.clientY <= rect.y + rect.h;

    if (liveTextMode && insideRect) {
      return;
    }

    if (insideRect && rect) {
      const lx = e.clientX - rect.x;
      const ly = e.clientY - rect.y;

      // 0. Check if clicking a resize handle of the currently selected shape!
      if (selectedShapeId) {
        const sel = shapes.find((s) => s.id === selectedShapeId);
        if (sel) {
          const handle = hitTestShapeHandle(sel, lx, ly);
          if (handle) {
            setResizingShape({
              shapeId: sel.id,
              handleId: handle.id,
              origShape: sel,
              origShapes: shapes,
              moved: false,
            });
            return;
          }
        }
      }

      // 1. Check if clicking an existing annotation shape -> select & drag-move it!
      const hit = hitTestShape(shapes, lx, ly);
      if (hit) {
        setSelectedShapeId(hit.id);
        setMovingShape({
          shapeId: hit.id,
          startLx: lx,
          startLy: ly,
          origShapes: shapes,
          moved: false,
        });
        return;
      }

      // Clicking empty area inside selection clears shape selection
      setSelectedShapeId(null);

      // 2. If an annotation tool is active, create a new annotation!
      if (tool !== "none") {
        const preset = SIZE_PRESET_MAP[sizePreset];
        if (tool === "text") {
          e.preventDefault();
          setTextDraft({
            x: lx,
            y: ly,
            value: "",
            color,
            fontSize: preset.fontSize,
          });
          requestAnimationFrame(() => {
            textInputRef.current?.focus();
          });
          return;
        }
        if (tool === "step") {
          const id = `step-${Date.now()}`;
          commitShapesChange([
            ...shapes,
            {
              id,
              kind: "step",
              x: lx,
              y: ly,
              num: nextStepNumber(),
              color,
              radius: preset.stepRadius,
            },
          ]);
          setSelectedShapeId(id);
          return;
        }
        const id = `sh-${Date.now()}`;
        if (tool === "rect") {
          setDraftShape({ id, kind: "rect", x: lx, y: ly, w: 0, h: 0, color, strokeWidth: preset.stroke });
        } else if (tool === "arrow") {
          setDraftShape({ id, kind: "arrow", x1: lx, y1: ly, x2: lx, y2: ly, color, strokeWidth: preset.stroke });
        } else if (tool === "pen") {
          setDraftShape({ id, kind: "pen", points: [{ x: lx, y: ly }], color, strokeWidth: preset.stroke });
        } else if (tool === "magnifier") {
          setDraftShape({ id, kind: "magnifier", cx: lx, cy: ly, radius: 56, zoom: preset.magZoom, color });
        } else if (tool === "mosaic") {
          setDraftShape({ id, kind: "mosaic", x: lx, y: ly, w: 0, h: 0, blockSize: preset.mosaicBlock });
        }
        return;
      }

      // 3. When no annotation tool is active and clicking empty area inside selection -> move selection
      setInteraction({
        kind: "move",
        startX: e.clientX,
        startY: e.clientY,
        orig: { ...rect },
      });
      return;
    }

    // Protect existing annotations from accidental re-selection click outside
    if (shapes.length > 0) {
      setSelectedShapeId(null);
      return;
    }

    // Start fresh capture selection
    const snap = hoveredSnapRect;
    setTool("none");
    setShapes([]);
    setUndoStack([]);
    setRedoStack([]);
    setSelectedShapeId(null);
    setDraftShape(null);
    setInteraction({
      kind: "create",
      startX: e.clientX,
      startY: e.clientY,
      snapCandidate: snap,
      moved: false,
    });
    setRect({ x: e.clientX, y: e.clientY, w: 0, h: 0 });
  };

  const handleRootMouseMove = (e: React.MouseEvent) => {
    setCursor({ x: e.clientX, y: e.clientY });

    if (resizingShape && rect) {
      const lx = e.clientX - rect.x;
      const ly = e.clientY - rect.y;
      if (!resizingShape.moved) {
        setResizingShape({ ...resizingShape, moved: true });
      }
      setShapes(
        resizingShape.origShapes.map((s) =>
          s.id === resizingShape.shapeId
            ? resizeShapeWithHandle(resizingShape.origShape, resizingShape.handleId, lx, ly)
            : s
        )
      );
      return;
    }

    if (movingShape && rect) {
      const lx = e.clientX - rect.x;
      const ly = e.clientY - rect.y;
      const dx = lx - movingShape.startLx;
      const dy = ly - movingShape.startLy;
      if (!movingShape.moved && Math.hypot(dx, dy) > 2) {
        setMovingShape({ ...movingShape, moved: true });
      }
      setShapes(
        movingShape.origShapes.map((s) =>
          s.id === movingShape.shapeId ? translateShape(s, dx, dy) : s
        )
      );
      return;
    }

    if (draftShape && rect) {
      const lx = Math.max(0, Math.min(rect.w, e.clientX - rect.x));
      const ly = Math.max(0, Math.min(rect.h, e.clientY - rect.y));
      if (draftShape.kind === "rect" || draftShape.kind === "mosaic") {
        setDraftShape({ ...draftShape, w: lx - draftShape.x, h: ly - draftShape.y });
      } else if (draftShape.kind === "arrow") {
        setDraftShape({ ...draftShape, x2: lx, y2: ly });
      } else if (draftShape.kind === "pen") {
        const last = draftShape.points[draftShape.points.length - 1];
        if (!last || Math.hypot(lx - last.x, ly - last.y) >= 2.2) {
          setDraftShape({ ...draftShape, points: [...draftShape.points, { x: lx, y: ly }] });
        }
      } else if (draftShape.kind === "magnifier") {
        const dist = Math.hypot(lx - draftShape.cx, ly - draftShape.cy);
        const r = dist < 8 ? 56 : Math.max(24, Math.min(260, dist));
        setDraftShape({ ...draftShape, radius: r });
      }
      return;
    }

    if (!interaction) {
      if (rect && shapes.length > 0) {
        const lx = e.clientX - rect.x;
        const ly = e.clientY - rect.y;
        const inside = lx >= -10 && ly >= -10 && lx <= rect.w + 10 && ly <= rect.h + 10;
        if (inside) {
          if (selectedShapeId) {
            const sel = shapes.find((s) => s.id === selectedShapeId);
            const h = sel ? hitTestShapeHandle(sel, lx, ly) : null;
            if (h) {
              setHoverCursor(h.cursor);
              return;
            }
          }
          if (hitTestShape(shapes, lx, ly)) {
            setHoverCursor("move");
            return;
          }
        }
      }
      if (hoverCursor !== "crosshair") {
        setHoverCursor("crosshair");
      }
      return;
    }

    if (interaction.kind === "create") {
      const dx = Math.abs(e.clientX - interaction.startX);
      const dy = Math.abs(e.clientY - interaction.startY);
      if (!interaction.moved && (dx > 4 || dy > 4)) {
        setInteraction({ ...interaction, moved: true });
      }
      const x = Math.min(interaction.startX, e.clientX);
      const y = Math.min(interaction.startY, e.clientY);
      setRect({ x, y, w: dx, h: dy });
      return;
    }

    if (interaction.kind === "move") {
      const dx = e.clientX - interaction.startX;
      const dy = e.clientY - interaction.startY;
      const nx = Math.max(0, Math.min(window.innerWidth - interaction.orig.w, interaction.orig.x + dx));
      const ny = Math.max(0, Math.min(window.innerHeight - interaction.orig.h, interaction.orig.y + dy));
      setRect({ x: nx, y: ny, w: interaction.orig.w, h: interaction.orig.h });
      return;
    }

    if (interaction.kind === "resize") {
      const dx = e.clientX - interaction.startX;
      const dy = e.clientY - interaction.startY;
      const { orig, handle } = interaction;
      let left = orig.x;
      let top = orig.y;
      let right = orig.x + orig.w;
      let bottom = orig.y + orig.h;

      if (handle.includes("w")) left = Math.min(right - 12, Math.max(0, orig.x + dx));
      if (handle.includes("e")) right = Math.max(left + 12, Math.min(window.innerWidth, orig.x + orig.w + dx));
      if (handle.includes("n")) top = Math.min(bottom - 12, Math.max(0, orig.y + dy));
      if (handle.includes("s")) bottom = Math.max(top + 12, Math.min(window.innerHeight, orig.y + orig.h + dy));

      setRect({ x: left, y: top, w: right - left, h: bottom - top });
    }
  };

  const handleRootMouseUp = () => {
    if (resizingShape) {
      if (resizingShape.moved) {
        commitShapesChange(shapes, resizingShape.origShapes);
      }
      setResizingShape(null);
      return;
    }

    if (movingShape) {
      if (movingShape.moved) {
        commitShapesChange(shapes, movingShape.origShapes);
      }
      setMovingShape(null);
      return;
    }

    if (draftShape) {
      let valid = false;
      if (draftShape.kind === "rect" || draftShape.kind === "mosaic") {
        valid = Math.abs(draftShape.w) > 3 && Math.abs(draftShape.h) > 3;
      } else if (draftShape.kind === "arrow") {
        valid = Math.hypot(draftShape.x2 - draftShape.x1, draftShape.y2 - draftShape.y1) > 4;
      } else if (draftShape.kind === "pen") {
        valid = draftShape.points.length >= 2;
      } else if (draftShape.kind === "magnifier") {
        valid = draftShape.radius >= 20;
      }
      if (valid) {
        commitShapesChange([...shapes, draftShape]);
        setSelectedShapeId(draftShape.id);
      }
      setDraftShape(null);
      return;
    }

    if (interaction) {
      const prevInteraction = interaction;
      setInteraction(null);
      if (prevInteraction.kind === "create") {
        let finalRect = rect;
        if (!prevInteraction.moved && prevInteraction.snapCandidate) {
          finalRect = prevInteraction.snapCandidate;
          setRect(finalRect);
        } else if (!finalRect || finalRect.w <= 6 || finalRect.h <= 6) {
          setRect(null);
          return;
        }

        if (
          session &&
          finalRect &&
          finalRect.w > 12 &&
          finalRect.h > 12 &&
          (session.mode === "image_translate" ||
            session.mode === "ocr" ||
            session.mode === "pin" ||
            session.mode === "selection_ocr")
        ) {
          void commit(session.mode, finalRect);
        }
      }
    }
  };

  const commit = async (
    action: "copy" | "save" | "pin" | "ocr" | "translate" | "image_translate" | "selection_ocr",
    targetRect?: LogicalRect
  ) => {
    const activeRect = targetRect ?? rect;
    if (!session || !activeRect || activeRect.w < 4 || activeRect.h < 4) return;
    saveDraftIfAnnotated();
    setBusy(true);
    const { scaleX, scaleY } = getScale();

    if (action === "save") {
      if (!imgRef.current) {
        setBusy(false);
        return;
      }
      try {
        const pngDataUrl = compositeAnnotatedPng(imgRef.current, activeRect, scaleX, scaleY, shapes);
        const ts = Math.floor(Date.now() / 1000);
        const savedPath = await ipc.savePngWithDialog(
          pngDataUrl,
          `onlytrans-capture-${ts}.png`,
          true
        );
        if (savedPath) {
          setRect(null);
        }
      } catch (err) {
        console.error("[onlytrans] savePngWithDialog failed:", err);
      } finally {
        setBusy(false);
      }
      return;
    }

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
      setRect(null);
    } catch (err) {
      console.error("[onlytrans] captureCommit failed:", err);
    } finally {
      setBusy(false);
    }
  };

  if (!session) {
    return null;
  }

  const hasSelection = rect !== null && rect.w > 2 && rect.h > 2;
  const toolbarWidth = 820;
  const toolbarTop = rect
    ? rect.y + rect.h + 56 <= window.innerHeight
      ? rect.y + rect.h + 10
      : Math.max(12, rect.y - 52)
    : 12;

  const loupeW = 124;
  const loupeH = 150;
  const loupeLeft = cursor
    ? cursor.x + 22 + loupeW > window.innerWidth
      ? cursor.x - loupeW - 18
      : cursor.x + 22
    : 0;
  const loupeTop = cursor
    ? cursor.y + 22 + loupeH > window.innerHeight
      ? cursor.y - loupeH - 18
      : cursor.y + 22
    : 0;

  const handleRootWheel = (e: React.WheelEvent) => {
    if (!selectedShapeId) return;
    const sel = shapes.find((s) => s.id === selectedShapeId);
    if (!sel || sel.kind !== "magnifier") return;
    const delta = e.deltaY < 0 ? 0.25 : -0.25;
    const nextZoom = Math.round(Math.max(1.4, Math.min(5.0, sel.zoom + delta)) * 100) / 100;
    if (nextZoom !== sel.zoom) {
      setShapes(
        shapes.map((s) =>
          s.id === selectedShapeId && s.kind === "magnifier" ? { ...s, zoom: nextZoom } : s
        )
      );
    }
  };

  return (
    <div
      className="overlay-root"
      style={{ cursor: movingShape ? "move" : hoverCursor }}
      onWheel={handleRootWheel}
      onMouseEnter={() => {
        if (imageReady) {
          void getCurrentWindow().setFocus();
        }
      }}
      onMouseDown={handleRootMouseDown}
      onMouseMove={handleRootMouseMove}
      onMouseUp={handleRootMouseUp}
      onDoubleClick={handleRootDoubleClick}
      onContextMenu={(e) => {
        e.preventDefault();
        if (hasSelection) {
          if (shapes.length > 0) {
            cancelCapture(false);
          } else {
            setRect(null);
            setTool("none");
            setSelectedShapeId(null);
            setDraftShape(null);
            setTextDraft(null);
          }
        } else {
          cancelCapture(true);
        }
      }}
    >
      <img
        ref={imgRef}
        src={captureFrameUrl(session.frame_id)}
        crossOrigin="anonymous"
        alt="Frozen screen"
        className="overlay-bg"
        draggable={false}
        onLoad={() => void handleImageLoaded()}
      />

      {exitWarnText && (
        <div className="overlay-warn-pill">{exitWarnText}</div>
      )}

      {imageReady && !hasSelection && (
        <>
          <div className="overlay-dim" />
          <div className="overlay-hint-pill">
            <span>
              {session.mode === "image_translate"
                ? "拖动框选或单击窗口即可翻译 · 右键 / Esc 取消"
                : session.mode === "selection_ocr"
                ? "未直接读到选中文字 · 框选一下立即划词翻译 · 右键 / Esc 取消"
                : session.mode === "pin"
                ? "拖动框选或单击窗口即可贴图（松手即贴） · 右键 / Esc 取消"
                : session.mode === "ocr"
                ? "拖动框选或单击窗口提取文字 · 右键 / Esc 取消"
                : "拖动框选或单击窗口吸附 · C 复制色值 · 右键 / Esc 取消"}
            </span>
            {hasSavedDraft && (
              <button
                type="button"
                className="overlay-restore-btn"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  restoreLastDraft();
                }}
                title="恢复上次带标注的截图草稿 (Ctrl+R)"
              >
                恢复上次标注
              </button>
            )}
          </div>
        </>
      )}

      {imageReady && !hasSelection && hoveredSnapRect && (
        <div
          className="overlay-snap-frame"
          style={{
            left: hoveredSnapRect.x,
            top: hoveredSnapRect.y,
            width: hoveredSnapRect.w,
            height: hoveredSnapRect.h,
          }}
        />
      )}

      {showLoupe && cursor && (
        <div
          className="overlay-loupe"
          style={{ left: loupeLeft, top: loupeTop }}
        >
          <canvas ref={loupeCanvasRef} width={112} height={112} />
          <div className="loupe-meta">
            <span className="loupe-swatch" style={{ backgroundColor: hexColor }} />
            <span className="loupe-hex">{hexColor}</span>
            {rect && rect.w > 2 && (
              <span className="loupe-dim">
                {Math.round(rect.w)}×{Math.round(rect.h)}
              </span>
            )}
          </div>
        </div>
      )}

      {imageReady && hasSelection && rect && (
        <>
          <div
            className={`overlay-selection ${tool === "none" ? "movable" : ""}`}
            style={{
              left: rect.x,
              top: rect.y,
              width: rect.w,
              height: rect.h,
            }}
          >
            <span className="overlay-size-badge">
              {Math.round(rect.w)} × {Math.round(rect.h)}
              {shapes.length > 0 ? ` · ${shapes.length} 标注` : ""}
            </span>

            {tool === "none" && !interaction && shapes.length === 0 && (
              <>
                {HANDLES.map((h) => (
                  <span
                    key={h}
                    className={`resize-handle handle-${h}`}
                    onMouseDown={(e) => startResize(h, e)}
                  />
                ))}
              </>
            )}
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

          {liveTextMode && liveTextData && liveTextData.blocks.length > 0 && (
            <LiveTextLayer
              data={liveTextData}
              containerRect={{
                left: rect.x,
                top: rect.y,
                width: rect.w,
                height: rect.h,
              }}
              onTranslate={(text) => {
                cancelCapture(true);
                void ipc.openSelectionWithText(text);
              }}
              onCopied={() => showExitWarning("已复制选中文字")}
            />
          )}

          {textDraft && (
            <input
              ref={textInputRef}
              autoFocus
              className="overlay-text-input"
              style={{
                left: rect.x + textDraft.x,
                top: rect.y + textDraft.y,
                color: textDraft.color,
                fontSize: `${textDraft.fontSize}px`,
              }}
              value={textDraft.value}
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => setTextDraft({ ...textDraft, value: e.target.value })}
              onKeyDown={(e) => {
                e.stopPropagation();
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

          {!interaction && (
            <div
              className="overlay-toolbar"
              style={{
                left: Math.max(12, Math.min(rect.x, window.innerWidth - toolbarWidth)),
                top: toolbarTop,
              }}
            >
              {/* Annotation tools (compact vector SVG icons) */}
              <div className="toolbar-group">
                <button
                  className={`tb-icon-btn ${tool === "rect" ? "active" : ""}`}
                  onClick={() => setTool((t) => (t === "rect" ? "none" : "rect"))}
                  title="矩形标注 (R)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="4" y="5" width="16" height="14" rx="2" />
                  </svg>
                </button>
                <button
                  className={`tb-icon-btn ${tool === "arrow" ? "active" : ""}`}
                  onClick={() => setTool((t) => (t === "arrow" ? "none" : "arrow"))}
                  title="箭头标注 (A)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="5" y1="19" x2="19" y2="5" />
                    <polyline points="9 5 19 5 19 15" />
                  </svg>
                </button>
                <button
                  className={`tb-icon-btn ${tool === "pen" ? "active" : ""}`}
                  onClick={() => setTool((t) => (t === "pen" ? "none" : "pen"))}
                  title="自由画笔 (P)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 19l7-7 3 3-7 7-3-3z" />
                    <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
                  </svg>
                </button>
                <button
                  className={`tb-icon-btn ${tool === "text" ? "active" : ""}`}
                  onClick={() => setTool((t) => (t === "text" ? "none" : "text"))}
                  title="文字标注 (T · 双击已写文字可二次编辑)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="4 7 4 4 20 4 20 7" />
                    <line x1="9" y1="20" x2="15" y2="20" />
                    <line x1="12" y1="4" x2="12" y2="20" />
                  </svg>
                </button>
                <button
                  className={`tb-icon-btn ${tool === "step" ? "active" : ""}`}
                  onClick={() => setTool((t) => (t === "step" ? "none" : "step"))}
                  title="序号标注 (N · 点击自动递增 1, 2, 3)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M10.5 9.5L12 8v8" />
                  </svg>
                </button>
                <button
                  className={`tb-icon-btn ${tool === "magnifier" ? "active" : ""}`}
                  onClick={() => setTool((t) => (t === "magnifier" ? "none" : "magnifier"))}
                  title="局部放大镜 (L · 拖动放大细节)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="11" cy="11" r="7" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                    <line x1="11" y1="8" x2="11" y2="14" />
                    <line x1="8" y1="11" x2="14" y2="11" />
                  </svg>
                </button>
                <button
                  className={`tb-icon-btn ${tool === "mosaic" ? "active" : ""}`}
                  onClick={() => setTool((t) => (t === "mosaic" ? "none" : "mosaic"))}
                  title="马赛克打码 (M)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="3" width="6" height="6" />
                    <rect x="15" y="3" width="6" height="6" />
                    <rect x="9" y="9" width="6" height="6" />
                    <rect x="3" y="15" width="6" height="6" />
                    <rect x="15" y="15" width="6" height="6" />
                  </svg>
                </button>
              </div>

              <span className="toolbar-sep" />

              {/* Size presets (sm / md / lg) + 5 Color Swatches */}
              <div className="toolbar-group">
                <div className="size-dots" title="粗细 / 字号 / 倍率">
                  {(["sm", "md", "lg"] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`size-dot-btn ${sizePreset === sz ? "active" : ""}`}
                      onClick={() => handleSelectSizePreset(sz)}
                      title={sz === "sm" ? "细 / 小" : sz === "md" ? "中" : "粗 / 大"}
                    >
                      <span className={`size-dot size-${sz}`} />
                    </button>
                  ))}
                </div>
                <div className="color-swatches">
                  {COLORS.map((c) => (
                    <span
                      key={c}
                      className={`swatch ${color === c ? "selected" : ""}`}
                      style={{ backgroundColor: c }}
                      onClick={() => handleSelectColor(c)}
                    />
                  ))}
                </div>
              </div>

              <span className="toolbar-sep" />

              {/* Undo / Redo */}
              <div className="toolbar-group">
                <button
                  className="tb-icon-btn"
                  disabled={undoStack.length === 0}
                  onClick={handleUndo}
                  title="撤销 (Ctrl+Z)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 7v6h6" />
                    <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
                  </svg>
                </button>
                <button
                  className="tb-icon-btn"
                  disabled={redoStack.length === 0}
                  onClick={handleRedo}
                  title="重做 (Ctrl+Y)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 7v6h-6" />
                    <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7" />
                  </svg>
                </button>
              </div>

              <span className="toolbar-sep" />

              {/* Actions */}
              <div className="toolbar-group">
                <button
                  disabled={busy || liveTextLoading}
                  className={liveTextMode ? "active" : ""}
                  onClick={() => void toggleLiveTextMode()}
                  title="图上滑动选字（复制 / 翻译 / 朗读）"
                >
                  {liveTextLoading ? "识别中..." : liveTextMode ? "退出选字" : "选字"}
                </button>
                <button disabled={busy} className="primary" onClick={() => void commit("image_translate")}>
                  {busy ? "处理中..." : "原图翻译"}
                </button>
                <button disabled={busy} onClick={() => void commit("ocr")}>
                  OCR
                </button>
                <button disabled={busy} onClick={() => void commit("pin")}>
                  贴图
                </button>
                <button
                  disabled={busy}
                  onClick={() => {
                    if (!session || !rect || rect.w < 16 || rect.h < 16) return;
                    const { scaleX, scaleY } = getScale();
                    setBusy(true);
                    void ipc
                      .scrollCaptureStart(
                        session.frame_id,
                        {
                          x: Math.round(rect.x * scaleX),
                          y: Math.round(rect.y * scaleY),
                          width: Math.round(rect.w * scaleX),
                          height: Math.round(rect.h * scaleY),
                        },
                        "vertical"
                      )
                      .finally(() => {
                        setBusy(false);
                        setRect(null);
                      });
                  }}
                  title="滚动长截图（支持上下 / 左右自动与手动拼接）"
                >
                  长截图
                </button>
                <button
                  disabled={busy}
                  className="tb-icon-btn"
                  onClick={() => void commit("save")}
                  title="保存为 PNG 文件 (Ctrl+S)"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
                <button disabled={busy} onClick={() => void commit("copy")} title="复制到剪贴板 (Enter)">
                  复制
                </button>
                <button
                  disabled={busy}
                  className="tb-icon-btn tb-close"
                  onClick={() => cancelCapture(false)}
                  title="退出截图 (Esc)"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
