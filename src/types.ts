export type ReformPresetId =
  | "missing-middle"
  | "courtyard-block"
  | "parisian-boulevard"
  | "strong-towns-retrofit"
  | "custom";

export type ZoneType = "reform" | "locked" | "transit-line" | "transit-station";

export type ArchStyleId =
  | "haussmann"
  | "brick-rowhouse"
  | "wood-rowhouse"
  | "modern-glass"
  | "mid-century"
  | "art-deco";

export type SidewalkMaterialId = "concrete" | "brick" | "cobblestone" | "flagstone";

export type TransitMode = "tram" | "bus" | "metro" | "cycle-track";

export interface ZoneRules {
  presetId?: ReformPresetId;
  architecturalStyle?: ArchStyleId;
  streetTrees?: boolean;
  bikeLane?: boolean;
  sidewalkMaterial?: SidewalkMaterialId;
  transitMode?: TransitMode;
  customPrompt?: string;
}

export interface Zone {
  id: string;
  label: string;
  type: ZoneType;
  geometry: number[][]; // [[lng, lat], ...]
  rules: ZoneRules;
  createdAt: number;
  updatedAt: number;
}

export interface ReformRequest {
  panoId: string;
  presetId: ReformPresetId | "zone";
  zoneId?: string; // when presetId === "zone"
  customPrompt?: string;
  regenerate?: boolean;
}

export interface ReformResult {
  cacheKey: string;
  promptUsed: string;
  fromCache: boolean;
  zoneLabel?: string;
}

export interface ZonesAtPanoResult {
  panoId: string;
  lat?: number;
  lng?: number;
  zoneOptions: { zoneId: string; label: string; presetId: string }[];
  priorReforms: ReformSummary[];
}

export interface ReformSummary {
  cacheKey: string;
  panoId: string;
  presetId: string;
  prompt: string;
  createdAt: number;
  lat?: number;
  lng?: number;
  address?: string;
}

export type PaintLayerType = "preserve";

export interface PaintLayer {
  id: string;
  panoId: string;
  type: PaintLayerType;
  label: string;
  // PNG-encoded equirect-sized mask. Opaque pixels = "preserve" for the AI;
  // transparent pixels = "no constraint from this layer".
  maskBlob: Blob;
  // Reference dimensions of the mask, used to recompose at gen time.
  width: number;
  height: number;
  createdAt: number;
  updatedAt: number;
}

export type BgMessage =
  | { kind: "reform"; payload: ReformRequest }
  | { kind: "test-pano"; payload: { panoId: string } }
  | { kind: "zones-at-pano"; payload: { panoId: string } }
  | { kind: "list-reform-pins"; payload?: never };

export type BgResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };
