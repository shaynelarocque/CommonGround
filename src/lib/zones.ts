// Zone CRUD on top of the shared IndexedDB. Plus spatial helpers and the
// prompt assembly logic that translates a zone's rules into AI instructions.

import { distanceToPolyline, haversine, pointInPolygon, type LatLng } from "./coords";
import { PRESETS, FRAMING_PROMPT, ARCH_STYLES, SIDEWALK_MATERIALS, type Preset } from "./presets";
import type { Zone, ZoneRules, ZoneType } from "../types";

// Zones are stored in chrome.storage.local rather than IndexedDB so they're
// shared across the content script (page origin), service worker, popup, and
// extension pages — IDB is partitioned by document origin and content scripts
// inherit the page's origin, so an IDB-backed store would be invisible to the
// SW and popup. chrome.storage.local has a 10MB total limit which is fine for
// JSON polygons (~1KB each).

const STORAGE_KEY = "cg-zones";

async function loadAll(): Promise<Record<string, Zone>> {
  const r = await chrome.storage.local.get(STORAGE_KEY);
  return (r[STORAGE_KEY] as Record<string, Zone>) ?? {};
}

async function saveAll(map: Record<string, Zone>): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: map });
}

export async function listZones(): Promise<Zone[]> {
  const all = await loadAll();
  return Object.values(all).sort((a, b) => a.createdAt - b.createdAt);
}

export async function getZone(id: string): Promise<Zone | null> {
  const all = await loadAll();
  return all[id] ?? null;
}

export async function saveZone(z: Zone): Promise<void> {
  const all = await loadAll();
  all[z.id] = { ...z, updatedAt: Date.now() };
  await saveAll(all);
}

export async function deleteZone(id: string): Promise<void> {
  const all = await loadAll();
  delete all[id];
  await saveAll(all);
}

// Listen for changes from any context (e.g. SW writes a zone, content script
// rerenders) — callers can subscribe via chrome.storage.onChanged.
export function onZonesChanged(cb: () => void): () => void {
  const listener = (
    changes: { [key: string]: chrome.storage.StorageChange },
    area: chrome.storage.AreaName,
  ) => {
    if (area === "local" && STORAGE_KEY in changes) cb();
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

export function newZone(type: ZoneType, geometry: number[][]): Zone {
  const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const labels: Record<ZoneType, string> = {
    reform: "New zone",
    locked: "Locked area",
    "transit-line": "Transit line",
    "transit-station": "Station",
  };
  const defaultRules: ZoneRules = {
    presetId: type === "reform" ? "missing-middle" : undefined,
    streetTrees: type === "reform",
    bikeLane: false,
    transitMode: type === "transit-line" ? "tram" : undefined,
  };
  return {
    id,
    label: labels[type],
    type,
    geometry,
    rules: defaultRules,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

interface ZoneMatch {
  zone: Zone;
  reason: "containing" | "transit-near";
  distanceM?: number;
}

export async function findZonesAt(
  p: LatLng,
  opts: { transitLineRadiusM?: number; stationRadiusM?: number } = {},
): Promise<ZoneMatch[]> {
  // Transit lines: only match if the pano is *on or immediately next to* the
  // line. Anything beyond ~30m starts catching parallel streets and reads as
  // a false positive. Stations are slightly more generous since "a few steps
  // from a station" is a meaningful real-world relationship.
  const lineRadius = opts.transitLineRadiusM ?? 30;
  const stationRadius = opts.stationRadiusM ?? 50;
  const all = await listZones();
  const matches: ZoneMatch[] = [];
  for (const z of all) {
    if (z.type === "reform" || z.type === "locked") {
      if (z.geometry.length >= 3 && pointInPolygon(p, z.geometry)) {
        matches.push({ zone: z, reason: "containing" });
      }
    } else if (z.type === "transit-line") {
      const d = distanceToPolyline(p, z.geometry);
      if (d <= lineRadius) matches.push({ zone: z, reason: "transit-near", distanceM: d });
    } else if (z.type === "transit-station") {
      if (z.geometry[0]) {
        const d = haversine(p, { lat: z.geometry[0][1], lng: z.geometry[0][0] });
        if (d <= stationRadius) matches.push({ zone: z, reason: "transit-near", distanceM: d });
      }
    }
  }
  // Locked containers win over reform; reform wins over transit modifiers.
  matches.sort((a, b) => {
    const order = (m: ZoneMatch) => (m.zone.type === "locked" ? 0 : m.zone.type === "reform" ? 1 : 2);
    return order(a) - order(b);
  });
  return matches;
}

function rulesFragment(rules: ZoneRules): string {
  const parts: string[] = [];
  const preset: Preset | undefined = rules.presetId
    ? PRESETS.find((p) => p.id === rules.presetId)
    : undefined;
  if (preset && preset.id !== "custom" && preset.prompt) parts.push(preset.prompt);
  if (rules.architecturalStyle && ARCH_STYLES[rules.architecturalStyle]) {
    parts.push(`Architectural style: ${ARCH_STYLES[rules.architecturalStyle].prompt}`);
  }
  if (rules.streetTrees) {
    parts.push("Add mature street trees on both sides — regularly spaced, ~10m tall, full canopy.");
  }
  if (rules.bikeLane) {
    parts.push("Include a protected bike lane separated from car traffic by a curb, planters, or parked cars.");
  }
  if (rules.sidewalkMaterial && SIDEWALK_MATERIALS[rules.sidewalkMaterial]) {
    parts.push(`Sidewalk paving: ${SIDEWALK_MATERIALS[rules.sidewalkMaterial]}.`);
  }
  if (rules.customPrompt?.trim()) parts.push(rules.customPrompt.trim());
  return parts.join(" ");
}

function lockedFragment(): string {
  return [
    "PRESERVE every visible building completely unchanged — facades, rooflines, windows, signage, scale must remain identical.",
    "These structures are heritage and may not be altered in any way.",
    "You may only refresh the public realm: street trees, sidewalk surface, lamp posts, ground-floor signage materials.",
    "The road geometry, sky, weather, and time of day must also remain identical to the source image.",
  ].join(" ");
}

// Transit lines and stations are still drawable on the 2D map for visual
// planning, but they no longer contribute to the AI prompt — spatial precision
// for transit infrastructure is now expressed via per-pano painting, where the
// user paints the exact pixels where a tram should be rendered or a station
// should appear. The 2D shapes can't reliably translate to 3D placement at
// the precision required to look right.

export interface PromptForLocation {
  prompt: string;
  basePresetId: string;
  zoneSources: Zone[];
  label: string;
}

// Short human-readable lines for the loading overlay.
export function fragmentsForRules(rules: ZoneRules): string[] {
  const parts: string[] = [];
  const preset = rules.presetId ? PRESETS.find((p) => p.id === rules.presetId) : undefined;
  if (preset && preset.id !== "custom") {
    parts.push(`Preset: ${preset.label}`);
  }
  if (rules.architecturalStyle && ARCH_STYLES[rules.architecturalStyle]) {
    parts.push(`Architecture: ${ARCH_STYLES[rules.architecturalStyle].label}`);
  }
  if (rules.streetTrees) parts.push("Mature street trees, both sides");
  if (rules.bikeLane) parts.push("Protected bike lane");
  if (rules.sidewalkMaterial && SIDEWALK_MATERIALS[rules.sidewalkMaterial]) {
    parts.push(`Sidewalks: ${rules.sidewalkMaterial}`);
  }
  if (rules.transitMode) {
    parts.push(`Transit: ${rules.transitMode}`);
  }
  const cp = rules.customPrompt?.trim();
  if (cp) {
    // Trim long custom prompts down for the overlay.
    parts.push(cp.length > 80 ? `${cp.slice(0, 77)}…` : cp);
  }
  return parts;
}

export function fragmentsForLockedZone(zone: Zone): string[] {
  return [
    `Locked: ${zone.label}`,
    "Preserving every facade unchanged",
    "Refreshing only public realm — trees, sidewalks, lamps",
    "Same sky, same time of day",
  ];
}

export async function buildPromptForLocation(p: LatLng): Promise<PromptForLocation | null> {
  const matches = await findZonesAt(p);
  if (!matches.length) return null;

  const lockedMatch = matches.find((m) => m.zone.type === "locked");
  if (lockedMatch) {
    return {
      prompt: `${FRAMING_PROMPT}\n${lockedFragment()}`,
      basePresetId: "custom",
      zoneSources: [lockedMatch.zone],
      label: `Locked — ${lockedMatch.zone.label}`,
    };
  }

  const reformMatch = matches.find((m) => m.zone.type === "reform");
  if (!reformMatch) return null;

  const reformZone = reformMatch.zone;
  const fragment = rulesFragment(reformZone.rules);
  if (!fragment) return null;

  return {
    prompt: `${FRAMING_PROMPT}\nModifications:\n${fragment}`,
    basePresetId: reformZone.rules.presetId ?? "custom",
    zoneSources: [reformZone],
    label: reformZone.label,
  };
}
