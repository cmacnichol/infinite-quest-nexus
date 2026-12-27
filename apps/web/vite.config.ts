import { Agent } from "node:http";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/nexus/",
  publicDir: "public",
  // Playwright serves the two clients on separate ports. Match their shared production origin.
  // Without an agent the proxy opens two connections for every file, and a long test run uses up all ports of the computer.
  ...(process.env.PLAYWRIGHT_WEB_NEXT_PORT ? {server: {proxy: {
    "/app": {target: `http://127.0.0.1:${Number(process.env.PLAYWRIGHT_WEB_NEXT_PORT)}`, agent: new Agent({keepAlive: true})}
  }}} : {}),
  plugins: [{
    name: "legacy-management-development-entry",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const stablePath = request.url?.split("?", 1)[0];
        const entryByPath = new Map<string, string>([
          ["/nexus/legacy-management.js", "/src/legacy-management-entry.ts"],
          ["/nexus/nexus.js", "/src/nexus.js"]
        ]);
        const entry = stablePath ? entryByPath.get(stablePath) : undefined;
        if (!entry) return next();
        response.statusCode = 200;
        response.setHeader("Content-Type", "text/javascript");
        response.end(`export * from "/nexus${entry}";`);
      });
    }
  }],
  build: {
    target: ["chrome107", "edge107", "firefox104", "safari16"],
    copyPublicDir: true,
    emptyOutDir: true,
    manifest: true,
    // The bundles leave out the notices of the libraries inside them, so they ship in this file.
    license: { fileName: "THIRD-PARTY-LICENSES.md" },
    outDir: "dist",
    rollupOptions: {
      preserveEntrySignatures: "strict",
      input: {
        "legacy-client": fileURLToPath(new URL("./src/legacy-client-entry.ts", import.meta.url)),
        "legacy-management": fileURLToPath(new URL("./src/legacy-management-entry.ts", import.meta.url)),
        nexus: fileURLToPath(new URL("./src/nexus.js", import.meta.url))
      },
      output: {
        minifyInternalExports: false,
        assetFileNames: "assets/[name]-[hash][extname]",
        chunkFileNames: "assets/[name]-[hash].js",
        entryFileNames: (chunk) => chunk.name === "legacy-client" || chunk.name === "legacy-management" || chunk.name === "nexus"
          ? `${chunk.name}.js`
          : "assets/[name]-[hash].js"
      }
    }
  }
});
