import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { startGateway } from "../packages/gateway/dist/server.js";

const policy = process.env.WEBGRID_POLICY ?? "rule";
if (policy !== "rule" && policy !== "random") {
  console.error("WEBGRID_POLICY 는 rule 또는 random 이어야 합니다.");
  process.exit(1);
}
const seed = Number(process.env.WEBGRID_SEED ?? 1);
const journalPath = process.env.WEBGRID_DB ?? ".webgrid/requests.sqlite";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const dist = join(root, "apps/demo/dist");
const originPort = Number(process.env.ORIGIN_PORT ?? 4173);
const gatewayPort = Number(process.env.GATEWAY_PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";

if (!existsSync(join(dist, "index.html"))) {
  console.error("apps/demo/dist 가 없습니다. 먼저 npm run build 를 실행하세요.");
  process.exit(1);
}

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".bin": "application/octet-stream",
  ".svg": "image/svg+xml",
};

const logs = [];

function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const resolved = normalize(join(dist, decoded));
  if (!resolved.startsWith(dist)) return null;
  return resolved;
}

const origin = createServer(async (req, res) => {
  const url = req.url ?? "/";
  if (url === "/__origin/logs") {
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(logs));
    return;
  }
  if (url === "/__origin/reset" && req.method === "POST") {
    logs.length = 0;
    res.writeHead(204);
    res.end();
    return;
  }
  if (url === "/__gateway/records") {
    const records = await readGatewayJson("/records");
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(records));
    return;
  }
  if (url === "/__gateway/events") {
    const events = await readGatewayJson("/events");
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(events));
    return;
  }
  if (url === "/__gateway/state") {
    const state = await readGatewayJson("/state");
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(state));
    return;
  }

  const pathname = url.split("?")[0];
  let filePath = safePath(pathname === "/" ? "/index.html" : pathname);
  if (!filePath || !existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(dist, "index.html");
  }
  if (
    req.method === "GET" &&
    pathname.startsWith("/share/") &&
    pathname !== "/share/manifest.json"
  ) {
    logs.push({
      at: Date.now(),
      path: pathname,
      bytes: existsSync(filePath) ? statSync(filePath).size : 0,
    });
  }
  res.writeHead(200, {
    "content-type": mime[extname(filePath)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  createReadStream(filePath).pipe(res);
});

async function readGatewayJson(path) {
  const response = await fetch(`http://${host}:${gatewayPort}${path}`);
  if (!response.ok) return path === "/state" ? {} : [];
  return response.json();
}

const gateway = await startGateway({ port: gatewayPort, host, policy, seed, journalPath });
origin.listen(originPort, host, () => {
  console.log(`origin http://${host}:${originPort}`);
  console.log(`gateway ws://${host}:${gateway.port}`);
  console.log(`policy ${policy} seed ${seed}`);
  console.log(`journal ${journalPath}`);
});
