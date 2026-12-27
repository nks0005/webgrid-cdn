import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startGateway, type RunningGateway } from "../src/server.ts";
import type { ServerMessage } from "@webgrid/protocol";

const OBJECT = "a".repeat(64);

class Client {
  readonly messages: ServerMessage[] = [];
  sessionId = "";
  private readonly socket: WebSocket;

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString()) as ServerMessage);
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.once("open", () => resolve());
      this.socket.once("error", reject);
    });
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  close(): void {
    this.socket.close();
  }

  async waitFor<T extends ServerMessage["type"]>(
    type: T,
    timeoutMs = 2_000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = this.messages.find((message) => message.type === type);
      if (found) return found as Extract<ServerMessage, { type: T }>;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`timeout waiting for ${type}: ${JSON.stringify(this.messages)}`);
  }
}

async function hello(client: Client, slots = 1): Promise<void> {
  client.send({
    type: "hello",
    siteId: "demo",
    buildId: "build",
    consent: true,
    maxUploadSlots: slots,
  });
  const welcome = await client.waitFor("welcome");
  client.sessionId = welcome.sessionId;
}

let running: RunningGateway | undefined;
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients) client.close();
  clients.length = 0;
  await running?.close();
  running = undefined;
});

async function boot(): Promise<string> {
  running = await startGateway({ port: 0 });
  return `ws://127.0.0.1:${running.port}`;
}

describe("gateway", () => {
  it("assigns the holder and keeps the file body off the gateway", async () => {
    const url = await boot();
    const holder = new Client(url);
    const receiver = new Client(url);
    clients.push(holder, receiver);
    await holder.open();
    await receiver.open();
    await hello(holder);
    await hello(receiver);
    holder.send({ type: "announce", objectId: OBJECT });
    receiver.send({
      type: "request",
      requestId: "r1",
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    const assigned = await receiver.waitFor("assigned");
    expect(assigned.role).toBe("receiver");
    expect(assigned.peerSessionId).toBe(holder.sessionId);
    const senderNotice = await holder.waitFor("assigned");
    expect(senderNotice.role).toBe("sender");
  });

  it("reserves the last slot for only one concurrent request", async () => {
    const url = await boot();
    const holder = new Client(url);
    const first = new Client(url);
    const second = new Client(url);
    clients.push(holder, first, second);
    await Promise.all([holder.open(), first.open(), second.open()]);
    await hello(holder, 1);
    await hello(first);
    await hello(second);
    holder.send({ type: "announce", objectId: OBJECT });
    await new Promise((resolve) => setTimeout(resolve, 30));
    first.send({
      type: "request",
      requestId: "r1",
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    second.send({
      type: "request",
      requestId: "r2",
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    const outcomes = await Promise.all([
      Promise.race([first.waitFor("assigned"), first.waitFor("cdn")]),
      Promise.race([second.waitFor("assigned"), second.waitFor("cdn")]),
    ]);
    const assigned = outcomes.filter((message) => message.type === "assigned");
    const cdn = outcomes.filter((message) => message.type === "cdn");
    expect(assigned).toHaveLength(1);
    expect(cdn).toHaveLength(1);
  });

  it("returns CDN when the only holder disconnects before the next request", async () => {
    const url = await boot();
    const holder = new Client(url);
    const receiver = new Client(url);
    clients.push(holder, receiver);
    await holder.open();
    await receiver.open();
    await hello(holder);
    await hello(receiver);
    holder.send({ type: "announce", objectId: OBJECT });
    await new Promise((resolve) => setTimeout(resolve, 30));
    holder.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    receiver.send({
      type: "request",
      requestId: "r2",
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    const cdn = await receiver.waitFor("cdn");
    expect(cdn.reason).toBe("no-candidate");
  });

  it("replays the same decision for a repeated request id", async () => {
    const url = await boot();
    const holder = new Client(url);
    const receiver = new Client(url);
    clients.push(holder, receiver);
    await holder.open();
    await receiver.open();
    await hello(holder);
    await hello(receiver);
    holder.send({ type: "announce", objectId: OBJECT });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const request = {
      type: "request",
      requestId: "same",
      objectId: OBJECT,
      remainingMs: 8_000,
    };
    receiver.send(request);
    const first = await receiver.waitFor("assigned");
    receiver.messages.length = 0;
    receiver.send(request);
    const second = await receiver.waitFor("assigned");
    expect(second.reservationId).toBe(first.reservationId);
  });

  it("records decision-time candidates and the final report without signaling secrets", async () => {
    const url = await boot();
    const holder = new Client(url);
    const other = new Client(url);
    const receiver = new Client(url);
    clients.push(holder, other, receiver);
    await Promise.all([holder.open(), other.open(), receiver.open()]);
    await hello(holder, 2);
    await hello(other, 1);
    await hello(receiver);
    holder.send({ type: "announce", objectId: OBJECT });
    other.send({ type: "announce", objectId: OBJECT });
    await new Promise((resolve) => setTimeout(resolve, 30));
    receiver.send({
      type: "request",
      requestId: "logged",
      objectId: OBJECT,
      remainingMs: 8_000,
      bytes: 262144,
    });
    const assigned = await receiver.waitFor("assigned");
    holder.send({
      type: "accept",
      requestId: "logged",
      reservationId: assigned.reservationId,
    });
    receiver.send({
      type: "complete",
      requestId: "logged",
      reservationId: assigned.reservationId,
      ok: true,
      bytes: 262144,
    });
    receiver.send({
      type: "report",
      requestId: "logged",
      source: "peer",
      path: "host",
      bytes: 262144,
      ok: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const response = await fetch(`http://127.0.0.1:${running?.port}/records`);
    const records = (await response.json()) as Array<{
      requestId: string;
      choice: string;
      selectedSessionId: string | null;
      candidates: Array<{ sessionId: string; selected: boolean; outcome: string }>;
      attempt: { ok: boolean | null; bytes: number };
      final: { status: string; source: string | null; path: string | null };
    }>;
    expect(records).toHaveLength(1);
    expect(records[0].requestId).toBe("logged");
    expect(records[0].choice).toBe("peer");
    expect(records[0].candidates).toHaveLength(2);
    expect(records[0].candidates.filter((candidate) => candidate.selected)).toHaveLength(1);
    expect(
      records[0].candidates
        .filter((candidate) => !candidate.selected)
        .every((candidate) => candidate.outcome === "unobserved"),
    ).toBe(true);
    expect(records[0].attempt.ok).toBe(true);
    expect(records[0].final).toMatchObject({
      status: "success",
      source: "peer",
      path: "host",
    });
    const serialized = JSON.stringify(records);
    expect(serialized).not.toMatch(/sdp|candidate:|\/share\//);
  });

  it("exposes session, holder, selection, and signaling logs without sdp", async () => {
    const url = await boot();
    const holder = new Client(url);
    const receiver = new Client(url);
    clients.push(holder, receiver);
    await Promise.all([holder.open(), receiver.open()]);
    await hello(holder, 2);
    await hello(receiver);
    holder.send({ type: "announce", objectId: OBJECT });
    holder.send({ type: "heartbeat" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    receiver.send({
      type: "request",
      requestId: "visible",
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    const assigned = await receiver.waitFor("assigned");
    receiver.send({
      type: "signal",
      reservationId: assigned.reservationId,
      payload: { kind: "offer", sdp: "v=0 secret-sdp" },
    });
    receiver.send({
      type: "request",
      requestId: "visible",
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const events = (await fetch(`http://127.0.0.1:${running?.port}/events`).then(
      (response) => response.json(),
    )) as Array<{ event: string; detail: string }>;
    const state = (await fetch(`http://127.0.0.1:${running?.port}/state`).then(
      (response) => response.json(),
    )) as {
      ttlMs: number;
      sessions: Array<{ sessionId: string; objects: string[] }>;
      holders: Array<{ objectId: string; sessions: string[] }>;
    };
    const names = events.map((entry) => entry.event);
    expect(names).toEqual(
      expect.arrayContaining([
        "hello",
        "announce",
        "heartbeat",
        "request",
        "select",
        "reserve",
        "signal",
        "request-replay",
      ]),
    );
    expect(events.some((entry) => entry.detail.includes("kind=offer"))).toBe(true);
    expect(state.ttlMs).toBe(15000);
    expect(state.sessions).toHaveLength(2);
    expect(state.holders[0]?.objectId).toBe(OBJECT);
    expect(JSON.stringify({ events, state })).not.toMatch(/secret-sdp|sdp|candidate:|\/share\//);
  });

  it("keeps two holders visible and records the active policy", async () => {
    const url = await boot();
    const first = new Client(url);
    const second = new Client(url);
    const receiver = new Client(url);
    clients.push(first, second, receiver);
    await Promise.all([first.open(), second.open(), receiver.open()]);
    await hello(first, 2);
    await hello(second, 1);
    await hello(receiver);
    first.send({ type: "announce", objectId: OBJECT });
    second.send({ type: "announce", objectId: OBJECT });
    await new Promise((resolve) => setTimeout(resolve, 30));
    receiver.send({
      type: "request",
      requestId: "two",
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    const assigned = await receiver.waitFor("assigned");
    expect(assigned.peerSessionId).toBe(first.sessionId);
    const records = running!.gateway.journal.list();
    expect(records).toHaveLength(1);
    expect(records[0].policy).toBe("rule");
    expect(records[0].candidates).toHaveLength(2);
    expect(records[0].candidates.find((candidate) => candidate.selected)?.probability).toBe(1);
  });
});
