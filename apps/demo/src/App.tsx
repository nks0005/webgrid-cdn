import { useEffect, useMemo, useRef, useState } from "react";
import type { RequestRecord as GatewayRecord } from "@webgrid/gateway";
import {
  startWebGrid,
  type LoadResult,
  type WebGridHandle,
  type WebGridLog,
} from "@webgrid/sdk";

const pageParams = new URLSearchParams(window.location.search);
const gatewayUrl = pageParams.get("gateway") ?? "ws://127.0.0.1:8787";
const slotsParam = Number(pageParams.get("slots"));
const maxUploadSlots =
  Number.isInteger(slotsParam) && slotsParam >= 1 && slotsParam <= 8
    ? slotsParam
    : undefined;
const stunUrl = pageParams.get("stun");
const iceServers = stunUrl ? [{ urls: stunUrl }] : undefined;

interface OriginLog {
  at: number;
  path: string;
  bytes: number;
}

interface GatewayEvent {
  at: number;
  event: string;
  detail: string;
}

interface GatewayState {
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

function shortId(value: string): string {
  return value.slice(0, 8);
}

function formatState(state: GatewayState | null): string {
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

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString("ko-KR", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
}

function duration(ms: number | null | undefined): string {
  return ms == null ? "미측정" : `${ms.toFixed(1)}ms`;
}

function DecisionDetails({ record }: { record: GatewayRecord }) {
  const { attempt, final } = record;
  const cdn = record.receiver.cdn.successMs;
  const download = record.receiver.download.successMs;
  const outcome = attempt.ok === null
    ? final.status === "pending" ? "대기" : "미관측"
    : attempt.ok ? "성공" : "실패";
  return (
    <details>
      <summary>
        후보 {record.candidates.length} · 선택 {record.selectedSessionId?.slice(0, 8) ?? "없음"}
        {record.choice === "peer" ? ` · 시도 ${outcome}` : ""}
        {" · 최종 "}{final.status}
        {final.source ? `/${final.source}` : ""}
        {final.path ? `/${final.path}` : ""} · 총 {duration(final.totalMs)}
      </summary>
      <div>
        {formatTime(record.decidedAt)} · 실행 {shortId(record.runId)} · {record.bytes ?? "?"}B
        {" · 피어 예산 "}{duration(record.peerBudgetMs)}
        {" · 이전 수요 "}{record.objectDemand ?? 0}
        {" · 보유 "}{record.holderCount ?? record.candidates.length}
      </div>
      <div>
        선택 전 · 수신자 최근 CDN {duration(cdn.last)} (표본 {cdn.samples}건)
        {" · 최근 피어 수신 "}{duration(download.last)} (표본 {download.samples}건)
      </div>
      {record.candidates.map((candidate) => {
        const upload = candidate.upload.bytesPerSecond;
        const rate = upload.last === null ? "미측정" : `${(upload.last / 1024).toFixed(1)}KiB/s`;
        return (
          <div key={candidate.sessionId}>
            {candidate.selected ? "선택" : candidate.freeSlots ? "미관측" : "슬롯 없음"}{" "}
            {shortId(candidate.sessionId)} · 빈 슬롯 {candidate.freeSlots} · 선택 확률{" "}
            {(candidate.probability * 100).toFixed(1)}% · 최근 송신 {rate} (표본 {upload.samples}건)
            {" · 성공 "}{duration(candidate.upload.successMs.last)}
            {" · 실패 "}{duration(candidate.upload.failureMs.last)}
            {" · 이전 RTT "}{duration(candidate.pair?.rttMs.last)}
            {" · 이전 경로 "}{candidate.pair?.path.last ?? "미측정"}
          </div>
        );
      })}
      {record.choice === "peer" ? (
        <div>
          피어 시도 · 연결 {duration(attempt.channelOpenMs)} · 전송 {duration(attempt.transferMs)}
          {" · 검증 "}{duration(attempt.verifyMs)} · RTT {duration(attempt.rttMs)}
          {" · 경로 "}{attempt.path ?? "미측정"}
          {" · 조각 "}{attempt.chunks ?? "?"}개 · 기한 내 성공{" "}
          {attempt.withinBudget === null ? "미관측" : attempt.withinBudget ? "예" : "아니요"}
          {attempt.reason ? ` · ${attempt.reason}` : ""}
        </div>
      ) : null}
      <div>
        {final.source === "cdn" ? `CDN ${final.fallback ? "복귀" : "다운로드"} ${duration(final.cdnMs)} · ` : ""}
        최종 검증 {duration(final.verifyMs)}{final.reason ? ` · ${final.reason}` : ""}
      </div>
    </details>
  );
}

export function App() {
  const [handle, setHandle] = useState<WebGridHandle | null>(null);
  const [status, setStatus] = useState("참여 전");
  const [result, setResult] = useState<LoadResult | null>(null);
  const [preview, setPreview] = useState<string>("");
  const [error, setError] = useState("");
  const [logs, setLogs] = useState<WebGridLog[]>([]);
  const [originLogs, setOriginLogs] = useState<OriginLog[]>([]);
  const [records, setRecords] = useState<GatewayRecord[]>([]);
  const [gatewayEvents, setGatewayEvents] = useState<GatewayEvent[]>([]);
  const [gatewayState, setGatewayState] = useState<GatewayState | null>(null);
  const logRef = useRef<HTMLOListElement | null>(null);
  const gatewayLogRef = useRef<HTMLOListElement | null>(null);

  useEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [logs]);

  useEffect(() => {
    const node = gatewayLogRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [gatewayEvents]);

  useEffect(() => {
    const onControllerChange = () => {
      if (navigator.serviceWorker.controller || !handle) return;
      handle.stop();
      setHandle(null);
      setStatus("참여 전");
      appendLog({
        at: Date.now(),
        level: "warn",
        event: "sw-lost",
        detail: "Service Worker 제어가 끊겨 다시 참여해야 합니다.",
      });
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    return () => {
      navigator.serviceWorker.removeEventListener(
        "controllerchange",
        onControllerChange,
      );
    };
  }, [handle]);

  const summary = useMemo(() => {
    if (!result) return "";
    return [
      `출처: ${result.source}`,
      `경로: ${result.path}`,
      `해시: ${result.sha256}`,
      `크기: ${result.buffer.byteLength}`,
      `시간: ${result.ms.toFixed(1)}ms`,
    ].join("\n");
  }, [result]);

  function appendLog(entry: WebGridLog) {
    setLogs((current) => [...current, entry].slice(-400));
  }

  async function refreshOriginLogs() {
    const response = await fetch("/__origin/logs", { cache: "no-store" });
    if (!response.ok) return;
    setOriginLogs((await response.json()) as OriginLog[]);
  }

  async function refreshRecords() {
    const response = await fetch("/__gateway/records", { cache: "no-store" });
    if (!response.ok) return;
    setRecords((await response.json()) as GatewayRecord[]);
  }

  async function refreshGateway() {
    const [eventsResponse, stateResponse] = await Promise.all([
      fetch("/__gateway/events", { cache: "no-store" }),
      fetch("/__gateway/state", { cache: "no-store" }),
    ]);
    if (eventsResponse.ok) {
      setGatewayEvents((await eventsResponse.json()) as GatewayEvent[]);
    }
    if (stateResponse.ok) {
      setGatewayState((await stateResponse.json()) as GatewayState);
    }
  }

  useEffect(() => {
    void refreshGateway();
    const timer = window.setInterval(() => {
      void refreshGateway();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, []);

  async function join() {
    setError("");
    try {
      const next = await startWebGrid({
        gatewayUrl,
        maxUploadSlots,
        iceServers,
        onLog: appendLog,
      });
      setHandle(next);
      setStatus(`참여 중 ${next.sessionId.slice(0, 8)}`);
      await refreshOriginLogs();
      await refreshRecords();
      await refreshGateway();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "join-failed";
      appendLog({
        at: Date.now(),
        level: "error",
        event: "join-failed",
        detail: message,
      });
      setError(message);
    }
  }

  async function load(url: string) {
    if (!handle) return;
    setError("");
    try {
      const next = await handle.load(url);
      setResult(next);
      if (url.endsWith(".png")) {
        const blob = new Blob([next.buffer], { type: "image/png" });
        setPreview(URL.createObjectURL(blob));
      }
      setStatus(`보유 등록 가능 · ${next.source}`);
      await refreshOriginLogs();
      await refreshRecords();
      await refreshGateway();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "load-failed";
      setError(message);
      await refreshOriginLogs();
      await refreshRecords();
      await refreshGateway();
    }
  }

  return (
    <main>
      <h1>WebGrid 데모</h1>
      <p>
        참여에 동의하면 이 탭이 공개 파일을 보유하고, 서버가 고른 피어에게서 같은
        파일을 받을 수 있습니다. 주소가 상대에게 노출될 수 있습니다.
        Gateway는 연구용으로 임시 세션 ID, 파일 해시, 후보 상태와 전송 결과를 기록합니다.
      </p>
      <p data-testid="status">{status}</p>
      <button data-testid="join" onClick={() => void join()} disabled={!!handle}>
        참여
      </button>
      <button
        data-testid="load-image"
        onClick={() => void load("/share/mark.png")}
        disabled={!handle}
      >
        이미지 받기
      </button>
      <button
        data-testid="load-pack"
        onClick={() => void load("/share/pack-256k.bin")}
        disabled={!handle}
      >
        256KiB 팩 받기
      </button>
      <button
        data-testid="load-pack-1m"
        onClick={() => void load("/share/pack-1m.bin")}
        disabled={!handle}
      >
        1MiB 팩 받기
      </button>
      <button
        data-testid="clear-logs"
        onClick={() => setLogs([])}
        disabled={logs.length === 0}
      >
        로그 지우기
      </button>
      {preview ? <p><img data-testid="preview" src={preview} alt="받은 이미지" /></p> : null}
      {result ? (
        <pre data-testid="result">
          <span data-testid="result-source">{result.source}</span>
          {"\n"}
          <span data-testid="result-path">{result.path}</span>
          {"\n"}
          <span data-testid="result-hash">{result.sha256}</span>
          {"\n"}
          {summary}
        </pre>
      ) : null}
      {error ? <p data-testid="error">{error}</p> : null}

      <section>
        <h2>이 탭의 전송 로그</h2>
        <p>캐시 조회, Gateway 할당, WebRTC 연결, 검증, 원본 복귀를 시간순으로 남깁니다.</p>
        <ol className="log" data-testid="event-log" ref={logRef}>
          {logs.length === 0 ? <li>아직 로그가 없습니다.</li> : null}
          {logs.map((entry, index) => (
            <li key={`${entry.at}-${index}`} data-level={entry.level}>
              <time>{formatTime(entry.at)}</time>
              <strong>{entry.event}</strong>
              <span>{entry.detail}</span>
            </li>
          ))}
        </ol>
      </section>

      <section>
        <h2>원본 서버 접근</h2>
        <p>공유 파일 본문이 원본에서 나간 요청만 표시합니다. 피어 수신이면 이 목록이 늘지 않아야 합니다.</p>
        <button data-testid="refresh-origin" onClick={() => void refreshOriginLogs()}>
          원본 로그 새로고침
        </button>
        <ol className="log" data-testid="origin-log">
          {originLogs.length === 0 ? <li>원본 접근이 없습니다.</li> : null}
          {originLogs.map((entry, index) => (
            <li key={`${entry.at}-${index}`}>
              <time>{formatTime(entry.at)}</time>
              <strong>{entry.path}</strong>
              <span>{entry.bytes}B</span>
            </li>
          ))}
        </ol>
      </section>

      <section>
        <h2>Gateway 동작 로그</h2>
        <p>
          Gateway가 세션을 등록하고, heartbeat로 유지하며, 보유 목록을 갱신하고,
          송신자를 고른 뒤 예약을 만든 기록입니다. Offer·Answer·ICE는 종류만 기록합니다.
          캐시 적중 시에는 새 피어 요청이 생기지 않습니다.
        </p>
        <button data-testid="refresh-gateway" onClick={() => void refreshGateway()}>
          Gateway 로그 새로고침
        </button>
        <pre className="state" data-testid="gateway-state">
          {formatState(gatewayState)}
        </pre>
        <ol className="log gateway-log" data-testid="gateway-log" ref={gatewayLogRef}>
          {gatewayEvents.length === 0 ? <li>아직 Gateway 로그가 없습니다.</li> : null}
          {gatewayEvents.map((entry, index) => (
            <li key={`${entry.at}-${index}`}>
              <time>{formatTime(entry.at)}</time>
              <strong>{entry.event}</strong>
              <span>{entry.detail}</span>
            </li>
          ))}
        </ol>
      </section>

      <section>
        <h2>Gateway 결정 기록</h2>
        <p>요청을 펼치면 선택 전 이력과 실제 전송 시간을 비교할 수 있습니다. 고르지 않은 후보는 미관측입니다.</p>
        <button data-testid="refresh-records" onClick={() => void refreshRecords()}>
          결정 기록 새로고침
        </button>
        <ol className="log records" data-testid="decision-log">
          {records.length === 0 ? <li>아직 결정 기록이 없습니다.</li> : null}
          {records.slice().reverse().map((record) => (
            <li key={`${record.receiverSessionId}-${record.requestId}`}>
              <time>{shortId(record.requestId)}</time>
              <strong>{record.policy} {record.choice}{record.reason ? `/${record.reason}` : ""}</strong>
              <DecisionDetails record={record} />
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
