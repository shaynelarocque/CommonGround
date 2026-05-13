import { defineManifest } from "@crxjs/vite-plugin";

export default defineManifest({
  manifest_version: 3,
  name: "CommonGround",
  version: "0.0.1",
  description: "Reimagine the street you're looking at under different zoning + design rules.",
  action: {
    default_title: "CommonGround",
    default_popup: "src/popup/popup.html",
  },
  background: {
    service_worker: "src/background.ts",
    type: "module",
  },
  content_scripts: [
    {
      matches: ["https://www.google.com/maps/*"],
      js: ["src/content/content.ts"],
      css: ["src/content/content.css"],
      run_at: "document_idle",
    },
  ],
  permissions: ["storage", "activeTab"],
  host_permissions: [
    "https://www.google.com/maps/*",
    "https://tile.googleapis.com/*",
    "https://api.openai.com/*",
  ],
  web_accessible_resources: [
    {
      resources: [
        "src/viewer/viewer.html",
        "src/history/history.html",
        "pannellum/pannellum.js",
        "pannellum/pannellum.css",
        "icons/*.png",
      ],
      matches: ["https://www.google.com/*"],
    },
  ],
});
