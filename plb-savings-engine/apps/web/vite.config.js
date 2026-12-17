import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Proxies /api and /uploads to the backend during local dev, so the frontend can just call
// fetch('/api/...') without hardcoding a host — same pattern as SalesEdgeLens's ALB routing
// (/ -> frontend, /api -> backend) once this is deployed behind an ALB.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:4000",
      "/uploads": "http://localhost:4000",
    },
  },
});
