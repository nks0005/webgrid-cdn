import { iceType, type PeerMetrics, type SignalPayload } from "@webgrid/protocol";
import { CHUNK_HEADER_BYTES, ChunkAssembler, MAX_OBJECT_BYTES, splitChunks } from "./frames.js";

type SignalSender = (payload: SignalPayload) => void;

function waitForOpen(channel: RTCDataChannel, timeoutMs: number): Promise<void> {
  if (channel.readyState === "open") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("channel-timeout")), timeoutMs);
    channel.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    channel.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("channel-error"));
    });
  });
}

export async function connectionStats(
  pc: RTCPeerConnection,
): Promise<Pick<PeerMetrics, "localType" | "remoteType" | "rttMs">> {
  const missing = { localType: null, remoteType: null, rttMs: null };
  try {
    const stats = await pc.getStats();
    let selectedId: string | undefined;
    const nominated: RTCIceCandidatePairStats[] = [];
    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId) {
        selectedId = report.selectedCandidatePairId;
      }
      // Chrome can keep the selected pair in "in-progress" after the DataChannel has finished.
      if (report.type === "candidate-pair" && report.nominated) {
        nominated.push(report);
      }
    });
    const pair = selectedId
      ? stats.get(selectedId) as RTCIceCandidatePairStats | undefined
      : nominated.length === 1 ? nominated[0] : undefined;
    if (!pair?.localCandidateId || !pair.remoteCandidateId) return missing;
    const seconds = pair.currentRoundTripTime ?? Number.NaN;
    return {
      localType: iceType(stats.get(pair.localCandidateId)?.candidateType),
      remoteType: iceType(stats.get(pair.remoteCandidateId)?.candidateType),
      rttMs: Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : null,
    };
  } catch {
    // A closed connection can lose its stats after successful verification.
    return missing;
  }
}

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
];

export class PeerSession {
  readonly pc: RTCPeerConnection;
  private channel: RTCDataChannel | null = null;
  private readonly pendingIce: RTCIceCandidateInit[] = [];

  constructor(
    private readonly sendSignal: SignalSender,
    iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS,
  ) {
    this.pc = new RTCPeerConnection({ iceServers });
    this.pc.addEventListener("icecandidate", (event) => {
      this.sendSignal({
        kind: "ice",
        candidate: event.candidate ? event.candidate.toJSON() : null,
      });
    });
  }

  async createOffer(): Promise<RTCDataChannel> {
    this.channel = this.pc.createDataChannel("webgrid", { ordered: true });
    this.channel.binaryType = "arraybuffer";
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.sendSignal({ kind: "offer", sdp: offer.sdp ?? "" });
    return this.channel;
  }

  async acceptOffer(sdp: string): Promise<RTCDataChannel> {
    const channelPromise = new Promise<RTCDataChannel>((resolve) => {
      this.pc.addEventListener("datachannel", (event) => {
        event.channel.binaryType = "arraybuffer";
        this.channel = event.channel;
        resolve(event.channel);
      });
    });
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    await this.flushIce();
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.sendSignal({ kind: "answer", sdp: answer.sdp ?? "" });
    return channelPromise;
  }

  async acceptAnswer(sdp: string): Promise<void> {
    await this.pc.setRemoteDescription({ type: "answer", sdp });
    await this.flushIce();
  }

  async addIce(candidate: RTCIceCandidateInit | null): Promise<void> {
    if (!candidate) return;
    if (!this.pc.remoteDescription) {
      this.pendingIce.push(candidate);
      return;
    }
    await this.pc.addIceCandidate(candidate);
  }

  close(): void {
    this.channel?.close();
    this.pc.close();
  }

  private async flushIce(): Promise<void> {
    while (this.pendingIce.length > 0) {
      const candidate = this.pendingIce.shift();
      if (candidate) await this.pc.addIceCandidate(candidate);
    }
  }
}

export async function sendBuffer(
  channel: RTCDataChannel,
  requestId: string,
  objectId: string,
  buffer: ArrayBuffer,
  timeoutMs: number,
  onChunk: (bytes: number) => void,
): Promise<void> {
  await waitForOpen(channel, timeoutMs);
  channel.send(
    JSON.stringify({
      type: "header",
      requestId,
      objectId,
      bytes: buffer.byteLength,
    }),
  );
  for (const chunk of splitChunks(buffer)) {
    await waitForSendWindow(channel, timeoutMs);
    channel.send(chunk);
    onChunk(chunk.byteLength - CHUNK_HEADER_BYTES);
  }
  channel.send(JSON.stringify({ type: "done", bytes: buffer.byteLength }));
}

async function waitForSendWindow(channel: RTCDataChannel, timeoutMs: number): Promise<void> {
  if (channel.bufferedAmount <= 1_000_000) return;
  const started = Date.now();
  let last = channel.bufferedAmount;
  let lastChange = started;
  while (channel.bufferedAmount > 1_000_000) {
    if (channel.readyState !== "open") throw new Error("channel-closed");
    if (Date.now() - started > timeoutMs) throw new Error("channel-timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (channel.bufferedAmount !== last) {
      last = channel.bufferedAmount;
      lastChange = Date.now();
      continue;
    }
    // Chrome can keep bufferedAmount frozen after the peer already received the queued bytes.
    if (Date.now() - lastChange >= 50) return;
  }
}

export function waitForClose(channel: RTCDataChannel, timeoutMs: number): Promise<void> {
  if (channel.readyState === "closed") return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    channel.addEventListener("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function receiveBuffer(
  channel: RTCDataChannel,
  requestId: string,
  objectId: string,
  expectedBytes: number,
  timeoutMs: number,
  onChunk: (bytes: number) => void,
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    let assembler: ChunkAssembler | null = null;
    const timer = setTimeout(() => reject(new Error("receive-timeout")), timeoutMs);
    const fail = (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    };
    channel.addEventListener("error", () => fail(new Error("channel-error")));
    channel.addEventListener("close", () => fail(new Error("channel-closed")));
    channel.addEventListener("message", (event) => {
      try {
        if (typeof event.data === "string") {
          const message = JSON.parse(event.data) as {
            type: string;
            requestId?: string;
            objectId?: string;
            bytes?: number;
          };
          if (message.type === "header") {
            if (
              message.requestId !== requestId ||
              message.objectId !== objectId ||
              message.bytes !== expectedBytes ||
              expectedBytes > MAX_OBJECT_BYTES
            ) {
              throw new Error("bad-header");
            }
            assembler = new ChunkAssembler(expectedBytes);
            return;
          }
          if (message.type === "done") {
            if (!assembler) throw new Error("missing-header");
            clearTimeout(timer);
            resolve(assembler.finish());
          }
          return;
        }
        if (!assembler) throw new Error("chunk-before-header");
        assembler.push(event.data as ArrayBuffer);
        onChunk(event.data.byteLength - CHUNK_HEADER_BYTES);
      } catch (error) {
        fail(error);
      }
    });
    void waitForOpen(channel, timeoutMs).catch(fail);
  });
}

export { waitForOpen };
