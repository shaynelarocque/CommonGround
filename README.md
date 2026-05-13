# CommonGround

Chrome extension that reimagines Google Street View under different zoning + design rules. Open Street View, click the floating button, pick a preset (or paint a mask + write a custom prompt), and get an AI-reformed version of the same pano with roads, vanishing points, and camera position preserved.

This is a personal/research project. There's no published Chrome Web Store listing — it would almost certainly get rejected for modifying Google Maps — so you load it unpacked from source.

## Requirements

- Node 18+
- Chrome (or any Chromium-based browser that supports unpacked MV3 extensions)
- A Google Cloud project with **Map Tiles API** and **Maps Static API** enabled, and an API key for it
- An OpenAI API key with access to an image-editing model (default: `gpt-image-2`)

## Setup

```bash
git clone https://github.com/shaynelarocque/CommonGround.git
cd CommonGround
npm install
cp .env.example .env
```

Open `.env` and paste in your keys:

```
VITE_GOOGLE_MAPS_API_KEY=AIza...
VITE_OPENAI_API_KEY=sk-...
VITE_OPENAI_IMAGE_MODEL=gpt-image-2
```

Then build:

```bash
npm run build
```

This produces a `dist/` folder containing the unpacked extension.

## Load the extension

1. Go to `chrome://extensions`.
2. Toggle **Developer mode** (top right).
3. Click **Load unpacked** and select the `dist/` folder from this repo.
4. Pin the CommonGround icon to your toolbar (optional).

## Use it

1. Open `https://www.google.com/maps` and enter Street View anywhere.
2. A floating action button appears in the corner of the pano. Click it.
3. Pick a preset reform, or open the paint tools to mask a region and write a custom prompt.
4. Wait for the reform — the result opens in a side-by-side viewer.
5. Click the extension icon → **View history** to see every reform you've generated, with a static-map thumbnail of where each was captured.

## How it works (short version)

- The pano is fetched as tiles from the **Street View tile API**, stitched into an equirectangular image in an `OffscreenCanvas`.
- The equirect is split into four 90° cube faces. Each face is sent to OpenAI's `images/edits` endpoint as a normal perspective photo. This avoids the horizontal-drift failure mode you get when you feed the whole equirect to an image model in one shot.
- Faces are reprojected back to an equirect and shown in a Pannellum viewer alongside the original.
- Results (afters only — the original is re-fetched on demand) are cached in IndexedDB, keyed on `panoId + preset + maskHash + promptHash`.

## Security note — your keys live in the build

Vite inlines `VITE_*` env vars into the extension bundle at build time. That means:

- **Your `dist/` folder contains your API keys in plaintext.** Don't share `dist/`, don't zip it up and send it to anyone, don't commit it (it's in `.gitignore`).
- **Restrict your keys** in their respective consoles:
  - Google: restrict the key to the **Map Tiles API** and **Maps Static API** only, and consider HTTP referrer / extension restrictions.
  - OpenAI: scope the key to image generation, set a spend cap.
- If you share a build with someone, they have your keys. Have them follow this README and use their own keys.

## Dev loop

```bash
npm run dev
```

Runs Vite with HMR for the popup, viewer, and history pages. The content script still needs a real reload via `chrome://extensions` after edits.

## Repo layout

```
src/
  background.ts        Service worker — message bus, OpenAI calls, cube-face split/recompose
  content/             Content script injected into google.com/maps
    map-overlay/       Pegman-area floating button + zone-painting tools
  popup/               Toolbar popup (key status + history link)
  viewer/              Side-by-side before/after viewer (Pannellum)
  history/             Past reforms, plotted on a static map
  lib/
    streetview.ts      Tile fetch + equirect stitch
    openai.ts          images/edits client
    equirect.ts        equirect ↔ cube-face projection
    presets.ts         Reform preset prompts + framing
    zones.ts           Custom zone definitions for prompt building
    paint.ts           Mask layer compositing
    cache.ts           IndexedDB reform cache
```

## License

MIT. See [LICENSE](LICENSE).
