import { CHUNK_BYTES, MAX_OBJECT_BYTES, iceType, peerPath, type PeerMetrics } from "@webgrid/protocol";

export function byteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_OBJECT_BYTES
    ? value
    : null;
}

export function ms(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
    ? value
    : null;
}

export function rate(bytes: number, durationMs: number | null): number | null {
  if (bytes <= 0 || !durationMs) return null;
  const result = bytes * 1_000 / durationMs;
  return Number.isFinite(result) ? result : null;
}

// Project only numeric milestones and candidate types. Never persist the incoming object.
export function peerMeasurements(input?: PeerMetrics, verifiedBytes = 0) {
  const durationMs = ms(input?.durationMs);
  const milestone = (raw: unknown) => {
    const value = ms(raw);
    return value !== null && durationMs !== null && value <= durationMs ? value : null;
  };
  const channelOpenMs = milestone(input?.channelOpenMs);
  const firstByteMs = milestone(input?.firstByteMs);
  const lastByteMs = milestone(input?.lastByteMs);
  const chunks = input && Number.isInteger(input.chunks) && input.chunks >= 0 &&
    input.chunks <= Math.ceil(MAX_OBJECT_BYTES / CHUNK_BYTES) ? input.chunks : null;
  const transferMs = firstByteMs !== null && lastByteMs !== null && lastByteMs >= firstByteMs &&
    (channelOpenMs === null || channelOpenMs <= firstByteMs)
    ? lastByteMs - firstByteMs
    : null;
  const localType = iceType(input?.localType);
  const remoteType = iceType(input?.remoteType);
  return {
    durationMs,
    decisionMs: ms(input?.decisionMs),
    channelOpenMs,
    firstByteMs,
    lastByteMs,
    transferMs,
    verifyMs: milestone(input?.verifyMs),
    chunks,
    // A DataChannel message already contains the entire first chunk at the first timestamp.
    bytesPerSecond: chunks !== null && chunks > 1
      ? rate(verifiedBytes - CHUNK_BYTES, transferMs)
      : null,
    rttMs: ms(input?.rttMs),
    localType,
    remoteType,
    path: input ? peerPath(localType, remoteType) : null,
  };
}
