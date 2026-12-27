import { defineConfig } from "@playwright/test";

const originPort = "4174";
const gatewayPort = "8788";
const origin = `http://127.0.0.1:${originPort}`;

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: `${origin}/?gateway=ws://127.0.0.1:${gatewayPort}`,
    channel: "chrome",
    headless: true,
    launchOptions: {
      args: [
        "--disable-features=WebRtcHideLocalIpsWithMdns",
        "--no-sandbox",
      ],
    },
  },
  webServer: {
    command: "npm run start",
    url: origin,
    env: {
      ORIGIN_PORT: originPort,
      GATEWAY_PORT: gatewayPort,
      WEBGRID_DB: ":memory:",
    },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
