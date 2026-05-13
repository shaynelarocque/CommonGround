// Per-pano paint layers. The user paints opaque pixels into a layer's mask;
// at reform time the SW composites all layers for the current pano into a
// single PNG mask and passes it to OpenAI's images/edits endpoint as the
// `mask` form field — opaque pixels are preserved exactly, transparent
// pixels are open for editing.

import { openDb, PAINT_LAYERS } from "./cache";
import type { PaintLayer, PaintLayerType } from "../types";

export async function listLayersForPano(panoId: string): Promise<PaintLayer[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PAINT_LAYERS, "readonly");
    const idx = tx.objectStore(PAINT_LAYERS).index("panoId");
    const req = idx.getAll(panoId);
    req.onsuccess = () =>
      resolve((req.result as PaintLayer[]).sort((a, b) => a.createdAt - b.createdAt));
    req.onerror = () => reject(req.error);
  });
}

export async function saveLayer(layer: PaintLayer): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PAINT_LAYERS, "readwrite");
    tx.objectStore(PAINT_LAYERS).put({ ...layer, updatedAt: Date.now() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteLayer(id: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PAINT_LAYERS, "readwrite");
    tx.objectStore(PAINT_LAYERS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function newLayerId(panoId: string, type: PaintLayerType): string {
  return `${type}-${panoId.slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

// Composite a list of paint-layer masks into a single PNG suitable for OpenAI.
// Caller specifies output size; layers are scaled if needed (in practice they
// match the equirect dims used at paint time).
export async function compositeLayers(
  layers: PaintLayer[],
  outWidth: number,
  outHeight: number,
): Promise<Blob | null> {
  if (!layers.length) return null;
  const canvas = new OffscreenCanvas(outWidth, outHeight);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("OffscreenCanvas 2d context unavailable");
  // Start fully transparent — every pixel is editable until a layer says otherwise.
  ctx.clearRect(0, 0, outWidth, outHeight);
  for (const layer of layers) {
    const bitmap = await createImageBitmap(layer.maskBlob);
    // Scale layer mask to output dims if needed; usually they match.
    ctx.drawImage(bitmap, 0, 0, outWidth, outHeight);
    bitmap.close();
  }
  return canvas.convertToBlob({ type: "image/png" });
}

// Stable hash of the composite mask bytes — used to invalidate the reform
// cache whenever a paint stroke changes.
export async function hashBlob(blob: Blob | null): Promise<string> {
  if (!blob) return "no-mask";
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Quick check: does the composite mask have any opaque pixels at all? If not,
// it's effectively a no-op and we shouldn't bother sending it.
export async function maskHasOpaquePixels(blob: Blob | null): Promise<boolean> {
  if (!blob) return false;
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  // Sample sparsely — full scan of 2048×1024 is wasteful for a yes/no check.
  const step = 16;
  for (let y = 0; y < canvas.height; y += step) {
    const row = ctx.getImageData(0, y, canvas.width, 1).data;
    for (let x = 3; x < row.length; x += 4 * step) {
      if (row[x] > 8) return true;
    }
  }
  return false;
}
