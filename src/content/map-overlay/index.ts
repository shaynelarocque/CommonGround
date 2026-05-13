// Orchestrator for the Map-mode overlay. Owns the SVG layer, toolbar,
// inspector, and tool state machine. Watches the Maps URL for viewport
// changes (since Google doesn't expose internal map events to us).

import { parseMapsUrl, type Viewport } from "../../lib/coords";
import { listZones, onZonesChanged } from "../../lib/zones";
import { mountSvgLayer, type SvgLayer } from "./svg-layer";
import { mountToolbar, type Toolbar } from "./toolbar";
import { mountInspector, type Inspector } from "./inspector";
import { createToolMachine, type ToolMachine } from "./tools";
import type { BgResponse, ReformSummary } from "../../types";

export interface MapOverlay {
  show(): void;
  hide(): void;
  destroy(): void;
  refresh(): void;
}

const MAP_HOST_SELECTORS = [
  "[aria-roledescription='map']",
  "[role='application'][aria-label='Map']",
  "div[role='region'][aria-label*='Map']",
  // fallback: a div containing many tile-shaped img descendants
];

function findMapContainer(): Element | null {
  for (const sel of MAP_HOST_SELECTORS) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  // Fallback heuristic: largest absolutely-positioned div in the body that
  // contains many img children (tile imagery).
  const all = Array.from(document.querySelectorAll<HTMLElement>("div"));
  let best: HTMLElement | null = null;
  let bestScore = 0;
  for (const d of all) {
    const tiles = d.querySelectorAll('img[src*="tile"]').length + d.querySelectorAll('canvas').length;
    if (tiles < 3) continue;
    const r = d.getBoundingClientRect();
    const score = tiles * r.width * r.height;
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

export function mountMapOverlay(): MapOverlay {
  let mapHost: Element | null = null;
  let svg: SvgLayer | null = null;
  let toolbar: Toolbar | null = null;
  let inspector: Inspector | null = null;
  let tools: ToolMachine | null = null;
  let viewport: Viewport | null = null;
  let visible = false;
  let lastUrl = "";
  let rafHandle: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unsubZones: (() => void) | null = null;

  async function load() {
    if (!svg) return;
    const all = await listZones();
    svg.setZones(all);
    await loadReforms();
  }

  async function loadReforms() {
    if (!svg) return;
    try {
      const r = (await chrome.runtime.sendMessage({ kind: "list-reform-pins" })) as BgResponse<ReformSummary[]>;
      if (r?.ok) svg.setReforms(r.data);
    } catch {
      // SW not warm yet — pins will populate on the next refresh.
    }
  }

  function viewerUrlForReform(r: ReformSummary): string {
    // The cache key encodes preset stem; if it's a zone-prefixed stem, surface
    // it back as a zone-driven reform so the viewer header reads correctly.
    const params = new URLSearchParams({ panoId: r.panoId });
    if (r.presetId.startsWith("zone-")) {
      params.set("presetId", "zone");
      params.set("zoneId", r.presetId.slice("zone-".length));
      params.set("presetLabel", r.address ?? "Saved view");
    } else {
      params.set("presetId", r.presetId);
      params.set("presetLabel", r.presetId);
    }
    return chrome.runtime.getURL(`src/viewer/viewer.html?${params.toString()}`);
  }

  function readViewportFromUrl(): Viewport | null {
    if (!mapHost) return null;
    const parsed = parseMapsUrl(location.href);
    if (!parsed) return null;
    const rect = mapHost.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return { center: parsed.center, zoom: parsed.zoom, width: rect.width, height: rect.height };
  }

  function syncViewport() {
    const vp = readViewportFromUrl();
    if (!vp || !svg) return;
    viewport = vp;
    svg.setViewport(vp);
  }

  function tick() {
    rafHandle = null;
    if (!visible) return;
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      syncViewport();
    }
    rafHandle = requestAnimationFrame(tick);
  }

  function attach() {
    if (!mapHost) mapHost = findMapContainer();
    if (!mapHost) return false;
    svg = mountSvgLayer(mapHost);
    toolbar = mountToolbar(document.body, {
      onSelectTool: (id) => tools!.setTool(id),
      onOpenZoneList: () => inspector!.showZoneList(),
    });
    inspector = mountInspector(document.body, {
      onZoneChanged: () => void load(),
      onClose: () => inspector!.hide(),
    });
    tools = createToolMachine({
      onActiveToolChanged: (id) => {
        toolbar!.setActive(id);
        const drawing = id !== "cursor";
        svg!.setDrawingActive(drawing);
        if (!drawing) svg!.setDraftPolygon(null, "reform");
      },
      onDraftChanged: (pts, type) => svg!.setDraftPolygon(pts, type),
      onZoneCreated: () => {
        void load();
      },
    });

    svg.onZoneClick(async (id) => {
      const all = await listZones();
      const z = all.find((zz) => zz.id === id);
      if (z) {
        svg!.setSelected(id);
        inspector!.showZone(z);
      }
    });
    svg.onReformClick((r) => {
      window.open(viewerUrlForReform(r), "_blank");
    });
    svg.onMapClick((latLng) => tools!.handleMapClick(latLng));

    // Refresh pins when zones change (zone edits often happen alongside reforms).
    unsubZones = onZonesChanged(() => void load());

    // Cursor preview during draw
    svg.root.addEventListener("pointermove", (e) => {
      if (!viewport || !tools || !tools.isDrawing()) return;
      const rect = svg!.root.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const ll = viewportToLatLng(px, py, viewport);
      svg!.setDraftCursor(ll);
    });

    // Keyboard shortcuts: Esc cancels, Enter / double-click finishes.
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("dblclick", onDblClick, true);

    resizeObserver = new ResizeObserver(() => syncViewport());
    resizeObserver.observe(mapHost as Element);

    syncViewport();
    void load();
    rafHandle = requestAnimationFrame(tick);
    return true;
  }

  function detach() {
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("dblclick", onDblClick, true);
    if (rafHandle) cancelAnimationFrame(rafHandle);
    rafHandle = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    unsubZones?.();
    unsubZones = null;
    svg?.destroy();
    toolbar?.destroy();
    inspector?.destroy();
    svg = null;
    toolbar = null;
    inspector = null;
    tools = null;
    viewport = null;
    mapHost = null;
  }

  function onKey(e: KeyboardEvent) {
    if (!tools) return;
    if (e.key === "Escape" && tools.isDrawing()) {
      e.preventDefault();
      tools.cancelDraft();
    } else if (e.key === "Enter" && tools.isDrawing()) {
      e.preventDefault();
      tools.finishDraft();
    }
  }

  function onDblClick(_e: MouseEvent) {
    if (!tools) return;
    if (tools.isDrawing()) tools.finishDraft();
  }

  function viewportToLatLng(x: number, y: number, vp: Viewport) {
    const TILE = 256;
    const scale = TILE * Math.pow(2, vp.zoom);
    const cx = ((vp.center.lng + 180) / 360) * scale;
    const sinCLat = Math.sin((vp.center.lat * Math.PI) / 180);
    const cy = (0.5 - Math.log((1 + sinCLat) / (1 - sinCLat)) / (4 * Math.PI)) * scale;
    const wx = x - vp.width / 2 + cx;
    const wy = y - vp.height / 2 + cy;
    const lng = (wx / scale) * 360 - 180;
    const n = Math.PI - (2 * Math.PI * wy) / scale;
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return { lat, lng };
  }

  function show() {
    if (visible) return;
    visible = true;
    // Map host may not be present yet on first nav into Map mode; retry
    // briefly until it appears.
    if (!attach()) {
      let attempts = 0;
      const retry = () => {
        if (!visible) return;
        if (attach()) return;
        attempts++;
        if (attempts < 10) setTimeout(retry, 250);
      };
      setTimeout(retry, 250);
    }
  }

  function hide() {
    if (!visible) return;
    visible = false;
    detach();
  }

  // External hook so other code can invalidate cached zones (e.g., after
  // saving from a different surface).
  function refresh() {
    void load();
  }

  return { show, hide, destroy: hide, refresh };
}
