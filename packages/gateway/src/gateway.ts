import { randomUUID } from "node:crypto";
import {
  CDN_RESERVE_MS,
  DEFAULT_UPLOAD_SLOTS,
  HEARTBEAT_MS,
  RESERVE_TTL_MS,
  SESSION_TTL_MS,
  TRANSFER_TTL_MS,
  failureCode,
  iceType,
  isSha256Hex,
  type ClientMessage,
  type ServerMessage,
  type SignalPayload,
} from "@webgrid/protocol";
import { EventLog, shortId } from "./events.js";
import { TransferHistory } from "./history.js";
import { Journal, type CandidateSnapshot } from "./journal.js";
import { byteCount, ms } from "./measurements.js";
import {
  createRng,
  rankCandidates,
  selectSender,
  type Policy,
} from "./scheduler.js";

export interface Clock {
  now(): number;
}

export interface PeerSocket {
  send(data: string): void;
  close(): void;
}

interface Reservation {
  id: string;
  requestId: string;
  objectId: string;
  bytes: number | null;
  senderId: string;
  receiverId: string;
  state: "reserved" | "active";
  expiresAt: number;
}

interface Session {
  id: string;
  socket: PeerSocket;
  siteId: string;
  buildId: string;
  consented: boolean;
  maxUploadSlots: number;
  lastSeen: number;
  objects: Set<string>;
  reserved: Map<string, Reservation>;
  active: Map<string, Reservation>;
  attempts: number;
  successes: number;
  upload: TransferHistory;
  download: TransferHistory;
  cdn: TransferHistory;
  pairs: Map<string, TransferHistory>;
  decisions: Map<string, ServerMessage>;
}

export interface GatewayOptions {
  clock?: Clock;
  heartbeatMs?: number;
  sessionTtlMs?: number;
  reserveTtlMs?: number;
  transferTtlMs?: number;
  cdnReserveMs?: number;
  policy?: Policy;
  seed?: number;
  journalPath?: string;
}

function contentKey(siteId: string, buildId: string, objectId: string): string {
  return `${siteId}\n${buildId}\n${objectId}`;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export class Gateway {
  readonly heartbeatMs: number;
  readonly sessionTtlMs: number;
  readonly reserveTtlMs: number;
  readonly transferTtlMs: number;
  readonly cdnReserveMs: number;
  readonly policy: Policy;
  readonly seed: number;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly sessions = new Map<string, Session>();
  private readonly sockets = new Map<PeerSocket, string>();
  private readonly holders = new Map<string, Set<string>>();
  private readonly reservations = new Map<string, Reservation>();
  private readonly demand = new Map<string, number>();
  readonly journal: Journal;
  readonly events = new EventLog();

  constructor(options: GatewayOptions = {}) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;
    this.reserveTtlMs = options.reserveTtlMs ?? RESERVE_TTL_MS;
    this.transferTtlMs = options.transferTtlMs ?? TRANSFER_TTL_MS;
    this.cdnReserveMs = options.cdnReserveMs ?? CDN_RESERVE_MS;
    this.policy = options.policy ?? "rule";
    this.seed = (options.seed ?? 1) >>> 0;
    this.random = createRng(this.seed);
    this.journal = new Journal(options.journalPath);
    for (const record of this.journal.list()) {
      const key = contentKey(record.siteId, record.buildId, record.objectId);
      this.demand.set(key, (this.demand.get(key) ?? 0) + 1);
    }
  }

  connect(socket: PeerSocket): void {
    this.sockets.set(socket, "");
  }

  disconnect(socket: PeerSocket): void {
    const sessionId = this.sockets.get(socket);
    this.sockets.delete(socket);
    if (sessionId) this.dropSession(sessionId, "disconnect");
  }

  handle(socket: PeerSocket, raw: string): void {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send(socket, { type: "error", message: "invalid-json" });
      return;
    }
    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      this.send(socket, { type: "error", message: "invalid-message" });
      return;
    }
    if (message.type === "hello") {
      this.onHello(socket, message);
      return;
    }
    const session = this.sessionOf(socket);
    if (!session) {
      this.send(socket, { type: "error", message: "hello-required" });
      return;
    }
    session.lastSeen = this.clock.now();
    switch (message.type) {
      case "heartbeat":
        this.note("heartbeat", `session=${shortId(session.id)}`);
        return;
      case "announce":
        this.onAnnounce(session, message.objectId);
        return;
      case "withdraw":
        this.onWithdraw(session, message.objectId);
        return;
      case "request":
        this.onRequest(session, message);
        return;
      case "report":
        this.onReport(session, message);
        return;
      case "accept":
        this.onAccept(session, message.requestId, message.reservationId);
        return;
      case "complete":
        this.onComplete(session, message);
        return;
      case "signal":
        this.onSignal(session, message.reservationId, message.payload);
        return;
      case "leave":
        this.dropSession(session.id, "leave");
        return;
      default:
        this.send(socket, { type: "error", message: "unknown-type" });
    }
  }

  sweep(): void {
    const now = this.clock.now();
    for (const session of [...this.sessions.values()]) {
      if (now - session.lastSeen > this.sessionTtlMs) {
        this.dropSession(session.id, "ttl");
      }
    }
    for (const reservation of [...this.reservations.values()]) {
      if (now > reservation.expiresAt) {
        this.release(reservation, "expired");
      }
    }
  }

  snapshot() {
    return {
      sessions: this.sessions.size,
      reservations: this.reservations.size,
    };
  }

  inspect() {
    const now = this.clock.now();
    return {
      runId: this.journal.runId,
      seed: this.seed,
      policy: this.policy,
      heartbeatMs: this.heartbeatMs,
      ttlMs: this.sessionTtlMs,
      sessions: [...this.sessions.values()].map((session) => ({
        sessionId: session.id,
        siteId: session.siteId,
        buildId: session.buildId,
        objects: [...session.objects],
        maxUploadSlots: session.maxUploadSlots,
        reserved: session.reserved.size,
        active: session.active.size,
        heartbeatAgeMs: now - session.lastSeen,
      })),
      holders: [...this.holders.entries()].map(([key, ids]) => {
        const [siteId, buildId, objectId] = key.split("\n");
        return { siteId, buildId, objectId, sessions: [...ids] };
      }),
      reservations: [...this.reservations.values()].map((reservation) => ({
        reservationId: reservation.id,
        requestId: reservation.requestId,
        objectId: reservation.objectId,
        senderId: reservation.senderId,
        receiverId: reservation.receiverId,
        state: reservation.state,
        expiresAt: reservation.expiresAt,
      })),
    };
  }

  private note(event: string, detail: string): void {
    this.events.push(this.clock.now(), event, detail);
  }

  private onHello(
    socket: PeerSocket,
    message: Extract<ClientMessage, { type: "hello" }>,
  ): void {
    if (this.sockets.get(socket)) {
      this.send(socket, { type: "error", message: "already-hello" });
      return;
    }
    if (!isId(message.siteId) || !isId(message.buildId) || message.consent !== true) {
      this.send(socket, { type: "error", message: "consent-required" });
      return;
    }
    const slots = Number.isInteger(message.maxUploadSlots)
      ? Math.min(8, Math.max(1, message.maxUploadSlots))
      : DEFAULT_UPLOAD_SLOTS;
    const session: Session = {
      id: randomUUID(),
      socket,
      siteId: message.siteId,
      buildId: message.buildId,
      consented: true,
      maxUploadSlots: slots,
      lastSeen: this.clock.now(),
      objects: new Set(),
      reserved: new Map(),
      active: new Map(),
      attempts: 0,
      successes: 0,
      upload: new TransferHistory(),
      download: new TransferHistory(),
      cdn: new TransferHistory(),
      pairs: new Map(),
      decisions: new Map(),
    };
    this.sessions.set(session.id, session);
    this.sockets.set(socket, session.id);
    this.note(
      "hello",
      `session=${shortId(session.id)} site=${session.siteId} build=${session.buildId} slots=${session.maxUploadSlots}`,
    );
    this.send(socket, {
      type: "welcome",
      sessionId: session.id,
      heartbeatMs: this.heartbeatMs,
      ttlMs: this.sessionTtlMs,
    });
  }

  private onAnnounce(session: Session, objectId: string): void {
    if (!isSha256Hex(objectId)) {
      this.send(session.socket, { type: "error", message: "invalid-object" });
      return;
    }
    session.objects.add(objectId);
    const key = contentKey(session.siteId, session.buildId, objectId);
    const set = this.holders.get(key) ?? new Set<string>();
    set.add(session.id);
    this.holders.set(key, set);
    this.note(
      "announce",
      `session=${shortId(session.id)} object=${shortId(objectId)} holders=${set.size}`,
    );
  }

  private onWithdraw(session: Session, objectId?: string): void {
    const ids = objectId ? [objectId] : [...session.objects];
    for (const id of ids) this.removeHolder(session, id);
    this.note(
      "withdraw",
      `session=${shortId(session.id)} objects=${ids.length}`,
    );
  }

  private onRequest(
    session: Session,
    message: Extract<ClientMessage, { type: "request" }>,
  ): void {
    if (!isId(message.requestId) || !isSha256Hex(message.objectId)) {
      this.send(session.socket, { type: "error", message: "invalid-request" });
      return;
    }
    const previous = session.decisions.get(message.requestId);
    if (previous) {
      this.note(
        "request-replay",
        `receiver=${shortId(session.id)} request=${shortId(message.requestId)} decision=${previous.type}`,
      );
      this.send(session.socket, previous);
      return;
    }
    const requestedAt = this.clock.now();
    const remainingMs = ms(message.remainingMs) ?? 0;
    const candidates = this.candidatesFor(session, message.objectId, requestedAt);
    const demandKey = contentKey(session.siteId, session.buildId, message.objectId);
    const objectDemand = this.demand.get(demandKey) ?? 0;
    this.demand.set(demandKey, objectDemand + 1);
    const input = {
      requestedAt,
      siteId: session.siteId,
      buildId: session.buildId,
      receiverSessionId: session.id,
      requestId: message.requestId,
      objectId: message.objectId,
      bytes: byteCount(message.bytes),
      fileType: message.fileType === "image" || message.fileType === "binary" || message.fileType === "other"
        ? message.fileType : null,
      policy: this.policy,
      seed: this.seed,
      remainingMs,
      cdnReserveMs: this.cdnReserveMs,
      peerBudgetMs: Math.max(0, remainingMs - this.cdnReserveMs),
      objectDemand,
      holderCount: candidates.length,
      receiver: {
        cdn: session.cdn.snapshot(requestedAt),
        download: session.download.snapshot(requestedAt),
      },
      candidates,
    };
    this.note(
      "request",
      `receiver=${shortId(session.id)} request=${shortId(message.requestId)} object=${shortId(message.objectId)} remain=${remainingMs}ms candidates=${candidates.length}`,
    );
    const choice = selectSender({ ...input, random: this.random });
    const rankedIds = rankCandidates(
      candidates.filter((candidate) => candidate.freeSlots > 0),
    ).map((candidate) => candidate.sessionId);
    const decidedAt = this.clock.now();
    const sender = choice.path === "peer" ? this.sessions.get(choice.sessionId) : undefined;
    if (choice.path === "cdn" || !sender || this.freeSlots(sender) <= 0) {
      const reason = choice.path === "cdn" ? choice.reason : "reserve-failed";
      const reply: ServerMessage = {
        type: "cdn",
        requestId: message.requestId,
        reason,
      };
      session.decisions.set(message.requestId, reply);
      this.journal.begin({
        ...input,
        decidedAt,
        choice: "cdn",
        reason,
        selectedSessionId: null,
        probability: 0,
        rankedIds,
      });
      this.note(
        "select",
        `request=${shortId(message.requestId)} policy=${this.policy} choice=cdn reason=${reason}`,
      );
      this.send(session.socket, reply);
      return;
    }
    const reservation: Reservation = {
      id: randomUUID(),
      requestId: message.requestId,
      objectId: message.objectId,
      bytes: input.bytes,
      senderId: sender.id,
      receiverId: session.id,
      state: "reserved",
      expiresAt: decidedAt + this.reserveTtlMs,
    };
    sender.reserved.set(reservation.id, reservation);
    this.reservations.set(reservation.id, reservation);
    const receiverMsg: ServerMessage = {
      type: "assigned",
      requestId: message.requestId,
      reservationId: reservation.id,
      role: "receiver",
      peerSessionId: sender.id,
      objectId: message.objectId,
      expiresAt: reservation.expiresAt,
    };
    const senderMsg: ServerMessage = {
      type: "assigned",
      requestId: message.requestId,
      reservationId: reservation.id,
      role: "sender",
      peerSessionId: session.id,
      objectId: message.objectId,
      expiresAt: reservation.expiresAt,
    };
    session.decisions.set(message.requestId, receiverMsg);
    this.journal.begin({
      ...input,
      decidedAt,
      choice: "peer",
      reason: null,
      selectedSessionId: sender.id,
      probability: choice.probability,
      rankedIds,
      reservationId: reservation.id,
    });
    this.note(
      "select",
      `request=${shortId(message.requestId)} policy=${this.policy} choice=peer sender=${shortId(sender.id)} p=${choice.probability}`,
    );
    this.note(
      "reserve",
      `reservation=${shortId(reservation.id)} sender=${shortId(sender.id)} receiver=${shortId(session.id)} ttl=${this.reserveTtlMs}ms free=${this.freeSlots(sender)}`,
    );
    this.send(session.socket, receiverMsg);
    this.send(sender.socket, senderMsg);
  }

  private onReport(
    session: Session,
    message: Extract<ClientMessage, { type: "report" }>,
  ): void {
    if (
      !isId(message.requestId) ||
      (message.source !== "peer" && message.source !== "cdn") ||
      typeof message.ok !== "boolean"
    ) {
      this.send(session.socket, { type: "error", message: "invalid-report" });
      return;
    }
    const now = this.clock.now();
    const record = this.journal.markReport(session.id, now, message);
    if (!record) return;
    if (record.final.cdnMs !== null) {
      session.cdn.observe({
        at: now,
        ok: message.ok,
        durationMs: record.final.cdnMs,
        bytesPerSecond: record.final.cdnBytesPerSecond,
      });
    }
    if (record.final.fallback && record.assignment) {
      const pending = this.reservations.get(record.assignment.reservationId);
      if (pending) this.release(pending, "peer-timeout");
    }
    this.note(
      "report",
      `receiver=${shortId(session.id)} request=${shortId(message.requestId)} source=${message.source} ok=${message.ok} bytes=${record.final.bytes}`,
    );
  }

  private onAccept(
    session: Session,
    requestId: string,
    reservationId: string,
  ): void {
    const reservation = this.reservations.get(reservationId);
    if (
      !reservation ||
      reservation.senderId !== session.id ||
      reservation.requestId !== requestId ||
      reservation.state !== "reserved"
    ) {
      this.send(session.socket, { type: "error", message: "invalid-accept" });
      return;
    }
    session.reserved.delete(reservation.id);
    reservation.state = "active";
    reservation.expiresAt = this.clock.now() + this.transferTtlMs;
    session.active.set(reservation.id, reservation);
    this.journal.markAccepted(reservation.id, this.clock.now());
    this.note(
      "accept",
      `reservation=${shortId(reservation.id)} sender=${shortId(session.id)} ttl=${this.transferTtlMs}ms`,
    );
  }

  private onComplete(
    session: Session,
    message: Extract<ClientMessage, { type: "complete" }>,
  ): void {
    const reservation = this.reservations.get(message.reservationId);
    if (
      !reservation ||
      reservation.requestId !== message.requestId ||
      typeof message.ok !== "boolean" ||
      byteCount(message.bytes) === null ||
      (reservation.senderId !== session.id && reservation.receiverId !== session.id)
    ) {
      return;
    }
    const fromSender = session.id === reservation.senderId;
    if (fromSender) {
      // Enqueuing bytes is not evidence that the receiver verified them.
      this.journal.markSent(reservation.id, message.bytes);
      if (message.ok) return;
    }
    const validLength = reservation.bytes === null || reservation.bytes === message.bytes;
    const reason = message.ok
      ? validLength ? "complete" : "length-mismatch"
      : failureCode(message.reason, fromSender ? "sender-failed" : "receive-failed");
    this.note(
      "complete",
      `reservation=${shortId(reservation.id)} from=${shortId(session.id)} ok=${reason === "complete"} bytes=${message.bytes}`,
    );
    this.release(reservation, reason, fromSender ? undefined : message);
  }

  private onSignal(
    session: Session,
    reservationId: string,
    payload: SignalPayload,
  ): void {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) return;
    const peerId =
      reservation.senderId === session.id
        ? reservation.receiverId
        : reservation.receiverId === session.id
          ? reservation.senderId
          : "";
    if (!peerId) return;
    const peer = this.sessions.get(peerId);
    if (!peer) return;
    const kind = payload?.kind;
    if (kind !== "offer" && kind !== "answer" && kind !== "ice") return;
    this.note(
      "signal",
      `reservation=${shortId(reservationId)} from=${shortId(session.id)} to=${shortId(peerId)} kind=${kind}`,
    );
    this.send(peer.socket, {
      type: "signal",
      reservationId,
      fromSessionId: session.id,
      payload,
    });
  }

  private candidatesFor(receiver: Session, objectId: string, now: number): CandidateSnapshot[] {
    const key = contentKey(receiver.siteId, receiver.buildId, objectId);
    const ids = this.holders.get(key);
    if (!ids) return [];
    const views: CandidateSnapshot[] = [];
    for (const id of ids) {
      if (id === receiver.id) continue;
      const session = this.sessions.get(id);
      if (!session || !session.consented) continue;
      const age = now - session.lastSeen;
      if (age > this.sessionTtlMs) continue;
      views.push({
        sessionId: session.id,
        freeSlots: this.freeSlots(session),
        active: session.active.size,
        reserved: session.reserved.size,
        maxUploadSlots: session.maxUploadSlots,
        heartbeatAgeMs: age,
        attempts: session.attempts,
        successes: session.successes,
        upload: session.upload.snapshot(now),
        pair: receiver.pairs.get(session.id)?.pairSnapshot(now) ?? null,
      });
    }
    return views;
  }

  private freeSlots(session: Session): number {
    return session.maxUploadSlots - session.active.size - session.reserved.size;
  }

  private release(
    reservation: Reservation,
    reason: string,
    receiverResult?: Extract<ClientMessage, { type: "complete" }>,
  ): void {
    if (!this.reservations.has(reservation.id)) return;
    this.reservations.delete(reservation.id);
    const sender = this.sessions.get(reservation.senderId);
    sender?.reserved.delete(reservation.id);
    sender?.active.delete(reservation.id);
    const receiver = this.sessions.get(reservation.receiverId);
    const now = this.clock.now();
    const record = this.journal.markReleased(reservation.id, now, reason, receiverResult);
    if (record && sender && receiver && record.attempt.ok !== null) {
      const { ok, durationMs, bytesPerSecond, rttMs, path } = record.attempt;
      const sample = { at: now, ok, durationMs, bytesPerSecond, rttMs, path: iceType(path) };
      sender.upload.observe(sample);
      receiver.download.observe(sample);
      const pair = receiver.pairs.get(sender.id) ?? new TransferHistory();
      pair.observe(sample);
      receiver.pairs.set(sender.id, pair);
      if (receiverResult) {
        sender.attempts += 1;
        if (ok) sender.successes += 1;
      }
    }
    this.note(
      "release",
      `reservation=${shortId(reservation.id)} reason=${reason}`,
    );
    const cancel: ServerMessage = {
      type: "cancel",
      requestId: reservation.requestId,
      reservationId: reservation.id,
      reason,
    };
    if (sender) this.send(sender.socket, cancel);
    if (receiver) this.send(receiver.socket, cancel);
  }

  private dropSession(sessionId: string, reason: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.note(reason, `session=${shortId(session.id)}`);
    for (const objectId of [...session.objects]) this.removeHolder(session, objectId);
    for (const reservation of [
      ...session.reserved.values(),
      ...session.active.values(),
    ]) {
      this.release(reservation, reason);
    }
    for (const reservation of [...this.reservations.values()]) {
      if (reservation.receiverId === sessionId) {
        this.release(reservation, reason);
      }
    }
    this.journal.endSession(session.id, reason);
    this.sessions.delete(sessionId);
    for (const peer of this.sessions.values()) peer.pairs.delete(sessionId);
    if (this.sockets.get(session.socket) === sessionId) {
      this.sockets.set(session.socket, "");
    }
    try {
      session.socket.close();
    } catch {
      // socket may already be closed
    }
  }

  private removeHolder(session: Session, objectId: string): void {
    session.objects.delete(objectId);
    const key = contentKey(session.siteId, session.buildId, objectId);
    const set = this.holders.get(key);
    if (!set) return;
    set.delete(session.id);
    if (set.size === 0) this.holders.delete(key);
  }

  private sessionOf(socket: PeerSocket): Session | undefined {
    const id = this.sockets.get(socket);
    return id ? this.sessions.get(id) : undefined;
  }

  private send(socket: PeerSocket, message: ServerMessage): void {
    socket.send(JSON.stringify(message));
  }
}
