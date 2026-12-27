import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const originPort = Number(process.env.ORIGIN_PORT ?? 4175);
const gatewayPort = Number(process.env.GATEWAY_PORT ?? 8789);
const origin = `http://127.0.0.1:${originPort}`;
const journalPath = process.env.WEBGRID_DB ?? ".webgrid/collect-random.sqlite";
const groupsPath = process.env.WEBGRID_GROUPS ?? ".webgrid/collect-random-groups.json";
const groups = Number(process.env.COLLECT_GROUPS ?? 18);
const seed = Number(process.env.WEBGRID_SEED ?? 1);

const scenarios = [
  { name: "equal-256", slots: [2, 2], pack: "256", concurrent: false, requests: 4 },
  { name: "slots-256", slots: [1, 2], pack: "256", concurrent: false, requests: 4 },
  { name: "busy-256", slots: [2, 2], pack: "256", concurrent: true, requests: 4 },
  { name: "equal-1m", slots: [2, 2], pack: "1m", concurrent: false, requests: 4 },
  { name: "cpu-1m", slots: [2, 2], pack: "1m", concurrent: false, requests: 4, throttle: "cpu" },
  { name: "net-1m", slots: [2, 2], pack: "1m", concurrent: false, requests: 4, throttle: "net" },
  { name: "equal-4m", slots: [2, 2], pack: "4m", concurrent: false, requests: 4 },
  { name: "cpu-4m", slots: [2, 2], pack: "4m", concurrent: false, requests: 4, throttle: "cpu" },
  { name: "net-4m", slots: [2, 2], pack: "4m", concurrent: false, requests: 4, throttle: "net" },
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function packInfo(kind) {
  if (kind === "4m") return { button: "load-pack-4m", url: "/share/pack-4m.bin" };
  return kind === "1m"
    ? { button: "load-pack-1m", url: "/share/pack-1m.bin" }
    : { button: "load-pack", url: "/share/pack-256k.bin" };
}

async function waitForOrigin() {
  const start = Date.now();
  while (Date.now() - start < 20_000) {
    try {
      const response = await fetch(`${origin}/`);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await sleep(100);
  }
  throw new Error("origin did not start");
}

async function json(path) {
  const response = await fetch(`${origin}${path}`);
  if (!response.ok) throw new Error(`${path} ${response.status}`);
  return response.json();
}

async function openPeer(browser, slots) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${origin}/?gateway=ws://127.0.0.1:${gatewayPort}&slots=${slots}`);
  await page.getByTestId("join").click();
  await page.getByTestId("status").filter({ hasText: "참여 중" }).waitFor({ timeout: 15_000 });
  const status = await page.getByTestId("status").innerText();
  const match = status.match(/참여 중 ([0-9a-f]+)/);
  if (!match) throw new Error(`missing session in ${status}`);
  return { context, page, prefix: match[1] };
}

async function waitForRecord(page, prefix, beforeIds) {
  const start = Date.now();
  while (Date.now() - start < 20_000) {
    const rows = await json("/__gateway/records");
    const record = rows.find((row) =>
      !beforeIds.has(row.requestId) &&
      row.receiverSessionId.startsWith(prefix) &&
      row.final?.reportedAt
    );
    if (record) {
      await page.getByTestId("result-source").waitFor({ timeout: 5_000 });
      const source = await page.getByTestId("result-source").innerText();
      return { source, record };
    }
    await sleep(50);
  }
  throw new Error("missing final report");
}

async function loadPack(peer, button) {
  const beforeIds = new Set((await json("/__gateway/records")).map((row) => row.requestId));
  await peer.page.getByTestId(button).click();
  return waitForRecord(peer.page, peer.prefix, beforeIds);
}

async function clearCache(page, url) {
  await page.evaluate(async (path) => {
    for (const key of await caches.keys()) {
      const cache = await caches.open(key);
      await cache.delete(path);
    }
  }, url);
}

async function applyThrottle(peer, kind) {
  const client = await peer.context.newCDPSession(peer.page);
  if (kind === "cpu") {
    await client.send("Emulation.setCPUThrottlingRate", { rate: 20 });
    return;
  }
  if (kind !== "net") throw new Error(`unknown throttle ${kind}`);
  await client.send("Network.enable");
  await client.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 80,
    downloadThroughput: 160 * 1024,
    uploadThroughput: 80 * 1024,
  });
}

async function waitForSessions(count) {
  const start = Date.now();
  while (Date.now() - start < 10_000) {
    const state = await json("/__gateway/state");
    if ((state.sessions ?? []).length === count) return;
    await sleep(50);
  }
  throw new Error(`expected ${count} sessions`);
}

function pushMapping(mapping, group, scenario, loaded, extra = {}) {
  const selected = loaded.record.candidates.find((candidate) => candidate.selected);
  mapping.push({
    group,
    scenario: scenario.name,
    requestId: loaded.record.requestId,
    source: loaded.source,
    choice: loaded.record.choice,
    candidates: loaded.record.candidates.length,
    probability: loaded.record.choiceProbability,
    selectedSessionId: loaded.record.selectedSessionId,
    withinBudget: loaded.record.attempt.withinBudget,
    pairKnown: Boolean(selected?.pair),
    freeSlots: loaded.record.candidates.map((candidate) => candidate.freeSlots),
    maxUploadSlots: loaded.record.candidates.map((candidate) => candidate.maxUploadSlots),
    active: loaded.record.candidates.map((candidate) => candidate.active),
    ...extra,
  });
}

mkdirSync(".webgrid", { recursive: true });
for (const path of [journalPath, `${journalPath}-wal`, `${journalPath}-shm`, groupsPath]) {
  rmSync(path, { force: true });
}

const server = spawn(process.execPath, ["scripts/serve.mjs"], {
  env: {
    ...process.env,
    ORIGIN_PORT: String(originPort),
    GATEWAY_PORT: String(gatewayPort),
    WEBGRID_POLICY: "random",
    WEBGRID_SEED: String(seed),
    WEBGRID_DB: journalPath,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let serverLog = "";
server.stdout.on("data", (chunk) => {
  serverLog += chunk.toString();
});
server.stderr.on("data", (chunk) => {
  serverLog += chunk.toString();
});

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--disable-features=WebRtcHideLocalIpsWithMdns", "--no-sandbox"],
});

const mapping = [];
try {
  await waitForOrigin();
  for (let group = 1; group <= groups; group += 1) {
    const scenario = scenarios[(group - 1) % scenarios.length];
    const pack = packInfo(scenario.pack);
    const first = await openPeer(browser, scenario.slots[0]);
    const firstLoad = await loadPack(first, pack.button);
    if (firstLoad.source !== "cdn") {
      throw new Error(`group ${group} first holder source ${firstLoad.source}`);
    }

    const second = await openPeer(browser, scenario.slots[1]);
    const secondLoad = await loadPack(second, pack.button);
    if (secondLoad.source !== "peer" && secondLoad.source !== "cdn") {
      throw new Error(`group ${group} second holder source ${secondLoad.source}`);
    }

    let throttled = null;
    if (scenario.throttle) {
      throttled = group % 2 === 0 ? second : first;
      await applyThrottle(throttled, scenario.throttle);
    }

    if (scenario.concurrent) {
      for (let index = 1; index <= scenario.requests; index += 1) {
        const left = await openPeer(browser, 2);
        const right = await openPeer(browser, 2);
        const beforeIds = new Set((await json("/__gateway/records")).map((row) => row.requestId));
        await Promise.all([
          left.page.getByTestId(pack.button).click(),
          right.page.getByTestId(pack.button).click(),
        ]);
        const [leftLoad, rightLoad] = await Promise.all([
          waitForRecord(left.page, left.prefix, beforeIds),
          waitForRecord(right.page, right.prefix, beforeIds),
        ]);
        pushMapping(mapping, group, scenario, leftLoad, {
          reuse: false,
          concurrent: true,
          throttledPrefix: throttled?.prefix ?? null,
        });
        pushMapping(mapping, group, scenario, rightLoad, {
          reuse: false,
          concurrent: true,
          throttledPrefix: throttled?.prefix ?? null,
        });
        await left.context.close();
        await right.context.close();
        await waitForSessions(2);
      }
    } else {
      for (let index = 1; index <= scenario.requests; index += 1) {
        const receiver = await openPeer(browser, 2);
        for (const reuse of [false, true]) {
          if (reuse) await clearCache(receiver.page, pack.url);
          const loaded = await loadPack(receiver, pack.button);
          pushMapping(mapping, group, scenario, loaded, {
            reuse,
            concurrent: false,
            throttledPrefix: throttled?.prefix ?? null,
          });
        }
        await receiver.context.close();
        await waitForSessions(2);
      }
    }

    await first.context.close();
    await second.context.close();
    await waitForSessions(0);
    console.log(`group ${group}/${groups} ${scenario.name}`);
  }
} catch (error) {
  console.error(serverLog);
  throw error;
} finally {
  await browser.close();
  server.kill("SIGTERM");
}

writeFileSync(groupsPath, `${JSON.stringify({ seed, groups, scenarios, rows: mapping }, null, 2)}\n`);
const multi = mapping.filter((row) => row.candidates >= 2);
console.log(JSON.stringify({
  journalPath,
  groupsPath,
  multiCandidate: multi.length,
  peer: multi.filter((row) => row.choice === "peer").length,
  pairKnown: multi.filter((row) => row.pairKnown).length,
  scenarios: Object.fromEntries(
    scenarios.map((scenario) => [
      scenario.name,
      multi.filter((row) => row.scenario === scenario.name).length,
    ]),
  ),
  slotSets: [...new Set(multi.map((row) => row.maxUploadSlots.join("/")))],
  activeSeen: multi.some((row) => row.active.some((value) => value > 0)),
}, null, 2));
