import {
  DEFAULT_UPLOAD_SLOTS,
  failureCode,
  peerPath,
  type ClientMessage,
  type Manifest,
  type ManifestObject,
  type PeerMetrics,
  type PeerPath,
  type ServerMessage,
  type SignalPayload,
} from "@webgrid/protocol";
import { matchesManifest } from "./hash.js";
import {
  connectionStats,
  PeerSession,
  receiveBuffer,
  sendBuffer,
  waitForClose,
} from "./webrtc.js";

export interface WebGridLog {
  at: number;
  level: "info" | "warn" | "error";
  event: string;
  detail: string;
}

export interface WebGridOptions {
  gatewayUrl: string;
  shareDir?: string;
  maxUploadSlots?: number;
  iceServers?: RTCIceServer[];
  onLog?: (entry: WebGridLog) => void;
}

export interface LoadResult {
  buffer: ArrayBuffer;
  source: "cache" | "peer" | "cdn" | "network";
  sha256: string;
  ms: number;
  path: PeerPath | "none";
}

export interface WebGridHandle {
  readonly sessionId: string;
  load(url: string): Promise<LoadResult>;
  stop(): void;
}

interface NeedObjectMessage {
  type: "need-object";
  requestId: string;
  url: string;
  objectId: string;
  sha256: string;
  bytes: number;
  mime: string;
  remainingMs: number;
}

function waitForController(timeoutMs: number): Promise<void> {
  if (navigator.serviceWorker.controller) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      reject(new Error("sw-controller-timeout"));
    }, timeoutMs);
    const onChange = () => {
      if (!navigator.serviceWorker.controller) return;
      window.clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    if (navigator.serviceWorker.controller) onChange();
  });
}

async function ensureController(shareDir: string): Promise<void> {
  const registration = await navigator.serviceWorker.register(
    `/webgrid-sw.js?share=${encodeURIComponent(shareDir)}`,
    { scope: "/" },
  );
  await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return;
  registration.active?.postMessage({ type: "claim" });
  await waitForController(5_000);
}

export async function startWebGrid(options: WebGridOptions): Promise<WebGridHandle> {
  const shareDir = (options.shareDir ?? "/share/").replace(/\/?$/, "/");
  const manifest = (await fetch(`${shareDir}manifest.json`, { cache: "no-store" }).then(
    (response) => response.json(),
  )) as Manifest;
  await ensureController(shareDir);
  // A long-lived worker may still hold the manifest of a previous build.
  navigator.serviceWorker.controller?.postMessage({ type: "manifest-reset" });

  const socket = new WebSocket(options.gatewayUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("gateway-connect")));
  });

  const welcome = await new Promise<Extract<ServerMessage, { type: "welcome" }>>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("welcome-timeout")), 5_000);
      const onMessage = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as ServerMessage;
        if (message.type !== "welcome") return;
        clearTimeout(timer);
        socket.removeEventListener("message", onMessage);
        resolve(message);
      };
      socket.addEventListener("message", onMessage);
      socket.send(
        JSON.stringify({
          type: "hello",
          siteId: manifest.siteId,
          buildId: manifest.buildId,
          consent: true,
          maxUploadSlots: options.maxUploadSlots ?? DEFAULT_UPLOAD_SLOTS,
        }),
      );
    },
  );

  const sessions = new Map<string, PeerSession>();
  const pendingSignals = new Map<string, SignalPayload[]>();
  const signalWaiters = new Map<string, Array<(payload: SignalPayload) => void>>();
  const assignedWaiters = new Map<
    string,
    (message: Extract<ServerMessage, { type: "assigned" | "cdn" }>) => void
  >();
  let receiving = false;
  let stopped = false;

  const log = (
    level: WebGridLog["level"],
    event: string,
    detail: string,
  ) => {
    options.onLog?.({ at: Date.now(), level, event, detail });
  };

  const shortId = (value: string) => value.slice(0, 8);

  const send = (message: ClientMessage) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  log(
    "info",
    "joined",
    `session=${shortId(welcome.sessionId)} build=${manifest.buildId} slots=${options.maxUploadSlots ?? DEFAULT_UPLOAD_SLOTS}`,
  );

  const heartbeat = window.setInterval(() => send({ type: "heartbeat" }), welcome.heartbeatMs);

  const objectById = (objectId: string): ManifestObject | undefined =>
    manifest.objects.find((object) => object.sha256 === objectId);

  const announceCached = async () => {
    const controller = navigator.serviceWorker.controller;
    if (!controller) return;
    const channel = new MessageChannel();
    const objectIds = await new Promise<string[]>((resolve) => {
      const timer = setTimeout(() => resolve([]), 2_000);
      channel.port1.onmessage = (event: MessageEvent) => {
        clearTimeout(timer);
        resolve((event.data?.objectIds as string[]) ?? []);
      };
      controller.postMessage({ type: "inventory" }, [channel.port2]);
    });
    log("info", "inventory", `cached=${objectIds.length}`);
    for (const objectId of objectIds) {
      send({ type: "announce", objectId });
      log("info", "announce", shortId(objectId));
    }
  };

  const waitSignal = (reservationId: string, timeoutMs: number): Promise<SignalPayload> =>
    new Promise((resolve, reject) => {
      const pending = pendingSignals.get(reservationId);
      const ready = pending?.shift();
      if (ready) {
        resolve(ready);
        return;
      }
      const timer = setTimeout(() => reject(new Error("signal-timeout")), timeoutMs);
      const queue = signalWaiters.get(reservationId) ?? [];
      queue.push((payload) => {
        clearTimeout(timer);
        resolve(payload);
      });
      signalWaiters.set(reservationId, queue);
    });

  const pushSignal = (reservationId: string, payload: SignalPayload) => {
    const session = sessions.get(reservationId);
    if (session && payload.kind === "ice") {
      void session.addIce(payload.candidate);
      return;
    }
    const queue = signalWaiters.get(reservationId);
    const waiter = queue?.shift();
    if (waiter) {
      waiter(payload);
      return;
    }
    const pending = pendingSignals.get(reservationId) ?? [];
    pending.push(payload);
    pendingSignals.set(reservationId, pending);
  };

  const readCached = async (object: ManifestObject): Promise<ArrayBuffer | null> => {
    const cache = await caches.open(`webgrid-${manifest.buildId}`);
    const hit = await cache.match(object.url);
    if (!hit) return null;
    const buffer = await hit.arrayBuffer();
    return (await matchesManifest(buffer, object.bytes, object.sha256)) ? buffer : null;
  };

  const runSender = async (
    assigned: Extract<ServerMessage, { type: "assigned" }>,
  ) => {
    log(
      "info",
      "send-assigned",
      `request=${shortId(assigned.requestId)} receiver=${shortId(assigned.peerSessionId)} object=${shortId(assigned.objectId)}`,
    );
    send({
      type: "accept",
      requestId: assigned.requestId,
      reservationId: assigned.reservationId,
    });
    log("info", "send-accept", `reservation=${shortId(assigned.reservationId)}`);
    const object = objectById(assigned.objectId);
    const session = new PeerSession(
      (payload) => send({ type: "signal", reservationId: assigned.reservationId, payload }),
      options.iceServers,
    );
    sessions.set(assigned.reservationId, session);
    session.pc.addEventListener("connectionstatechange", () => {
      log("info", "send-pc", session.pc.connectionState);
    });
    let sentBytes = 0;
    try {
      if (!object) throw new Error("unknown-object");
      const buffer = await readCached(object);
      if (!buffer) throw new Error("cache-miss");
      log("info", "send-cache", `${object.url} ${buffer.byteLength}B`);
      let offerSdp = "";
      const offerDeadline = Date.now() + 8_000;
      while (!offerSdp) {
        const payload = await waitSignal(
          assigned.reservationId,
          Math.max(1, offerDeadline - Date.now()),
        );
        if (payload.kind === "offer") {
          offerSdp = payload.sdp;
          log("info", "send-offer", `reservation=${shortId(assigned.reservationId)}`);
        }
        if (payload.kind === "ice") await session.addIce(payload.candidate);
      }
      const channel = await session.acceptOffer(offerSdp);
      log("info", "send-answer", "answer 전송");
      await sendBuffer(
        channel,
        assigned.requestId,
        assigned.objectId,
        buffer,
        12_000,
        (bytes) => { sentBytes += bytes; },
      );
      send({
        type: "complete",
        requestId: assigned.requestId,
        reservationId: assigned.reservationId,
        ok: true,
        bytes: sentBytes,
      });
      while (channel.readyState === "open" && channel.bufferedAmount > 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const drainStarted = Date.now();
      let lastBuffered = channel.bufferedAmount;
      let lastChange = drainStarted;
      while (channel.readyState === "open" && channel.bufferedAmount > 0) {
        if (Date.now() - drainStarted > 12_000) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (channel.bufferedAmount !== lastBuffered) {
          lastBuffered = channel.bufferedAmount;
          lastChange = Date.now();
          continue;
        }
        // Same Chrome freeze as the send window: queued bytes may already be gone.
        if (Date.now() - lastChange >= 50) break;
      }
      // An empty send buffer only means SCTP took the bytes; closing now can drop the tail.
      await waitForClose(channel, 12_000);
      log("info", "send-done", `${buffer.byteLength}B`);
    } catch (cause) {
      const reason = failureCode(cause instanceof Error ? cause.message : null, "sender-failed");
      log("error", "send-failed", reason);
      send({
        type: "complete",
        requestId: assigned.requestId,
        reservationId: assigned.reservationId,
        ok: false,
        bytes: sentBytes,
        reason,
      });
    } finally {
      session.close();
      sessions.delete(assigned.reservationId);
      pendingSignals.delete(assigned.reservationId);
      signalWaiters.delete(assigned.reservationId);
    }
  };

  const receiveFromPeer = async (
    need: NeedObjectMessage,
  ): Promise<{ buffer: ArrayBuffer; path: PeerPath } | null> => {
    const requestId = need.requestId;
    log(
      "info",
      "peer-request",
      `${need.url} request=${shortId(requestId)} remain=${need.remainingMs}ms`,
    );
    const started = performance.now();
    const decision = await new Promise<
      Extract<ServerMessage, { type: "assigned" | "cdn" }>
    >((resolve, reject) => {
      const timer = setTimeout(() => {
        assignedWaiters.delete(requestId);
        reject(new Error("assign-timeout"));
      }, 4_000);
      assignedWaiters.set(requestId, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      send({
        type: "request",
        requestId,
        objectId: need.objectId,
        remainingMs: need.remainingMs,
        bytes: need.bytes,
        fileType: need.mime.startsWith("image/")
          ? "image"
          : need.mime === "application/octet-stream" ? "binary" : "other",
      });
    });
    if (decision.type === "cdn") {
      log("warn", "cdn-decision", decision.reason);
      return null;
    }
    const assignedAt = performance.now();
    const elapsed = () => performance.now() - assignedAt;
    const metrics: PeerMetrics = {
      decisionMs: assignedAt - started,
      channelOpenMs: null,
      firstByteMs: null,
      lastByteMs: null,
      durationMs: 0,
      verifyMs: null,
      chunks: 0,
      localType: null,
      remoteType: null,
      rttMs: null,
    };
    let receivedBytes = 0;
    let buffer: ArrayBuffer | null = null;
    let reason: string | undefined;
    log(
      "info",
      "recv-assigned",
      `sender=${shortId(decision.peerSessionId)} reservation=${shortId(decision.reservationId)}`,
    );
    let session: PeerSession | undefined;
    try {
      session = new PeerSession(
        (payload) => send({ type: "signal", reservationId: decision.reservationId, payload }),
        options.iceServers,
      );
      sessions.set(decision.reservationId, session);
      const pc = session.pc;
      pc.addEventListener("connectionstatechange", () => {
        log("info", "recv-pc", pc.connectionState);
      });
      const channel = await session.createOffer();
      channel.addEventListener("open", () => { metrics.channelOpenMs = elapsed(); });
      log("info", "recv-offer", "offer 전송");
      const receiving = receiveBuffer(
        channel,
        decision.requestId,
        decision.objectId,
        need.bytes,
        10_000,
        (bytes) => {
          const at = elapsed();
          metrics.firstByteMs ??= at;
          metrics.lastByteMs = at;
          metrics.chunks++;
          receivedBytes += bytes;
        },
      );
      void receiving.catch(() => undefined);
      const answerDeadline = performance.now() + 6_000;
      while (session.pc.remoteDescription === null) {
        if (performance.now() > answerDeadline) throw new Error("answer-timeout");
        const payload = await waitSignal(
          decision.reservationId,
          Math.max(1, answerDeadline - performance.now()),
        );
        if (payload.kind === "answer") {
          await session.acceptAnswer(payload.sdp);
          log("info", "recv-answer", "answer 수신");
        }
        if (payload.kind === "ice") await session.addIce(payload.candidate);
      }
      const received = await receiving;
      const verifyStarted = performance.now();
      const valid = await matchesManifest(received, need.bytes, need.sha256);
      metrics.verifyMs = performance.now() - verifyStarted;
      if (!valid) throw new Error("hash-mismatch");
      buffer = received;
    } catch (cause) {
      reason = failureCode(cause instanceof Error ? cause.message : null, "receive-failed");
      log("error", "recv-failed", reason);
    } finally {
      metrics.durationMs = elapsed();
      if (session) Object.assign(metrics, await connectionStats(session.pc));
      send({
        type: "complete",
        requestId: decision.requestId,
        reservationId: decision.reservationId,
        ok: buffer !== null,
        bytes: receivedBytes,
        reason,
        metrics,
      });
      session?.close();
      sessions.delete(decision.reservationId);
      pendingSignals.delete(decision.reservationId);
      signalWaiters.delete(decision.reservationId);
    }
    if (!buffer) return null;
    const path = peerPath(metrics.localType, metrics.remoteType);
    log(
      "info",
      "recv-verified",
      `${buffer.byteLength}B path=${path} chunks=${metrics.chunks} ${metrics.durationMs.toFixed(1)}ms`,
    );
    return { buffer, path };
  };

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as ServerMessage;
    if (message.type === "assigned" && message.role === "receiver") {
      assignedWaiters.get(message.requestId)?.(message);
      assignedWaiters.delete(message.requestId);
      return;
    }
    if (message.type === "cdn") {
      assignedWaiters.get(message.requestId)?.(message);
      assignedWaiters.delete(message.requestId);
      return;
    }
    if (message.type === "assigned" && message.role === "sender") {
      void runSender(message);
      return;
    }
    if (message.type === "signal") {
      pushSignal(message.reservationId, message.payload);
      return;
    }
    if (message.type === "cancel") {
      log(
        message.reason === "complete" ? "info" : "warn",
        "cancel",
        `reservation=${shortId(message.reservationId)} reason=${message.reason}`,
      );
      sessions.get(message.reservationId)?.close();
    }
    if (message.type === "error") {
      log("error", "gateway-error", message.message);
    }
  });

  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type === "log") {
      log(
        event.data.level ?? "info",
        String(event.data.event ?? "sw"),
        String(event.data.detail ?? ""),
      );
      return;
    }
    if (event.data?.type === "stored" && typeof event.data.objectId === "string") {
      send({ type: "announce", objectId: event.data.objectId });
      log("info", "announce", shortId(event.data.objectId));
      return;
    }
    if (event.data?.type !== "need-object") return;
    const need = event.data as NeedObjectMessage;
    const port = event.ports[0];
    if (!port) return;
    void (async () => {
      if (receiving || stopped || document.visibilityState === "hidden") {
        log(
          "warn",
          "peer-skip",
          receiving ? "이미 수신 중" : stopped ? "중지됨" : "탭이 숨겨짐",
        );
        port.postMessage({ type: "object-skipped" });
        return;
      }
      receiving = true;
      try {
        const result = await receiveFromPeer(need);
        if (result) {
          port.postMessage({ type: "object-bytes", ...result }, [result.buffer]);
        } else {
          port.postMessage({ type: "object-failed" });
        }
      } catch {
        log("error", "recv-failed", "할당 요청 실패");
        port.postMessage({ type: "object-failed" });
      } finally {
        receiving = false;
      }
    })();
  });

  const onVisibility = () => {
    if (document.visibilityState === "hidden") {
      send({ type: "withdraw" });
      log("info", "withdraw", "탭이 숨겨져 보유 철회");
      return;
    }
    void announceCached();
  };
  document.addEventListener("visibilitychange", onVisibility);
  await announceCached();

  return {
    sessionId: welcome.sessionId,
    async load(url: string): Promise<LoadResult> {
      const started = performance.now();
      log("info", "load-start", url);
      const response = await fetch(url, { credentials: "omit" });
      const buffer = response.ok ? await response.arrayBuffer() : null;
      const ms = performance.now() - started;
      const requestId = response.headers.get("x-webgrid-request-id");
      const sourceHeader = response.headers.get("x-webgrid-source");
      const source =
        sourceHeader === "cache" || sourceHeader === "peer" || sourceHeader === "cdn"
          ? sourceHeader
          : "network";
      const path = source === "peer"
        ? (response.headers.get("x-webgrid-path") ?? "unknown") as PeerPath
        : "none";
      if (requestId && (source === "peer" || source === "cdn")) {
        const cdnMs = response.headers.get("x-webgrid-cdn-ms");
        const verifyMs = response.headers.get("x-webgrid-verify-ms");
        send({
          type: "report",
          requestId,
          source,
          path,
          bytes: buffer?.byteLength ?? 0,
          ok: response.ok,
          totalMs: ms,
          cdnMs: cdnMs === null ? null : Number(cdnMs),
          verifyMs: verifyMs === null ? null : Number(verifyMs),
          reason: response.headers.get("x-webgrid-error") ?? undefined,
        });
        log(
          "info",
          "report",
          `request=${shortId(requestId)} source=${source} ${buffer?.byteLength ?? 0}B`,
        );
      }
      if (!buffer) {
        log("error", "load-failed", `${url} status=${response.status}`);
        throw new Error(`load-failed:${response.status}`);
      }
      log(
        "info",
        "load-done",
        `${url} source=${source} path=${path} ${buffer.byteLength}B ${ms.toFixed(1)}ms`,
      );
      return {
        buffer,
        source,
        sha256: response.headers.get("x-webgrid-sha256") ?? "",
        ms,
        path,
      };
    },
    stop() {
      stopped = true;
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", onVisibility);
      send({ type: "leave" });
      socket.close();
    },
  };
}
