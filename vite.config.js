import { defineConfig } from "vite";

// Tauri expects a fixed port and its own console output.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: ["es2022", "safari16"],
    outDir: "dist",
    chunkSizeWarningLimit: 1500,
  },
});
