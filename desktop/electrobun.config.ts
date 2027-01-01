import type { ElectrobunConfig } from "electrobun";

import { DESKTOP_VERSION } from "../src/shared/version.ts";

export default {
  app: { name: "pan", identifier: "dev.pk.pan", version: DESKTOP_VERSION },
  runtime: { rpcTransport: "native" },
  release: {
    updateAuthority: "direct",
    baseUrl: "https://github.com/panukettu/pan/releases/latest/download",
    generatePatch: false,
  },
  scripts: { postBuild: "build-native.ts", postWrap: "write-protocol.ts" },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "main.ts" },
    views: {
      desk: {
        entrypoint: "view.tsx",
        external: ["shiki/langs"],
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
      },
    },
    copy: {
      "pan.png": "views/desk/pan.png",
      "icons/primary.png": "views/desk/icons/primary.png",
      "icons/secondary.png": "views/desk/icons/secondary.png",
      "icons/tertiary.png": "views/desk/icons/tertiary.png",
      "sidebar.css": "views/desk/sidebar.css",
      "composer.css": "views/desk/composer.css",
      "thread.css": "views/desk/thread.css",
      "workflows.css": "views/desk/workflows.css",
      "arena.css": "views/desk/arena.css",
      "pulls.css": "views/desk/pulls.css",
      "review.css": "views/desk/review.css",
      "node_modules/@pierre/diffs/dist/worker/worker-portable.js": "views/desk/review-worker.js",
      "files.css": "views/desk/files.css",
      "swarm.css": "views/desk/swarm.css",
      "index.html": "views/desk/index.html",
      "style.css": "views/desk/style.css",
    },
    mac: { bundleCEF: false, bundleMode: "expanded", createDmg: false, codesign: true },
  },
} satisfies ElectrobunConfig;
