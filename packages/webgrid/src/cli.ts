import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startGateway } from "../../gateway/src/server.js";

const usage = `사용법:
  webgrid build <public 폴더> [--dir share] [--site webgrid]
    <public>/webgrid-sw.js 를 복사하고 <public>/<dir>/manifest.json 을 만듭니다.
  webgrid gateway [--port 8787] [--host 127.0.0.1] [--db .webgrid/requests.sqlite] [--policy rule]
    시그널링 Gateway 를 실행합니다.`;

const mime: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function build(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "share" },
      site: { type: "string", default: "webgrid" },
    },
  });
  const publicDir = positionals[0];
  if (!publicDir) fail(usage);
  const shareDir = join(publicDir, values.dir);
  if (!existsSync(shareDir)) fail(`${shareDir} 폴더가 없습니다.`);
  const manifestPath = join(shareDir, "manifest.json");

  const objects = readdirSync(shareDir, { recursive: true, encoding: "utf8" })
    .map((name) => join(shareDir, name))
    .filter((path) => path !== manifestPath && statSync(path).isFile())
    .sort()
    .map((path) => {
      const bytes = readFileSync(path);
      return {
        url: `/${relative(publicDir, path).split(sep).join("/")}`,
        bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mime: mime[extname(path).toLowerCase()] ?? "application/octet-stream",
      };
    });
  const buildId = createHash("sha256")
    .update(objects.map((object) => object.sha256).join(""))
    .digest("hex")
    .slice(0, 12);
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ siteId: values.site, buildId, objects }, null, 2)}\n`,
  );
  const swPath = join(publicDir, "webgrid-sw.js");
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "webgrid-sw.js"), swPath);

  console.log(`manifest ${manifestPath} objects=${objects.length} build=${buildId}`);
  console.log(`service worker ${swPath}`);
  console.log(`페이지에서 startWebGrid({ gatewayUrl, shareDir: "/${values.dir}/" }) 로 시작하세요.`);
}

async function gateway(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string", default: "8787" },
      host: { type: "string", default: "127.0.0.1" },
      db: { type: "string", default: ".webgrid/requests.sqlite" },
      policy: { type: "string", default: "rule" },
    },
  });
  const policy = values.policy;
  if (policy !== "rule" && policy !== "random") fail("--policy 는 rule 또는 random 이어야 합니다.");
  const running = await startGateway({
    port: Number(values.port),
    host: values.host,
    policy,
    journalPath: values.db,
  });
  console.log(`gateway ws://${values.host}:${running.port} policy=${policy} journal=${values.db}`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "build") build(rest);
else if (command === "gateway") await gateway(rest);
else {
  console.log(usage);
  process.exit(command ? 1 : 0);
}
