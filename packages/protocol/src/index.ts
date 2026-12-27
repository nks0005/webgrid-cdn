export const HEARTBEAT_MS = 5_000;
export const SESSION_TTL_MS = 15_000;
export const RESERVE_TTL_MS = 5_000;
export const TRANSFER_TTL_MS = 15_000;
export const CDN_RESERVE_MS = 1_500;
export const MAX_OBJECT_BYTES = 8 * 1024 * 1024;
export const CHUNK_BYTES = 16 * 1024;
export const DEFAULT_UPLOAD_SLOTS = 2;

export interface ManifestObject {
  url: string;
  bytes: number;
  sha256: string;
  mime: string;
}

export interface Manifest {
  siteId: string;
  buildId: string;
  objects: ManifestObject[];
}

export type FileType = "image" | "binary" | "other";
export type IceType = "host" | "prflx" | "srflx" | "relay";
export type PeerPath = IceType | "unknown";

export function iceType(value: unknown): IceType | null {
  return value === "host" || value === "prflx" || value === "srflx" || value === "relay"
    ? value
    : null;
}

export function peerPath(local: IceType | null, remote: IceType | null): PeerPath {
  if (local === "relay" || remote === "relay") return "relay";
  if (!local || !remote) return "unknown";
  if (local === "srflx" || remote === "srflx") return "srflx";
  if (local === "prflx" || remote === "prflx") return "prflx";
  return "host";
}

export interface PeerMetrics {
  decisionMs: number;
  // Channel and payload milestones are offsets from receipt of the assignment.
  channelOpenMs: number | null;
  firstByteMs: number | null;
  lastByteMs: number | null;
  durationMs: number;
  verifyMs: number | null;
  chunks: number;
  localType: IceType | null;
  remoteType: IceType | null;
  rttMs: number | null;
}

const failureCodes = new Set([
  "cache-miss", "unknown-object", "sender-failed", "signal-timeout", "answer-timeout",
  "channel-timeout", "channel-error", "channel-closed", "receive-timeout",
  "bad-header", "missing-header", "chunk-before-header", "short-chunk",
  "bad-chunk-version", "unexpected-seq", "overflow", "incomplete", "hash-mismatch",
  "receive-failed", "cdn-http", "cdn-network", "integrity-failed", "load-failed",
]);

export function failureCode(value: unknown, fallback: string): string {
  return typeof value === "string" && failureCodes.has(value) ? value : fallback;
}

export interface IceCandidateInit {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export type SignalPayload =
  | { kind: "offer"; sdp: string }
  | { kind: "answer"; sdp: string }
  | { kind: "ice"; candidate: IceCandidateInit | null };

export type ClientMessage =
  | {
      type: "hello";
      siteId: string;
      buildId: string;
      consent: boolean;
      maxUploadSlots: number;
    }
  | { type: "heartbeat" }
  | { type: "announce"; objectId: string }
  | { type: "withdraw"; objectId?: string }
  | {
      type: "request";
      requestId: string;
      objectId: string;
      remainingMs: number;
      bytes?: number;
      fileType?: FileType;
    }
  | {
      type: "report";
      requestId: string;
      source: "peer" | "cdn";
      path: string | null;
      bytes: number;
      ok: boolean;
      totalMs?: number;
      cdnMs?: number | null;
      verifyMs?: number | null;
      reason?: string;
    }
  | { type: "accept"; requestId: string; reservationId: string }
  | {
      type: "complete";
      requestId: string;
      reservationId: string;
      ok: boolean;
      bytes: number;
      reason?: string;
      metrics?: PeerMetrics;
    }
  | { type: "signal"; reservationId: string; payload: SignalPayload }
  | { type: "leave" };

export type ServerMessage =
  | { type: "welcome"; sessionId: string; heartbeatMs: number; ttlMs: number }
  | {
      type: "assigned";
      requestId: string;
      reservationId: string;
      role: "sender" | "receiver";
      peerSessionId: string;
      objectId: string;
      expiresAt: number;
    }
  | { type: "cdn"; requestId: string; reason: string }
  | {
      type: "signal";
      reservationId: string;
      fromSessionId: string;
      payload: SignalPayload;
    }
  | { type: "cancel"; requestId: string; reservationId: string; reason: string }
  | { type: "error"; message: string };

export function isSha256Hex(value: string): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
