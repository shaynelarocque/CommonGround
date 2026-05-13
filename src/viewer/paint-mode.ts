// Paint mode for the dual viewer's TODAY pane. The user paints opaque pixels
// into a per-pano "preserve" mask. The mask shows up as a translucent red
// overlay rendered ON TOP of the live Pannellum view — no texture reload, no
// view reset, you can pan freely between strokes.
//
// Two sub-modes:
//   • paint   — pointer events captured for brush; cursor shows brush preview
//   • navigate — pointer events pass through to Pannellum so user can drag-to-look
//
// On exit, the mask is flattened to opaque-only and saved to IndexedDB. The SW
// reads the same store at gen time and passes the composite as OpenAI's `mask`
// form field — opaque pixels are preserved exactly by the model.

import { listLayersForPano, saveLayer, deleteLayer, newLayerId } from "../lib/paint";
import type { PaintLayer } from "../types";

const PRESERVE_LAYER_ID_PREFIX = "preserve-";

// Color used in the on-screen preview overlay. The actual saved mask is
// flattened to plain alpha so the model treats every painted pixel identically.
const OVERLAY_COLOR = "rgba(220, 80, 80, 0.45)";

export type PaintSubMode = "paint" | "navigate";

export interface PaintModeHandle {
  enter(): Promise<void>;
  exit(opts?: { save?: boolean }): Promise<void>;
  isActive(): boolean;
  setBrushRadius(r: number): void;
  setErasing(e: boolean): void;
  setSubMode(mode: PaintSubMode): void;
  getSubMode(): PaintSubMode;
  clear(): void;
  destroy(): void;
}

export interface PaintModeDeps {
  paneEl: HTMLElement;       // .cg-pane wrapping the viewer
  paneViewerEl: HTMLElement; // div Pannellum was mounted into
  panoId: string;
  panoBlob: Blob;            // the equirect we passed to Pannellum
  getViewer: () => any;
}

export async function createPaintMode(deps: PaintModeDeps): Promise<PaintModeHandle> {
  // Decode the source pano to learn its native dimensions — that's the size
  // we paint into (matches what gets sent to OpenAI later).
  const baseImage = await blobToImage(deps.panoBlob);
  const W = baseImage.naturalWidth;
  const H = baseImage.naturalHeight;

  // The off-screen mask canvas. Opaque pixels here = "preserve" later.
  const maskCanvas = document.createElement("canvas");
  maskCanvas.width = W;
  maskCanvas.height = H;
  const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true })!;

  // Cached mask byte buffer for fast sampling during the projection scan.
  // Invalidated whenever the mask changes.
  let cachedMaskData: Uint8ClampedArray | null = null;
  function invalidateMaskCache() { cachedMaskData = null; }
  function getMaskData(): Uint8ClampedArray {
    if (!cachedMaskData) {
      cachedMaskData = maskCtx.getImageData(0, 0, W, H).data;
    }
    return cachedMaskData;
  }

  // Screen-space overlay canvas — shows where the mask is painted, projected
  // through Pannellum's current view. Lives above Pannellum, below the cursor.
  const overlayCanvas = document.createElement("canvas");
  overlayCanvas.className = "cg-paint-overlay";
  overlayCanvas.style.cssText = `
    position: absolute; inset: 0;
    pointer-events: none;
    z-index: 3;
  `;
  overlayCanvas.hidden = true;
  deps.paneEl.appendChild(overlayCanvas);
  const overlayCtx = overlayCanvas.getContext("2d")!;

  // Pointer-event capture surface. Receives clicks only when paint sub-mode is
  // active; in navigate sub-mode it has pointer-events: none so Pannellum gets
  // drag events.
  const captureEl = document.createElement("div");
  captureEl.className = "cg-paint-capture";
  captureEl.style.cssText = `
    position: absolute; inset: 0;
    cursor: crosshair;
    z-index: 4;
    touch-action: none;
  `;
  captureEl.hidden = true;
  deps.paneEl.appendChild(captureEl);

  // Brush cursor preview (drawn in screen coords).
  const cursorCanvas = document.createElement("canvas");
  cursorCanvas.className = "cg-paint-cursor";
  cursorCanvas.style.cssText = `
    position: absolute; inset: 0;
    pointer-events: none;
    z-index: 5;
  `;
  cursorCanvas.hidden = true;
  deps.paneEl.appendChild(cursorCanvas);
  const cursorCtx = cursorCanvas.getContext("2d")!;

  let active = false;
  let subMode: PaintSubMode = "paint";
  let brushRadius = 25; // mask pixels
  let erasing = false;
  let drawing = false;
  let lastPaintPoint: { yaw: number; pitch: number } | null = null;

  // Camera state we sample to detect view changes for the overlay re-render.
  let lastYaw = NaN, lastPitch = NaN, lastHfov = NaN;
  let lastSize = { w: 0, h: 0 };
  let needsOverlayRender = false;

  function syncCanvasSizes() {
    const rect = deps.paneViewerEl.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (overlayCanvas.width !== w) overlayCanvas.width = w;
    if (overlayCanvas.height !== h) overlayCanvas.height = h;
    if (cursorCanvas.width !== w) cursorCanvas.width = w;
    if (cursorCanvas.height !== h) cursorCanvas.height = h;
    if (lastSize.w !== w || lastSize.h !== h) {
      lastSize = { w, h };
      needsOverlayRender = true;
    }
  }

  function clearCursor() {
    cursorCtx.clearRect(0, 0, cursorCanvas.width, cursorCanvas.height);
  }

  function brushScreenRadius(): number {
    const v = deps.getViewer();
    if (!v) return brushRadius;
    const hfov = v.getHfov();
    const screenW = cursorCanvas.width || 1;
    // mask px per yaw degree × yaw degrees per screen px
    const maskPxPerYawDeg = W / 360;
    const yawDegPerScreenPx = hfov / screenW;
    const maskPxPerScreenPx = maskPxPerYawDeg * yawDegPerScreenPx;
    return brushRadius / Math.max(maskPxPerScreenPx, 0.0001);
  }

  function drawCursorAt(screenX: number, screenY: number) {
    syncCanvasSizes();
    clearCursor();
    if (subMode !== "paint") return;
    const r = brushScreenRadius();
    cursorCtx.lineWidth = 1.5;
    cursorCtx.strokeStyle = erasing ? "rgba(255,255,255,0.85)" : "rgba(255, 110, 110, 0.95)";
    cursorCtx.fillStyle = erasing ? "rgba(0,0,0,0)" : "rgba(255, 110, 110, 0.18)";
    cursorCtx.beginPath();
    cursorCtx.arc(screenX, screenY, Math.max(3, r), 0, Math.PI * 2);
    cursorCtx.fill();
    cursorCtx.stroke();
  }

  function eventToYawPitch(e: PointerEvent): { yaw: number; pitch: number } | null {
    const v = deps.getViewer();
    if (!v) return null;
    const coords = v.mouseEventToCoords(e);
    if (!coords) return null;
    const [pitch, yaw] = coords;
    return { yaw, pitch };
  }

  function yawPitchToMaskPx(yaw: number, pitch: number): { x: number; y: number } {
    let yy = yaw;
    while (yy < -180) yy += 360;
    while (yy > 180) yy -= 360;
    const x = ((yy + 180) / 360) * W;
    const y = ((90 - pitch) / 180) * H;
    return { x, y };
  }

  function paintCircleAt(maskX: number, maskY: number) {
    maskCtx.globalCompositeOperation = erasing ? "destination-out" : "source-over";
    maskCtx.fillStyle = "#dc5050";
    maskCtx.beginPath();
    maskCtx.arc(maskX, maskY, brushRadius, 0, Math.PI * 2);
    maskCtx.fill();
    // Equirect wraps horizontally — mirror the brush at the seam so strokes
    // crossing yaw=±180 don't hard-stop at the canvas edge.
    if (maskX - brushRadius < 0) {
      maskCtx.beginPath();
      maskCtx.arc(maskX + W, maskY, brushRadius, 0, Math.PI * 2);
      maskCtx.fill();
    } else if (maskX + brushRadius > W) {
      maskCtx.beginPath();
      maskCtx.arc(maskX - W, maskY, brushRadius, 0, Math.PI * 2);
      maskCtx.fill();
    }
    maskCtx.globalCompositeOperation = "source-over";
    invalidateMaskCache();
    needsOverlayRender = true;
  }

  function paintStroke(from: { yaw: number; pitch: number }, to: { yaw: number; pitch: number }) {
    // Approximate distance in degrees; interpolate so contiguous strokes paint
    // a continuous band rather than discrete dots.
    const dYaw = Math.abs(to.yaw - from.yaw);
    const dPitch = Math.abs(to.pitch - from.pitch);
    const angDist = Math.hypot(dYaw, dPitch);
    const steps = Math.max(1, Math.ceil(angDist * 4));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const yaw = from.yaw + (to.yaw - from.yaw) * t;
      const pitch = from.pitch + (to.pitch - from.pitch) * t;
      const p = yawPitchToMaskPx(yaw, pitch);
      paintCircleAt(p.x, p.y);
    }
  }

  // Backward sample-grid: for each Nth screen pixel, project to a yaw/pitch
  // ray, look up the mask, draw a translucent colored square if painted.
  function renderOverlay() {
    const v = deps.getViewer();
    if (!v) return;
    syncCanvasSizes();
    const sw = overlayCanvas.width;
    const sh = overlayCanvas.height;
    if (sw === 0 || sh === 0) return;

    overlayCtx.clearRect(0, 0, sw, sh);

    const yaw = (v.getYaw() * Math.PI) / 180;
    const pitch = (v.getPitch() * Math.PI) / 180;
    const hfov = (v.getHfov() * Math.PI) / 180;
    // Pannellum vfov approximation (matches their internal calc closely enough).
    const vfov = 2 * Math.atan(Math.tan(hfov / 2) * (sh / sw));
    const tanHfov = Math.tan(hfov / 2);
    const tanVfov = Math.tan(vfov / 2);

    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);

    const data = getMaskData();
    const step = 6;
    for (let py = 0; py < sh; py += step) {
      const yNdc = 1 - (py / (sh / 2));
      const ry = yNdc * tanVfov;
      for (let px = 0; px < sw; px += step) {
        const xNdc = (px / (sw / 2)) - 1;
        const rx = xNdc * tanHfov;
        const rz = -1;
        // normalize ray
        const inv = 1 / Math.sqrt(rx * rx + ry * ry + rz * rz);
        let nx = rx * inv;
        let ny = ry * inv;
        let nz = rz * inv;
        // rotate by pitch around X
        const ny2 = ny * cosP - nz * sinP;
        const nz2 = ny * sinP + nz * cosP;
        ny = ny2; nz = nz2;
        // rotate by yaw around Y
        const nx2 = nx * cosY - nz * sinY;
        const nz3 = nx * sinY + nz * cosY;
        nx = nx2; nz = nz3;
        // ray → yaw/pitch
        const sampleYaw = Math.atan2(nx, -nz);
        const samplePitch = Math.asin(Math.max(-1, Math.min(1, ny)));
        // → mask pixel
        let yyDeg = (sampleYaw * 180) / Math.PI;
        while (yyDeg < -180) yyDeg += 360;
        while (yyDeg > 180) yyDeg -= 360;
        const mx = ((yyDeg + 180) / 360) * W;
        const my = ((90 - (samplePitch * 180) / Math.PI) / 180) * H;
        const ix = Math.min(W - 1, Math.max(0, Math.floor(mx)));
        const iy = Math.min(H - 1, Math.max(0, Math.floor(my)));
        const alpha = data[(iy * W + ix) * 4 + 3];
        if (alpha > 32) {
          overlayCtx.fillStyle = OVERLAY_COLOR;
          overlayCtx.fillRect(px, py, step, step);
        }
      }
    }
  }

  // Animation loop: re-render the overlay only when the camera or mask changed.
  function tick() {
    if (!active) return;
    const v = deps.getViewer();
    if (v) {
      const yaw = v.getYaw();
      const pitch = v.getPitch();
      const hfov = v.getHfov();
      if (yaw !== lastYaw || pitch !== lastPitch || hfov !== lastHfov) {
        lastYaw = yaw; lastPitch = pitch; lastHfov = hfov;
        needsOverlayRender = true;
      }
    }
    if (needsOverlayRender) {
      needsOverlayRender = false;
      renderOverlay();
    }
    requestAnimationFrame(tick);
  }

  function onPointerDown(e: PointerEvent) {
    if (!active || subMode !== "paint" || e.button !== 0) return;
    captureEl.setPointerCapture(e.pointerId);
    const yp = eventToYawPitch(e);
    if (!yp) return;
    drawing = true;
    lastPaintPoint = yp;
    const p = yawPitchToMaskPx(yp.yaw, yp.pitch);
    paintCircleAt(p.x, p.y);
    drawCursorAt(getOffsetX(e), getOffsetY(e));
  }

  function onPointerMove(e: PointerEvent) {
    if (!active) return;
    drawCursorAt(getOffsetX(e), getOffsetY(e));
    if (!drawing || subMode !== "paint") return;
    const yp = eventToYawPitch(e);
    if (!yp) return;
    if (lastPaintPoint) paintStroke(lastPaintPoint, yp);
    lastPaintPoint = yp;
  }

  function onPointerUp(e: PointerEvent) {
    if (!active) return;
    if (drawing) {
      drawing = false;
      lastPaintPoint = null;
    }
    try { captureEl.releasePointerCapture(e.pointerId); } catch {}
  }

  function onPointerLeave() {
    if (!active) return;
    clearCursor();
  }

  function getOffsetX(e: PointerEvent): number {
    const r = captureEl.getBoundingClientRect();
    return e.clientX - r.left;
  }
  function getOffsetY(e: PointerEvent): number {
    const r = captureEl.getBoundingClientRect();
    return e.clientY - r.top;
  }

  captureEl.addEventListener("pointerdown", onPointerDown);
  captureEl.addEventListener("pointermove", onPointerMove);
  captureEl.addEventListener("pointerup", onPointerUp);
  captureEl.addEventListener("pointercancel", onPointerUp);
  captureEl.addEventListener("pointerleave", onPointerLeave);

  // Spacebar held = temporarily switch to navigate (Photoshop convention).
  let spaceWasHeld = false;
  let preSpaceMode: PaintSubMode = "paint";
  function onKeyDown(e: KeyboardEvent) {
    if (!active) return;
    if (e.code === "Space" && !spaceWasHeld) {
      spaceWasHeld = true;
      preSpaceMode = subMode;
      setSubModeInternal("navigate");
    }
  }
  function onKeyUp(e: KeyboardEvent) {
    if (!active) return;
    if (e.code === "Space" && spaceWasHeld) {
      spaceWasHeld = false;
      setSubModeInternal(preSpaceMode);
    }
  }
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("keyup", onKeyUp);

  function setSubModeInternal(mode: PaintSubMode) {
    subMode = mode;
    if (mode === "paint") {
      captureEl.style.pointerEvents = "auto";
      captureEl.style.cursor = "crosshair";
    } else {
      captureEl.style.pointerEvents = "none";
      clearCursor();
    }
  }

  async function loadExistingMask() {
    const layers = await listLayersForPano(deps.panoId);
    maskCtx.clearRect(0, 0, W, H);
    for (const layer of layers) {
      if (layer.type !== "preserve") continue;
      const img = await blobToImage(layer.maskBlob);
      maskCtx.drawImage(img, 0, 0, W, H);
    }
    invalidateMaskCache();
    needsOverlayRender = true;
  }

  function flattenMaskToOpaque(): HTMLCanvasElement {
    const out = document.createElement("canvas");
    out.width = W;
    out.height = H;
    const octx = out.getContext("2d")!;
    octx.drawImage(maskCanvas, 0, 0);
    const data = octx.getImageData(0, 0, W, H);
    for (let i = 0; i < data.data.length; i += 4) {
      const a = data.data[i + 3];
      if (a > 8) {
        data.data[i] = 0;
        data.data[i + 1] = 0;
        data.data[i + 2] = 0;
        data.data[i + 3] = 255;
      } else {
        data.data[i + 3] = 0;
      }
    }
    octx.putImageData(data, 0, 0);
    return out;
  }

  async function persist() {
    const flat = flattenMaskToOpaque();
    const empty = await canvasIsEmpty(flat);
    const layers = await listLayersForPano(deps.panoId);
    const existing = layers.find((l) => l.id.startsWith(PRESERVE_LAYER_ID_PREFIX));
    if (empty) {
      if (existing) await deleteLayer(existing.id);
      return;
    }
    const blob = await canvasToBlob(flat);
    const layer: PaintLayer = existing
      ? { ...existing, maskBlob: blob, width: W, height: H, updatedAt: Date.now() }
      : {
          id: PRESERVE_LAYER_ID_PREFIX + newLayerId(deps.panoId, "preserve").slice(9),
          panoId: deps.panoId,
          type: "preserve",
          label: "Preserve",
          maskBlob: blob,
          width: W,
          height: H,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
    await saveLayer(layer);
  }

  async function enter() {
    if (active) return;
    active = true;
    overlayCanvas.hidden = false;
    cursorCanvas.hidden = false;
    captureEl.hidden = false;
    setSubModeInternal(subMode);
    syncCanvasSizes();
    await loadExistingMask();
    requestAnimationFrame(tick);
  }

  async function exit({ save = true } = {}) {
    if (!active) return;
    active = false;
    overlayCanvas.hidden = true;
    cursorCanvas.hidden = true;
    captureEl.hidden = true;
    clearCursor();
    if (save) await persist();
  }

  function clear() {
    maskCtx.clearRect(0, 0, W, H);
    invalidateMaskCache();
    needsOverlayRender = true;
  }

  function destroy() {
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("keyup", onKeyUp);
    captureEl.remove();
    overlayCanvas.remove();
    cursorCanvas.remove();
  }

  return {
    enter,
    exit,
    isActive: () => active,
    setBrushRadius: (r) => { brushRadius = Math.max(1, r); },
    setErasing: (e) => { erasing = e; },
    setSubMode: (m) => setSubModeInternal(m),
    getSubMode: () => subMode,
    clear,
    destroy,
  };
}

function blobToImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(blob);
  });
}

function canvasToBlob(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    c.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/png");
  });
}

async function canvasIsEmpty(c: HTMLCanvasElement): Promise<boolean> {
  const ctx = c.getContext("2d")!;
  const step = 16;
  for (let y = 0; y < c.height; y += step) {
    const row = ctx.getImageData(0, y, c.width, 1).data;
    for (let x = 3; x < row.length; x += 4 * step) {
      if (row[x] > 8) return false;
    }
  }
  return true;
}
