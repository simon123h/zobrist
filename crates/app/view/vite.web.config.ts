import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import view from "./vite.config.ts";

// The worker finds its other half beside it under the same name, so both keep their names.
const stockfish = [
  "stockfish-19-lite-single.js",
  "stockfish-19-lite-single.wasm",
  "stockfish-license.txt",
];

export default defineConfig({
  plugins: [
    ...(view.plugins ?? []),
    {
      name: "stockfish",
      generateBundle() {
        for (const name of stockfish) {
          this.emitFile({
            type: "asset",
            fileName: `assets/${name}`,
            source: readFileSync(
              new URL(`src/web/stockfish/${name}`, import.meta.url),
            ),
          });
        }
      },
    },
  ],
  resolve: {
    alias: [
      // The browser has no Tauri, so the web app answers the requests of shared parts itself.
      {
        find: "@tauri-apps/api/core",
        replacement: fileURLToPath(
          new URL("src/web/invoke.ts", import.meta.url),
        ),
      },
      // The frame shows only the components that have their answers in the web app.
      {
        find: /^\.\.\/components\/list$/,
        replacement: fileURLToPath(
          new URL("src/components/webList.ts", import.meta.url),
        ),
      },
      // The guided tour of the frame tells only what is true in the web app.
      {
        find: /^\.\/tourSteps$/,
        replacement: fileURLToPath(
          new URL("src/web/tourSteps.ts", import.meta.url),
        ),
      },
    ],
  },
  build: {
    outDir: "../../../target/web",
    rolldownOptions: { input: "web.html" },
  },
});
