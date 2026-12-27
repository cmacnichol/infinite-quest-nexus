import { defineConfig } from "vite";
import { webAwesomeAssets } from "./build/web-awesome-assets.js";

const fastifyTarget = "http://127.0.0.1:8080";

export default defineConfig({
  base: "/app/",
  plugins: [webAwesomeAssets()],
  build: {
    target: ["chrome107", "edge107", "firefox104", "safari16"],
    emptyOutDir: true,
    manifest: true,
    // The bundles leave out the notices of the libraries inside them, so they ship in this file.
    license: { fileName: "THIRD-PARTY-LICENSES.md" },
    outDir: "dist"
  },
  server: {
    proxy: {
      "/api": fastifyTarget,
      "/health": fastifyTarget,
      "/nexus": fastifyTarget,
      "/old": fastifyTarget,
      "/story": fastifyTarget,
      "/vendor": fastifyTarget
    }
  }
});
