import { panoIdFromMapsUrl } from "../lib/streetview";
import { PRESETS } from "../lib/presets";
import { mountMapOverlay, type MapOverlay } from "./map-overlay";
import type { BgResponse, ReformPresetId, ReformSummary, ZonesAtPanoResult } from "../types";

const ROOT_ID = "commonground-root";
const FRAME_ID = "commonground-viewer-frame";

function isInStreetView(): boolean {
  return panoIdFromMapsUrl(location.href) !== null;
}

let mapOverlay: MapOverlay | null = null;

interface PanelState {
  selected: ReformPresetId | "zone";
  zoneId: string | null;
  customPrompt: string;
}

function ensureStreetViewUI() {
  if (document.getElementById(ROOT_ID)) return;
  const root = document.createElement("div");
  root.id = ROOT_ID;
  root.innerHTML = `
    <button class="cg-fab" id="cg-fab" title="Reimagine this street with CommonGround">
      Reform this view
    </button>
    <aside class="cg-panel" id="cg-panel" hidden>
      <header>
        <strong>CommonGround</strong>
        <button class="cg-close" id="cg-close" aria-label="Close">×</button>
      </header>
      <div class="cg-presets" id="cg-presets"></div>
      <textarea
        id="cg-custom"
        class="cg-custom"
        placeholder="Describe the reform yourself…"
        rows="4"
        hidden
      ></textarea>
      <button class="cg-go" id="cg-go">Reform this view</button>
      <button class="cg-paint" id="cg-paint">🖌 Paint preserve regions first</button>
      <div class="cg-status" id="cg-status"></div>
      <a class="cg-history-link" id="cg-history-link" target="_blank">View history</a>
    </aside>
  `;
  document.body.appendChild(root);

  const presetsEl = root.querySelector<HTMLDivElement>("#cg-presets")!;
  const fab = root.querySelector<HTMLButtonElement>("#cg-fab")!;
  const panel = root.querySelector<HTMLElement>("#cg-panel")!;
  const closeBtn = root.querySelector<HTMLButtonElement>("#cg-close")!;
  const goBtn = root.querySelector<HTMLButtonElement>("#cg-go")!;
  const statusEl = root.querySelector<HTMLDivElement>("#cg-status")!;
  const customEl = root.querySelector<HTMLTextAreaElement>("#cg-custom")!;
  const historyLink = root.querySelector<HTMLAnchorElement>("#cg-history-link")!;
  historyLink.href = chrome.runtime.getURL("src/history/history.html");

  const state: PanelState = { selected: "missing-middle", zoneId: null, customPrompt: "" };

  // Build a single dropdown picker that holds all preset choices — including
  // the zone-derived preset (if applicable) at the top. Collapses to one row
  // showing the current selection; expand to pick a different one.
  function renderPresets(
    zoneOptions: ZonesAtPanoResult["zoneOptions"],
    priorReforms: ReformSummary[],
  ) {
    presetsEl.innerHTML = "";

    // Section 1: priors banner + 1-3 quick links
    if (priorReforms.length) {
      const note = document.createElement("div");
      note.className = "cg-prior-banner";
      note.textContent =
        priorReforms.length === 1
          ? "✨ You've envisioned this view before"
          : `✨ You've envisioned this view ${priorReforms.length} times`;
      presetsEl.appendChild(note);
      for (const r of priorReforms.slice(0, 3)) {
        const btn = document.createElement("a");
        btn.className = "cg-prior-link";
        btn.target = "_blank";
        const label = r.presetId.startsWith("zone-") ? `Zone reform · ${r.address ?? "saved"}` : prettyPreset(r.presetId);
        const ts = relativeTime(r.createdAt);
        btn.innerHTML = `<strong>${escapeText(label)}</strong><span>${ts}</span>`;
        btn.href = priorViewerHref(r);
        presetsEl.appendChild(btn);
      }
    }

    // Section 2: zone banner (informational, the dropdown holds the zone option)
    if (zoneOptions.length) {
      const banner = document.createElement("div");
      banner.className = "cg-zone-banner";
      banner.textContent =
        zoneOptions.length === 1
          ? "📍 This pano is inside a zone you painted"
          : `📍 This pano is inside ${zoneOptions.length} zones you painted`;
      presetsEl.appendChild(banner);
    }

    // Section 3: preset picker (single tap-to-expand row)
    const picker = document.createElement("div");
    picker.className = "cg-picker";
    picker.innerHTML = `
      <button class="cg-picker-trigger" id="cg-picker-trigger" type="button" aria-expanded="false">
        <span class="cg-picker-current" id="cg-picker-current">—</span>
        <svg class="cg-picker-chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path d="M7 10l5 5 5-5z" fill="currentColor"/>
        </svg>
      </button>
      <ul class="cg-picker-menu" id="cg-picker-menu" hidden role="listbox"></ul>
    `;
    presetsEl.appendChild(picker);

    const trigger = picker.querySelector<HTMLButtonElement>("#cg-picker-trigger")!;
    const menu = picker.querySelector<HTMLUListElement>("#cg-picker-menu")!;

    function makeOption(label: string, blurb: string, onSelect: () => void, opts: { zone?: boolean; id: string }) {
      const li = document.createElement("li");
      li.className = "cg-picker-option" + (opts.zone ? " cg-picker-option--zone" : "");
      li.dataset.optionId = opts.id;
      li.setAttribute("role", "option");
      li.innerHTML = `<strong>${escapeText(label)}</strong><span>${escapeText(blurb)}</span>`;
      li.addEventListener("click", () => {
        onSelect();
        closeMenu();
      });
      return li;
    }

    // Zone-derived option(s) at the top
    for (const zo of zoneOptions) {
      menu.appendChild(
        makeOption(
          zo.label,
          `From your zone — preset: ${zo.presetId}`,
          () => selectPreset("zone", zo.zoneId, zo.label),
          { zone: true, id: `zone:${zo.zoneId}` },
        ),
      );
    }
    if (zoneOptions.length) {
      const sep = document.createElement("li");
      sep.className = "cg-picker-sep";
      sep.textContent = "Or pick a one-off preset";
      menu.appendChild(sep);
    }
    // One-off presets
    for (const p of PRESETS) {
      menu.appendChild(
        makeOption(p.label, p.blurb, () => selectPreset(p.id, null, p.label), { id: `preset:${p.id}` }),
      );
    }

    function openMenu() {
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      trigger.classList.add("cg-picker-trigger--open");
      // First-frame focus for keyboard nav
      const first = menu.querySelector<HTMLLIElement>(".cg-picker-option");
      first?.focus?.();
    }
    function closeMenu() {
      menu.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      trigger.classList.remove("cg-picker-trigger--open");
    }
    function toggleMenu() {
      if (menu.hidden) openMenu(); else closeMenu();
    }
    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleMenu();
    });
    // Click anywhere else closes the menu
    document.addEventListener("click", (e) => {
      if (menu.hidden) return;
      if (!picker.contains(e.target as Node)) closeMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !menu.hidden) closeMenu();
    });

    // Initial selection: zone wins, otherwise default preset
    if (zoneOptions.length) {
      selectPreset("zone", zoneOptions[0].zoneId, zoneOptions[0].label);
    } else {
      const defaultPreset = PRESETS[0];
      selectPreset(defaultPreset.id, null, defaultPreset.label);
    }
  }

  function priorViewerHref(r: ReformSummary): string {
    const params = new URLSearchParams({ panoId: r.panoId });
    if (r.presetId.startsWith("zone-")) {
      params.set("presetId", "zone");
      params.set("zoneId", r.presetId.slice("zone-".length));
      params.set("presetLabel", r.address ?? "Saved view");
    } else {
      params.set("presetId", r.presetId);
      params.set("presetLabel", prettyPreset(r.presetId));
    }
    return chrome.runtime.getURL(`src/viewer/viewer.html?${params.toString()}`);
  }

  function prettyPreset(id: string): string {
    const p = PRESETS.find((p) => p.id === id);
    return p?.label ?? id;
  }

  function relativeTime(ts: number): string {
    const diff = (Date.now() - ts) / 1000;
    if (diff < 60) return "just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
    return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function selectPreset(id: ReformPresetId | "zone", zoneId: string | null, label?: string) {
    state.selected = id;
    state.zoneId = zoneId;
    // Update picker trigger label
    const currentEl = presetsEl.querySelector<HTMLSpanElement>("#cg-picker-current");
    const trigger = presetsEl.querySelector<HTMLButtonElement>("#cg-picker-trigger");
    if (currentEl) currentEl.textContent = label ?? prettyPreset(id);
    if (trigger) {
      trigger.classList.toggle("cg-picker-trigger--zone", id === "zone");
    }
    // Update menu's active option highlight
    presetsEl.querySelectorAll<HTMLLIElement>(".cg-picker-option").forEach((opt) => {
      const optId = opt.dataset.optionId;
      const matches = id === "zone"
        ? optId === `zone:${zoneId}`
        : optId === `preset:${id}`;
      opt.classList.toggle("cg-picker-option--active", matches);
    });
    // Show/hide custom prompt textarea based on selection
    customEl.hidden = id !== "custom";
  }

  async function refreshZoneOptions() {
    const panoId = panoIdFromMapsUrl(location.href);
    if (!panoId) return;
    statusEl.textContent = "";
    try {
      const r = (await chrome.runtime.sendMessage({
        kind: "zones-at-pano",
        payload: { panoId },
      })) as BgResponse<ZonesAtPanoResult>;
      if (!r.ok) {
        renderPresets([], []);
        return;
      }
      renderPresets(r.data.zoneOptions, r.data.priorReforms);
    } catch {
      renderPresets([], []);
    }
  }

  fab.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) void refreshZoneOptions();
  });
  closeBtn.addEventListener("click", () => { panel.hidden = true; });

  goBtn.addEventListener("click", () => {
    const panoId = panoIdFromMapsUrl(location.href);
    if (!panoId) {
      statusEl.textContent = "No pano ID found in URL — open Street View first.";
      return;
    }
    statusEl.textContent = "";
    panel.hidden = true;
    let presetLabel = "";
    if (state.selected === "zone" && state.zoneId) {
      const zoneOption = presetsEl.querySelector<HTMLLIElement>(`.cg-picker-option[data-option-id="zone:${state.zoneId}"] strong`);
      presetLabel = zoneOption?.textContent ?? "Zone";
    } else {
      const p = PRESETS.find((p) => p.id === state.selected);
      presetLabel = p?.label ?? state.selected;
    }
    openViewer({
      panoId,
      presetId: state.selected,
      zoneId: state.zoneId ?? undefined,
      presetLabel,
      customPrompt: customEl.value,
    });
  });

  const paintBtn = root.querySelector<HTMLButtonElement>("#cg-paint")!;
  paintBtn.addEventListener("click", () => {
    const panoId = panoIdFromMapsUrl(location.href);
    if (!panoId) {
      statusEl.textContent = "No pano ID found in URL — open Street View first.";
      return;
    }
    statusEl.textContent = "";
    panel.hidden = true;
    openPaintOnly({ panoId });
  });

  state.customPrompt = "";
  renderPresets([], []);
}

function openViewer(opts: {
  panoId: string;
  presetId: ReformPresetId | "zone";
  zoneId?: string;
  presetLabel: string;
  customPrompt: string;
}) {
  closeViewer();
  const params = new URLSearchParams({
    panoId: opts.panoId,
    presetId: opts.presetId,
    presetLabel: opts.presetLabel,
  });
  if (opts.zoneId) params.set("zoneId", opts.zoneId);
  if (opts.customPrompt) params.set("customPrompt", opts.customPrompt);
  const iframe = document.createElement("iframe");
  iframe.id = FRAME_ID;
  iframe.src = chrome.runtime.getURL(`src/viewer/viewer.html?${params.toString()}`);
  iframe.allow = "fullscreen";
  document.body.appendChild(iframe);
}

// Look up Maps' Street View viewer element so we can mount the paint overlay
// over it (rather than fullscreen). Falls back to null if Maps' DOM has changed.
const SV_SELECTORS = [
  '[role="application"][aria-label="Street View"]',
  '[aria-label="Street View"]',
  '[aria-roledescription="Street View"]',
];
function findStreetViewElement(): Element | null {
  for (const sel of SV_SELECTORS) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

let svResizeObserver: ResizeObserver | null = null;
let svScrollHandler: (() => void) | null = null;

function openPaintOnly(opts: { panoId: string }) {
  closeViewer();
  // Read current view direction from Maps' URL so the embedded paint view
  // starts at the same heading the user was looking at. URL format in SV:
  //   /maps/@LAT,LNG,3a,FOVy,HEADINGh,PITCHt/data=…
  // PITCHt convention: 0=looking down, 90=horizon, 180=up — we offset by -90
  // so it aligns with Pannellum's convention (-90=down, 0=horizon, +90=up).
  const m = location.href.match(/@(-?\d+\.?\d*),(-?\d+\.?\d*),(\d+\.?\d*)a,(\d+\.?\d*)y,(\d+\.?\d*)h,(\d+\.?\d*)t/);
  const params = new URLSearchParams({ panoId: opts.panoId, paint: "1" });
  if (m) {
    params.set("startYaw", m[5]);
    params.set("startPitch", String(parseFloat(m[6]) - 90));
    params.set("startFov", m[4]);
    params.set("embedded", "1");
  }

  const iframe = document.createElement("iframe");
  iframe.id = FRAME_ID;
  iframe.src = chrome.runtime.getURL(`src/viewer/viewer.html?${params.toString()}`);
  iframe.allow = "fullscreen";

  const svEl = findStreetViewElement();
  if (svEl) {
    iframe.classList.add("cg-sv-embedded");
    document.body.appendChild(iframe);
    const sync = () => {
      const r = svEl.getBoundingClientRect();
      iframe.style.left = `${r.left}px`;
      iframe.style.top = `${r.top}px`;
      iframe.style.width = `${r.width}px`;
      iframe.style.height = `${r.height}px`;
    };
    sync();
    svResizeObserver = new ResizeObserver(sync);
    svResizeObserver.observe(svEl);
    svScrollHandler = sync;
    window.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
  } else {
    // Fallback: fullscreen if we can't find Maps' SV element.
    document.body.appendChild(iframe);
  }
}

function closeViewer() {
  document.getElementById(FRAME_ID)?.remove();
  svResizeObserver?.disconnect();
  svResizeObserver = null;
  if (svScrollHandler) {
    window.removeEventListener("scroll", svScrollHandler);
    window.removeEventListener("resize", svScrollHandler);
    svScrollHandler = null;
  }
}

window.addEventListener("message", (e) => {
  if (e.data?.kind === "cg-close") {
    // If the paint view sent a final camera orientation, pan Maps' Street
    // View to match by updating the @LAT,LNG,3a,FOVy,HEADINGh,PITCHt segment.
    // The viewer already converted Pannellum yaw → real compass heading
    // using the pano's metadata, so fv.yaw IS the Maps-URL heading.
    const fv = e.data?.finalView as { yaw: number; pitch: number; hfov: number } | undefined;
    if (fv && typeof fv.yaw === "number") {
      const yawNorm = ((fv.yaw % 360) + 360) % 360;
      const pitchClamped = Math.max(-89.9, Math.min(89.9, fv.pitch));
      const fovClamped = Math.max(15, Math.min(120, fv.hfov));
      // Pannellum pitch (-90 down → +90 up) ↔ Maps URL `t` (0 down → 180 up).
      const tilt = pitchClamped + 90;
      const newUrl = location.href.replace(
        /@(-?\d+\.?\d*),(-?\d+\.?\d*),(\d+\.?\d*)a,(\d+\.?\d*)y,(\d+\.?\d*)h,(\d+\.?\d*)t/,
        (_, lat, lng) => `@${lat},${lng},3a,${fovClamped.toFixed(1)}y,${yawNorm.toFixed(2)}h,${tilt.toFixed(2)}t`,
      );
      closeViewer();
      if (newUrl !== location.href) location.assign(newUrl);
    } else {
      closeViewer();
    }
  }
});

function syncMode() {
  if (isInStreetView()) {
    ensureStreetViewUI();
    document.getElementById(ROOT_ID)!.style.display = "";
    closeViewer(); // re-opens when user clicks Reform
    if (mapOverlay) mapOverlay.hide();
  } else {
    ensureStreetViewUI();
    const root = document.getElementById(ROOT_ID);
    if (root) root.style.display = "none";
    closeViewer();
    if (!mapOverlay) mapOverlay = mountMapOverlay();
    mapOverlay.show();
  }
}

let lastUrl = location.href;
const observer = new MutationObserver(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href;
    syncMode();
  }
});
observer.observe(document.body, { childList: true, subtree: true });
syncMode();

function escapeText(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
}
