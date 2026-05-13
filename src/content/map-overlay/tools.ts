// Drawing-tool state machine. Receives lat/lng clicks from the SVG layer's
// capture surface and pointer-move events; emits new zones when a draft closes.

import type { LatLng } from "../../lib/coords";
import { newZone, saveZone } from "../../lib/zones";
import type { Zone, ZoneType } from "../../types";

export type ToolId = "cursor" | "draw-reform" | "draw-locked" | "draw-line" | "place-station";

interface ToolHandlers {
  onActiveToolChanged: (id: ToolId) => void;
  onDraftChanged: (points: number[][] | null, type: "reform" | "locked" | "transit-line") => void;
  onZoneCreated: (zone: Zone) => void;
}

export interface ToolMachine {
  setTool(id: ToolId): void;
  getTool(): ToolId;
  handleMapClick(p: LatLng): void;
  handleMapMove(p: LatLng): void;
  finishDraft(): void;
  cancelDraft(): void;
  isDrawing(): boolean;
}

export function createToolMachine(handlers: ToolHandlers): ToolMachine {
  let activeTool: ToolId = "cursor";
  let draftPoints: number[][] = [];
  // The draft coordinate type — derived from active tool but cached so a
  // mid-draft tool change doesn't confuse the SVG layer.
  let draftType: "reform" | "locked" | "transit-line" = "reform";

  function isPolygonTool(t: ToolId) {
    return t === "draw-reform" || t === "draw-locked";
  }
  function isLineTool(t: ToolId) {
    return t === "draw-line";
  }
  function isStationTool(t: ToolId) {
    return t === "place-station";
  }
  function isDrawing() {
    return draftPoints.length > 0;
  }

  function setTool(id: ToolId) {
    if (activeTool === id) return;
    if (isDrawing()) cancelDraft();
    activeTool = id;
    if (id === "draw-reform") draftType = "reform";
    else if (id === "draw-locked") draftType = "locked";
    else if (id === "draw-line") draftType = "transit-line";
    handlers.onActiveToolChanged(id);
  }

  function snap(p: LatLng): LatLng {
    // Snap to the first vertex when close, to make polygon-closing easier.
    if (!draftPoints.length) return p;
    const [firstLng, firstLat] = draftPoints[0];
    const dLng = p.lng - firstLng;
    const dLat = p.lat - firstLat;
    // ~5e-5 degrees lat ≈ 5m at equator — close enough for polygon close.
    if (Math.hypot(dLng, dLat) < 5e-5) {
      return { lat: firstLat, lng: firstLng };
    }
    return p;
  }

  function handleMapClick(p: LatLng) {
    if (activeTool === "cursor") return;

    if (isStationTool(activeTool)) {
      const z = newZone("transit-station", [[p.lng, p.lat]]);
      void saveZone(z).then(() => handlers.onZoneCreated(z));
      // Stay in station-place mode? Switch back to cursor for less surprise.
      setTool("cursor");
      return;
    }

    if (isPolygonTool(activeTool) || isLineTool(activeTool)) {
      const snapped = snap(p);
      // Clicking on the first vertex closes a polygon.
      if (
        isPolygonTool(activeTool) &&
        draftPoints.length >= 3 &&
        snapped.lat === draftPoints[0][1] &&
        snapped.lng === draftPoints[0][0]
      ) {
        finishDraft();
        return;
      }
      draftPoints.push([snapped.lng, snapped.lat]);
      handlers.onDraftChanged([...draftPoints], draftType);
    }
  }

  function handleMapMove(_p: LatLng) {
    // The SVG layer renders the cursor preview itself; nothing to do here for
    // now beyond letting the caller propagate the cursor to the SVG.
  }

  function finishDraft() {
    if (!isDrawing()) return;
    if (isPolygonTool(activeTool)) {
      if (draftPoints.length < 3) {
        cancelDraft();
        return;
      }
      const type: ZoneType = activeTool === "draw-locked" ? "locked" : "reform";
      const z = newZone(type, [...draftPoints]);
      draftPoints = [];
      handlers.onDraftChanged(null, draftType);
      void saveZone(z).then(() => handlers.onZoneCreated(z));
    } else if (isLineTool(activeTool)) {
      if (draftPoints.length < 2) {
        cancelDraft();
        return;
      }
      const z = newZone("transit-line", [...draftPoints]);
      draftPoints = [];
      handlers.onDraftChanged(null, draftType);
      void saveZone(z).then(() => handlers.onZoneCreated(z));
    }
    setTool("cursor");
  }

  function cancelDraft() {
    if (!isDrawing()) return;
    draftPoints = [];
    handlers.onDraftChanged(null, draftType);
  }

  return {
    setTool,
    getTool: () => activeTool,
    handleMapClick,
    handleMapMove,
    finishDraft,
    cancelDraft,
    isDrawing,
  };
}
