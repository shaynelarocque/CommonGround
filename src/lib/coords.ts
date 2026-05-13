// Web Mercator (EPSG:3857) math + small geometry helpers used by the zone
// overlay. No DOM access; pure functions so they're easy to reason about.

export interface LatLng {
  lat: number;
  lng: number;
}

export interface Viewport {
  center: LatLng;
  zoom: number; // continuous, can be fractional
  width: number;
  height: number;
}

const TILE = 256;

export function latLngToWorld(p: LatLng, zoom: number): { x: number; y: number } {
  const scale = TILE * Math.pow(2, zoom);
  const x = ((p.lng + 180) / 360) * scale;
  const sinLat = Math.sin((p.lat * Math.PI) / 180);
  const y =
    (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

export function worldToLatLng(p: { x: number; y: number }, zoom: number): LatLng {
  const scale = TILE * Math.pow(2, zoom);
  const lng = (p.x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * p.y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat, lng };
}

export function latLngToViewport(p: LatLng, vp: Viewport): { x: number; y: number } {
  const w = latLngToWorld(p, vp.zoom);
  const c = latLngToWorld(vp.center, vp.zoom);
  return { x: w.x - c.x + vp.width / 2, y: w.y - c.y + vp.height / 2 };
}

export function viewportToLatLng(p: { x: number; y: number }, vp: Viewport): LatLng {
  const c = latLngToWorld(vp.center, vp.zoom);
  return worldToLatLng(
    { x: p.x - vp.width / 2 + c.x, y: p.y - vp.height / 2 + c.y },
    vp.zoom,
  );
}

// Parse the "@LAT,LNG,ZOOMz" segment of a Google Maps URL.
// Examples:
//   /maps/@45.4215,-75.6972,15z/...
//   /maps/@45.4215,-75.6972,15.5z/...
//   /maps/@45.36,-75.73,3a,75y,90t/data=...   (Street View — has heading/pitch)
const MAP_VIEW_RE = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)z/;
const SV_VIEW_RE = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)a/;

export function parseMapsUrl(url: string): { center: LatLng; zoom: number } | null {
  const m = url.match(MAP_VIEW_RE) || url.match(SV_VIEW_RE);
  if (!m) return null;
  const lat = parseFloat(m[1]);
  const lng = parseFloat(m[2]);
  const zoom = parseFloat(m[3]);
  if ([lat, lng, zoom].some((n) => Number.isNaN(n))) return null;
  // Street View "a" param is camera height in meters, not zoom — fake a sensible default.
  const isStreetView = SV_VIEW_RE.test(url) && !MAP_VIEW_RE.test(url);
  return { center: { lat, lng }, zoom: isStreetView ? 17 : zoom };
}

// Ray-casting point-in-polygon. polygon is [[lng, lat], ...] (GeoJSON convention).
export function pointInPolygon(p: LatLng, polygon: number[][]): boolean {
  let inside = false;
  const x = p.lng;
  const y = p.lat;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const yi = polygon[i][1];
    const xj = polygon[j][0];
    const yj = polygon[j][1];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

// Centroid of a polygon (used for label placement).
export function polygonCentroid(polygon: number[][]): LatLng {
  if (!polygon.length) return { lat: 0, lng: 0 };
  let lat = 0;
  let lng = 0;
  for (const [pLng, pLat] of polygon) {
    lat += pLat;
    lng += pLng;
  }
  return { lat: lat / polygon.length, lng: lng / polygon.length };
}

// Haversine distance in meters between two lat/lngs.
const EARTH_M = 6_371_000;
export function haversine(a: LatLng, b: LatLng): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.sqrt(x));
}

// Distance from a point to a polyline (min over segments). Uses a flat-earth
// approximation by projecting to local meters around the point — good enough
// for zone-level distances (sub-km).
export function distanceToPolyline(p: LatLng, line: number[][]): number {
  if (line.length < 2) {
    if (!line.length) return Infinity;
    return haversine(p, { lng: line[0][0], lat: line[0][1] });
  }
  const mPerLat = 111_320;
  const mPerLng = 111_320 * Math.cos((p.lat * Math.PI) / 180);
  const projP = { x: 0, y: 0 };
  const proj = (l: { lat: number; lng: number }) => ({
    x: (l.lng - p.lng) * mPerLng,
    y: (l.lat - p.lat) * mPerLat,
  });
  let best = Infinity;
  for (let i = 0; i < line.length - 1; i++) {
    const a = proj({ lng: line[i][0], lat: line[i][1] });
    const b = proj({ lng: line[i + 1][0], lat: line[i + 1][1] });
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq === 0 ? 0 : ((projP.x - a.x) * dx + (projP.y - a.y) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const px = a.x + t * dx;
    const py = a.y + t * dy;
    const dist = Math.hypot(px - projP.x, py - projP.y);
    if (dist < best) best = dist;
  }
  return best;
}
