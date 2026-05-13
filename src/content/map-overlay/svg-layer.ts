// Renders zones (polygons, lines, stations) as an SVG positioned over Google's
// map area. Pure presentation — no drawing-tool logic in here. Hit-testing for
// zone clicks is exposed via `onZoneClick`.

import { latLngToViewport, polygonCentroid, type Viewport } from "../../lib/coords";
import { PRESETS } from "../../lib/presets";
import type { ReformSummary, Zone } from "../../types";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface SvgLayer {
  root: HTMLDivElement;
  setViewport(vp: Viewport): void;
  setZones(zones: Zone[]): void;
  setReforms(reforms: ReformSummary[]): void;
  setSelected(id: string | null): void;
  setDrawingActive(active: boolean): void;
  setDraftPolygon(points: number[][] | null, type: "reform" | "locked" | "transit-line"): void;
  setDraftCursor(p: { lat: number; lng: number } | null): void;
  onZoneClick(handler: (id: string) => void): void;
  onReformClick(handler: (r: ReformSummary) => void): void;
  onMapClick(handler: (latLng: { lat: number; lng: number }, evt: PointerEvent) => void): void;
  destroy(): void;
}

export function mountSvgLayer(mapHost: Element): SvgLayer {
  // Mounting inside the map host puts us underneath Google's tile canvases
  // (they live in their own stacking contexts that out-rank our z-index).
  // Mount on body with position:fixed and mirror the map host's bounds.
  const root = document.createElement("div");
  root.id = "cg-map-overlay";
  root.style.cssText = `
    position: fixed;
    pointer-events: none;
    z-index: 800;
  `;
  document.body.appendChild(root);
  function syncRect() {
    const r = mapHost.getBoundingClientRect();
    root.style.left = `${r.left}px`;
    root.style.top = `${r.top}px`;
    root.style.width = `${r.width}px`;
    root.style.height = `${r.height}px`;
  }
  syncRect();
  const ro = new ResizeObserver(syncRect);
  ro.observe(mapHost);
  // Window scroll/resize also affects the map host's viewport position.
  window.addEventListener("scroll", syncRect, { passive: true });
  window.addEventListener("resize", syncRect);

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.style.position = "absolute";
  svg.style.inset = "0";
  svg.style.overflow = "visible";
  svg.style.pointerEvents = "none";
  root.appendChild(svg);

  // Defs:
  //   cg-vellum   — turbulence + displacement gives strokes a hand-drawn wobble
  //   cg-lift     — drop shadow so polygons sit just above the map tiles
  //   cg-hatch-locked — diagonal hatching for locked zones
  // The vellum displacement is applied per-shape; lift is layered via filter
  // chaining where wanted.
  const defs = document.createElementNS(SVG_NS, "defs");
  defs.innerHTML = `
    <filter id="cg-vellum" x="-2%" y="-2%" width="104%" height="104%">
      <feTurbulence type="fractalNoise" baseFrequency="0.022" numOctaves="2" seed="7" result="noise"/>
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="3" xChannelSelector="R" yChannelSelector="G"/>
    </filter>
    <filter id="cg-lift" x="-10%" y="-10%" width="120%" height="120%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="1.2"/>
      <feOffset dx="0" dy="1.5" result="offsetblur"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.35"/></feComponentTransfer>
      <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <pattern id="cg-hatch-locked" patternUnits="userSpaceOnUse" width="9" height="9" patternTransform="rotate(45)">
      <rect width="9" height="9" fill="rgba(220, 80, 80, 0.16)"></rect>
      <line x1="0" y1="0" x2="0" y2="9" stroke="rgba(220, 80, 80, 0.75)" stroke-width="2.2" stroke-linecap="round"/>
    </pattern>
  `;
  svg.appendChild(defs);

  // Layer ordering matters for z-stacking inside the SVG.
  const gZones = group(svg, "cg-g-zones");
  const gLines = group(svg, "cg-g-lines");
  const gStations = group(svg, "cg-g-stations");
  const gReforms = group(svg, "cg-g-reforms");
  const gDraft = group(svg, "cg-g-draft");
  const gLabels = group(svg, "cg-g-labels");

  let currentVp: Viewport | null = null;
  let zones: Zone[] = [];
  let reforms: ReformSummary[] = [];
  let selectedId: string | null = null;
  let draftPoints: number[][] | null = null;
  let draftType: "reform" | "locked" | "transit-line" = "reform";
  let draftCursor: { lat: number; lng: number } | null = null;
  let zoneClickHandler: ((id: string) => void) | null = null;
  let reformClickHandler: ((r: ReformSummary) => void) | null = null;
  let mapClickHandler: ((latLng: { lat: number; lng: number }, evt: PointerEvent) => void) | null = null;

  // Click capture surface — only enabled when a drawing tool is active.
  const captureLayer = document.createElement("div");
  captureLayer.style.cssText = `
    position: absolute; inset: 0;
    pointer-events: none;
    cursor: crosshair;
  `;
  root.appendChild(captureLayer);
  captureLayer.addEventListener("pointerdown", (e) => {
    if (!currentVp || !mapClickHandler) return;
    const rect = root.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    // Reverse the math: from pixel back to lat/lng using current viewport.
    const ll = pxToLatLng(px, py, currentVp);
    mapClickHandler(ll, e);
  });

  function pxToLatLng(x: number, y: number, vp: Viewport) {
    // Inverse of latLngToViewport. Inline rather than re-import to keep coords pure.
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

  function project(geo: number[][], vp: Viewport): { x: number; y: number }[] {
    return geo.map(([lng, lat]) => latLngToViewport({ lat, lng }, vp));
  }

  function presetStyle(z: Zone) {
    const id = z.rules.presetId ?? "missing-middle";
    const p = PRESETS.find((x) => x.id === id) ?? PRESETS[0];
    return p;
  }

  function rerender() {
    if (!currentVp) return;
    const vp = currentVp;
    clear(gZones);
    clear(gLines);
    clear(gStations);
    clear(gLabels);

    for (const z of zones) {
      const isSelected = z.id === selectedId;
      if (z.type === "reform" || z.type === "locked") {
        if (z.geometry.length < 2) continue;
        const pts = project(z.geometry, vp);
        const polygon = el("polygon");
        polygon.setAttribute("points", pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "));
        if (z.type === "locked") {
          polygon.setAttribute("fill", "url(#cg-hatch-locked)");
          polygon.setAttribute("stroke", "rgba(220, 80, 80, 0.95)");
        } else {
          const s = presetStyle(z);
          polygon.setAttribute("fill", s.fill);
          polygon.setAttribute("stroke", s.stroke);
        }
        polygon.setAttribute("stroke-width", isSelected ? "2.5" : "1.5");
        polygon.setAttribute("stroke-linejoin", "round");
        polygon.setAttribute("stroke-linecap", "round");
        // Hand-drawn wobble + drop-shadow lift. Selected zones get the extra
        // lift; unselected zones use just the wobble for less visual weight.
        polygon.setAttribute("filter", isSelected ? "url(#cg-vellum) url(#cg-lift)" : "url(#cg-vellum)");
        polygon.style.cursor = "pointer";
        polygon.style.pointerEvents = "auto";
        polygon.dataset.zoneId = z.id;
        polygon.addEventListener("pointerdown", (e) => {
          e.stopPropagation();
          zoneClickHandler?.(z.id);
        });
        gZones.appendChild(polygon);

        // Label at centroid
        const c = latLngToViewport(polygonCentroid(z.geometry), vp);
        appendLabel(gLabels, c.x, c.y, z.label, isSelected);
      } else if (z.type === "transit-line") {
        if (z.geometry.length < 2) continue;
        const pts = project(z.geometry, vp);
        const polyline = el("polyline");
        polyline.setAttribute("points", pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" "));
        polyline.setAttribute("fill", "none");
        polyline.setAttribute("stroke", "#5fb3d4");
        polyline.setAttribute("stroke-width", isSelected ? "7" : "5");
        polyline.setAttribute("stroke-linecap", "round");
        polyline.setAttribute("stroke-linejoin", "round");
        polyline.setAttribute("filter", "url(#cg-vellum) url(#cg-lift)");
        polyline.style.cursor = "pointer";
        polyline.style.pointerEvents = "auto";
        polyline.addEventListener("pointerdown", (e) => {
          e.stopPropagation();
          zoneClickHandler?.(z.id);
        });
        gLines.appendChild(polyline);
        const mid = pts[Math.floor(pts.length / 2)];
        appendLabel(gLabels, mid.x, mid.y, z.label, isSelected);
      } else if (z.type === "transit-station") {
        if (!z.geometry[0]) continue;
        const c = latLngToViewport({ lat: z.geometry[0][1], lng: z.geometry[0][0] }, vp);
        const circle = el("circle");
        circle.setAttribute("cx", String(c.x));
        circle.setAttribute("cy", String(c.y));
        circle.setAttribute("r", isSelected ? "10" : "8");
        circle.setAttribute("fill", "#5fb3d4");
        circle.setAttribute("stroke", "#fff");
        circle.setAttribute("stroke-width", "2");
        circle.setAttribute("filter", "url(#cg-lift)");
        circle.style.cursor = "pointer";
        circle.style.pointerEvents = "auto";
        circle.addEventListener("pointerdown", (e) => {
          e.stopPropagation();
          zoneClickHandler?.(z.id);
        });
        gStations.appendChild(circle);
        appendLabel(gLabels, c.x, c.y - 14, z.label, isSelected);
      }
    }

    // Reform pins — every pano you've reformed shows as a small gold dot.
    clear(gReforms);
    for (const r of reforms) {
      if (typeof r.lat !== "number" || typeof r.lng !== "number") continue;
      const c = latLngToViewport({ lat: r.lat, lng: r.lng }, vp);
      const ring = el("circle");
      ring.setAttribute("cx", String(c.x));
      ring.setAttribute("cy", String(c.y));
      ring.setAttribute("r", "8");
      ring.setAttribute("fill", "rgba(232, 192, 125, 0.18)");
      ring.setAttribute("stroke", "rgba(232, 192, 125, 0.95)");
      ring.setAttribute("stroke-width", "1.5");
      ring.setAttribute("filter", "url(#cg-lift)");
      ring.style.cursor = "pointer";
      ring.style.pointerEvents = "auto";
      ring.dataset.reformKey = r.cacheKey;
      ring.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        reformClickHandler?.(r);
      });
      gReforms.appendChild(ring);
      const dot = el("circle");
      dot.setAttribute("cx", String(c.x));
      dot.setAttribute("cy", String(c.y));
      dot.setAttribute("r", "3");
      dot.setAttribute("fill", "rgba(232, 192, 125, 1)");
      dot.setAttribute("pointer-events", "none");
      gReforms.appendChild(dot);
    }

    // Draft polygon during drawing
    clear(gDraft);
    if (draftPoints && draftPoints.length) {
      const pts = project(draftPoints, vp);
      // Connect last vertex to cursor for live preview
      const previewPts = [...pts];
      if (draftCursor) {
        previewPts.push(latLngToViewport(draftCursor, vp));
      }
      if (previewPts.length >= 2) {
        const stylePreset = PRESETS[0];
        const isLocked = draftType === "locked";
        const isLine = draftType === "transit-line";
        const draft = el(isLine ? "polyline" : "polygon");
        const points = previewPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
        if (isLine) {
          draft.setAttribute("points", points);
          draft.setAttribute("fill", "none");
          draft.setAttribute("stroke", "#5fb3d4");
          draft.setAttribute("stroke-width", "5");
          draft.setAttribute("stroke-linecap", "round");
          draft.setAttribute("stroke-dasharray", "8 6");
        } else {
          draft.setAttribute("points", points);
          draft.setAttribute("fill", isLocked ? "rgba(220, 80, 80, 0.12)" : stylePreset.fill);
          draft.setAttribute("stroke", isLocked ? "rgba(220, 80, 80, 0.95)" : stylePreset.stroke);
          draft.setAttribute("stroke-width", "2");
          draft.setAttribute("stroke-dasharray", "8 6");
        }
        draft.style.opacity = "0.85";
        gDraft.appendChild(draft);
      }
      // Vertex dots
      for (const p of pts) {
        const v = el("circle");
        v.setAttribute("cx", String(p.x));
        v.setAttribute("cy", String(p.y));
        v.setAttribute("r", "5");
        v.setAttribute("fill", "#fff");
        v.setAttribute("stroke", "#1a1407");
        v.setAttribute("stroke-width", "2");
        gDraft.appendChild(v);
      }
    }
  }

  return {
    root,
    setViewport(vp) {
      currentVp = vp;
      svg.setAttribute("viewBox", `0 0 ${vp.width} ${vp.height}`);
      rerender();
    },
    setZones(z) {
      zones = z;
      rerender();
    },
    setReforms(r) {
      reforms = r;
      rerender();
    },
    setSelected(id) {
      selectedId = id;
      rerender();
    },
    setDrawingActive(active) {
      captureLayer.style.pointerEvents = active ? "auto" : "none";
      svg.style.pointerEvents = active ? "auto" : "none";
      if (active) {
        // While drawing, prevent zone shapes from absorbing clicks (we want
        // every click to land on the capture layer to add a vertex).
        for (const node of svg.querySelectorAll<SVGElement>("[data-zone-id]")) {
          node.style.pointerEvents = "none";
        }
      } else {
        for (const node of svg.querySelectorAll<SVGElement>("[data-zone-id]")) {
          node.style.pointerEvents = "auto";
        }
      }
    },
    setDraftPolygon(points, type) {
      draftPoints = points;
      draftType = type;
      rerender();
    },
    setDraftCursor(p) {
      draftCursor = p;
      rerender();
    },
    onZoneClick(h) {
      zoneClickHandler = h;
    },
    onReformClick(h) {
      reformClickHandler = h;
    },
    onMapClick(h) {
      mapClickHandler = h;
    },
    destroy() {
      ro.disconnect();
      window.removeEventListener("scroll", syncRect);
      window.removeEventListener("resize", syncRect);
      root.remove();
    },
  };
}

function group(parent: Element, id: string) {
  const g = document.createElementNS(SVG_NS, "g");
  g.id = id;
  parent.appendChild(g);
  return g;
}

function el<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag) as any;
}

function clear(node: Element) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function appendLabel(parent: Element, x: number, y: number, text: string, selected: boolean) {
  const t = el("text");
  t.setAttribute("x", String(x));
  t.setAttribute("y", String(y));
  t.setAttribute("text-anchor", "middle");
  t.setAttribute("dominant-baseline", "middle");
  t.setAttribute("font-family", "-apple-system, BlinkMacSystemFont, system-ui, sans-serif");
  t.setAttribute("font-size", selected ? "13" : "12");
  t.setAttribute("font-weight", "600");
  t.setAttribute("fill", "#0a0c10");
  t.setAttribute("stroke", "#fff");
  t.setAttribute("stroke-width", "3");
  t.setAttribute("paint-order", "stroke");
  t.setAttribute("pointer-events", "none");
  t.textContent = text;
  parent.appendChild(t);
}
