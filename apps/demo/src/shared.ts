const pageParams = new URLSearchParams(window.location.search);
export const gatewayUrl = pageParams.get("gateway") ?? "ws://127.0.0.1:8787";
const slotsParam = Number(pageParams.get("slots"));
export const maxUploadSlots =
  Number.isInteger(slotsParam) && slotsParam >= 1 && slotsParam <= 8
    ? slotsParam
    : undefined;
const stunUrl = pageParams.get("stun");
export const iceServers = stunUrl ? [{ urls: stunUrl }] : undefined;

export interface OriginLog {
  at: number;
  path: string;
  bytes: number;
}

export interface GatewayEvent {
  at: number;
  event: string;
  detail: string;
}

export interface GatewayState {
  runId: string;
  seed: number;
  policy: "rule" | "random";
  heartbeatMs: number;
  ttlMs: number;
  sessions: Array<{
    sessionId: string;
    siteId: string;
    buildId: string;
    objects: string[];
    maxUploadSlots: number;
    reserved: number;
    active: number;
    heartbeatAgeMs: number;
  }>;
  holders: Array<{
    siteId: string;
    buildId: string;
    objectId: string;
    sessions: string[];
  }>;
  reservations: Array<{
    reservationId: string;
    requestId: string;
    senderId: string;
    receiverId: string;
    state: string;
  }>;
}

export function shortId(value: string): string {
  return value.slice(0, 8);
}

export function formatState(state: GatewayState | null): string {
  if (!state || !Array.isArray(state.sessions)) {
    return "Gateway 상태를 아직 읽지 못했습니다.";
  }
  const lines = [
    `정책 ${state.policy} · 시드 ${state.seed} · 실행 ${shortId(state.runId)} · 세션 ${state.sessions.length}`,
    `heartbeat ${state.heartbeatMs}ms · 만료 ${state.ttlMs}ms`,
  ];
  if (state.sessions.length === 0) lines.push("참여 세션이 없습니다.");
  for (const session of state.sessions) {
    lines.push(
      `세션 ${shortId(session.sessionId)} · ${session.siteId}/${session.buildId} · 보유 ${session.objects.length} · 슬롯 ${session.active + session.reserved}/${session.maxUploadSlots} · heartbeat ${session.heartbeatAgeMs}ms`,
    );
  }
  if (state.holders.length === 0) lines.push("보유 목록이 비어 있습니다.");
  for (const holder of state.holders) {
    lines.push(
      `보유 ${shortId(holder.objectId)} · ${holder.sessions.map(shortId).join(", ")}`,
    );
  }
  if (state.reservations.length === 0) lines.push("예약이 없습니다.");
  for (const reservation of state.reservations) {
    lines.push(
      `예약 ${shortId(reservation.reservationId)} · ${reservation.state} · ${shortId(reservation.senderId)} → ${shortId(reservation.receiverId)}`,
    );
  }
  return lines.join("\n");
}

export function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString("ko-KR", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
}

export function duration(ms: number | null | undefined): string {
  return ms == null ? "미측정" : `${ms.toFixed(1)}ms`;
}
