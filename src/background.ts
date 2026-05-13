import { fetchPanoEquirectangular, getPanoMetadata } from "./lib/streetview";
import { reformPanorama } from "./lib/openai";
import { buildPrompt, FRAMING_PROMPT, MASK_ADDENDUM } from "./lib/presets";
import { getReform, putReform, hashPrompt, makeKey, listAllReforms, listReformsForPano } from "./lib/cache";
import { buildPromptForLocation, getZone, findZonesAt } from "./lib/zones";
import { listLayersForPano, compositeLayers, hashBlob, maskHasOpaquePixels } from "./lib/paint";
import { equirectToFace, facesToEquirect, HORIZONTAL_FACES, FACE_DESCRIPTIONS, type FaceId } from "./lib/equirect";
import type { BgMessage, BgResponse, ReformResult, ReformSummary, ZonesAtPanoResult } from "./types";

// Face dimension for cube-face splitting. 1024x1024 matches gpt-image-2's
// most reliable supported size and gives ~the same effective angular resolution
// as a 2048x1024 equirect at the equator.
const FACE_SIZE = 1024;

function faceFramingPrompt(face: FaceId, body: string): string {
  return [
    `You are editing one 90° perspective face of a 360° street panorama.`,
    `This face is ${FACE_DESCRIPTIONS[face]}.`,
    `Treat the input as a normal photograph being retouched — not a generation prompt.`,
    ``,
    `RESTRAINT PRINCIPLE — read this first:`,
    `  • Default to keeping the input pixels. Only change what the reform instructions explicitly require.`,
    `  • If a feature in the input could plausibly remain (tree, sign, car, fence, window, pedestrian, curb cut), KEEP IT.`,
    `  • Match the input's level of detail, lens character, lighting quality, and grain. Do not beautify untouched areas.`,
    `  • A successful edit is the SMALLEST change that achieves the brief. Most of the output should be recognizable as the same place.`,
    ``,
    `PRESERVE EXACTLY:`,
    `  • All roads, intersections, sidewalks, curbs, lane lines in their exact pixel positions.`,
    `  • The camera position, height, viewing direction, vanishing points.`,
    `  • Building footprints — when you must replace a building, the new one occupies the same footprint and similar massing.`,
    `  • Sky color, weather, lighting, time of day, and distant landmarks.`,
    `  • Existing features that don't conflict with the reform: signs, lamps, trees, plantings, benches, fences, walls.`,
    ``,
    `YOU MAY EDIT (only these things, only as instructed below):`,
    `  • Building facades that the reform instructions explicitly call out.`,
    `  • Street and sidewalk treatments the reform explicitly adds.`,
    `  • Vehicles and pedestrians may be subtly re-cast; don't introduce a crowd where there was none.`,
    ``,
    `Aesthetic target: hopeful, livable, prosperous — but achieved by editing THIS scene, not by inventing a new one.`,
    `Output: a 1024×1024 perspective image at the same dimensions and viewing angle as the input.`,
    ``,
    `REFORM INSTRUCTIONS (apply minimally, within the constraints and the restraint principle above):`,
    body,
  ].join("\n");
}

// Strip the framing block from a previously-assembled prompt so we can
// rewrap it per-face. Robust to either a vanilla preset prompt or a
// zone-derived one (both build off FRAMING_PROMPT).
function reformBodyOnly(prompt: string): string {
  const idx = prompt.indexOf(FRAMING_PROMPT);
  if (idx === -1) return prompt; // Already a body, or unrecognized format
  const tail = prompt.slice(idx + FRAMING_PROMPT.length).trim();
  // The framing prompt ends with "REFORM INSTRUCTIONS:" or older "Modifications:"
  // followed by the body. The leading line break is gone after .trim().
  // Strip any leading "Modifications:" prefix from older prompts for cleanliness.
  return tail.replace(/^Modifications:\s*/i, "");
}

function summarize(c: import("./lib/cache").CachedReform): ReformSummary {
  return {
    cacheKey: c.key,
    panoId: c.panoId,
    presetId: c.presetId,
    prompt: c.prompt,
    createdAt: c.createdAt,
    lat: c.lat,
    lng: c.lng,
    address: c.address,
  };
}

const GOOGLE_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;
const OPENAI_KEY = import.meta.env.VITE_OPENAI_API_KEY;
const OPENAI_MODEL = import.meta.env.VITE_OPENAI_IMAGE_MODEL || "gpt-image-2";

chrome.runtime.onMessage.addListener(
  (msg: BgMessage, _sender, sendResponse: (r: BgResponse) => void) => {
    (async () => {
      try {
        if (!GOOGLE_KEY) throw new Error("Missing VITE_GOOGLE_MAPS_API_KEY in .env");

        if (msg.kind === "test-pano") {
          const meta = await getPanoMetadata(GOOGLE_KEY, msg.payload.panoId);
          sendResponse({ ok: true, data: meta });
          return;
        }

        if (msg.kind === "zones-at-pano") {
          const meta = await getPanoMetadata(GOOGLE_KEY, msg.payload.panoId);
          const matches = await findZonesAt({ lat: meta.lat, lng: meta.lng });
          // Only reform + locked zones are pickable presets. Transit lines
          // and stations are *modifiers* — they automatically apply to whatever
          // reform zone is selected, but you can't reform with "just a transit
          // line" since there's no architectural intent behind it.
          const zoneOptions = matches
            .filter((m) => m.zone.type === "reform" || m.zone.type === "locked")
            .map((m) => ({
              zoneId: m.zone.id,
              label: m.zone.label,
              presetId: m.zone.rules.presetId ?? m.zone.type,
            }));
          const priorReforms = (await listReformsForPano(msg.payload.panoId)).map(summarize);
          const result: ZonesAtPanoResult = {
            panoId: msg.payload.panoId,
            lat: meta.lat,
            lng: meta.lng,
            zoneOptions,
            priorReforms,
          };
          sendResponse({ ok: true, data: result });
          return;
        }

        if (msg.kind === "list-reform-pins") {
          // Returns just the metadata (no blobs) so the map overlay can plot
          // them as pins without inflating the message payload.
          const all = await listAllReforms();
          const summaries = all.filter((r) => typeof r.lat === "number" && typeof r.lng === "number").map(summarize);
          sendResponse({ ok: true, data: summaries });
          return;
        }

        if (msg.kind === "reform") {
          if (!OPENAI_KEY) throw new Error("Missing VITE_OPENAI_API_KEY in .env");
          const { panoId, presetId, customPrompt, regenerate, zoneId } = msg.payload;

          // Resolve the prompt + cache key based on whether this is a zone-driven
          // reform or a one-off preset.
          let prompt: string;
          let cacheStem: string;
          let zoneLabel: string | undefined;
          if (presetId === "zone") {
            if (!zoneId) throw new Error("zoneId missing for zone-driven reform");
            const meta = await getPanoMetadata(GOOGLE_KEY, panoId);
            const built = await buildPromptForLocation({ lat: meta.lat, lng: meta.lng });
            // The zone might have changed since the side panel listed it; if
            // this pano is no longer inside the zone, fall back to the chosen
            // zone's rules directly so the reform still proceeds.
            if (built && built.zoneSources.some((z) => z.id === zoneId)) {
              prompt = built.prompt;
              zoneLabel = built.label;
            } else {
              const z = await getZone(zoneId);
              if (!z) throw new Error(`zone ${zoneId} not found`);
              // Fall back to a per-zone prompt without spatial context.
              const fragment = z.rules.customPrompt?.trim() ||
                (z.rules.presetId ? buildPrompt(z.rules.presetId) : "");
              if (!fragment) throw new Error("zone has no usable rules");
              prompt = fragment.startsWith(FRAMING_PROMPT) ? fragment : `${FRAMING_PROMPT}\n${fragment}`;
              zoneLabel = z.label;
            }
            cacheStem = `zone-${zoneId}`;
          } else {
            prompt = buildPrompt(presetId, customPrompt);
            cacheStem = presetId;
          }

          // Pull the painted mask first — its hash gets folded into the cache
          // key so any paint stroke change forces a fresh reform.
          const before = await fetchPanoEquirectangular(GOOGLE_KEY, panoId);
          const beforeBitmap = await createImageBitmap(before);
          const panoW = beforeBitmap.width;
          const panoH = beforeBitmap.height;
          beforeBitmap.close();
          const layers = await listLayersForPano(panoId);
          let maskBlob = await compositeLayers(layers, panoW, panoH);
          if (maskBlob && !(await maskHasOpaquePixels(maskBlob))) maskBlob = null;
          const maskHash = await hashBlob(maskBlob);

          // When a mask is being sent, OpenAI switches to inpainting mode,
          // which amplifies "invent new geometry" failures. Append the
          // mask-aware addendum to compensate.
          const finalPrompt = maskBlob ? `${prompt}${MASK_ADDENDUM}` : prompt;
          const promptHash = await hashPrompt(finalPrompt);
          const key = makeKey(panoId, `${cacheStem}-${maskHash}`, promptHash);

          if (!regenerate) {
            const cached = await getReform(key);
            if (cached) {
              sendResponse({
                ok: true,
                data: { cacheKey: key, promptUsed: cached.prompt, fromCache: true, zoneLabel } satisfies ReformResult,
              });
              return;
            }
          }

          // Cube-face split — projects the equirect into 4 horizontal 90°
          // perspective faces. Each face is edited as a normal photograph,
          // which eliminates the horizontal "drift" failure mode of single-pass
          // equirect gen (where the model has no compass anchor and freely
          // rotates content along the x-axis). Top/bottom faces are mostly sky
          // and ground-just-below-camera; we sample them straight through from
          // the source pano during recomposition.
          const reformBody = reformBodyOnly(finalPrompt);
          const faceImages = Object.fromEntries(
            await Promise.all(
              HORIZONTAL_FACES.map(async (face) => [face, await equirectToFace(before, face, FACE_SIZE)] as const),
            ),
          ) as Record<FaceId, Blob>;
          const faceMasks: Partial<Record<FaceId, Blob>> = {};
          if (maskBlob) {
            const splits = await Promise.all(
              HORIZONTAL_FACES.map(async (face) => [face, await equirectToFace(maskBlob!, face, FACE_SIZE)] as const),
            );
            for (const [face, blob] of splits) {
              if (await maskHasOpaquePixels(blob)) faceMasks[face] = blob;
            }
          }
          const editedFaces = Object.fromEntries(
            await Promise.all(
              HORIZONTAL_FACES.map(async (face) => {
                const facePrompt = faceFramingPrompt(face, reformBody);
                const edited = await reformPanorama({
                  apiKey: OPENAI_KEY,
                  model: OPENAI_MODEL,
                  image: faceImages[face],
                  mask: faceMasks[face] ?? null,
                  prompt: facePrompt,
                  size: `${FACE_SIZE}x${FACE_SIZE}`,
                  imageFilename: `face-${face}.png`,
                });
                return [face, edited] as const;
              }),
            ),
          ) as Record<FaceId, Blob>;
          const after = await facesToEquirect({
            faces: editedFaces,
            fallbackEquirect: before,
            width: panoW,
            height: panoH,
          });

          // Best-effort metadata for the history view.
          let lat: number | undefined;
          let lng: number | undefined;
          let address: string | undefined;
          let captureDate: string | undefined;
          try {
            const meta = await getPanoMetadata(GOOGLE_KEY, panoId);
            lat = meta.lat;
            lng = meta.lng;
            captureDate = meta.date;
            const components = meta.addressComponents;
            if (components) {
              const num = components.find((c) => c.types.includes("street_number"))?.longName;
              const route = components.find((c) => c.types.includes("route"))?.longName;
              const locality = components.find((c) => c.types.includes("locality"))?.longName;
              address = [[num, route].filter(Boolean).join(" "), locality].filter(Boolean).join(", ");
            }
          } catch {
            // ignore
          }

          await putReform({
            key,
            panoId,
            presetId: cacheStem,
            promptHash,
            prompt: finalPrompt,
            model: OPENAI_MODEL,
            createdAt: Date.now(),
            afterPng: after,
            lat,
            lng,
            address,
            captureDate,
          });
          sendResponse({
            ok: true,
            data: { cacheKey: key, promptUsed: finalPrompt, fromCache: false, zoneLabel } satisfies ReformResult,
          });
          return;
        }
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  },
);
