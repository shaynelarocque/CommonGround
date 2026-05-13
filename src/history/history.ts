import { listAllReforms, type CachedReform } from "../lib/cache";
import { PRESETS } from "../lib/presets";

const GOOGLE_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;

function fmtRelative(ts: number): string {
  const diff = (Date.now() - ts) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function presetLabel(id: string): string {
  return PRESETS.find((p) => p.id === id)?.label ?? id;
}

function buildStaticMapUrl(reforms: CachedReform[]): string | null {
  const located = reforms.filter((r) => typeof r.lat === "number" && typeof r.lng === "number");
  if (!located.length || !GOOGLE_KEY) return null;
  const markers = located
    .map((r) => `markers=color:0xc98c3c%7C${r.lat},${r.lng}`)
    .join("&");
  // size capped at 640×400 free tier; we'll request 2x density for crispness.
  return `https://maps.googleapis.com/maps/api/staticmap?size=640x240&scale=2&maptype=roadmap&${markers}&key=${GOOGLE_KEY}`;
}

function viewerHrefFor(r: CachedReform): string {
  const params = new URLSearchParams({
    panoId: r.panoId,
    presetId: r.presetId,
    presetLabel: presetLabel(r.presetId),
  });
  return chrome.runtime.getURL(`src/viewer/viewer.html?${params.toString()}`);
}

function renderCard(r: CachedReform): HTMLElement {
  const a = document.createElement("a");
  a.className = "cg-card";
  a.href = viewerHrefFor(r);

  const thumb = document.createElement("div");
  thumb.className = "cg-thumb";
  const img = document.createElement("img");
  img.src = URL.createObjectURL(r.afterPng);
  img.alt = "Reformed panorama";
  thumb.appendChild(img);
  const badge = document.createElement("div");
  badge.className = "cg-thumb-badge";
  badge.textContent = presetLabel(r.presetId);
  thumb.appendChild(badge);
  a.appendChild(thumb);

  const meta = document.createElement("div");
  meta.className = "cg-meta";
  const addr = document.createElement("div");
  addr.className = "cg-address";
  addr.textContent = r.address || "(unknown address)";
  meta.appendChild(addr);

  const pano = document.createElement("div");
  pano.className = "cg-pano-id";
  pano.textContent = r.panoId;
  meta.appendChild(pano);

  const dates = document.createElement("div");
  dates.className = "cg-dates";
  dates.innerHTML = `
    <span>reformed <strong>${fmtRelative(r.createdAt)}</strong></span>
    ${r.captureDate ? `<span>captured <strong>${r.captureDate}</strong></span>` : ""}
  `;
  meta.appendChild(dates);

  a.appendChild(meta);
  return a;
}

(async function main() {
  const grid = document.getElementById("cg-grid")!;
  const empty = document.getElementById("cg-empty")!;
  const count = document.getElementById("cg-count")!;
  const mapWrap = document.getElementById("cg-map") as HTMLElement;
  const mapImg = document.getElementById("cg-map-img") as HTMLImageElement;

  const all = (await listAllReforms()).sort((a, b) => b.createdAt - a.createdAt);
  count.textContent = `${all.length} reform${all.length === 1 ? "" : "s"}`;

  if (!all.length) {
    empty.hidden = false;
    return;
  }

  const mapUrl = buildStaticMapUrl(all);
  if (mapUrl) {
    mapImg.src = mapUrl;
    // If Maps Static API isn't enabled on the project, the request returns a
    // small error PNG. We can't reliably detect that — the "(map unavailable)"
    // hint is good enough for a debug build.
    mapImg.onerror = () => { mapWrap.hidden = true; };
    mapWrap.hidden = false;
  }

  for (const r of all) grid.appendChild(renderCard(r));
})();
