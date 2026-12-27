import { startGateway } from "./server.js";

const port = Number(process.env.GATEWAY_PORT ?? 8787);
const host = process.env.GATEWAY_HOST ?? "127.0.0.1";
const policy = process.env.WEBGRID_POLICY ?? "rule";
if (policy !== "rule" && policy !== "random") {
  console.error("WEBGRID_POLICY 는 rule 또는 random 이어야 합니다.");
  process.exit(1);
}
const seed = Number(process.env.WEBGRID_SEED ?? 1);
const journalPath = process.env.WEBGRID_DB ?? ".webgrid/requests.sqlite";

const running = await startGateway({ port, host, policy, seed, journalPath });
console.log(`gateway http://${host}:${running.port} policy=${policy} seed=${seed}`);
