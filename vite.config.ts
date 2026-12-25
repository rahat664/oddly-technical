import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const operatorApiTarget = process.env.OPERATOR_API_PROXY_TARGET ?? "http://127.0.0.1:4310";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: { "/api": operatorApiTarget },
  },
});
