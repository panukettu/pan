import type { ElectrobunConfig } from "electrobun";

export default {
  app: { name: "pan", identifier: "dev.pk.pan", version: "0.1.0" },
  runtime: { rpcTransport: "native" },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "main.ts" },
    views: {
      desk: {
        entrypoint: "view.tsx",
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
      },
    },
    copy: {
      "pan.png": "views/desk/pan.png",
      "sidebar.css": "views/desk/sidebar.css",
      "composer.css": "views/desk/composer.css",
      "thread.css": "views/desk/thread.css",
      "workflows.css": "views/desk/workflows.css",
      "index.html": "views/desk/index.html",
      "style.css": "views/desk/style.css",
    },
    mac: { bundleCEF: false },
  },
} satisfies ElectrobunConfig;
