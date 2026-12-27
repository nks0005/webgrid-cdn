import { useEffect, useMemo, useRef, useState } from "react";
import type { RequestRecord as GatewayRecord } from "@webgrid/gateway";
import {
  startWebGrid,
  type LoadResult,
  type WebGridHandle,
  type WebGridLog,
} from "@webgrid/sdk";
import {
  duration,
  formatState,
  formatTime,
  gatewayUrl,
  iceServers,
  maxUploadSlots,
  shortId,
  type GatewayEvent,
  type GatewayState,
  type OriginLog,
} from "./shared";

const TITLES = [
  "새벽 능선", "초록 하늘", "늦은 오후", "안개 계곡", "붉은 고원", "겨울 호수",
  "바람의 언덕", "남쪽 사막", "푸른 저녁", "첫눈", "노을 길", "고요한 만",
  "북쪽 협곡", "여름 들판", "달빛 산맥", "구름 바다", "황금 평원", "깊은 숲",
  "섬 그림자", "보랏빛 밤", "해안 절벽", "봄 안개", "먼 봉우리", "마지막 빛",
];

interface Photo {
  url: string;
  bytes: number;
  sha256: string;
  mime: string;
}

interface Tile {
  object: Photo;
  title: string;
  state: "대기" | "받는 중" | "완료" | "실패";
  result?: LoadResult;
  preview?: string;
  error?: string;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)}MiB`
    : `${(bytes / 1024).toFixed(1)}KiB`;
}

export function Gallery() {
  const [tiles, setTiles] = useState<Tile[]>([]);
  const [handle, setHandle] = useState<WebGridHandle | null>(null);
  const [status, setStatus] = useState("참여 전");
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  const [logs, setLogs] = useState<WebGridLog[]>([]);
  const [originLogs, setOriginLogs] = useState<OriginLog[]>([]);
  const [recordList, setRecordList] = useState<GatewayRecord[]>([]);
  const [gatewayEvents, setGatewayEvents] = useState<GatewayEvent[]>([]);
  const [gatewayState, setGatewayState] = useState<GatewayState | null>(null);
  const logRef = useRef<HTMLOListElement | null>(null);

  useEffect(() => {
    void fetch("/share/manifest.json", { cache: "no-store" })
      .then((response) => response.json() as Promise<{ objects: Photo[] }>)
      .then((manifest) => {
        const objects = manifest.objects.filter((object) =>
          object.url.startsWith("/share/gallery-"),
        );
        setTiles(objects.map((object, index) => ({
          object,
          title: TITLES[index % TITLES.length],
          state: "대기",
        })));
      });
  }, []);

  useEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [logs]);

  useEffect(() => {
    void refreshGateway();
    const timer = window.setInterval(() => {
      void refreshGateway();
    }, 2_000);
    return () => window.clearInterval(timer);
  }, []);

  const records = useMemo(() => {
    if (!handle) return new Map<string, GatewayRecord>();
    const byObject = new Map<string, GatewayRecord>();
    for (const record of recordList) {
      if (record.receiverSessionId === handle.sessionId) byObject.set(record.objectId, record);
    }
    return byObject;
  }, [handle, recordList]);

  const summary = useMemo(() => {
    const done = tiles.filter((tile) => tile.result);
    const bytesBy = (source: LoadResult["source"]) =>
      done
        .filter((tile) => tile.result?.source === source)
        .reduce((sum, tile) => sum + tile.object.bytes, 0);
    const total = tiles.reduce((sum, tile) => sum + tile.object.bytes, 0);
    const peer = bytesBy("peer");
    const cdn = bytesBy("cdn") + bytesBy("network");
    const cache = bytesBy("cache");
    return {
      images: tiles.length,
      done: done.length,
      failed: tiles.filter((tile) => tile.state === "실패").length,
      peerCount: done.filter((tile) => tile.result?.source === "peer").length,
      cdnCount: done.filter((tile) => tile.result?.source === "cdn" || tile.result?.source === "network").length,
      cacheCount: done.filter((tile) => tile.result?.source === "cache").length,
      total,
      peer,
      cdn,
      cache,
      offload: peer + cdn > 0 ? peer / (peer + cdn) : 0,
      elapsedMs: startedAt === null ? null : (finishedAt ?? Date.now()) - startedAt,
    };
  }, [tiles, startedAt, finishedAt]);

  function appendLog(entry: WebGridLog) {
    setLogs((current) => [...current, entry]);
  }

  function updateTile(index: number, patch: Partial<Tile>) {
    setTiles((current) =>
      current.map((tile, i) => (i === index ? { ...tile, ...patch } : tile)),
    );
  }

  async function refreshOriginLogs() {
    const response = await fetch("/__origin/logs", { cache: "no-store" });
    if (!response.ok) return;
    setOriginLogs((await response.json()) as OriginLog[]);
  }

  async function refreshRecords() {
    const response = await fetch("/__gateway/records", { cache: "no-store" });
    if (!response.ok) return;
    setRecordList((await response.json()) as GatewayRecord[]);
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

  async function loadAll(next: WebGridHandle) {
    setStartedAt(Date.now());
    setFinishedAt(null);
    for (let index = 0; index < tiles.length; index += 1) {
      const tile = tiles[index];
      updateTile(index, { state: "받는 중" });
      setStatus(`받는 중 ${index + 1}/${tiles.length} · ${tile.title}`);
      try {
        const result = await next.load(tile.object.url);
        const preview = URL.createObjectURL(
          new Blob([result.buffer], { type: tile.object.mime }),
        );
        updateTile(index, { state: "완료", result, preview });
      } catch (cause) {
        updateTile(index, {
          state: "실패",
          error: cause instanceof Error ? cause.message : "load-failed",
        });
      }
    }
    setFinishedAt(Date.now());
    setStatus(`완료 · 세션 ${shortId(next.sessionId)} · 이 탭이 갤러리 이미지를 보유합니다`);
    await refreshOriginLogs();
    await refreshRecords();
    await refreshGateway();
  }

  async function join() {
    try {
      const next = await startWebGrid({
        gatewayUrl,
        maxUploadSlots,
        iceServers,
        onLog: appendLog,
      });
      setHandle(next);
      setStatus(`참여 중 ${shortId(next.sessionId)}`);
      await loadAll(next);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "join-failed";
      appendLog({ at: Date.now(), level: "error", event: "join-failed", detail: message });
      setStatus(`참여 실패 · ${message}`);
    }
  }

  function exportLogs() {
    const payload = {
      exportedAt: new Date().toISOString(),
      sessionId: handle?.sessionId ?? null,
      gatewayUrl,
      summary,
      images: tiles.map((tile, index) => {
        const record = records.get(tile.object.sha256);
        return {
          index: index + 1,
          title: tile.title,
          url: tile.object.url,
          bytes: tile.object.bytes,
          sha256: tile.object.sha256,
          state: tile.state,
          source: tile.result?.source ?? null,
          path: tile.result?.path ?? null,
          ms: tile.result?.ms ?? null,
          error: tile.error ?? null,
          record: record ?? null,
        };
      }),
      sdkLogs: logs,
      originLogs,
      gatewayEvents,
      gatewayState,
    };
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `webgrid-gallery-${handle ? shortId(handle.sessionId) : "no-session"}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <main className="gallery-page">
      <h1>Lumen 사진 갤러리</h1>
      <p>
        고해상도 풍경 사진 {tiles.length}장, 총 {formatBytes(summary.total)}입니다. 참여하면 이 탭이
        받은 사진을 보유하고, 다음 방문자는 서버가 고른 피어에게서 사진을 받습니다. 주소가
        상대에게 노출될 수 있습니다. 보유자 탭은 화면에 보이는 상태로 두어야 합니다.
      </p>
      <p data-testid="gallery-status">{status}</p>
      <button data-testid="gallery-join" onClick={() => void join()} disabled={!!handle || tiles.length === 0}>
        참여하고 갤러리 보기
      </button>
      <button data-testid="gallery-export" onClick={exportLogs} disabled={logs.length === 0}>
        로그 JSON 저장
      </button>
      <a href="/">실험 콘솔로 이동</a>

      <pre className="state" data-testid="gallery-summary">
        {[
          `완료 ${summary.done}/${summary.images} · 실패 ${summary.failed} · 경과 ${duration(summary.elapsedMs)}`,
          `피어 ${summary.peerCount}장 ${formatBytes(summary.peer)} · CDN ${summary.cdnCount}장 ${formatBytes(summary.cdn)} · 캐시 ${summary.cacheCount}장 ${formatBytes(summary.cache)}`,
          `원본 대신 피어가 보낸 비율 ${(summary.offload * 100).toFixed(1)}%`,
        ].join("\n")}
      </pre>

      <section className="gallery-grid">
        {tiles.map((tile, index) => (
          <figure key={tile.object.url} data-state={tile.state}>
            {tile.preview ? (
              <img src={tile.preview} alt={tile.title} />
            ) : (
              <div className="placeholder">{tile.state}</div>
            )}
            <figcaption>
              <strong>{index + 1}. {tile.title}</strong>
              <span className="badge" data-source={tile.result?.source ?? "none"}>
                {tile.result
                  ? `${tile.result.source}${tile.result.source === "peer" ? ` · ${tile.result.path}` : ""} · ${tile.result.ms.toFixed(0)}ms`
                  : tile.error ?? tile.state}
              </span>
            </figcaption>
          </figure>
        ))}
      </section>

      <section>
        <h2>사진별 전송 기록</h2>
        <p>Gateway 결정 기록과 합쳐서 출처, 송신자, 연결 시간, RTT, 원본 복귀 사유를 보여 줍니다.</p>
        <button onClick={() => void refreshRecords()}>결정 기록 새로고침</button>
        <div className="table-wrap">
          <table className="photo-table" data-testid="gallery-table">
            <thead>
              <tr>
                <th>#</th>
                <th>사진</th>
                <th>크기</th>
                <th>출처</th>
                <th>경로</th>
                <th>총 시간</th>
                <th>송신자</th>
                <th>연결</th>
                <th>전송</th>
                <th>RTT</th>
                <th>시도</th>
              </tr>
            </thead>
            <tbody>
              {tiles.map((tile, index) => {
                const record = records.get(tile.object.sha256);
                const attempt = record?.attempt;
                return (
                  <tr key={tile.object.url} data-source={tile.result?.source ?? "none"}>
                    <td>{index + 1}</td>
                    <td>{tile.title}</td>
                    <td>{formatBytes(tile.object.bytes)}</td>
                    <td>{tile.result?.source ?? tile.state}</td>
                    <td>{tile.result?.path ?? "-"}</td>
                    <td>{tile.result ? duration(tile.result.ms) : "-"}</td>
                    <td>{record?.selectedSessionId ? shortId(record.selectedSessionId) : record ? `CDN(${record.reason ?? "-"})` : "-"}</td>
                    <td>{record?.choice === "peer" ? duration(attempt?.channelOpenMs) : "-"}</td>
                    <td>{record?.choice === "peer" ? duration(attempt?.transferMs) : "-"}</td>
                    <td>{record?.choice === "peer" ? duration(attempt?.rttMs) : "-"}</td>
                    <td>
                      {record?.choice === "peer"
                        ? attempt?.ok === null
                          ? "미관측"
                          : attempt?.ok
                            ? "성공"
                            : `실패 · ${attempt?.reason ?? "?"}`
                        : "-"}
                      {record?.final.fallback ? " · CDN 복귀" : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>이 탭의 전송 로그</h2>
        <p>캐시 조회, Gateway 할당, WebRTC 연결, 검증, 원본 복귀를 사진마다 시간순으로 남깁니다.</p>
        <ol className="log" data-testid="gallery-log" ref={logRef}>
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
        <p>원본에서 나간 사진 본문만 표시합니다. 피어로 받은 사진은 여기 늘지 않습니다.</p>
        <button onClick={() => void refreshOriginLogs()}>원본 로그 새로고침</button>
        <ol className="log">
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
        <p>세션, 보유 목록, 송신자 선택, 예약, 시그널링 종류를 2초마다 갱신합니다.</p>
        <pre className="state">{formatState(gatewayState)}</pre>
        <ol className="log gateway-log">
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
    </main>
  );
}
