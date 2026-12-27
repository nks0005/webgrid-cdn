import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { failureCode, iceType, type ClientMessage, type FileType } from "@webgrid/protocol";
import type { TransferHistory } from "./history.js";
import { byteCount, ms, peerMeasurements, rate } from "./measurements.js";
import type { CandidateView, Policy } from "./scheduler.js";

export type FinalStatus = "pending" | "success" | "fail" | "cancel" | "unobserved";

type History = ReturnType<TransferHistory["snapshot"]>;
type Completion = Extract<ClientMessage, { type: "complete" }>;
type Report = Extract<ClientMessage, { type: "report" }>;

export interface CandidateSnapshot extends CandidateView {
  upload: History;
  pair: ReturnType<TransferHistory["pairSnapshot"]> | null;
}

export interface CandidateRecord extends CandidateSnapshot {
  rank: number | null;
  selected: boolean;
  probability: number;
  outcome: "eligible" | "ineligible" | "unobserved";
}

export interface RequestRecord {
  schemaVersion: 1;
  runId: string;
  seed: number;
  siteId: string;
  buildId: string;
  receiverSessionId: string;
  requestId: string;
  objectId: string;
  bytes: number | null;
  fileType: FileType | null;
  remainingMs: number;
  peerBudgetMs: number;
  objectDemand: number;
  holderCount: number;
  requestedAt: number;
  decidedAt: number;
  receiver: { cdn: History; download: History };
  policy: Policy;
  choice: "peer" | "cdn";
  choiceProbability: number;
  reason: string | null;
  selectedSessionId: string | null;
  candidates: CandidateRecord[];
  assignment: {
    reservationId: string;
    reservedAt: number;
    acceptedAt: number | null;
    releasedAt: number | null;
    releaseReason: string | null;
  } | null;
  attempt: ReturnType<typeof peerMeasurements> & {
    ok: boolean | null;
    withinBudget: boolean | null;
    bytes: number;
    sentBytes: number | null;
    reason: string | null;
    completedAt: number | null;
    gatewayElapsedMs: number | null;
  };
  final: {
    status: FinalStatus;
    source: "peer" | "cdn" | null;
    path: string | null;
    bytes: number | null;
    reportedAt: number | null;
    reason: string | null;
    totalMs: number | null;
    verifyMs: number | null;
    cdnMs: number | null;
    cdnBytesPerSecond: number | null;
    fallback: boolean | null;
  };
}

export class Journal {
  readonly runId = randomUUID();
  private readonly db: DatabaseSync;
  private readonly upsert: StatementSync;

  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS requests (
        receiver TEXT NOT NULL, request TEXT NOT NULL, reservation TEXT UNIQUE,
        body TEXT NOT NULL, PRIMARY KEY (receiver, request)
      );
      UPDATE requests SET body = json_set(body, '$.final.status', 'unobserved',
                                         '$.final.reason', 'gateway-restart')
      WHERE json_extract(body, '$.final.status') = 'pending';
    `);
    this.upsert = this.db.prepare(`
      INSERT INTO requests (receiver, request, reservation, body) VALUES (?, ?, ?, ?)
      ON CONFLICT (receiver, request) DO UPDATE SET body = excluded.body
    `);
  }

  private save(record: RequestRecord): void {
    this.upsert.run(
      record.receiverSessionId, record.requestId, record.assignment?.reservationId ?? null,
      JSON.stringify(record),
    );
  }

  begin(input: {
    seed: number;
    siteId: string;
    buildId: string;
    receiverSessionId: string;
    requestId: string;
    objectId: string;
    bytes: number | null;
    fileType: FileType | null;
    remainingMs: number;
    peerBudgetMs: number;
    objectDemand: number;
    holderCount: number;
    requestedAt: number;
    decidedAt: number;
    receiver: RequestRecord["receiver"];
    policy: Policy;
    choice: "peer" | "cdn";
    reason: string | null;
    selectedSessionId: string | null;
    probability: number;
    candidates: CandidateSnapshot[];
    rankedIds: string[];
    reservationId?: string;
  }): RequestRecord {
    const existing = this.get(input.receiverSessionId, input.requestId);
    if (existing) return existing;

    const rankOf = new Map(input.rankedIds.map((id, index) => [id, index + 1]));
    const record: RequestRecord = {
      schemaVersion: 1,
      runId: this.runId,
      seed: input.seed,
      siteId: input.siteId,
      buildId: input.buildId,
      receiverSessionId: input.receiverSessionId,
      requestId: input.requestId,
      objectId: input.objectId,
      bytes: input.bytes,
      fileType: input.fileType,
      remainingMs: input.remainingMs,
      peerBudgetMs: input.peerBudgetMs,
      objectDemand: input.objectDemand,
      holderCount: input.holderCount,
      requestedAt: input.requestedAt,
      decidedAt: input.decidedAt,
      receiver: input.receiver,
      policy: input.policy,
      choice: input.choice,
      choiceProbability: input.choice === "cdn" ? 1 : input.probability,
      reason: input.reason,
      selectedSessionId: input.selectedSessionId,
      candidates: input.candidates.map((candidate) => {
        const eligible = candidate.freeSlots > 0;
        const selected = candidate.sessionId === input.selectedSessionId;
        const probability =
          input.policy === "random" && eligible ? input.probability : selected ? 1 : 0;
        return {
          ...candidate,
          rank: eligible ? (rankOf.get(candidate.sessionId) ?? null) : null,
          selected,
          probability,
          outcome: selected ? "eligible" : eligible ? "unobserved" : "ineligible",
        };
      }),
      assignment: input.reservationId
        ? {
            reservationId: input.reservationId,
            reservedAt: input.decidedAt,
            acceptedAt: null,
            releasedAt: null,
            releaseReason: null,
          }
        : null,
      attempt: {
        ...peerMeasurements(),
        ok: null,
        withinBudget: null,
        bytes: 0,
        sentBytes: null,
        reason: null,
        completedAt: null,
        gatewayElapsedMs: null,
      },
      final: {
        status: "pending",
        source: null,
        path: null,
        bytes: null,
        reportedAt: null,
        reason: null,
        totalMs: null,
        verifyMs: null,
        cdnMs: null,
        cdnBytesPerSecond: null,
        fallback: null,
      },
    };
    this.save(record);
    return record;
  }

  findByReservation(reservationId: string): RequestRecord | undefined {
    const row = this.db.prepare("SELECT body FROM requests WHERE reservation = ?").get(reservationId);
    return row ? JSON.parse(row.body as string) : undefined;
  }

  markAccepted(reservationId: string, at: number): void {
    const record = this.findByReservation(reservationId);
    if (!record?.assignment || record.assignment.acceptedAt !== null) return;
    record.assignment.acceptedAt = at;
    this.save(record);
  }

  markSent(reservationId: string, bytes: number): void {
    const record = this.findByReservation(reservationId);
    if (!record || record.attempt.sentBytes !== null) return;
    record.attempt.sentBytes = byteCount(bytes);
    this.save(record);
  }

  markReleased(
    reservationId: string,
    at: number,
    reason: string,
    receiverResult?: Completion,
  ): RequestRecord | undefined {
    const record = this.findByReservation(reservationId);
    if (!record?.assignment || record.assignment.releasedAt !== null) return;
    record.assignment.releasedAt = at;
    record.assignment.releaseReason = reason;
    const lost = reason === "leave" || reason === "disconnect" || reason === "ttl";
    const bytes = byteCount(receiverResult?.bytes) ?? 0;
    const ok = lost ? null : reason === "complete";
    const timing = peerMeasurements(receiverResult?.metrics, ok ? bytes : 0);
    let withinBudget = ok === false ? false : null;
    if (ok && timing.decisionMs !== null && timing.durationMs !== null && timing.verifyMs !== null) {
      withinBudget = timing.decisionMs + timing.durationMs <= record.peerBudgetMs;
    }
    record.attempt = {
      ...timing,
      ok,
      withinBudget,
      bytes,
      sentBytes: record.attempt.sentBytes,
      reason: ok ? null : reason,
      completedAt: at,
      gatewayElapsedMs: ms(at - record.decidedAt),
    };
    this.save(record);
    return record;
  }

  markReport(receiverSessionId: string, at: number, report: Report): RequestRecord | undefined {
    const record = this.get(receiverSessionId, report.requestId);
    if (!record || record.final.status !== "pending") return;
    if (report.source === "peer" && record.attempt.ok !== true) return;
    const bytes = byteCount(report.bytes);
    if (bytes === null || (report.ok && record.bytes !== null && bytes !== record.bytes)) return;
    const cdn = report.source === "cdn";
    const cdnMs = cdn ? ms(report.cdnMs) : null;
    record.final = {
      status: report.ok ? "success" : "fail",
      source: report.source,
      path: cdn ? "none" : iceType(report.path) ?? "unknown",
      bytes,
      reportedAt: at,
      reason: report.ok ? null : failureCode(report.reason, "load-failed"),
      totalMs: ms(report.totalMs),
      verifyMs: ms(report.verifyMs),
      cdnMs,
      cdnBytesPerSecond: report.ok ? rate(bytes, cdnMs) : null,
      fallback: cdn && record.choice === "peer",
    };
    this.save(record);
    return record;
  }

  endSession(receiverSessionId: string, reason: string): void {
    this.db.prepare(`
      UPDATE requests SET body = json_set(body, '$.final.status', ?, '$.final.reason', ?)
      WHERE receiver = ? AND json_extract(body, '$.final.status') = 'pending'
    `).run(reason === "leave" ? "cancel" : "unobserved", reason, receiverSessionId);
  }

  list(limit = -1): RequestRecord[] {
    const rows = this.db.prepare("SELECT body FROM requests ORDER BY rowid DESC LIMIT ?").all(limit);
    return rows.reverse().map((row) => JSON.parse(row.body as string));
  }

  get(receiverSessionId: string, requestId: string): RequestRecord | undefined {
    const row = this.db.prepare("SELECT body FROM requests WHERE receiver = ? AND request = ?")
      .get(receiverSessionId, requestId);
    return row ? JSON.parse(row.body as string) : undefined;
  }

  close(): void {
    this.db.close();
  }
}
