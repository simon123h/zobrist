import { defineConfig } from "vite";
import view from "./vite.config.ts";

export default defineConfig({
  plugins: view.plugins ?? [],
  build: {
    outDir: "../../../target/phone",
    emptyOutDir: true,
    rolldownOptions: { input: "phone.html" },
  },
});
