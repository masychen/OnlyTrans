export type AnnotationTool =
  | "none"
  | "rect"
  | "arrow"
  | "pen"
  | "text"
  | "step"
  | "magnifier"
  | "mosaic";

export type SizePreset = "sm" | "md" | "lg";

export const SIZE_PRESET_MAP: Record<
  SizePreset,
  { stroke: number; fontSize: number; stepRadius: number; mosaicBlock: number; magZoom: number }
> = {
  sm: { stroke: 2, fontSize: 14, stepRadius: 12, mosaicBlock: 8, magZoom: 1.8 },
  md: { stroke: 3.5, fontSize: 18, stepRadius: 15, mosaicBlock: 14, magZoom: 2.2 },
  lg: { stroke: 6, fontSize: 26, stepRadius: 19, mosaicBlock: 22, magZoom: 3.0 },
};

export interface RectShape {
  id: string;
  kind: "rect";
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  strokeWidth: number;
}

export interface ArrowShape {
  id: string;
  kind: "arrow";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  strokeWidth: number;
}

export interface PenShape {
  id: string;
  kind: "pen";
  points: Array<{ x: number; y: number }>;
  color: string;
  strokeWidth: number;
}

export interface TextShape {
  id: string;
  kind: "text";
  x: number;
  y: number;
  text: string;
  color: string;
  fontSize: number;
}

export interface StepShape {
  id: string;
  kind: "step";
  x: number;
  y: number;
  num: number;
  color: string;
  radius: number;
}

export interface MagnifierShape {
  id: string;
  kind: "magnifier";
  cx: number;
  cy: number;
  radius: number;
  zoom: number;
  color: string;
}

export interface MosaicShape {
  id: string;
  kind: "mosaic";
  x: number;
  y: number;
  w: number;
  h: number;
  blockSize: number;
}

export type AnnotationShape =
  | RectShape
  | ArrowShape
  | PenShape
  | TextShape
  | StepShape
  | MagnifierShape
  | MosaicShape;

export interface LogicalRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ShapeHandle {
  id: string;
  x: number;
  y: number;
  cursor: string;
}

export function getShapeHandles(shape: AnnotationShape): ShapeHandle[] {
  switch (shape.kind) {
    case "rect":
    case "mosaic": {
      const b = getShapeBounds(shape);
      const mx = b.x + b.w / 2;
      const my = b.y + b.h / 2;
      return [
        { id: "nw", x: b.x, y: b.y, cursor: "nwse-resize" },
        { id: "n", x: mx, y: b.y, cursor: "ns-resize" },
        { id: "ne", x: b.x + b.w, y: b.y, cursor: "nesw-resize" },
        { id: "e", x: b.x + b.w, y: my, cursor: "ew-resize" },
        { id: "se", x: b.x + b.w, y: b.y + b.h, cursor: "nwse-resize" },
        { id: "s", x: mx, y: b.y + b.h, cursor: "ns-resize" },
        { id: "sw", x: b.x, y: b.y + b.h, cursor: "nesw-resize" },
        { id: "w", x: b.x, y: my, cursor: "ew-resize" },
      ];
    }
    case "arrow":
      return [
        { id: "start", x: shape.x1, y: shape.y1, cursor: "grab" },
        { id: "end", x: shape.x2, y: shape.y2, cursor: "grab" },
      ];
    case "magnifier":
      return [
        { id: "n", x: shape.cx, y: shape.cy - shape.radius, cursor: "ns-resize" },
        { id: "e", x: shape.cx + shape.radius, y: shape.cy, cursor: "ew-resize" },
        { id: "s", x: shape.cx, y: shape.cy + shape.radius, cursor: "ns-resize" },
        { id: "w", x: shape.cx - shape.radius, y: shape.cy, cursor: "ew-resize" },
      ];
    case "pen": {
      const b = getShapeBounds(shape);
      return [
        { id: "nw", x: b.x, y: b.y, cursor: "nwse-resize" },
        { id: "ne", x: b.x + b.w, y: b.y, cursor: "nesw-resize" },
        { id: "se", x: b.x + b.w, y: b.y + b.h, cursor: "nwse-resize" },
        { id: "sw", x: b.x, y: b.y + b.h, cursor: "nesw-resize" },
      ];
    }
    case "text":
    case "step": {
      const b = getShapeBounds(shape);
      return [{ id: "se", x: b.x + b.w, y: b.y + b.h, cursor: "nwse-resize" }];
    }
  }
}

export function hitTestShapeHandle(
  shape: AnnotationShape,
  px: number,
  py: number
): ShapeHandle | null {
  const handles = getShapeHandles(shape);
  for (const h of handles) {
    if (Math.hypot(px - h.x, py - h.y) <= 9) {
      return h;
    }
  }
  return null;
}

export function resizeShapeWithHandle(
  orig: AnnotationShape,
  handleId: string,
  lx: number,
  ly: number
): AnnotationShape {
  switch (orig.kind) {
    case "rect":
    case "mosaic": {
      const b = getShapeBounds(orig);
      let left = b.x;
      let top = b.y;
      let right = b.x + b.w;
      let bottom = b.y + b.h;
      if (handleId.includes("w")) left = Math.min(right - 8, lx);
      if (handleId.includes("e")) right = Math.max(left + 8, lx);
      if (handleId.includes("n")) top = Math.min(bottom - 8, ly);
      if (handleId.includes("s")) bottom = Math.max(top + 8, ly);
      return { ...orig, x: left, y: top, w: right - left, h: bottom - top };
    }
    case "arrow":
      if (handleId === "start") {
        return { ...orig, x1: lx, y1: ly };
      }
      return { ...orig, x2: lx, y2: ly };
    case "magnifier": {
      const r = Math.max(24, Math.min(260, Math.hypot(lx - orig.cx, ly - orig.cy)));
      return { ...orig, radius: r };
    }
    case "pen": {
      const b = getShapeBounds(orig);
      if (b.w < 2 || b.h < 2) return orig;
      let left = b.x;
      let top = b.y;
      let right = b.x + b.w;
      let bottom = b.y + b.h;
      if (handleId.includes("w")) left = Math.min(right - 8, lx);
      if (handleId.includes("e")) right = Math.max(left + 8, lx);
      if (handleId.includes("n")) top = Math.min(bottom - 8, ly);
      if (handleId.includes("s")) bottom = Math.max(top + 8, ly);
      const sx = (right - left) / b.w;
      const sy = (bottom - top) / b.h;
      return {
        ...orig,
        points: orig.points.map((p) => ({
          x: left + (p.x - b.x) * sx,
          y: top + (p.y - b.y) * sy,
        })),
      };
    }
    case "text": {
      const dist = Math.max(12, ly - orig.y);
      const nextFont = Math.round(Math.max(11, Math.min(72, dist / 1.35)));
      return { ...orig, fontSize: nextFont };
    }
    case "step": {
      const r = Math.round(Math.max(10, Math.min(48, Math.hypot(lx - orig.x, ly - orig.y) / 1.2)));
      return { ...orig, radius: r };
    }
  }
}

function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 0.0001) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function estimateTextBox(shape: TextShape): { w: number; h: number } {
  let units = 0;
  for (const ch of shape.text) {
    units += ch.charCodeAt(0) > 127 ? 1.02 : 0.62;
  }
  return {
    w: Math.max(shape.fontSize * 1.2, units * shape.fontSize + 8),
    h: shape.fontSize * 1.35,
  };
}

export function getShapeBounds(shape: AnnotationShape): LogicalRect {
  switch (shape.kind) {
    case "rect":
    case "mosaic": {
      const x = Math.min(shape.x, shape.x + shape.w);
      const y = Math.min(shape.y, shape.y + shape.h);
      return { x, y, w: Math.abs(shape.w), h: Math.abs(shape.h) };
    }
    case "arrow": {
      const x = Math.min(shape.x1, shape.x2);
      const y = Math.min(shape.y1, shape.y2);
      return { x, y, w: Math.abs(shape.x2 - shape.x1), h: Math.abs(shape.y2 - shape.y1) };
    }
    case "pen": {
      if (shape.points.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of shape.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }
    case "text": {
      const { w, h } = estimateTextBox(shape);
      return { x: shape.x, y: shape.y, w, h };
    }
    case "step":
      return {
        x: shape.x - shape.radius,
        y: shape.y - shape.radius,
        w: shape.radius * 2,
        h: shape.radius * 2,
      };
    case "magnifier":
      return {
        x: shape.cx - shape.radius,
        y: shape.cy - shape.radius,
        w: shape.radius * 2,
        h: shape.radius * 2,
      };
  }
}

export function hitTestShape(
  shapes: AnnotationShape[],
  px: number,
  py: number
): AnnotationShape | null {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    switch (s.kind) {
      case "rect": {
        const b = getShapeBounds(s);
        const tol = Math.max(9, s.strokeWidth + 6);
        const nearHoriz =
          px >= b.x - tol &&
          px <= b.x + b.w + tol &&
          (Math.abs(py - b.y) <= tol || Math.abs(py - (b.y + b.h)) <= tol);
        const nearVert =
          py >= b.y - tol &&
          py <= b.y + b.h + tol &&
          (Math.abs(px - b.x) <= tol || Math.abs(px - (b.x + b.w)) <= tol);
        const tinyInside = b.w < 28 && b.h < 28 && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
        if (nearHoriz || nearVert || tinyInside) return s;
        break;
      }
      case "arrow": {
        const tol = Math.max(10, s.strokeWidth + 6);
        if (distToSegment(px, py, s.x1, s.y1, s.x2, s.y2) <= tol) return s;
        break;
      }
      case "pen": {
        const tol = Math.max(10, s.strokeWidth + 6);
        for (let k = 1; k < s.points.length; k++) {
          const p0 = s.points[k - 1];
          const p1 = s.points[k];
          if (distToSegment(px, py, p0.x, p0.y, p1.x, p1.y) <= tol) return s;
        }
        if (s.points.length === 1 && Math.hypot(px - s.points[0].x, py - s.points[0].y) <= tol) {
          return s;
        }
        break;
      }
      case "text": {
        const b = getShapeBounds(s);
        if (px >= b.x - 4 && px <= b.x + b.w + 4 && py >= b.y - 4 && py <= b.y + b.h + 4) {
          return s;
        }
        break;
      }
      case "step": {
        if (Math.hypot(px - s.x, py - s.y) <= s.radius + 5) return s;
        break;
      }
      case "magnifier": {
        if (Math.hypot(px - s.cx, py - s.cy) <= s.radius + 5) return s;
        break;
      }
      case "mosaic": {
        const b = getShapeBounds(s);
        if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) return s;
        break;
      }
    }
  }
  return null;
}

export function translateShape(shape: AnnotationShape, dx: number, dy: number): AnnotationShape {
  switch (shape.kind) {
    case "rect":
    case "mosaic":
    case "text":
    case "step":
      return { ...shape, x: shape.x + dx, y: shape.y + dy };
    case "arrow":
      return {
        ...shape,
        x1: shape.x1 + dx,
        y1: shape.y1 + dy,
        x2: shape.x2 + dx,
        y2: shape.y2 + dy,
      };
    case "pen":
      return {
        ...shape,
        points: shape.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
      };
    case "magnifier":
      return { ...shape, cx: shape.cx + dx, cy: shape.cy + dy };
  }
}

export function applyStyleToShape(
  shape: AnnotationShape,
  opts: { color?: string; sizePreset?: SizePreset }
): AnnotationShape {
  const preset = opts.sizePreset ? SIZE_PRESET_MAP[opts.sizePreset] : null;
  switch (shape.kind) {
    case "rect":
      return {
        ...shape,
        color: opts.color ?? shape.color,
        strokeWidth: preset ? preset.stroke : shape.strokeWidth,
      };
    case "arrow":
      return {
        ...shape,
        color: opts.color ?? shape.color,
        strokeWidth: preset ? preset.stroke : shape.strokeWidth,
      };
    case "pen":
      return {
        ...shape,
        color: opts.color ?? shape.color,
        strokeWidth: preset ? preset.stroke : shape.strokeWidth,
      };
    case "text":
      return {
        ...shape,
        color: opts.color ?? shape.color,
        fontSize: preset ? preset.fontSize : shape.fontSize,
      };
    case "step":
      return {
        ...shape,
        color: opts.color ?? shape.color,
        radius: preset ? preset.stepRadius : shape.radius,
      };
    case "magnifier":
      return {
        ...shape,
        color: opts.color ?? shape.color,
        zoom: preset ? preset.magZoom : shape.zoom,
      };
    case "mosaic":
      return {
        ...shape,
        blockSize: preset ? preset.mosaicBlock : shape.blockSize,
      };
  }
}

/**
 * Draw pixelation (mosaic) directly from the underlying source image into `ctx`.
 */
function drawMosaicShape(
  ctx: CanvasRenderingContext2D,
  sourceImg: HTMLImageElement,
  crop: LogicalRect,
  shape: MosaicShape,
  scaleX: number,
  scaleY: number,
  renderScale: number
) {
  const rx = Math.min(shape.x, shape.x + shape.w);
  const ry = Math.min(shape.y, shape.y + shape.h);
  const rw = Math.abs(shape.w);
  const rh = Math.abs(shape.h);
  if (rw < 2 || rh < 2) return;

  const block = Math.max(4, shape.blockSize);
  const cols = Math.max(1, Math.ceil(rw / block));
  const rows = Math.max(1, Math.ceil(rh / block));

  const tiny = document.createElement("canvas");
  tiny.width = cols;
  tiny.height = rows;
  const tctx = tiny.getContext("2d");
  if (!tctx) return;

  const sx = (crop.x + rx) * scaleX;
  const sy = (crop.y + ry) * scaleY;
  const sw = rw * scaleX;
  const sh = rh * scaleY;
  tctx.drawImage(sourceImg, sx, sy, sw, sh, 0, 0, cols, rows);

  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(
    tiny,
    0,
    0,
    cols,
    rows,
    rx * renderScale,
    ry * renderScale,
    rw * renderScale,
    rh * renderScale
  );
  ctx.restore();
}

function drawMagnifierShape(
  ctx: CanvasRenderingContext2D,
  sourceImg: HTMLImageElement,
  crop: LogicalRect,
  shape: MagnifierShape,
  scaleX: number,
  scaleY: number,
  renderScale: number
) {
  const r = Math.max(16, shape.radius);
  const dstCx = shape.cx * renderScale;
  const dstCy = shape.cy * renderScale;
  const dstR = r * renderScale;

  const srcR = (r / shape.zoom) * scaleX;
  const srcCx = (crop.x + shape.cx) * scaleX;
  const srcCy = (crop.y + shape.cy) * scaleY;

  ctx.save();
  // Drop shadow outside circle
  ctx.shadowColor = "rgba(0, 0, 0, 0.48)";
  ctx.shadowBlur = 14 * renderScale;
  ctx.shadowOffsetY = 4 * renderScale;
  ctx.beginPath();
  ctx.arc(dstCx, dstCy, dstR, 0, Math.PI * 2);
  ctx.fillStyle = "#0b0f1a";
  ctx.fill();
  ctx.restore();

  // Clip magnified source pixels inside circle
  ctx.save();
  ctx.beginPath();
  ctx.arc(dstCx, dstCy, dstR, 0, Math.PI * 2);
  ctx.clip();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    sourceImg,
    srcCx - srcR,
    srcCy - srcR,
    srcR * 2,
    srcR * 2,
    dstCx - dstR,
    dstCy - dstR,
    dstR * 2,
    dstR * 2
  );
  ctx.restore();

  // Crisp double ring border
  ctx.save();
  ctx.beginPath();
  ctx.arc(dstCx, dstCy, dstR, 0, Math.PI * 2);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
  ctx.lineWidth = 3 * renderScale;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(dstCx, dstCy, dstR + 1.5 * renderScale, 0, Math.PI * 2);
  ctx.strokeStyle = shape.color;
  ctx.lineWidth = 1.5 * renderScale;
  ctx.stroke();
  ctx.restore();
}

function drawArrowShape(
  ctx: CanvasRenderingContext2D,
  shape: ArrowShape,
  renderScale: number
) {
  const x1 = shape.x1 * renderScale;
  const y1 = shape.y1 * renderScale;
  const x2 = shape.x2 * renderScale;
  const y2 = shape.y2 * renderScale;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 3) return;

  const angle = Math.atan2(dy, dx);
  const lw = shape.strokeWidth * renderScale;
  const headLen = Math.max(12 * renderScale, lw * 4.2);
  const headAngle = Math.PI / 7;

  ctx.save();
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const shaftEndX = x2 - Math.cos(angle) * (headLen * 0.72);
  const shaftEndY = y2 - Math.sin(angle) * (headLen * 0.72);

  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(shaftEndX, shaftEndY);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(
    x2 - headLen * Math.cos(angle - headAngle),
    y2 - headLen * Math.sin(angle - headAngle)
  );
  ctx.lineTo(
    x2 - headLen * Math.cos(angle + headAngle),
    y2 - headLen * Math.sin(angle + headAngle)
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawPenShape(
  ctx: CanvasRenderingContext2D,
  shape: PenShape,
  renderScale: number
) {
  if (shape.points.length === 0) return;
  ctx.save();
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = shape.strokeWidth * renderScale;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (shape.points.length === 1) {
    ctx.beginPath();
    ctx.arc(
      shape.points[0].x * renderScale,
      shape.points[0].y * renderScale,
      (shape.strokeWidth * renderScale) / 2,
      0,
      Math.PI * 2
    );
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(shape.points[0].x * renderScale, shape.points[0].y * renderScale);
  for (let i = 1; i < shape.points.length - 1; i++) {
    const midX = ((shape.points[i].x + shape.points[i + 1].x) / 2) * renderScale;
    const midY = ((shape.points[i].y + shape.points[i + 1].y) / 2) * renderScale;
    ctx.quadraticCurveTo(
      shape.points[i].x * renderScale,
      shape.points[i].y * renderScale,
      midX,
      midY
    );
  }
  const last = shape.points[shape.points.length - 1];
  ctx.lineTo(last.x * renderScale, last.y * renderScale);
  ctx.stroke();
  ctx.restore();
}

function drawStepShape(
  ctx: CanvasRenderingContext2D,
  shape: StepShape,
  renderScale: number
) {
  const cx = shape.x * renderScale;
  const cy = shape.y * renderScale;
  const r = shape.radius * renderScale;

  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.42)";
  ctx.shadowBlur = 6 * renderScale;
  ctx.shadowOffsetY = 2 * renderScale;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = shape.color;
  ctx.fill();
  ctx.lineWidth = 2 * renderScale;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
  ctx.stroke();
  ctx.restore();

  ctx.save();
  const fontSize = Math.round(r * 1.15);
  ctx.font = `700 ${fontSize}px "Segoe UI", -apple-system, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = shape.color.toLowerCase() === "#ffffff" ? "#111827" : "#ffffff";
  ctx.fillText(String(shape.num), cx, cy + 0.5 * renderScale);
  ctx.restore();
}

export function renderAnnotations(
  ctx: CanvasRenderingContext2D,
  sourceImg: HTMLImageElement,
  crop: LogicalRect,
  scaleX: number,
  scaleY: number,
  shapes: AnnotationShape[],
  renderScale = 1,
  selectedShapeId?: string | null
) {
  for (const shape of shapes) {
    if (shape.kind === "mosaic") {
      drawMosaicShape(ctx, sourceImg, crop, shape, scaleX, scaleY, renderScale);
    } else if (shape.kind === "magnifier") {
      drawMagnifierShape(ctx, sourceImg, crop, shape, scaleX, scaleY, renderScale);
    } else if (shape.kind === "rect") {
      const rx = Math.min(shape.x, shape.x + shape.w) * renderScale;
      const ry = Math.min(shape.y, shape.y + shape.h) * renderScale;
      const rw = Math.abs(shape.w) * renderScale;
      const rh = Math.abs(shape.h) * renderScale;
      ctx.save();
      ctx.strokeStyle = shape.color;
      ctx.lineWidth = shape.strokeWidth * renderScale;
      ctx.lineJoin = "round";
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    } else if (shape.kind === "arrow") {
      drawArrowShape(ctx, shape, renderScale);
    } else if (shape.kind === "pen") {
      drawPenShape(ctx, shape, renderScale);
    } else if (shape.kind === "step") {
      drawStepShape(ctx, shape, renderScale);
    } else if (shape.kind === "text") {
      if (!shape.text.trim()) continue;
      ctx.save();
      const fontPx = Math.round(shape.fontSize * renderScale);
      ctx.font = `600 ${fontPx}px "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif`;
      ctx.textBaseline = "top";
      ctx.lineWidth = Math.max(2, 3 * renderScale);
      ctx.strokeStyle = "rgba(0, 0, 0, 0.58)";
      ctx.fillStyle = shape.color;
      ctx.strokeText(shape.text, shape.x * renderScale, shape.y * renderScale);
      ctx.fillText(shape.text, shape.x * renderScale, shape.y * renderScale);
      ctx.restore();
    }

    // Draw subtle selection highlight box + resize control handles ONLY on live overlay
    if (selectedShapeId && shape.id === selectedShapeId) {
      const b = getShapeBounds(shape);
      const pad = 4 * renderScale;
      ctx.save();
      ctx.setLineDash([4 * renderScale, 3 * renderScale]);
      ctx.strokeStyle = "rgba(129, 156, 255, 0.92)";
      ctx.lineWidth = 1.4 * renderScale;
      ctx.strokeRect(
        b.x * renderScale - pad,
        b.y * renderScale - pad,
        b.w * renderScale + pad * 2,
        b.h * renderScale + pad * 2
      );
      ctx.restore();

      const handles = getShapeHandles(shape);
      for (const h of handles) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(h.x * renderScale, h.y * renderScale, 4.5 * renderScale, 0, Math.PI * 2);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.lineWidth = 2 * renderScale;
        ctx.strokeStyle = "#5c7cfa";
        ctx.stroke();
        ctx.restore();
      }
    }
  }
}

/**
 * Composite the cropped source image and all vector annotations at 1:1 physical pixel resolution
 * and return a PNG data URL for lossless clipboard copy, pinning, or saving.
 */
export function compositeAnnotatedPng(
  sourceImg: HTMLImageElement,
  crop: LogicalRect,
  scaleX: number,
  scaleY: number,
  shapes: AnnotationShape[]
): string {
  const outW = Math.max(1, Math.round(crop.w * scaleX));
  const outH = Math.max(1, Math.round(crop.h * scaleY));
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  ctx.drawImage(
    sourceImg,
    Math.round(crop.x * scaleX),
    Math.round(crop.y * scaleY),
    outW,
    outH,
    0,
    0,
    outW,
    outH
  );

  renderAnnotations(ctx, sourceImg, crop, scaleX, scaleY, shapes, scaleX, null);
  return canvas.toDataURL("image/png");
}
