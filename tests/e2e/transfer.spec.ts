import { expect, test, type Browser, type Page } from "@playwright/test";
import type { RequestRecord } from "@webgrid/gateway";

async function openPeer(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("");
  await page.getByTestId("join").click();
  await expect(page.getByTestId("status")).toContainText("참여 중");
  return page;
}

async function records(page: Page): Promise<RequestRecord[]> {
  return page.request.get("/__gateway/records").then((response) => response.json());
}

async function lastReport(page: Page): Promise<RequestRecord> {
  await expect.poll(async () => (await records(page)).at(-1)?.final.reportedAt).toEqual(expect.any(Number));
  return (await records(page)).at(-1)!;
}

async function originHits(page: Page, path: string): Promise<number> {
  const response = await page.request.get("/__origin/logs");
  const logs = (await response.json()) as Array<{ path: string }>;
  return logs.filter((entry) => entry.path === path).length;
}

test.beforeEach(async ({ request }) => {
  await request.post("/__origin/reset");
  await expect
    .poll(async () => {
      const state = await request.get("/__gateway/state").then((response) => response.json());
      return state.sessions.length;
    })
    .toBe(0);
});

test.afterEach(async ({ browser }) => {
  for (const context of browser.contexts()) {
    await context.close();
  }
});

test("second browser receives the pack from the first peer", async ({
  browser,
  request,
}) => {
  const manifest = await request.get("/share/manifest.json").then((response) =>
    response.json(),
  );
  const pack = manifest.objects.find(
    (object: { url: string }) => object.url === "/share/pack-256k.bin",
  );

  const sender = await openPeer(browser);
  await sender.getByTestId("load-pack").click();
  await expect(sender.getByTestId("result-source")).toHaveText("cdn");
  await expect(sender.getByTestId("result-hash")).toHaveText(pack.sha256);
  const origin = await lastReport(sender);
  expect(origin.final).toMatchObject({ source: "cdn", fallback: false, cdnMs: expect.any(Number) });
  expect(origin.attempt.withinBudget).toBeNull();

  const receiver = await openPeer(browser);
  await receiver.getByTestId("load-pack").click();
  await expect(receiver.getByTestId("result-source")).toHaveText("peer");
  await expect(receiver.getByTestId("result-hash")).toHaveText(pack.sha256);
  await expect(receiver.getByTestId("result-path")).not.toHaveText("relay");
  await expect(receiver.getByTestId("result-path")).not.toHaveText("none");
  await expect(receiver.getByTestId("result-path")).not.toHaveText("unknown");
  await expect(receiver.getByTestId("event-log")).toContainText("recv-assigned");
  await expect(receiver.getByTestId("event-log")).toContainText("recv-verified");
  await expect(receiver.getByTestId("event-log")).toContainText("source=peer");
  await expect(sender.getByTestId("event-log")).toContainText("send-done");

  expect(await originHits(receiver, "/share/pack-256k.bin")).toBe(1);
  const peerRecord = await lastReport(receiver);
  expect(peerRecord).toMatchObject({
    choice: "peer", fileType: "binary", bytes: pack.bytes,
    attempt: {
      bytes: pack.bytes, sentBytes: pack.bytes, chunks: 16, withinBudget: true,
      channelOpenMs: expect.any(Number), transferMs: expect.any(Number), verifyMs: expect.any(Number),
      rttMs: expect.any(Number), path: expect.stringMatching(/^(host|prflx|srflx)$/),
    },
    final: { status: "success", source: "peer", totalMs: expect.any(Number), cdnMs: null },
  });
  expect(peerRecord.holderCount).toBe(1);
  expect(peerRecord.candidates[0].pair).toBeNull();
  expect(JSON.stringify(await records(receiver))).not.toMatch(/sdp|candidate:|\/share\//);
  await expect(receiver.getByTestId("origin-log")).toContainText("/share/pack-256k.bin");

  const events = await request.get("/__gateway/events").then((response) => response.json());
  const names = events.map((entry: { event: string }) => entry.event);
  expect(names).toEqual(
    expect.arrayContaining(["hello", "announce", "request", "select", "reserve", "signal"]),
  );
  expect(JSON.stringify(events)).not.toMatch(/sdp|candidate:|\/share\//);
  await receiver.getByTestId("refresh-gateway").click();
  await expect(receiver.getByTestId("gateway-log")).toContainText("select");
  await expect(receiver.getByTestId("gateway-state")).toContainText("보유");
  await receiver.getByTestId("refresh-records").click();
  const latest = receiver.getByTestId("decision-log").locator("li").first();
  await expect(latest).toContainText(peerRecord.requestId.slice(0, 8));
  await latest.locator("summary").click();
  await expect(latest).toContainText("이전 RTT 미측정");
  await expect(latest).toContainText("보유 1");
  await expect(latest).toContainText("조각 16개");
  await expect(latest).toContainText(`RTT ${peerRecord.attempt.rttMs!.toFixed(1)}ms`);
  await expect(latest).toContainText("기한 내 성공 예");

  const next = manifest.objects.find((object: { bytes: number }) => object.bytes === 1_048_576);
  await sender.getByTestId("load-pack-1m").click();
  await expect(sender.getByTestId("result-hash")).toHaveText(next.sha256);
  expect((await lastReport(sender)).receiver.cdn.successMs.last).toBe(origin.final.cdnMs);
  await receiver.getByTestId("load-pack-1m").click();
  await expect(receiver.getByTestId("result-hash")).toHaveText(next.sha256);
  const repeat = await lastReport(receiver);
  expect(repeat.final.source).toBe("peer");
  expect(repeat.attempt.chunks).toBe(64);
  expect(repeat.candidates[0].pair?.rttMs.last).toBe(peerRecord.attempt.rttMs);
  expect(repeat.candidates[0].upload.successMs.last).toBe(peerRecord.attempt.durationMs);
  expect(repeat.receiver.download.samples).toBe(1);
});

test("a peer setup failure is not relabeled as success when CDN recovers", async ({ browser }) => {
  const sender = await openPeer(browser);
  await sender.getByTestId("load-pack").click();
  await expect(sender.getByTestId("result-source")).toHaveText("cdn");
  const receiver = await openPeer(browser);
  await receiver.evaluate(() => {
    RTCPeerConnection.prototype.createOffer = async () => { throw new Error("channel-error"); };
  });
  await receiver.getByTestId("load-pack").click();
  await expect(receiver.getByTestId("result-source")).toHaveText("cdn");
  const record = await lastReport(receiver);
  expect(record).toMatchObject({
    choice: "peer",
    attempt: { ok: false, reason: "channel-error", withinBudget: false, rttMs: null },
    final: { status: "success", source: "cdn", fallback: true, cdnMs: expect.any(Number) },
  });
  expect(record.final.totalMs!).toBeGreaterThanOrEqual(record.final.cdnMs!);
  expect(await originHits(receiver, "/share/pack-256k.bin")).toBe(2);
});

test("a concurrent cache hit cannot overwrite an in-flight peer report", async ({ browser }) => {
  const sender = await openPeer(browser);
  await sender.getByTestId("load-pack").click();
  await expect(sender.getByTestId("result-source")).toHaveText("cdn");
  const receiver = await openPeer(browser);
  await receiver.getByTestId("load-image").click();
  await expect(receiver.getByTestId("result-source")).toHaveText("cdn");
  const before = await records(receiver);
  await receiver.evaluate(() => {
    const prototype: { createOffer(): Promise<RTCSessionDescriptionInit> } = RTCPeerConnection.prototype;
    const createOffer = prototype.createOffer;
    prototype.createOffer = async function () {
      await new Promise((resume) => window.addEventListener("resume-offer", resume, { once: true }));
      return createOffer.call(this);
    };
  });
  await receiver.getByTestId("load-pack").click();
  await expect(receiver.getByTestId("event-log")).toContainText("recv-assigned");
  await receiver.getByTestId("load-image").click();
  await expect(receiver.getByTestId("result-source")).toHaveText("cache");
  await receiver.evaluate(() => window.dispatchEvent(new Event("resume-offer")));
  await expect(receiver.getByTestId("result-source")).toHaveText("peer");
  const record = await lastReport(receiver);
  expect(record.final).toMatchObject({ source: "peer", bytes: 262144, status: "success" });
  expect(await records(receiver)).toHaveLength(before.length + 1);
});

test("receiver falls back to origin after the sender tab closes", async ({
  browser,
}) => {
  const sender = await openPeer(browser);
  await sender.getByTestId("load-pack").click();
  await expect(sender.getByTestId("result-source")).toHaveText("cdn");
  await sender.context().close();
  await new Promise((resolve) => setTimeout(resolve, 200));

  const receiver = await openPeer(browser);
  await receiver.getByTestId("load-pack").click();
  await expect(receiver.getByTestId("result-source")).toHaveText("cdn");
  expect(await originHits(receiver, "/share/pack-256k.bin")).toBe(2);
});

test("join works when the page is not yet controlled by the service worker", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto("");
  await page.getByTestId("join").click();
  await expect(page.getByTestId("status")).toContainText("참여 중");

  const client = await context.newCDPSession(page);
  await client.send("Network.enable");
  await client.send("Network.setBypassServiceWorker", { bypass: true });
  await client.send("Page.reload", { ignoreCache: true });
  await page.getByTestId("join").waitFor();
  await client.send("Network.setBypassServiceWorker", { bypass: false });
  await expect(page.getByTestId("status")).toHaveText("참여 전");
  expect(await page.evaluate(() => navigator.serviceWorker.controller === null)).toBe(
    true,
  );

  await page.getByTestId("join").click();
  await expect(page.getByTestId("status")).toContainText("참여 중");
  await page.getByTestId("load-pack").click();
  await expect(page.getByTestId("result-source")).toHaveText("cdn");
});

test("receiver can fetch from one of two holders", async ({ browser, request }) => {
  const first = await openPeer(browser);
  await first.getByTestId("load-pack").click();
  await expect(first.getByTestId("result-source")).toHaveText("cdn");

  const second = await openPeer(browser);
  await second.getByTestId("load-pack").click();
  await expect(second.getByTestId("result-source")).toHaveText("peer");

  const receiver = await openPeer(browser);
  await receiver.getByTestId("load-pack").click();
  await expect(receiver.getByTestId("result-source")).toHaveText("peer");
  await expect(receiver.getByTestId("result-hash")).toHaveText(
    (await request.get("/share/manifest.json").then((response) => response.json())).objects.find(
      (object: { url: string }) => object.url === "/share/pack-256k.bin",
    ).sha256,
  );

  const multi = await lastReport(receiver);
  const policy = process.env.WEBGRID_POLICY ?? "rule";
  expect(multi.policy).toBe(policy);
  expect(multi.choice).toBe("peer");
  expect(multi.candidates).toHaveLength(2);
  expect(multi.choiceProbability).toBe(policy === "random" ? 0.5 : 1);
  expect(multi.candidates.find((candidate) => !candidate.selected)?.outcome).toBe("unobserved");
});

test("same browser reuses the verified local cache", async ({ browser }) => {
  const page = await openPeer(browser);
  await page.getByTestId("load-pack").click();
  await expect(page.getByTestId("result-source")).toHaveText("cdn");
  const before = await page.request.get("/__gateway/events").then((response) => response.json());
  const requestsBefore = before.filter((entry: { event: string }) => entry.event === "request").length;
  await page.getByTestId("load-pack").click();
  await expect(page.getByTestId("result-source")).toHaveText("cache");
  expect(await originHits(page, "/share/pack-256k.bin")).toBe(1);
  const after = await page.request.get("/__gateway/events").then((response) => response.json());
  const requestsAfter = after.filter((entry: { event: string }) => entry.event === "request").length;
  expect(requestsAfter).toBe(requestsBefore);
});
