// Cube-face projection for equirectangular panoramas.
//
// Single-pass equirect AI editing drifts horizontally — the model treats the
// 2:1 image as a flat canvas with no compass anchor and freely shifts content
// along the x-axis. Splitting into cube faces fixes this because each face is
// a standard 90° perspective image with a fixed orientation: a face that
// represents "front" can't have its content drift into "right" because they're
// separate API calls.
//
// We edit only the four horizontal faces (front, right, back, left). The top
// and bottom faces are mostly sky / ground-just-below-camera and rarely contain
// the building detail that matters for urbanism reform; we sample them from
// the original equirect during recomposition so they pass through untouched.
//
// Conventions:
//   • theta = atan2(rx, -rz) so theta=0 corresponds to ray (0, 0, -1) which is
//     the +front direction. Same convention as Pannellum's getYaw().
//   • Equirect x = 0 maps to theta = -π (back/left edge of pano); x = W maps
//     to theta = +π. Center column (x = W/2) is the front (theta = 0).
//   • Equirect y = 0 is the top (phi = +π/2), y = H is the bottom (phi = -π/2).
//   • Cube face local axes: x rightward, y upward, looking down -z.

export type FaceId = "front" | "right" | "back" | "left" | "top" | "bottom";

export const HORIZONTAL_FACES: FaceId[] = ["front", "right", "back", "left"];

interface PixelBuffer {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

// Bilinear sample with horizontal wrap (for equirect) and vertical clamp.
function sampleEquirect(src: PixelBuffer, x: number, y: number): [number, number, number, number] {
  let xi = x;
  while (xi < 0) xi += src.width;
  while (xi >= src.width) xi -= src.width;
  const yi = Math.max(0, Math.min(src.height - 1.0001, y));

  const x0 = Math.floor(xi);
  const x1 = (x0 + 1) % src.width;
  const y0 = Math.floor(yi);
  const y1 = Math.min(src.height - 1, y0 + 1);
  const fx = xi - x0;
  const fy = yi - y0;

  const i00 = (y0 * src.width + x0) * 4;
  const i10 = (y0 * src.width + x1) * 4;
  const i01 = (y1 * src.width + x0) * 4;
  const i11 = (y1 * src.width + x1) * 4;

  const r = lerp(lerp(src.data[i00], src.data[i10], fx), lerp(src.data[i01], src.data[i11], fx), fy);
  const g = lerp(lerp(src.data[i00 + 1], src.data[i10 + 1], fx), lerp(src.data[i01 + 1], src.data[i11 + 1], fx), fy);
  const b = lerp(lerp(src.data[i00 + 2], src.data[i10 + 2], fx), lerp(src.data[i01 + 2], src.data[i11 + 2], fx), fy);
  const a = lerp(lerp(src.data[i00 + 3], src.data[i10 + 3], fx), lerp(src.data[i01 + 3], src.data[i11 + 3], fx), fy);
  return [r, g, b, a];
}

// Bilinear sample with edge clamp (for face textures, no wrap).
function sampleFace(src: PixelBuffer, x: number, y: number): [number, number, number, number] {
  const xi = Math.max(0, Math.min(src.width - 1.0001, x));
  const yi = Math.max(0, Math.min(src.height - 1.0001, y));
  const x0 = Math.floor(xi);
  const y0 = Math.floor(yi);
  const x1 = Math.min(src.width - 1, x0 + 1);
  const y1 = Math.min(src.height - 1, y0 + 1);
  const fx = xi - x0;
  const fy = yi - y0;

  const i00 = (y0 * src.width + x0) * 4;
  const i10 = (y0 * src.width + x1) * 4;
  const i01 = (y1 * src.width + x0) * 4;
  const i11 = (y1 * src.width + x1) * 4;

  const r = lerp(lerp(src.data[i00], src.data[i10], fx), lerp(src.data[i01], src.data[i11], fx), fy);
  const g = lerp(lerp(src.data[i00 + 1], src.data[i10 + 1], fx), lerp(src.data[i01 + 1], src.data[i11 + 1], fx), fy);
  const b = lerp(lerp(src.data[i00 + 2], src.data[i10 + 2], fx), lerp(src.data[i01 + 2], src.data[i11 + 2], fx), fy);
  const a = lerp(lerp(src.data[i00 + 3], src.data[i10 + 3], fx), lerp(src.data[i01 + 3], src.data[i11 + 3], fx), fy);
  return [r, g, b, a];
}

// Ray pointing from the camera through the (u, v) point on the cube face,
// where (u, v) ∈ [-1, 1]. Returned ray is unnormalized; length doesn't matter.
function rayForFace(face: FaceId, u: number, v: number): [number, number, number] {
  switch (face) {
    case "front":  return [u, v, -1];
    case "right":  return [1, v, u];
    case "back":   return [-u, v, 1];
    case "left":   return [-1, v, -u];
    case "top":    return [u, 1, -v];
    case "bottom": return [u, -1, v];
  }
}

async function blobToPixels(blob: Blob): Promise<PixelBuffer> {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  return { data: data.data, width: bitmap.width, height: bitmap.height };
}

async function pixelsToBlob(buf: PixelBuffer, type: string = "image/png"): Promise<Blob> {
  const canvas = new OffscreenCanvas(buf.width, buf.height);
  const ctx = canvas.getContext("2d")!;
  const data = ctx.createImageData(buf.width, buf.height);
  data.data.set(buf.data);
  ctx.putImageData(data, 0, 0);
  return canvas.convertToBlob({ type });
}

// Project an equirectangular image onto a single cube face.
export async function equirectToFace(
  equirectBlob: Blob,
  face: FaceId,
  faceSize: number,
): Promise<Blob> {
  const eq = await blobToPixels(equirectBlob);
  const out = new Uint8ClampedArray(faceSize * faceSize * 4);
  const half = faceSize / 2;

  for (let y = 0; y < faceSize; y++) {
    const v = (half - y) / half;
    for (let x = 0; x < faceSize; x++) {
      const u = (x - half) / half;
      const [rx, ry, rz] = rayForFace(face, u, v);
      const len = Math.sqrt(rx * rx + ry * ry + rz * rz);
      const nx = rx / len;
      const ny = ry / len;
      const nz = rz / len;

      const theta = Math.atan2(nx, -nz);
      const phi = Math.asin(Math.max(-1, Math.min(1, ny)));
      const eqX = ((theta + Math.PI) / (2 * Math.PI)) * eq.width;
      const eqY = ((Math.PI / 2 - phi) / Math.PI) * eq.height;

      const [r, g, b, a] = sampleEquirect(eq, eqX, eqY);
      const idx = (y * faceSize + x) * 4;
      out[idx] = r;
      out[idx + 1] = g;
      out[idx + 2] = b;
      out[idx + 3] = a;
    }
  }

  return pixelsToBlob({ data: out, width: faceSize, height: faceSize });
}

// Recompose four edited horizontal cube faces into an equirect. Pixels whose
// rays hit top or bottom are sampled from the source equirect (passes through
// untouched).
export async function facesToEquirect(opts: {
  faces: Partial<Record<FaceId, Blob>>;
  fallbackEquirect: Blob;
  width: number;
  height: number;
}): Promise<Blob> {
  const decoded: Partial<Record<FaceId, PixelBuffer>> = {};
  for (const [name, blob] of Object.entries(opts.faces)) {
    if (!blob) continue;
    decoded[name as FaceId] = await blobToPixels(blob);
  }
  const fallback = await blobToPixels(opts.fallbackEquirect);
  const out = new Uint8ClampedArray(opts.width * opts.height * 4);

  for (let y = 0; y < opts.height; y++) {
    const phi = Math.PI / 2 - (y / opts.height) * Math.PI;
    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);
    for (let x = 0; x < opts.width; x++) {
      const theta = (x / opts.width) * 2 * Math.PI - Math.PI;
      const rx = cosPhi * Math.sin(theta);
      const ry = sinPhi;
      const rz = -cosPhi * Math.cos(theta);

      const ax = Math.abs(rx);
      const ay = Math.abs(ry);
      const az = Math.abs(rz);

      let face: FaceId;
      let u: number;
      let v: number;
      if (az >= ax && az >= ay) {
        if (rz <= 0) { face = "front"; u = rx / -rz; v = ry / -rz; }
        else         { face = "back";  u = -rx / rz; v = ry / rz; }
      } else if (ax >= ay) {
        if (rx > 0) { face = "right"; u = rz / rx;   v = ry / rx; }
        else        { face = "left";  u = -rz / -rx; v = ry / -rx; }
      } else {
        if (ry > 0) { face = "top";    u = rx / ry;  v = -rz / ry; }
        else        { face = "bottom"; u = rx / -ry; v = rz / -ry; }
      }

      const faceImg = decoded[face];
      let r: number, g: number, b: number, a: number;
      if (faceImg) {
        const fx = ((u + 1) / 2) * faceImg.width;
        const fy = ((1 - v) / 2) * faceImg.height;
        const sample = sampleFace(faceImg, fx, fy);
        r = sample[0]; g = sample[1]; b = sample[2]; a = sample[3];
      } else {
        // Top / bottom pass through from the source pano.
        const sample = sampleEquirect(fallback, x, y);
        r = sample[0]; g = sample[1]; b = sample[2]; a = sample[3];
      }
      const idx = (y * opts.width + x) * 4;
      out[idx] = r;
      out[idx + 1] = g;
      out[idx + 2] = b;
      out[idx + 3] = a;
    }
  }

  return pixelsToBlob({ data: out, width: opts.width, height: opts.height });
}

// Per-face human-readable directional anchor for prompts. The model uses these
// labels to know what "this image" represents.
export const FACE_DESCRIPTIONS: Record<FaceId, string> = {
  front: "the FORWARD-facing perspective view from the camera (compass-relative)",
  right: "the RIGHT-facing perspective view (90° clockwise from the forward direction)",
  back:  "the REAR-facing perspective view (180° from the forward direction)",
  left:  "the LEFT-facing perspective view (90° counter-clockwise from the forward direction)",
  top:   "the upward-facing perspective view",
  bottom:"the downward-facing perspective view",
};
