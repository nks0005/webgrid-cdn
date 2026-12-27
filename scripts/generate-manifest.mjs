import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const shareDir = join(root, "apps/demo/public/share");
const mime = {
  ".png": "image/png",
  ".bin": "application/octet-stream",
};

const objects = readdirSync(shareDir)
  .filter((name) => name !== "manifest.json")
  .sort()
  .map((name) => {
    const bytes = readFileSync(join(shareDir, name));
    return {
      url: `/share/${name}`,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mime: mime[extname(name)] ?? "application/octet-stream",
    };
  });

const buildId = createHash("sha256")
  .update(objects.map((object) => object.sha256).join(""))
  .digest("hex")
  .slice(0, 12);

writeFileSync(
  join(shareDir, "manifest.json"),
  `${JSON.stringify({ siteId: "webgrid-demo", buildId, objects }, null, 2)}\n`,
);
