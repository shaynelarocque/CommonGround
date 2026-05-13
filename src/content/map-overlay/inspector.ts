// Right-side panel for editing the selected zone's rules. Slides in when a
// zone is clicked. All edits auto-save.
//
// Reform zones use a recipe-style editor: a primary preset card, a list of
// active modifier rows, and an "+ Add modifier" affordance that lets the user
// add only the modifiers they want. This mirrors the loading-state recipe
// users see at gen time, so what you see in the editor IS what gets sent to
// the AI. Locked / transit / station zones don't have meaningful rule sets so
// they get name-only treatment.

import { ARCH_STYLES, PRESETS, SIDEWALK_MATERIALS } from "../../lib/presets";
import { deleteZone, saveZone, listZones } from "../../lib/zones";
import type { ArchStyleId, ReformPresetId, SidewalkMaterialId, TransitMode, Zone, ZoneRules } from "../../types";

// ─────────────────────────────────────────────────────────────────────────
// Modifier definitions — single source of truth for the recipe editor.
// Each modifier knows how to render its current value, what default to set
// when added from the menu, and how to "remove" itself from the rules.
// ─────────────────────────────────────────────────────────────────────────

type ModifierKey =
  | "architecturalStyle"
  | "streetTrees"
  | "bikeLane"
  | "sidewalkMaterial"
  | "customPrompt";

interface ModifierDef {
  key: ModifierKey;
  label: string;
  /** Is this modifier currently applied (truthy) on the zone's rules? */
  isActive(rules: ZoneRules): boolean;
  /** Patch to apply when adding this modifier from the "Add" menu. */
  addPatch(): Partial<ZoneRules>;
  /** Patch to apply when removing this modifier (clear the field). */
  removePatch(): Partial<ZoneRules>;
}

const MODIFIER_DEFS: ModifierDef[] = [
  {
    key: "architecturalStyle",
    label: "Architectural style",
    isActive: (r) => !!r.architecturalStyle,
    addPatch: () => ({ architecturalStyle: "haussmann" }),
    removePatch: () => ({ architecturalStyle: undefined }),
  },
  {
    key: "streetTrees",
    label: "Street trees, both sides",
    isActive: (r) => !!r.streetTrees,
    addPatch: () => ({ streetTrees: true }),
    removePatch: () => ({ streetTrees: false }),
  },
  {
    key: "bikeLane",
    label: "Protected bike lane",
    isActive: (r) => !!r.bikeLane,
    addPatch: () => ({ bikeLane: true }),
    removePatch: () => ({ bikeLane: false }),
  },
  {
    key: "sidewalkMaterial",
    label: "Sidewalk material",
    isActive: (r) => !!r.sidewalkMaterial,
    addPatch: () => ({ sidewalkMaterial: "brick" }),
    removePatch: () => ({ sidewalkMaterial: undefined }),
  },
  {
    key: "customPrompt",
    label: "Custom prompt",
    // Treat any defined string (even empty) as "added" so the row appears
    // immediately when the user picks Add → Custom prompt and they can start
    // typing. Removed = the field is undefined.
    isActive: (r) => r.customPrompt !== undefined,
    addPatch: () => ({ customPrompt: "" }),
    removePatch: () => ({ customPrompt: undefined }),
  },
];

// ─────────────────────────────────────────────────────────────────────────
// Pan/zoom Google Maps to a zone (unchanged from before)
// ─────────────────────────────────────────────────────────────────────────

function flyToZone(z: Zone) {
  if (!z.geometry.length) return;
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const [lng, lat] of z.geometry) {
    if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng; if (lng > maxLng) maxLng = lng;
  }
  const cLat = (minLat + maxLat) / 2;
  const cLng = (minLng + maxLng) / 2;
  const lngSpan = Math.max(maxLng - minLng, 1e-6);
  const latSpan = Math.max(maxLat - minLat, 1e-6);
  const w = window.innerWidth;
  const h = window.innerHeight;
  const padding = 0.55;
  const zoomLng = Math.log2((w * padding * 360) / (lngSpan * 256));
  const zoomLat = Math.log2((h * padding * 180) / (latSpan * 256));
  const fit = Math.min(zoomLng, zoomLat);
  const isPoint = z.geometry.length === 1 || (lngSpan < 5e-6 && latSpan < 5e-6);
  const zoom = Math.max(3, Math.min(19, isPoint ? 17 : Math.floor(fit)));

  const url = location.href.replace(
    /@-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?,\d+(?:\.\d+)?z/,
    `@${cLat.toFixed(6)},${cLng.toFixed(6)},${zoom}z`,
  );
  if (url !== location.href) {
    location.assign(url);
  } else {
    location.assign(`https://www.google.com/maps/@${cLat.toFixed(6)},${cLng.toFixed(6)},${zoom}z`);
  }
}

interface InspectorHandlers {
  onZoneChanged: () => void;
  onClose: () => void;
}

export interface Inspector {
  root: HTMLElement;
  showZone(z: Zone): void;
  showZoneList(): void;
  hide(): void;
  destroy(): void;
}

export function mountInspector(parent: Element, h: InspectorHandlers): Inspector {
  const root = document.createElement("aside");
  root.id = "cg-inspector";
  root.hidden = true;
  parent.appendChild(root);
  let currentZone: Zone | null = null;

  function commit(updates: Partial<Zone> | { rules: Partial<ZoneRules> }) {
    if (!currentZone) return;
    if ("rules" in updates && updates.rules) {
      currentZone = { ...currentZone, rules: { ...currentZone.rules, ...updates.rules } };
    }
    if ("label" in updates && typeof updates.label === "string") {
      currentZone = { ...currentZone, label: updates.label };
    }
    void saveZone(currentZone).then(() => h.onZoneChanged());
  }

  function renderZoneEditor(z: Zone) {
    const isReform = z.type === "reform";
    const isLine = z.type === "transit-line";
    const isStation = z.type === "transit-station";
    const isLocked = z.type === "locked";
    const typeLabel = isReform ? "Reform zone" : isLocked ? "Locked area" : isLine ? "Transit line" : "Station";

    let body = "";
    if (isReform) body = renderReformBody(z);
    else if (isLocked) body = renderLockedBody();
    else if (isLine) body = renderLineBody(z);
    else if (isStation) body = renderStationBody();

    root.innerHTML = `
      <header class="cg-ins-header">
        <button class="cg-ins-back" id="cg-ins-back" title="All zones">←</button>
        <span class="cg-ins-type cg-type-${z.type}">${typeLabel}</span>
        <button class="cg-ins-close" id="cg-ins-close" aria-label="Close">×</button>
      </header>
      <div class="cg-ins-body">
        <input id="cg-ins-label" class="cg-ins-name" type="text" value="${escapeAttr(z.label)}" placeholder="Name this zone" />

        ${body}

        <div class="cg-ins-meta">
          <span>${z.id.slice(0, 22)}…</span>
          <span>${z.geometry.length} pt${z.geometry.length === 1 ? "" : "s"}</span>
        </div>

        <button class="cg-ins-delete" id="cg-ins-delete">Delete zone</button>
      </div>
    `;

    root.querySelector<HTMLButtonElement>("#cg-ins-close")!.addEventListener("click", () => h.onClose());
    root.querySelector<HTMLButtonElement>("#cg-ins-back")!.addEventListener("click", () => showZoneList());

    const labelEl = root.querySelector<HTMLInputElement>("#cg-ins-label")!;
    labelEl.addEventListener("change", () => commit({ label: labelEl.value.trim() || "Zone" }));

    if (isReform) wireReform();
    if (isLine) wireLine();

    root.querySelector<HTMLButtonElement>("#cg-ins-delete")!.addEventListener("click", async () => {
      if (!confirm(`Delete "${z.label}"?`)) return;
      await deleteZone(z.id);
      h.onZoneChanged();
      showZoneList();
    });
  }

  // ─────────────────────────────────────────────────────────────────────
  // REFORM ZONE — recipe-style editor
  // ─────────────────────────────────────────────────────────────────────

  function renderReformBody(z: Zone): string {
    const presetId = z.rules.presetId ?? "missing-middle";
    const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
    const activeRows = MODIFIER_DEFS
      .filter((m) => m.isActive(z.rules))
      .map((m) => renderModifierRow(m, z))
      .join("");
    const availableToAdd = MODIFIER_DEFS.filter((m) => !m.isActive(z.rules));

    return `
      <div class="cg-recipe">
        <button class="cg-recipe-preset" id="cg-recipe-preset" type="button" title="Change preset">
          <span class="cg-recipe-preset-dot"></span>
          <span class="cg-recipe-preset-text">
            <strong>${escapeText(preset.label)}</strong>
            <span>${escapeText(preset.blurb)}</span>
          </span>
          <svg class="cg-recipe-chev" viewBox="0 0 24 24" width="16" height="16"><path d="M7 10l5 5 5-5z" fill="currentColor"/></svg>
        </button>
        <ul class="cg-recipe-preset-menu" id="cg-recipe-preset-menu" hidden role="listbox">
          ${PRESETS.map((p) => `
            <li class="cg-recipe-preset-option ${p.id === presetId ? "cg-recipe-preset-option--active" : ""}"
                data-preset-id="${p.id}" role="option">
              <strong>${escapeText(p.label)}</strong>
              <span>${escapeText(p.blurb)}</span>
            </li>
          `).join("")}
        </ul>

        <div class="cg-recipe-section-label">Modifiers</div>
        <div class="cg-recipe-list" id="cg-recipe-list">${activeRows}</div>

        ${availableToAdd.length ? `
          <div class="cg-recipe-add-wrap">
            <button class="cg-recipe-add" id="cg-recipe-add" type="button">
              <span>+ Add modifier</span>
              <svg viewBox="0 0 24 24" width="14" height="14"><path d="M7 10l5 5 5-5z" fill="currentColor"/></svg>
            </button>
            <ul class="cg-recipe-add-menu" id="cg-recipe-add-menu" hidden role="listbox">
              ${availableToAdd.map((m) => `
                <li class="cg-recipe-add-option" data-mod-key="${m.key}" role="option">${escapeText(m.label)}</li>
              `).join("")}
            </ul>
          </div>
        ` : ""}
      </div>
    `;
  }

  function renderModifierRow(m: ModifierDef, z: Zone): string {
    const rules = z.rules;
    let valueHtml = "";
    if (m.key === "architecturalStyle") {
      const opts = Object.entries(ARCH_STYLES)
        .map(([id, def]) =>
          `<option value="${id}" ${rules.architecturalStyle === id ? "selected" : ""}>${escapeText(def.label)}</option>`,
        ).join("");
      valueHtml = `<select class="cg-mod-select" data-mod-key="architecturalStyle">${opts}</select>`;
    } else if (m.key === "sidewalkMaterial") {
      const opts = Object.entries(SIDEWALK_MATERIALS)
        .map(([id]) =>
          `<option value="${id}" ${rules.sidewalkMaterial === id ? "selected" : ""}>${id}</option>`,
        ).join("");
      valueHtml = `<select class="cg-mod-select" data-mod-key="sidewalkMaterial">${opts}</select>`;
    } else if (m.key === "customPrompt") {
      valueHtml = `<textarea class="cg-mod-textarea" data-mod-key="customPrompt" rows="2"
        placeholder="e.g. Cobblestone alleys with hanging string lights">${escapeText(rules.customPrompt ?? "")}</textarea>`;
    }
    // Booleans (streetTrees, bikeLane) just show the label, nothing to edit.

    return `
      <div class="cg-mod-row" data-mod-key="${m.key}">
        <span class="cg-mod-dot"></span>
        <div class="cg-mod-content">
          <div class="cg-mod-label">${escapeText(m.label)}</div>
          ${valueHtml ? `<div class="cg-mod-value">${valueHtml}</div>` : ""}
        </div>
        <button class="cg-mod-x" data-mod-key="${m.key}" type="button" title="Remove" aria-label="Remove ${escapeAttr(m.label)}">×</button>
      </div>
    `;
  }

  function wireReform() {
    // Preset card → menu
    const presetBtn = root.querySelector<HTMLButtonElement>("#cg-recipe-preset");
    const presetMenu = root.querySelector<HTMLUListElement>("#cg-recipe-preset-menu");
    if (presetBtn && presetMenu) {
      const togglePresetMenu = (open?: boolean) => {
        const next = open ?? presetMenu.hidden;
        presetMenu.hidden = !next;
        presetBtn.classList.toggle("cg-recipe-preset--open", next);
      };
      presetBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePresetMenu();
      });
      presetMenu.querySelectorAll<HTMLLIElement>(".cg-recipe-preset-option").forEach((opt) => {
        opt.addEventListener("click", () => {
          const id = opt.dataset.presetId as ReformPresetId;
          commit({ rules: { presetId: id } });
          if (currentZone) renderZoneEditor(currentZone);
        });
      });
      const closeOnOutside = (e: MouseEvent) => {
        if (!presetMenu.contains(e.target as Node) && !presetBtn.contains(e.target as Node)) {
          togglePresetMenu(false);
        }
      };
      document.addEventListener("click", closeOnOutside, { once: false });
    }

    // Modifier rows — per-control wiring
    root.querySelectorAll<HTMLSelectElement>(".cg-mod-select").forEach((sel) => {
      sel.addEventListener("change", () => {
        const key = sel.dataset.modKey as ModifierKey;
        if (key === "architecturalStyle") {
          commit({ rules: { architecturalStyle: sel.value as ArchStyleId } });
        } else if (key === "sidewalkMaterial") {
          commit({ rules: { sidewalkMaterial: sel.value as SidewalkMaterialId } });
        }
      });
    });
    root.querySelectorAll<HTMLTextAreaElement>(".cg-mod-textarea").forEach((ta) => {
      ta.addEventListener("change", () => {
        commit({ rules: { customPrompt: ta.value } });
      });
    });

    // Remove buttons
    root.querySelectorAll<HTMLButtonElement>(".cg-mod-x").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.modKey as ModifierKey;
        const def = MODIFIER_DEFS.find((d) => d.key === key);
        if (!def) return;
        commit({ rules: def.removePatch() as Partial<ZoneRules> });
        if (currentZone) renderZoneEditor(currentZone);
      });
    });

    // Add modifier menu
    const addBtn = root.querySelector<HTMLButtonElement>("#cg-recipe-add");
    const addMenu = root.querySelector<HTMLUListElement>("#cg-recipe-add-menu");
    if (addBtn && addMenu) {
      const toggleAddMenu = (open?: boolean) => {
        const next = open ?? addMenu.hidden;
        addMenu.hidden = !next;
        addBtn.classList.toggle("cg-recipe-add--open", next);
      };
      addBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleAddMenu();
      });
      addMenu.querySelectorAll<HTMLLIElement>(".cg-recipe-add-option").forEach((opt) => {
        opt.addEventListener("click", () => {
          const key = opt.dataset.modKey as ModifierKey;
          const def = MODIFIER_DEFS.find((d) => d.key === key);
          if (!def) return;
          commit({ rules: def.addPatch() as Partial<ZoneRules> });
          if (currentZone) renderZoneEditor(currentZone);
        });
      });
      const closeOnOutside = (e: MouseEvent) => {
        if (!addMenu.contains(e.target as Node) && !addBtn.contains(e.target as Node)) {
          toggleAddMenu(false);
        }
      };
      document.addEventListener("click", closeOnOutside, { once: false });
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  // LOCKED ZONE — explanatory only, no rules to set
  // ─────────────────────────────────────────────────────────────────────

  function renderLockedBody(): string {
    return `
      <div class="cg-ins-explainer">
        Every visible building inside this zone will be <strong>preserved exactly</strong>
        when reforming any Street View pano whose location falls inside it. The AI may still
        refresh the public realm — sidewalks, street trees, lamps — but architecture stays.
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────────
  // TRANSIT LINE — mode + caveat
  // ─────────────────────────────────────────────────────────────────────

  function renderLineBody(z: Zone): string {
    const modes: TransitMode[] = ["tram", "bus", "metro", "cycle-track"];
    const opts = modes
      .map((m) => `<option value="${m}" ${z.rules.transitMode === m ? "selected" : ""}>${m}</option>`)
      .join("");
    return `
      <div class="cg-recipe">
        <div class="cg-mod-row">
          <span class="cg-mod-dot"></span>
          <div class="cg-mod-content">
            <div class="cg-mod-label">Transit mode</div>
            <div class="cg-mod-value">
              <select class="cg-mod-select" id="cg-ins-mode">${opts}</select>
            </div>
          </div>
        </div>
      </div>
      <div class="cg-ins-explainer">
        Transit lines are visual planning aids — they don't influence AI gen directly.
        For spatial precision, paint the actual rails / lane / station entrance on a Street
        View pano using <em>Paint preserve regions first</em>.
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────────
  // TRANSIT STATION — explanatory only
  // ─────────────────────────────────────────────────────────────────────

  function renderStationBody(): string {
    return `
      <div class="cg-ins-explainer">
        Stations are visual planning aids — they don't influence AI gen directly.
        Paint the station infrastructure (shelter, signage, seating) on a Street View
        pano using <em>Paint preserve regions first</em> for spatial precision.
      </div>
    `;
  }

  function wireLine() {
    const mode = root.querySelector<HTMLSelectElement>("#cg-ins-mode");
    mode?.addEventListener("change", () => commit({ rules: { transitMode: mode.value as TransitMode } }));
  }

  // ─────────────────────────────────────────────────────────────────────
  // Zone list view (unchanged behaviour, kept for completeness)
  // ─────────────────────────────────────────────────────────────────────

  async function showZoneList() {
    currentZone = null;
    const all = await listZones();
    root.hidden = false;
    if (!all.length) {
      root.innerHTML = `
        <header class="cg-ins-header">
          <span class="cg-ins-type">Zones</span>
          <button class="cg-ins-close" id="cg-ins-close" aria-label="Close">×</button>
        </header>
        <div class="cg-ins-body cg-ins-empty">
          <h2>No zones yet</h2>
          <p>Pick a tool from the palette and start drawing. Each zone you save adds rules that AI uses when you reform a Street View pano inside it.</p>
        </div>
      `;
      root.querySelector<HTMLButtonElement>("#cg-ins-close")!.addEventListener("click", () => h.onClose());
      return;
    }
    const items = all
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(
        (z) => `
        <button class="cg-zone-item" data-id="${z.id}">
          <span class="cg-type-pill cg-type-${z.type}">${typeShort(z.type)}</span>
          <span class="cg-zone-name">${escapeText(z.label)}</span>
          <span class="cg-zone-pts">${z.geometry.length}pt</span>
        </button>
      `,
      )
      .join("");
    root.innerHTML = `
      <header class="cg-ins-header">
        <span class="cg-ins-type">Zones · ${all.length}</span>
        <button class="cg-ins-close" id="cg-ins-close" aria-label="Close">×</button>
      </header>
      <div class="cg-ins-body cg-zone-list">${items}</div>
    `;
    root.querySelector<HTMLButtonElement>("#cg-ins-close")!.addEventListener("click", () => h.onClose());
    root.querySelectorAll<HTMLButtonElement>(".cg-zone-item").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id!;
        const z = all.find((zz) => zz.id === id);
        if (z) {
          flyToZone(z);
          showZone(z);
        }
      });
    });
  }

  function showZone(z: Zone) {
    currentZone = z;
    root.hidden = false;
    renderZoneEditor(z);
  }

  function hide() {
    root.hidden = true;
  }

  return {
    root,
    showZone,
    showZoneList,
    hide,
    destroy() {
      root.remove();
    },
  };
}

function typeShort(t: Zone["type"]): string {
  return t === "reform" ? "REFORM" : t === "locked" ? "LOCKED" : t === "transit-line" ? "LINE" : "STATION";
}

function escapeText(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
}

function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, "&quot;");
}
