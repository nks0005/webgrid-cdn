import { startGateway } from "../packages/gateway/dist/server.js";
import WebSocket from "ws";

const OBJECT = "a".repeat(64);
const ROUNDS = 40;

class Client {
  sessionId = "";
  messages = [];
  socket;

  constructor(url) {
    this.socket = new WebSocket(url);
    this.socket.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString()));
    });
  }

  open() {
    return new Promise((resolve, reject) => {
      this.socket.once("open", resolve);
      this.socket.once("error", reject);
    });
  }

  send(message) {
    this.socket.send(JSON.stringify(message));
  }

  close() {
    this.socket.close();
  }

  async waitFor(type, timeoutMs = 2_000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const index = this.messages.findIndex((message) => message.type === type);
      if (index >= 0) return this.messages.splice(index, 1)[0];
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timeout waiting for ${type}`);
  }
}

async function hello(client, slots) {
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

async function runPolicy(policy, seed) {
  const running = await startGateway({ port: 0, policy, seed });
  const url = `ws://127.0.0.1:${running.port}`;
  const free = new Client(url);
  const busy = new Client(url);
  const receiver = new Client(url);
  await Promise.all([free.open(), busy.open(), receiver.open()]);
  await hello(free, 2);
  await hello(busy, 1);
  await hello(receiver, 1);
  free.send({ type: "announce", objectId: OBJECT });
  busy.send({ type: "announce", objectId: OBJECT });
  await new Promise((resolve) => setTimeout(resolve, 30));

  const counts = { [free.sessionId]: 0, [busy.sessionId]: 0 };
  for (let round = 0; round < ROUNDS; round += 1) {
    const requestId = `${policy}-${round}`;
    receiver.send({
      type: "request",
      requestId,
      objectId: OBJECT,
      remainingMs: 8_000,
    });
    const assigned = await receiver.waitFor("assigned");
    counts[assigned.peerSessionId] += 1;
    const sender = assigned.peerSessionId === free.sessionId ? free : busy;
    sender.send({
      type: "accept",
      requestId,
      reservationId: assigned.reservationId,
    });
    receiver.send({
      type: "complete",
      requestId,
      reservationId: assigned.reservationId,
      ok: true,
      bytes: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const records = running.gateway.journal.list();
  free.close();
  busy.close();
  receiver.close();
  await running.close();
  return {
    policy,
    seed,
    rounds: ROUNDS,
    freeSlotsHolder: counts[free.sessionId],
    fewerSlotsHolder: counts[busy.sessionId],
    recorded: records.length,
    probability: records[0]?.candidates.find((candidate) => candidate.selected)?.probability ?? null,
  };
}

const rule = await runPolicy("rule", 1);
const random = await runPolicy("random", 1);
console.log(JSON.stringify({ rule, random }, null, 2));
