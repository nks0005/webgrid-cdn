import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHUNK_BYTES, type PeerMetrics, type ServerMessage } from "@webgrid/protocol";
import { describe, expect, it } from "vitest";
import { Gateway } from "../src/gateway.ts";

const objectId = "a".repeat(64);
const bytes = 3 * CHUNK_BYTES;
const metrics: PeerMetrics = {
  decisionMs: 10, channelOpenMs: 20, firstByteMs: 30, lastByteMs: 130,
  durationMs: 140, verifyMs: 5, chunks: 3, rttMs: 12, localType: "host", remoteType: "srflx",
};

function participant(gateway: Gateway) {
  const replies: ServerMessage[] = [];
  const socket = {
    send: (data: string) => replies.push(JSON.parse(data)),
    close() {},
  };
  const send = (message: unknown) => gateway.handle(socket, JSON.stringify(message));
  gateway.connect(socket);
  send({ type: "hello", siteId: "demo", buildId: "build", consent: true, maxUploadSlots: 2 });
  const welcome = replies[0];
  if (welcome.type !== "welcome") throw new Error("join failed");
  const id = welcome.sessionId;
  const get = (requestId: string) => gateway.journal.get(id, requestId)!;
  return {
    id,
    send,
    get,
    request(requestId: string, remainingMs = 8_000) {
      send({ type: "request", requestId, objectId, bytes, remainingMs, fileType: "binary" });
      return get(requestId);
    },
  };
}

describe("decision-time telemetry", () => {
  it("uses only prior observations for each sender, receiver and directed pair", () => {
    let now = 1_000;
    const gateway = new Gateway({ clock: { now: () => now } });
    const sender = participant(gateway);
    const receiver = participant(gateway);
    const cdn = receiver.request("cdn");
    expect(cdn.receiver.cdn.samples).toBe(0);
    receiver.send({ type: "report", requestId: "cdn", source: "cdn", ok: true, bytes, cdnMs: 250, totalMs: 300 });
    sender.send({ type: "announce", objectId });
    now += 500;
    const first = receiver.request("first");
    expect(first.objectDemand).toBe(1);
    expect(first.holderCount).toBe(1);
    expect(first.receiver.cdn.successMs).toMatchObject({ last: 250, samples: 1, ageMs: 500 });
    expect(first.receiver.cdn.bytesPerSecond.last).toBe(bytes * 4);
    expect(first.candidates[0]).toMatchObject({ upload: { samples: 0 }, pair: null });
    const reservationId = first.assignment!.reservationId;
    sender.send({ type: "accept", requestId: "first", reservationId });
    const done = { type: "complete", requestId: "first", reservationId, bytes, ok: true };
    sender.send(done);
    expect(gateway.snapshot().reservations).toBe(1);
    expect(receiver.get("first").attempt.ok).toBeNull();
    now += 155;
    receiver.send({ ...done, metrics });
    receiver.send({ ...done, metrics });
    receiver.send({ type: "report", requestId: "first", source: "peer", ok: true, bytes, path: "srflx", totalMs: 160 });
    receiver.send({ type: "report", requestId: "first", source: "cdn", ok: true, bytes, cdnMs: 1 });
    const completed = receiver.get("first");
    expect(completed.attempt).toMatchObject({
      sentBytes: bytes, bytes, ok: true, withinBudget: true, durationMs: 140, gatewayElapsedMs: 155,
      transferMs: 100, bytesPerSecond: 2 * CHUNK_BYTES * 10, path: "srflx", rttMs: 12,
    });
    expect(completed.final).toMatchObject({ source: "peer", totalMs: 160, cdnMs: null });
    now += 40;
    const next = receiver.request("next");
    expect(next.receiver.cdn.samples).toBe(1);
    expect(next.receiver.download.successMs.last).toBe(140);
    expect(next.candidates[0]).toMatchObject({
      upload: { samples: 1, successes: 1, bytesPerSecond: { last: 327680 } },
      pair: { lastOk: true, rttMs: { last: 12, ageMs: 40, samples: 1 }, path: { last: "srflx" } },
    });
    expect(receiver.get("first").candidates).toEqual(first.candidates);
    const other = participant(gateway).request("next");
    expect(other.candidates[0]).toMatchObject({ upload: { samples: 1 }, pair: null });
    expect(other.receiver.cdn.samples).toBe(0);
    gateway.journal.close();
  });

  it("keeps a failed attempt separate from successful CDN recovery and redacts untrusted fields", () => {
    const gateway = new Gateway();
    const sender = participant(gateway);
    const receiver = participant(gateway);
    sender.send({ type: "announce", objectId });
    const reservationId = receiver.request("miss").assignment!.reservationId;
    receiver.send({
      type: "complete", requestId: "miss", reservationId, ok: false, bytes, reason: "hash-mismatch",
      metrics: { ...metrics, localType: "192.0.2.1", rttMs: -1, sdp: "secret-sdp", url: "/share/test" },
    });
    receiver.send({
      type: "report", requestId: "miss", source: "cdn", path: "candidate:secret", ok: true,
      bytes, cdnMs: 20, totalMs: 180, verifyMs: 2,
    });
    expect(receiver.get("miss")).toMatchObject({
      attempt: { ok: false, withinBudget: false, reason: "hash-mismatch", rttMs: null, bytesPerSecond: null },
      final: { status: "success", source: "cdn", cdnMs: 20, totalMs: 180, fallback: true },
    });
    const next = receiver.request("next");
    expect(next.candidates[0].upload.failureMs.last).toBe(140);
    expect(next.candidates[0].pair?.rttMs.samples).toBe(0);
    expect(next.receiver.cdn.successMs.last).toBe(20);
    receiver.send({
      type: "complete", requestId: "next", reservationId: next.assignment!.reservationId,
      ok: false, bytes: 0, reason: "/share/private?account=secret",
    });
    receiver.send({
      type: "report", requestId: "next", source: "cdn", ok: false,
      bytes: 0, reason: "secret-sdp", cdnMs: "192.0.2.1",
    });
    expect(receiver.get("next").final).toMatchObject({ status: "fail", reason: "load-failed", cdnMs: null });
    expect(JSON.stringify([gateway.journal.list(), gateway.events.list()]))
      .not.toMatch(/secret|192\.0\.2\.1|sdp|candidate:|\/share\//);
    gateway.journal.close();
  });

  it("distinguishes a late verification, timeout and user cancellation from missing data", () => {
    let now = 0;
    const gateway = new Gateway({ clock: { now: () => now } });
    const sender = participant(gateway);
    const receiver = participant(gateway);
    sender.send({ type: "announce", objectId });
    const late = receiver.request("late", 1_649);
    receiver.send({
      type: "complete", requestId: "late", reservationId: late.assignment!.reservationId, bytes,
      ok: true, metrics: { ...metrics, lastByteMs: metrics.firstByteMs, rttMs: null },
    });
    expect(receiver.get("late").attempt).toMatchObject({ ok: true, withinBudget: false, bytesPerSecond: null });
    receiver.request("expired");
    now += 5_001;
    gateway.sweep();
    expect(receiver.get("expired").attempt).toMatchObject({
      ok: false, withinBudget: false, reason: "expired", gatewayElapsedMs: 5_001,
    });
    receiver.request("cancelled");
    receiver.send({ type: "leave" });
    expect(receiver.get("cancelled")).toMatchObject({
      attempt: { ok: null, withinBudget: null }, final: { status: "cancel" },
    });
    gateway.journal.close();
  });

  it("restores one row per request without restoring sessions and exports only observed selections", () => {
    const dir = mkdtempSync(join(tmpdir(), "webgrid-"));
    const journalPath = join(dir, "requests.sqlite");
    try {
      const gateway = new Gateway({ journalPath, policy: "random", seed: 7 });
      const receiver = participant(gateway);
      receiver.request("origin");
      receiver.send({ type: "report", requestId: "origin", source: "cdn", bytes, ok: true, cdnMs: 10 });
      for (let i = 0; i < 2; i++) participant(gateway).send({ type: "announce", objectId });
      const chosen = receiver.request("chosen");
      receiver.request("chosen");
      receiver.send({
        type: "complete", requestId: "chosen", reservationId: chosen.assignment!.reservationId,
        ok: true, bytes, metrics,
      });
      receiver.send({ type: "report", requestId: "chosen", source: "peer", path: "srflx", bytes, ok: true });
      receiver.request("interrupted");
      gateway.journal.close();

      const restarted = new Gateway({ journalPath });
      expect(restarted.snapshot()).toEqual({ sessions: 0, reservations: 0 });
      expect(restarted.journal.runId).not.toBe(chosen.runId);
      const records = restarted.journal.list();
      expect(records).toHaveLength(3);
      expect(records[1]).toMatchObject({
        runId: chosen.runId, seed: 7, policy: "random", choiceProbability: 0.5,
        fileType: "binary", bytes, peerBudgetMs: 6500, final: { status: "success" },
      });
      expect(records[1].candidates.map((candidate) => candidate.probability)).toEqual([0.5, 0.5]);
      expect(records[1].candidates.find((candidate) => !candidate.selected)?.outcome).toBe("unobserved");
      expect(records[2].final).toMatchObject({ status: "unobserved", reason: "gateway-restart" });
      restarted.journal.close();

      const script = fileURLToPath(new URL("../../../scripts/export-training.mjs", import.meta.url));
      const lines = execFileSync(process.execPath, [script], {
        env: { ...process.env, WEBGRID_DB: journalPath }, encoding: "utf8",
      }).trim().split("\n").map((line) => JSON.parse(line));
      const row = lines.find((entry) => entry.meta.requestId === "chosen");
      expect(lines.some((entry) => entry.meta.choice === "cdn")).toBe(true);
      expect(row.meta).toMatchObject({ requestId: "chosen", probability: 0.5 });
      expect(row.features).toMatchObject({
        bytes, eligibleCount: 2, holderCount: 2, pair: null, objectDemand: 1,
      });
      expect(row.features.candidates).toHaveLength(2);
      expect(row.labels).toMatchObject({ withinBudget: true, durationMs: 140 });
      expect(JSON.stringify(row.features)).not.toMatch(/sessionId|objectId|selected|final|withinBudget/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
