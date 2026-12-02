import react from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import { defineConfig } from "vite";
import { resolve } from "node:path";

const { backendUrl, devServerUrl } = createRequire(import.meta.url)("./electron/backendConfig.cjs");
const devOrigin = new URL(devServerUrl);

export default defineConfig({
  base: "./",
  plugins: [react(), {
    name: "flowtrans-backend-config",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "flowtrans-config.json", source: JSON.stringify({ backendUrl }) });
    },
  }],
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        floating: resolve(__dirname, "floating.html"),
      },
    },
  },
  server: {
    host: devOrigin.hostname.replace(/^\[|\]$/g, ""),
    port: Number(devOrigin.port || 80),
    strictPort: true,
    proxy: {
      "/api": backendUrl,
      "/ws/realtime": { target: backendUrl, ws: true },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
  },
});
