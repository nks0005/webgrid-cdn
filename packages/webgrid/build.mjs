import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
const alias = { "@webgrid/protocol": join(root, "../protocol/src/index.ts") };

rmSync(dist, { recursive: true, force: true });

await build({
  entryPoints: [join(root, "../sdk/src/index.ts")],
  outfile: join(dist, "index.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  alias,
});
await build({
  entryPoints: [join(root, "../sdk/src/sw.ts")],
  outfile: join(dist, "webgrid-sw.js"),
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  alias,
});
await build({
  entryPoints: [join(root, "src/cli.ts")],
  outfile: join(dist, "cli.js"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  external: ["ws"],
  alias,
  banner: { js: "#!/usr/bin/env node" },
});

const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");
execFileSync(process.execPath, [tsc, "-p", join(root, "tsconfig.types.json")], {
  stdio: "inherit",
});
const sdkTypes = join(dist, "types/sdk/src");
for (const name of readdirSync(sdkTypes)) {
  const path = join(sdkTypes, name);
  writeFileSync(
    path,
    readFileSync(path, "utf8").replaceAll('"@webgrid/protocol"', '"../../protocol/src/index.js"'),
  );
}
writeFileSync(join(dist, "index.d.ts"), 'export * from "./types/sdk/src/index.js";\n');
