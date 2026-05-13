// Synced dual Pannellum viewer. Reads target pano + preset from URL params,
// fetches the equirectangular "before" via the Tile API directly, then runs the
// reform via the SW. The loading overlay is a recipe + progress bar — no
// generic spinner — so the wait surfaces what's actually being assembled.

import type { BgMessage, BgResponse, ReformResult } from "../types";
import { fetchPanoEquirectangular, getPanoMetadata } from "../lib/streetview";
import { getReform } from "../lib/cache";
import { fragmentsForPreset } from "../lib/presets";
import { fragmentsForLockedZone, fragmentsForRules, getZone } from "../lib/zones";
import { createPaintMode, type PaintModeHandle } from "./paint-mode";

const GOOGLE_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;

declare const pannellum: any;

type Pov = { yaw: number; pitch: number; hfov: number };

let realViewer: any = null;
let reformViewer: any = null;
let lastSync: Pov | null = null;
let suppressUntil = 0;
let activeViewer: "real" | "reform" | null = null;

const realDiv = document.getElementById("cg-real")!;
const realPane = document.getElementById("cg-pane-real")!;
const reformDiv = document.getElementById("cg-reform")!;
const overlay = document.getElementById("cg-reform-overlay")!;
const status = document.getElementById("cg-status")!;
const back = document.getElementById("cg-back") as HTMLButtonElement;
const regen = document.getElementById("cg-regen") as HTMLButtonElement;
const paintToggleBtn = document.getElementById("cg-paint-toggle") as HTMLButtonElement;
const paintToolbar = document.getElementById("cg-paint-toolbar") as HTMLDivElement;
const brushSizeInput = document.getElementById("cg-brush-size") as HTMLInputElement;
const eraserBtn = document.getElementById("cg-eraser") as HTMLButtonElement;
const clearBtn = document.getElementById("cg-clear") as HTMLButtonElement;
const paintDoneBtn = document.getElementById("cg-paint-done") as HTMLButtonElement;
const modePaintBtn = document.getElementById("cg-mode-paint") as HTMLButtonElement;
const modeNavBtn = document.getElementById("cg-mode-navigate") as HTMLButtonElement;
const panoLabel = document.getElementById("cg-pano-id")!;
const presetLabelEl = document.getElementById("cg-preset-label")!;
const titleEl = document.getElementById("cg-loading-title")!;
const recipeEl = document.getElementById("cg-recipe") as HTMLOListElement;
const progressBar = document.getElementById("cg-progress-bar") as HTMLDivElement;
const progressMeta = document.getElementById("cg-progress-meta") as HTMLDivElement;

const params = new URLSearchParams(location.search);
const panoId = params.get("panoId") ?? "";
const presetId = (params.get("presetId") ?? "missing-middle") as any;
const zoneId = params.get("zoneId") ?? undefined;
const customPrompt = params.get("customPrompt") ?? "";
const presetLabel = params.get("presetLabel") ?? presetId;
const paintOnly = params.get("paint") === "1";
const embedded = params.get("embedded") === "1";
const startYaw = params.has("startYaw") ? parseFloat(params.get("startYaw")!) : 0;
const startPitch = params.has("startPitch") ? parseFloat(params.get("startPitch")!) : 0;
const startFov = params.has("startFov") ? parseFloat(params.get("startFov")!) : 100;

panoLabel.textContent = panoId;
presetLabelEl.textContent = paintOnly ? "paint preserve regions" : presetLabel;
if (paintOnly) document.body.classList.add("cg-paint-only");
if (embedded) document.body.classList.add("cg-embedded");

function makeViewer(container: HTMLElement, panorama: string, side: "real" | "reform") {
  // For paint-only embedded mode, start at Maps' current view direction so the
  // user lands looking exactly where they were a moment ago in Street View.
  // pannellumYaw = mapsHeading - panoHeading (mod 360, into [-180, 180]).
  const useEmbeddedPov = paintOnly && embedded && side === "real";
  const initialYaw = useEmbeddedPov
    ? (((startYaw - panoHeading) + 540) % 360) - 180
    : 0;
  const v = pannellum.viewer(container, {
    type: "equirectangular",
    panorama,
    autoLoad: true,
    showZoomCtrl: false,
    showFullscreenCtrl: false,
    compass: side === "real",
    hfov: useEmbeddedPov ? Math.max(50, Math.min(120, startFov)) : 100,
    minHfov: 50,
    maxHfov: 120,
    pitch: useEmbeddedPov ? Math.max(-90, Math.min(90, startPitch)) : 0,
    yaw: initialYaw,
    haov: 360,
    vaov: 180,
    backgroundColor: [0, 0, 0],
  });
  for (const ev of ["mousedown", "touchstart", "wheel"]) {
    container.addEventListener(ev, () => { activeViewer = side; }, { passive: true });
  }
  return v;
}

function tickSync() {
  const src = activeViewer === "reform" ? reformViewer : activeViewer === "real" ? realViewer : null;
  const dst = activeViewer === "reform" ? realViewer : activeViewer === "real" ? reformViewer : null;
  if (src && dst && performance.now() > suppressUntil) {
    const pov: Pov = { yaw: src.getYaw(), pitch: src.getPitch(), hfov: src.getHfov() };
    if (
      !lastSync ||
      pov.yaw !== lastSync.yaw ||
      pov.pitch !== lastSync.pitch ||
      pov.hfov !== lastSync.hfov
    ) {
      suppressUntil = performance.now() + 16;
      dst.setYaw(pov.yaw, false);
      dst.setPitch(pov.pitch, false);
      dst.setHfov(pov.hfov, false);
      lastSync = pov;
    }
  }
  requestAnimationFrame(tickSync);
}
requestAnimationFrame(tickSync);

// --- Loading overlay: recipe + progress ---

let recipeTimers: number[] = [];
let progressTimer: number | null = null;
let progressStart = 0;
let progressEstimate = 70_000; // ms — calibrated below from history

function setRecipe(fragments: string[]) {
  for (const t of recipeTimers) clearTimeout(t);
  recipeTimers = [];
  recipeEl.innerHTML = "";
  fragments.forEach((f, i) => {
    const li = document.createElement("li");
    li.textContent = f;
    recipeEl.appendChild(li);
    // Reveal on a stagger so the user feels things being added one at a time.
    const t = window.setTimeout(() => li.classList.add("in"), 350 + i * 600);
    recipeTimers.push(t);
  });
}

function startProgress(estimateMs: number) {
  stopProgress();
  progressEstimate = estimateMs;
  progressStart = performance.now();
  progressBar.style.transition = "none";
  progressBar.style.width = "0%";
  // Force reflow so the next transition takes effect.
  void progressBar.offsetWidth;
  progressBar.style.transition = "width 0.4s linear";
  const tick = () => {
    const elapsed = performance.now() - progressStart;
    // Asymptote at 92% — leave headroom for the actual finish.
    const pct = Math.min(92, (elapsed / progressEstimate) * 100);
    progressBar.style.width = `${pct}%`;
    const remaining = Math.max(0, Math.ceil((progressEstimate - elapsed) / 1000));
    progressMeta.textContent = elapsed < progressEstimate
      ? `~${remaining}s remaining`
      : "wrapping up…";
    progressTimer = window.setTimeout(tick, 500);
  };
  tick();
}

function finishProgress() {
  stopProgress();
  progressBar.style.transition = "width 0.4s ease-out";
  progressBar.style.width = "100%";
  progressMeta.textContent = "done";
}

function stopProgress() {
  if (progressTimer != null) {
    clearTimeout(progressTimer);
    progressTimer = null;
  }
}

function showLoading(opts: { title: string; fragments: string[]; estimateMs: number }) {
  titleEl.textContent = opts.title;
  status.textContent = "";
  setRecipe(opts.fragments);
  startProgress(opts.estimateMs);
  overlay.hidden = false;
}

function hideLoading() {
  finishProgress();
  // Brief beat so the user sees 100% before fade.
  window.setTimeout(() => { overlay.hidden = true; }, 250);
}

function showError(message: string) {
  stopProgress();
  for (const t of recipeTimers) clearTimeout(t);
  recipeTimers = [];
  status.textContent = message;
  overlay.hidden = false;
}

// --- Estimate based on cache history ---

async function estimateGenerationMs(): Promise<number> {
  // Default estimate; override if we ever instrument actual durations.
  return 70_000;
}

// --- SW message helper with cold-boot retry ---

async function send<T>(msg: BgMessage): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = (await chrome.runtime.sendMessage(msg)) as BgResponse<T>;
      if (!r.ok) throw new Error(r.error);
      return r.data;
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (attempt === 0 && /message channel closed|Receiving end does not exist/i.test(m)) {
        await new Promise((res) => setTimeout(res, 250));
        continue;
      }
      throw e;
    }
  }
  throw new Error("unreachable");
}

let panoBlob: Blob | null = null;
let paintMode: PaintModeHandle | null = null;
// Compass heading the source pano's "natural front" (equirect center) points
// toward. Used to translate between Pannellum yaw and Maps URL heading.
let panoHeading = 0;

async function loadBefore() {
  if (!GOOGLE_KEY) throw new Error("Missing VITE_GOOGLE_MAPS_API_KEY in .env");
  // Fetch metadata first so we know the pano's compass orientation. Cheap
  // and concurrent with the tile fetch since both share the same session.
  void getPanoMetadata(GOOGLE_KEY, panoId)
    .then((meta) => { panoHeading = meta.heading ?? 0; })
    .catch(() => {});
  const blob = await fetchPanoEquirectangular(GOOGLE_KEY, panoId);
  panoBlob = blob;
  const url = URL.createObjectURL(blob);
  realViewer?.destroy();
  realViewer = makeViewer(realDiv, url, "real");
  // If we got metadata after the makeViewer call set yaw to 0, re-orient now
  // so the embedded paint view actually starts where the user was looking.
  if (paintOnly && embedded && panoHeading !== 0) {
    realViewer?.setYaw(((startYaw - panoHeading) + 540) % 360 - 180, false);
  }
  await initPaintMode();
}

async function initPaintMode() {
  if (paintMode || !panoBlob) return;
  paintMode = await createPaintMode({
    paneEl: realPane,
    paneViewerEl: realDiv,
    panoId,
    panoBlob,
    getViewer: () => realViewer,
  });
}

async function resolveFragmentsAndTitle(): Promise<{ title: string; fragments: string[] }> {
  // Zone-driven path: read the actual zone from chrome.storage and assemble
  // human-readable rule fragments.
  if (zoneId) {
    const zone = await getZone(zoneId);
    if (zone) {
      const title = `Reforming · ${zone.label}`;
      const fragments = zone.type === "locked"
        ? fragmentsForLockedZone(zone)
        : fragmentsForRules(zone.rules);
      return { title, fragments };
    }
  }
  // Preset path.
  const fragments = fragmentsForPreset(presetId, customPrompt);
  return { title: `Reforming · ${presetLabel}`, fragments };
}

async function loadAfter(opts: { regenerate?: boolean } = {}) {
  const { title, fragments } = await resolveFragmentsAndTitle();
  const estimateMs = await estimateGenerationMs();
  showLoading({
    title: opts.regenerate ? `Regenerating · ${title.replace(/^Reforming · /, "")}` : title,
    fragments,
    estimateMs,
  });
  try {
    const r = await send<ReformResult>({
      kind: "reform",
      payload: { panoId, presetId, zoneId, customPrompt, regenerate: opts.regenerate },
    });
    if (r.zoneLabel) presetLabelEl.textContent = `zone: ${r.zoneLabel}`;
    const cached = await getReform(r.cacheKey);
    if (!cached) throw new Error("reform completed but cache lookup failed");
    const url = URL.createObjectURL(cached.afterPng);
    reformViewer?.destroy();
    reformViewer = makeViewer(reformDiv, url, "reform");
    hideLoading();
    if (r.fromCache) {
      const flash = document.createElement("div");
      flash.textContent = "from cache";
      Object.assign(flash.style, {
        position: "absolute", top: "14px", right: "14px",
        background: "rgba(232,192,125,0.15)", color: "#e8c07d",
        padding: "4px 8px", borderRadius: "4px", fontSize: "11px",
        letterSpacing: "0.08em", textTransform: "uppercase",
        pointerEvents: "none", zIndex: "5",
      });
      reformDiv.parentElement?.appendChild(flash);
      setTimeout(() => flash.remove(), 1800);
    }
  } catch (e) {
    showError(`Error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

back.addEventListener("click", () => {
  if (window.parent !== window) {
    parent.postMessage({ kind: "cg-close" }, "*");
  } else if (history.length > 1) {
    history.back();
  } else {
    window.close();
  }
});
regen.addEventListener("click", () => {
  void loadAfter({ regenerate: true });
});

// --- Paint mode wiring ---

function setPaintActiveStyle(active: boolean) {
  paintToggleBtn.classList.toggle("active", active);
  paintToggleBtn.textContent = active ? "Painting…" : "Paint";
  paintToolbar.hidden = !active;
}

paintToggleBtn.addEventListener("click", async () => {
  if (!paintMode) return;
  if (paintMode.isActive()) {
    await paintMode.exit({ save: true });
    setPaintActiveStyle(false);
  } else {
    await paintMode.enter();
    setPaintActiveStyle(true);
  }
});
paintDoneBtn.addEventListener("click", async () => {
  if (!paintMode || !paintMode.isActive()) return;
  // Capture the camera state BEFORE exit destroys the viewer instance.
  // Translate Pannellum yaw → real compass heading using the pano's stored
  // heading: compassHeading = pannellumYaw + panoHeading (mod 360).
  const finalView = realViewer
    ? {
        yaw: ((realViewer.getYaw() + panoHeading) % 360 + 360) % 360,
        pitch: realViewer.getPitch(),
        hfov: realViewer.getHfov(),
      }
    : undefined;
  await paintMode.exit({ save: true });
  setPaintActiveStyle(false);
  if (paintOnly) {
    // Paint-first flow: closing paint returns to the map so the user can pick
    // a preset and trigger the actual reform with the new mask in place.
    // Also pass the final paint orientation so Maps' Street View pans to
    // match the view the user ended on.
    if (window.parent !== window) parent.postMessage({ kind: "cg-close", finalView }, "*");
    else window.close();
  }
});
brushSizeInput.addEventListener("input", () => {
  paintMode?.setBrushRadius(Number(brushSizeInput.value));
});
eraserBtn.addEventListener("click", () => {
  const next = eraserBtn.dataset.active !== "true";
  eraserBtn.dataset.active = String(next);
  eraserBtn.classList.toggle("active", next);
  paintMode?.setErasing(next);
});
clearBtn.addEventListener("click", () => {
  if (!paintMode) return;
  if (!confirm("Clear all painted regions for this pano?")) return;
  paintMode.clear();
});
modePaintBtn.addEventListener("click", () => {
  paintMode?.setSubMode("paint");
  modePaintBtn.classList.add("active");
  modeNavBtn.classList.remove("active");
});
modeNavBtn.addEventListener("click", () => {
  paintMode?.setSubMode("navigate");
  modePaintBtn.classList.remove("active");
  modeNavBtn.classList.add("active");
});

async function autoEnterPaintMode() {
  // Wait until paint mode is wired up (loadBefore creates it after fetching the pano).
  for (let i = 0; i < 60 && !paintMode; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (paintMode && !paintMode.isActive()) {
    await paintMode.enter();
    setPaintActiveStyle(true);
  }
}

if (!panoId) {
  showError("Missing panoId in URL");
} else {
  void loadBefore().catch((e) => showError(`Failed to load pano: ${e.message}`));
  if (paintOnly) {
    // Paint-first flow: skip the reform call, drop straight into paint mode
    // so the user can mark preserve regions before the very first generation.
    regen.hidden = true;
    void autoEnterPaintMode();
  } else {
    void loadAfter();
  }
}
