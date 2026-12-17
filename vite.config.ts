import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { devPort, readTailnetOrigin } from "./server/origin";

const tailnet = readTailnetOrigin();

export default defineConfig({
  plugins: [react()],
  server: {
    port: devPort,
    strictPort: true,
    allowedHosts: tailnet ? [tailnet.hostname] : [],
    proxy: {
      "/api": "http://127.0.0.1:4342",
      "/ws": {
        target: "ws://127.0.0.1:4342",
        ws: true
      }
    }
  },
  build: {
    target: "es2022"
  }
});
