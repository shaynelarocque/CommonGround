import type { ArchStyleId, ReformPresetId, SidewalkMaterialId } from "../types";

// Reform presets. Tone: hopeful futurism, pro-business, pro-social-cohesion.
// Each preset is a *suffix* appended to a fixed framing prompt — the framing
// keeps the equirectangular projection intact and pins the camera position so
// the model edits *the same place* rather than reimagining a new scene.

// Tone: hopeful futurism, pro-business, pro-social-cohesion. The framing
// prompt is intentionally explicit about geometric preservation because
// gpt-image-2 will otherwise treat the input as inspiration (inventing new
// roads, shifting building positions, redrawing the camera angle). Concrete
// "preserve EXACTLY" language is the only thing that reliably anchors it.
export const FRAMING_PROMPT = [
  "You are editing an existing 360° equirectangular street panorama. This is a PHOTO RETOUCH, not a fresh generation. The input image IS the scene; your job is to make the smallest set of changes that satisfy the reform instructions below.",
  "",
  "RESTRAINT PRINCIPLE — read this first:",
  "  • Default to keeping the input pixels. Only change what the reform instructions explicitly require.",
  "  • If a feature in the input could plausibly remain (a tree, a sign, a parked car, a fence, a window, a person, a curb cut), KEEP IT.",
  "  • Resist the urge to \"improve\" things you weren't asked to. Restraint is a virtue.",
  "  • Match the input's level of detail, lens character, lighting quality, and grain. Do not upscale, sharpen, or beautify untouched areas.",
  "  • A successful edit is the SMALLEST change that achieves the brief. The viewer should be able to point at most of the output and recognize it as the same place.",
  "",
  "PRESERVE EXACTLY (never alter):",
  "  • The equirectangular projection — full 360° horizontal wrap with no seams at the poles, same dimensions as input.",
  "  • Every road, intersection, sidewalk, curb, and lane line in its EXACT position. Do not invent new streets, alleys, paths, or driveways.",
  "  • The camera position, height, and viewing direction. Vanishing points and perspective lines must match the input.",
  "  • Building footprints — when you must replace a building, the new one occupies the same on-the-ground footprint and similar overall massing.",
  "  • The sky color, weather, lighting, time of day, and any visible distant landmarks (skylines, hills, water bodies, mountains).",
  "  • Existing features that don't conflict with the reform: signage, lamps, trees, plantings, benches, fences, low walls. Default to keeping them in place.",
  "",
  "YOU MAY EDIT (only these things, only as instructed):",
  "  • Building facades that the reform instructions explicitly call out — restyle or replace at the same footprint.",
  "  • Street and sidewalk treatments the reform explicitly adds (trees, bike lanes, paving, curb extensions). Do not add these unless instructed.",
  "  • Vehicles and pedestrians may be subtly re-cast to fit the reformed scene; don't introduce a crowd where there was none.",
  "",
  "Aesthetic target: hopeful, livable, prosperous — but achieved by editing THIS scene, not by inventing a new one.",
  "Output: a single equirectangular panorama at the same dimensions as the input.",
  "",
  "REFORM INSTRUCTIONS (apply minimally, within the constraints and the restraint principle above):",
].join("\n");

// Appended only when an inpainting mask is provided. Inpainting mode amplifies
// the model's tendency to invent new structures inside transparent regions, so
// we re-state the canonical-geometry rule in a mask-specific frame.
export const MASK_ADDENDUM = [
  "",
  "A binary preservation mask is also provided alongside the image. Pixels that are opaque in the mask are PRESERVED exactly as they appear in the source image — do not change their facade, scale, position, signage, or any detail. Pixels that are transparent in the mask are OPEN for the edits described above, but the underlying input image's road network, camera angle, and overall scene geometry remain canonical even within those regions. Do not invent new streets, paths, or major structures inside the transparent regions; only restyle what is visibly there.",
].join("\n");

export interface Preset {
  id: ReformPresetId;
  label: string;
  blurb: string;
  prompt: string;
  // Fill + stroke for the zone overlay when this preset is selected.
  fill: string;
  stroke: string;
}

export const PRESETS: Preset[] = [
  {
    id: "missing-middle",
    label: "Missing Middle",
    blurb: "Replace single-family + parking with 2–4 storey rowhouses, duplexes, small apartment buildings.",
    prompt:
      "Where the scene contains surface parking lots, isolated single-family homes on small lots, or clearly underused frontages, gently introduce 2–4 storey 'missing middle' housing: rowhouses, duplexes, triplexes, small walk-up apartment buildings, occasional corner-store mixed-use. Keep front yards modest and active (stoops, porches, small gardens). Vary materials (brick, wood, stucco) for visual rhythm. Existing buildings that already fit the typology — small apartments, rowhouses, duplexes — STAY as they are; do not redesign them.",
    fill: "rgba(232, 192, 125, 0.25)",
    stroke: "rgba(232, 192, 125, 0.95)",
  },
  {
    id: "courtyard-block",
    label: "Danish Courtyard Block",
    blurb: "Perimeter block of 4–6 storey mixed-use with shared interior courtyard.",
    prompt:
      "Where building footprints can plausibly form a perimeter block, evolve them toward a Copenhagen / Aarhus courtyard typology: 4–6 storey mixed-use forming a continuous street wall with a green shared courtyard inside. Active ground floors with cafés, bakeries, small shops, bike parking. Generous windows, balconies on upper floors. Brick and warm render facades. If the scene already has a continuous street wall or active ground-floor commerce, KEEP IT. Don't demolish what already works.",
    fill: "rgba(180, 88, 70, 0.28)",
    stroke: "rgba(208, 105, 85, 0.95)",
  },
  {
    id: "parisian-boulevard",
    label: "Parisian Boulevard",
    blurb: "Haussmann-style 6–7 storey continuous facades with mansard roofs, café terraces.",
    prompt:
      "Where the scene shows a wide street with multi-storey buildings, restyle the visible facades toward Haussmann: limestone facades, wrought-iron balconies on 2nd and 5th floors, mansard roofs with dormers, sidewalk café terraces under awnings, patisseries, bookshops, plane trees, granite curbs, classic streetlights. Match the existing building heights where they're already 4+ storeys; only step buildings up to 6–7 storeys where they're currently single-storey strip retail or surface lots. Don't bulldoze coherent existing facades — restyle them.",
    fill: "rgba(212, 175, 55, 0.22)",
    stroke: "rgba(212, 175, 55, 0.95)",
  },
  {
    id: "strong-towns-retrofit",
    label: "Strong Towns Retrofit",
    blurb: "Incremental, business-friendly: infill, traffic-calming, bike lanes, ground-floor shops.",
    prompt:
      "Apply an incremental Strong Towns retrofit — the SMALLEST set of changes that improve walkability and local economic vitality: infill genuinely empty lots and parking with 2–3 storey mixed-use; if there's room, convert one travel lane to a protected bike lane and add bus stop bulb-outs; narrow lane widths slightly; add a few street trees and benches; activate underused ground floors with small local businesses. Most of the existing scene should remain visible and recognizable — this is a retrofit, not a rebuild. Keep buildings that already work.",
    fill: "rgba(110, 165, 110, 0.25)",
    stroke: "rgba(110, 165, 110, 0.95)",
  },
  {
    id: "custom",
    label: "Custom prompt",
    blurb: "Describe the reform yourself.",
    prompt: "",
    fill: "rgba(154, 160, 166, 0.22)",
    stroke: "rgba(180, 186, 192, 0.95)",
  },
];

export function buildPrompt(presetId: ReformPresetId, custom?: string): string {
  const preset = PRESETS.find((p) => p.id === presetId);
  const tail = presetId === "custom" ? (custom ?? "").trim() : (preset?.prompt ?? "");
  if (!tail) throw new Error("Empty reform prompt");
  return `${FRAMING_PROMPT}\n${tail}`;
}

// Short, human-readable phrases (not the AI prompts) that we surface in the
// loading overlay so the user sees what's being assembled while they wait.
export function fragmentsForPreset(presetId: ReformPresetId, custom?: string): string[] {
  if (presetId === "custom") {
    const t = (custom ?? "").trim();
    return t ? [t] : [];
  }
  const map: Record<ReformPresetId, string[]> = {
    "missing-middle": [
      "Replacing surface parking with rowhouses + small apartments",
      "Mixing materials — brick, wood, stucco",
      "Generous sidewalks, modest front yards",
      "Street trees on both sides",
    ],
    "courtyard-block": [
      "Continuous 4–6 storey street wall",
      "Cafés + small shops at ground floor",
      "Hidden green courtyard inside the block",
      "Brick + warm render facades",
      "Plane trees overhead",
    ],
    "parisian-boulevard": [
      "Limestone Haussmann facades, 6–7 storey",
      "Mansard roofs with dormers",
      "Wrought-iron balconies on the 2nd + 5th floors",
      "Sidewalk café terraces under awnings",
      "Granite curbs, classic streetlights",
    ],
    "strong-towns-retrofit": [
      "Infilling empty lots with 2–3 storey mixed-use",
      "Converting one travel lane to a protected bike lane",
      "Bus stop bulb-outs",
      "Activating ground floors with local businesses",
      "Street trees + bench seating",
    ],
    custom: [],
  };
  return map[presetId] ?? [];
}

export const ARCH_STYLES: Record<ArchStyleId, { label: string; prompt: string }> = {
  haussmann: {
    label: "Haussmann",
    prompt:
      "limestone Haussmann facades, mansard roofs with dormers, wrought-iron balconies on the 2nd and 5th floors, classical proportions",
  },
  "brick-rowhouse": {
    label: "Brick rowhouse",
    prompt:
      "Victorian-style red-brick rowhouses with bay windows, stoops, decorative cornices, and contrasting trim",
  },
  "wood-rowhouse": {
    label: "Wood rowhouse",
    prompt:
      "painted timber rowhouses with shiplap or clapboard siding, deep porches, varied pastel colors",
  },
  "modern-glass": {
    label: "Modern glass",
    prompt:
      "contemporary mid-rise with floor-to-ceiling glazing, charred wood or metal panel accents, generous setbacks for plantings",
  },
  "mid-century": {
    label: "Mid-century",
    prompt:
      "mid-century modern facades with horizontal banding, large picture windows, brick + concrete accents, lush integrated landscaping",
  },
  "art-deco": {
    label: "Art Deco",
    prompt:
      "Art Deco facades with stepped massing, geometric ornament, terra cotta and limestone, vertical pilasters, decorative metal grilles",
  },
};

export const SIDEWALK_MATERIALS: Record<SidewalkMaterialId, string> = {
  concrete: "broom-finished concrete with subtle expansion joints",
  brick: "running-bond clay brick pavers in earthy red tones",
  cobblestone: "granite cobblestone setts with grouted joints",
  flagstone: "large-format dressed stone flagstones in warm grey",
};
