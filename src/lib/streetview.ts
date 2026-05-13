// Street View pano fetch + equirectangular stitch via Google Map Tiles API.
// Docs: https://developers.google.com/maps/documentation/tile/streetview
//
// Flow:
//   1. createSession (mapType=streetview) → session token
//   2. GET metadata?panoId=… → imageHeight/Width, tileHeight/Width per zoom
//   3. GET tiles/{z}/{x}/{y}?panoId=… for every (x,y)
//   4. Stitch tiles into a single equirectangular bitmap (OffscreenCanvas)

const TILE_BASE = "https://tile.googleapis.com/v1";

interface SessionResponse {
  session: string;
  expiry: string;
  tileWidth: number;
  tileHeight: number;
  imageFormat: string;
}

interface AddressComponent {
  longName: string;
  shortName: string;
  types: string[];
}

export interface PanoMetadata {
  panoId: string;
  imageHeight: number;
  imageWidth: number;
  tileHeight: number;
  tileWidth: number;
  lat: number;
  lng: number;
  /** Compass heading (0-360°) the camera was facing when capturing — i.e. the
   *  real-world direction at the equirect's "natural front". Pannellum's yaw=0
   *  shows whatever sits at the equirect center, so to map between Pannellum
   *  yaw and compass heading you do: compassHeading = pannellumYaw + heading. */
  heading?: number;
  tilt?: number;
  roll?: number;
  date?: string;
  addressComponents?: AddressComponent[];
}

let cachedSession: { token: string; expiresAt: number } | null = null;

async function getSession(apiKey: string): Promise<string> {
  const now = Date.now();
  if (cachedSession && cachedSession.expiresAt - 60_000 > now) {
    return cachedSession.token;
  }
  const res = await fetch(`${TILE_BASE}/createSession?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mapType: "streetview",
      language: "en-US",
      region: "US",
    }),
  });
  if (!res.ok) {
    throw new Error(`createSession ${res.status}: ${await res.text()}`);
  }
  const data = (await res.json()) as SessionResponse;
  // Expiry from API is a unix-seconds string per docs.
  const expiresAt = Number(data.expiry) * 1000 || now + 30 * 60_000;
  cachedSession = { token: data.session, expiresAt };
  return data.session;
}

export async function getPanoMetadata(apiKey: string, panoId: string): Promise<PanoMetadata> {
  const session = await getSession(apiKey);
  const url = `${TILE_BASE}/streetview/metadata?session=${session}&key=${apiKey}&panoId=${encodeURIComponent(panoId)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`metadata ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as PanoMetadata;
}

export async function fetchPanoEquirectangular(
  apiKey: string,
  panoId: string,
  zoom = 2,
): Promise<Blob> {
  const session = await getSession(apiKey);
  const meta = await getPanoMetadata(apiKey, panoId);

  // Equirectangular panos are 2:1 (width:height). At each zoom level the grid
  // doubles per axis: z=0 → 1×1, z=1 → 2×1, z=2 → 4×2, z=3 → 8×4, etc.
  // We tolerate 404s defensively in case the pano has a non-standard grid.
  const cols = Math.pow(2, zoom);
  const rows = Math.max(1, Math.pow(2, zoom - 1));

  const canvas = new OffscreenCanvas(cols * meta.tileWidth, rows * meta.tileHeight);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("OffscreenCanvas 2d context unavailable");

  const fetches: Promise<void>[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const url = `${TILE_BASE}/streetview/tiles/${zoom}/${x}/${y}?session=${session}&key=${apiKey}&panoId=${encodeURIComponent(panoId)}`;
      fetches.push(
        fetch(url).then(async (r) => {
          if (r.status === 404) return; // outside grid — leave that region black
          if (!r.ok) throw new Error(`tile ${zoom}/${x}/${y} ${r.status}`);
          const bitmap = await createImageBitmap(await r.blob());
          ctx.drawImage(bitmap, x * meta.tileWidth, y * meta.tileHeight);
          bitmap.close();
        }),
      );
    }
  }
  await Promise.all(fetches);

  return canvas.convertToBlob({ type: "image/png" });
}

// Parse pano ID from a Google Maps URL when in Street View mode.
// Example pattern: ".../data=!3m6!1e1!3m4!1s<PANO_ID>!2e0!7i…!8i…"
// Pano IDs are 22+ chars, hyphen/underscore-safe base64-ish strings.
const PANO_RE = /!1s([A-Za-z0-9_-]{16,})/;
export function panoIdFromMapsUrl(url: string): string | null {
  const m = url.match(PANO_RE);
  return m ? m[1] : null;
}
