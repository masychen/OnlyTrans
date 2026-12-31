import React, { useEffect, useMemo, useRef, useState } from "react";
import { LiveTextResult } from "../lib/ipc";
import { speakText, stopSpeaking } from "../lib/tts";

export interface ContainerRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface LiveTextLayerProps {
  data: LiveTextResult;
  containerRect: ContainerRect;
  onTranslate: (text: string) => void;
  onCopied?: (text: string) => void;
}

interface PopupState {
  text: string;
  x: number;
  y: number;
  placement: "above" | "below";
}

let measureCtx: CanvasRenderingContext2D | null = null;
function measureTextWidth(text: string, fontSize: number): number {
  if (!measureCtx) {
    const c = document.createElement("canvas");
    measureCtx = c.getContext("2d");
  }
  if (!measureCtx) return text.length * fontSize * 0.6;
  measureCtx.font = `400 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
  return measureCtx.measureText(text).width;
}

export function LiveTextLayer({
  data,
  containerRect,
  onTranslate,
  onCopied,
}: LiveTextLayerProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [popup, setPopup] = useState<PopupState | null>(null);
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState(false);

  const imgW = Math.max(1, data.img_width);
  const imgH = Math.max(1, data.img_height);

  const positionedBlocks = useMemo(() => {
    return data.blocks.map((b, idx) => {
      const left = (b.bbox.x / imgW) * containerRect.width;
      const top = (b.bbox.y / imgH) * containerRect.height;
      const width = Math.max(4, (b.bbox.width / imgW) * containerRect.width);
      const height = Math.max(8, (b.bbox.height / imgH) * containerRect.height);
      const fontSize = Math.max(8, Math.round(height * 0.88));
      const naturalW = measureTextWidth(b.text, fontSize);
      const scaleX =
        naturalW > 2
          ? Math.max(0.55, Math.min(1.85, width / naturalW))
          : 1;
      return {
        key: `${idx}-${b.bbox.x}-${b.bbox.y}`,
        text: b.text,
        left,
        top,
        width,
        height,
        fontSize,
        scaleX,
      };
    });
  }, [data.blocks, imgW, imgH, containerRect.width, containerRect.height]);

  const syncSelectionPopup = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !layerRef.current) {
      setPopup(null);
      setCopied(false);
      return;
    }
    const text = sel.toString().replace(/\s*\n\s*/g, "\n").trim();
    if (!text) {
      setPopup(null);
      setCopied(false);
      return;
    }
    const anchorIn = sel.anchorNode ? layerRef.current.contains(sel.anchorNode) : false;
    const focusIn = sel.focusNode ? layerRef.current.contains(sel.focusNode) : false;
    if (!anchorIn && !focusIn) {
      setPopup(null);
      return;
    }
    try {
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width < 1 && rect.height < 1) {
        setPopup(null);
        return;
      }
      const popupW = 196;
      const centerX = rect.left + rect.width / 2;
      const clampedX = Math.max(
        popupW / 2 + 8,
        Math.min(window.innerWidth - popupW / 2 - 8, centerX)
      );
      const placeAbove = rect.top > 48;
      const y = placeAbove
        ? Math.max(8, rect.top - 10)
        : Math.min(window.innerHeight - 44, rect.bottom + 10);
      setPopup({
        text,
        x: clampedX,
        y,
        placement: placeAbove ? "above" : "below",
      });
      setCopied(false);
    } catch {
      setPopup(null);
    }
  };

  useEffect(() => {
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim()) {
        setPopup(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      stopSpeaking();
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (!popup) return;
    try {
      await navigator.clipboard.writeText(popup.text);
      setCopied(true);
      onCopied?.(popup.text);
      window.setTimeout(() => {
        window.getSelection()?.removeAllRanges();
        setPopup(null);
        setCopied(false);
      }, 650);
    } catch {
      // ignore
    }
  };

  const handleTranslate = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (!popup) return;
    const text = popup.text;
    stopSpeaking();
    setSpeaking(false);
    window.getSelection()?.removeAllRanges();
    setPopup(null);
    onTranslate(text);
  };

  const handleSpeak = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (!popup) return;
    if (speaking) {
      stopSpeaking();
      setSpeaking(false);
      return;
    }
    setSpeaking(true);
    speakText(popup.text, () => setSpeaking(false));
  };

  return (
    <>
      <div
        ref={layerRef}
        className="live-text-layer"
        style={{
          left: containerRect.left,
          top: containerRect.top,
          width: containerRect.width,
          height: containerRect.height,
        }}
        onMouseUp={() => {
          requestAnimationFrame(syncSelectionPopup);
        }}
        onDoubleClick={() => {
          requestAnimationFrame(syncSelectionPopup);
        }}
      >
        {positionedBlocks.map((b) => (
          <span
            key={b.key}
            className="live-text-span"
            style={{
              left: b.left,
              top: b.top,
              height: b.height,
              fontSize: `${b.fontSize}px`,
              lineHeight: `${b.height}px`,
              transform: `scaleX(${b.scaleX})`,
            }}
          >
            {b.text}
            {"\n"}
          </span>
        ))}
      </div>

      {popup && (
        <div
          className={`live-text-popup ${popup.placement}`}
          style={{ left: popup.x, top: popup.y }}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <button
            type="button"
            className="lt-btn"
            onClick={(e) => void handleCopy(e)}
            title="复制选中文字 (Ctrl+C)"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          <button
            type="button"
            className="lt-btn primary"
            onClick={handleTranslate}
            title="划词翻译选中文字"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 8l6 6" />
              <path d="M4 14l6-6 2-3" />
              <path d="M2 5h12" />
              <path d="M7 2h1" />
              <path d="M22 22l-5-10-5 10" />
              <path d="M14 18h6" />
            </svg>
            <span>翻译</span>
          </button>
          <button
            type="button"
            className={`lt-btn ${speaking ? "active" : ""}`}
            onClick={handleSpeak}
            title={speaking ? "停止朗读" : "朗读选中文字"}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
              {speaking && <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />}
            </svg>
            <span>{speaking ? "停" : "朗读"}</span>
          </button>
        </div>
      )}
    </>
  );
}
