import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:1421";

export default defineConfig({
  testDir: "./tests",
  use: { baseURL, viewport: { width: 1280, height: 820 } },
  webServer: {
    command: "npm run build && vite preview --host 127.0.0.1 --port 1421 --strictPort",
    url: baseURL,
    timeout: 120_000,
  },
});
