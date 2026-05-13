// Floating tool palette. Sits on the left edge of the viewport in Map mode.
// Draggable by its brand row; position persists in chrome.storage so the
// user's chosen spot survives reloads.
// Pure UI — emits tool selection events; the orchestrator owns state.

import type { ToolId } from "./tools";

const POSITION_STORAGE_KEY = "cg-toolbar-pos";
const DEFAULT_POS = { left: 16, top: 84 };

interface ToolbarHandlers {
  onSelectTool: (id: ToolId) => void;
  onOpenZoneList: () => void;
}

interface ToolDef {
  id: ToolId;
  label: string;
  hint: string;
  icon: string;
}

// Icons live in public/icons/ as black-on-transparent PNGs and are applied via
// mask-image so they pick up `currentColor`. That lets the active-tool style
// just change the color and the icons re-tint accordingly.
const TOOLS: ToolDef[] = [
  { id: "cursor",        label: "Select",       hint: "Click a zone to edit it",          icon: "select" },
  { id: "draw-reform",   label: "Draw zone",    hint: "Click vertices, double-click to close", icon: "polygon" },
  { id: "draw-locked",   label: "Lock area",    hint: "Heritage / no-touch zones",        icon: "lock" },
  { id: "draw-line",     label: "Transit line", hint: "Tram, bus, metro, cycle track",    icon: "transit-line" },
  { id: "place-station", label: "Station",      hint: "Click to place a transit station", icon: "station" },
];

export interface Toolbar {
  root: HTMLDivElement;
  setActive(id: ToolId): void;
  setHint(text: string | null): void;
  destroy(): void;
}

export function mountToolbar(parent: Element, h: ToolbarHandlers): Toolbar {
  const root = document.createElement("div");
  root.id = "cg-toolbar";
  root.innerHTML = `
    <div class="cg-tb-brand">
      <span class="cg-tb-name">CommonGround</span>
    </div>
    <div class="cg-tb-tools" id="cg-tb-tools"></div>
    <button class="cg-tb-zones" id="cg-tb-zones" title="Zones">
      <svg viewBox="0 0 16 16" width="14" height="14"><path d="M2 4 H14 M2 8 H14 M2 12 H14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
      <span>Zones</span>
    </button>
    <div class="cg-tb-hint" id="cg-tb-hint"></div>
  `;
  parent.appendChild(root);

  const toolsEl = root.querySelector<HTMLDivElement>("#cg-tb-tools")!;
  const hintEl = root.querySelector<HTMLDivElement>("#cg-tb-hint")!;
  const zonesBtn = root.querySelector<HTMLButtonElement>("#cg-tb-zones")!;
  const buttons: Record<ToolId, HTMLButtonElement> = {} as any;

  for (const t of TOOLS) {
    const b = document.createElement("button");
    b.className = "cg-tb-btn";
    b.dataset.tool = t.id;
    b.title = `${t.label} — ${t.hint}`;
    const iconUrl = chrome.runtime.getURL(`icons/${t.icon}.png`);
    b.innerHTML = `<span class="cg-tb-icon" style="--icon-url: url('${iconUrl}')"></span><span class="cg-tb-label">${t.label}</span>`;
    b.addEventListener("click", () => h.onSelectTool(t.id));
    toolsEl.appendChild(b);
    buttons[t.id] = b;
  }

  zonesBtn.addEventListener("click", () => h.onOpenZoneList());

  // Drag handle — the brand row. Pointer events on tool buttons or the zones
  // button never trigger drag because they bubble up to a different listener.
  const brandEl = root.querySelector<HTMLDivElement>(".cg-tb-brand")!;
  brandEl.classList.add("cg-tb-drag-handle");

  let dragging = false;
  let pointerId: number | null = null;
  let offsetX = 0;
  let offsetY = 0;

  function applyPosition(left: number, top: number) {
    const r = root.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - r.width);
    const maxTop = Math.max(0, window.innerHeight - r.height);
    const clampedLeft = Math.max(0, Math.min(maxLeft, left));
    const clampedTop = Math.max(0, Math.min(maxTop, top));
    root.style.left = `${clampedLeft}px`;
    root.style.top = `${clampedTop}px`;
  }

  function savePosition() {
    const left = parseFloat(root.style.left || `${DEFAULT_POS.left}`);
    const top = parseFloat(root.style.top || `${DEFAULT_POS.top}`);
    void chrome.storage.local.set({ [POSITION_STORAGE_KEY]: { left, top } });
  }

  // Restore saved position on mount; clamp to viewport in case window shrank.
  void chrome.storage.local.get(POSITION_STORAGE_KEY).then((stored) => {
    const pos = (stored?.[POSITION_STORAGE_KEY] as { left: number; top: number } | undefined) ?? DEFAULT_POS;
    applyPosition(pos.left, pos.top);
  });

  brandEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    dragging = true;
    pointerId = e.pointerId;
    const rect = root.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    brandEl.setPointerCapture(e.pointerId);
    brandEl.classList.add("cg-tb-dragging");
    e.preventDefault();
  });
  brandEl.addEventListener("pointermove", (e) => {
    if (!dragging || e.pointerId !== pointerId) return;
    applyPosition(e.clientX - offsetX, e.clientY - offsetY);
  });
  function endDrag(e: PointerEvent) {
    if (!dragging || e.pointerId !== pointerId) return;
    dragging = false;
    pointerId = null;
    brandEl.classList.remove("cg-tb-dragging");
    try { brandEl.releasePointerCapture(e.pointerId); } catch {}
    savePosition();
  }
  brandEl.addEventListener("pointerup", endDrag);
  brandEl.addEventListener("pointercancel", endDrag);

  // Re-clamp on viewport resize so the toolbar doesn't end up off-screen.
  const onResize = () => {
    const left = parseFloat(root.style.left || `${DEFAULT_POS.left}`);
    const top = parseFloat(root.style.top || `${DEFAULT_POS.top}`);
    applyPosition(left, top);
  };
  window.addEventListener("resize", onResize);

  return {
    root,
    setActive(id) {
      for (const t of TOOLS) buttons[t.id].classList.toggle("active", t.id === id);
      const def = TOOLS.find((t) => t.id === id);
      hintEl.textContent = def && id !== "cursor" ? def.hint : "";
    },
    setHint(text) {
      hintEl.textContent = text ?? "";
    },
    destroy() {
      window.removeEventListener("resize", onResize);
      root.remove();
    },
  };
}
