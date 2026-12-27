import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const shareDir = join(root, "apps/demo/public/share");
mkdirSync(shareDir, { recursive: true });

function chunk(type, data) {
  const typeBuf = Buffer.from(type);
  const body = Buffer.concat([typeBuf, data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
  return out;
}

function png(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = row + 1 + x * 3;
      raw[i] = (x * 3) % 256;
      raw[i + 1] = (y * 5) % 256;
      raw[i + 2] = 160;
    }
  }
  return encodePng(width, height, raw);
}

function hsl(h, s, l) {
  const k = (n) => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

// Noise keeps each PNG around 2MB so the gallery has real transfer weight.
function photo(width, height, seed) {
  let state = (seed * 2654435761) >>> 0;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const hue = rand();
  const skyTop = hsl(hue, 0.55, 0.45);
  const skyLow = hsl((hue + 0.08) % 1, 0.65, 0.8);
  const far = hsl((hue + 0.55) % 1, 0.25, 0.5);
  const near = hsl((hue + 0.5) % 1, 0.35, 0.22);
  const sun = hsl((hue + 0.12) % 1, 0.9, 0.85);
  const sunX = width * (0.2 + 0.6 * rand());
  const sunY = height * (0.15 + 0.2 * rand());
  const sunR = height * (0.05 + 0.05 * rand());
  const ridge = (x, base, amp, f1, f2, p) =>
    height * base + Math.sin(x * f1 + p) * amp + Math.sin(x * f2 + p * 2) * amp * 0.4;
  const farP = [0.52, height * 0.06, 0.004 + rand() * 0.004, 0.017 + rand() * 0.01, rand() * 6];
  const nearP = [0.68, height * 0.08, 0.002 + rand() * 0.003, 0.011 + rand() * 0.008, rand() * 6];
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const farY = ridge(x, ...farP);
      const nearY = ridge(x, ...nearP);
      let color;
      if (y < farY) {
        color = mix(skyTop, skyLow, y / farY);
        const d = Math.hypot(x - sunX, y - sunY);
        if (d < sunR) color = sun;
        else if (d < sunR * 2.5) color = mix(sun, color, (d - sunR) / (sunR * 1.5));
      } else if (y < nearY) {
        color = mix(far, near, ((y - farY) / Math.max(1, nearY - farY)) * 0.5);
      } else {
        color = mix(near, [10, 12, 18], (y - nearY) / Math.max(1, height - nearY));
      }
      const i = row + 1 + x * 3;
      for (let c = 0; c < 3; c += 1) {
        raw[i + c] = Math.max(0, Math.min(255, Math.round(color[c] + (rand() - 0.5) * 48)));
      }
    }
  }
  return encodePng(width, height, raw);
}

function encodePng(width, height, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function pack(bytes, seed) {
  const out = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) out[i] = (i * 31 + seed) % 256;
  return out;
}

writeFileSync(join(shareDir, "mark.png"), png(96, 96));
writeFileSync(join(shareDir, "pack-256k.bin"), pack(256 * 1024, 7));
writeFileSync(join(shareDir, "pack-1m.bin"), pack(1024 * 1024, 13));
writeFileSync(join(shareDir, "pack-4m.bin"), pack(4 * 1024 * 1024, 17));
for (let index = 1; index <= 24; index += 1) {
  const name = `gallery-${String(index).padStart(2, "0")}.png`;
  writeFileSync(join(shareDir, name), photo(1280, 800, index));
}
