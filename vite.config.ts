import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import fs from "fs";
import type { Plugin } from "vite";

// The voice detector's ONNX runtime loads /vad/*.mjs with a dynamic import();
// the dev server would try to transform that public file and fail, so serve
// /vad/ as-is in dev (a production build serves it as a static file anyway).
const serveVadAssetsRaw = (): Plugin => ({
  name: "serve-vad-assets-raw",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = req.url?.split("?")[0] ?? "";
      if (!url.startsWith("/vad/") || !url.endsWith(".mjs")) return next();
      const file = path.join(__dirname, "public", url);
      if (!fs.existsSync(file)) return next();
      res.setHeader("Content-Type", "text/javascript");
      fs.createReadStream(file).pipe(res);
    });
  },
});

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  define: {
    // Short commit id of this build (Vercel sets it), for the voice miss log.
    __BUILD__: JSON.stringify((process.env.VERCEL_GIT_COMMIT_SHA ?? "dev").slice(0, 7)),
  },
  server: {
    host: "::",
    port: 8080,
    allowedHosts : true,
  },
  plugins: [
    serveVadAssetsRaw(),
    react(),
    mode === 'development' &&
    componentTagger(),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
}));
