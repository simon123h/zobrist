import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import view from "./vite.config.ts";

function read(path: string) {
  return readFileSync(new URL(path, import.meta.url));
}

export default defineConfig({
  // The pieces for the board are not needed here.
  publicDir: false,
  plugins: [
    ...(view.plugins ?? []),
    {
      name: "extension",
      generateBundle() {
        // Browsers want a version in the manifest, and the workspace has the only one.
        const version = /^version = "(.+)"$/m.exec(
          read("../../../Cargo.toml").toString(),
        )?.[1];
        if (!version) throw new Error("Cargo.toml has no version.");
        const manifest = JSON.parse(
          read("src/extension/manifest.json").toString(),
        );
        this.emitFile({
          type: "asset",
          fileName: "manifest.json",
          source: JSON.stringify({ ...manifest, version }, null, 2),
        });
        for (const size of [32, 128])
          this.emitFile({
            type: "asset",
            fileName: `icon-${size}.png`,
            source: read(`../icons/${size}x${size}.png`),
          });
      },
    },
  ],
  build: {
    outDir: "../../../target/extension",
    emptyOutDir: true,
    rolldownOptions: { input: "extension.html" },
  },
});
