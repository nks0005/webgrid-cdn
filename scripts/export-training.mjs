import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";

const path = process.env.WEBGRID_DB ?? ".webgrid/requests.sqlite";
const db = new DatabaseSync(path, { readOnly: true });

function candidateFeatures(candidate) {
  return {
    freeSlots: candidate.freeSlots,
    active: candidate.active,
    reserved: candidate.reserved,
    maxUploadSlots: candidate.maxUploadSlots,
    heartbeatAgeMs: candidate.heartbeatAgeMs,
    attempts: candidate.attempts,
    successes: candidate.successes,
    upload: candidate.upload,
    pair: candidate.pair,
    rank: candidate.rank,
    probability: candidate.probability,
    eligible: candidate.freeSlots > 0,
  };
}

async function write(row) {
  if (!process.stdout.write(`${JSON.stringify(row)}\n`)) await once(process.stdout, "drain");
}

// Features are decision-time only. Unselected candidates stay unlabeled.
for (const { body } of db.prepare("SELECT body FROM requests ORDER BY rowid").iterate()) {
  const record = JSON.parse(body);
  if (record.final.status !== "success" && record.final.status !== "fail") continue;
  const sender = record.candidates.find((candidate) => candidate.selected);
  if (record.choice === "peer" && record.attempt.withinBudget === null) continue;
  const row = {
    meta: {
      schemaVersion: record.schemaVersion,
      runId: record.runId,
      seed: record.seed,
      buildId: record.buildId,
      decidedAt: record.decidedAt,
      requestId: record.requestId,
      objectId: record.objectId,
      senderSessionId: sender?.sessionId ?? null,
      receiverSessionId: record.receiverSessionId,
      policy: record.policy,
      probability: record.choiceProbability,
      choice: record.choice,
    },
    features: {
      bytes: record.bytes,
      fileType: record.fileType,
      remainingMs: record.remainingMs,
      peerBudgetMs: record.peerBudgetMs,
      objectDemand: record.objectDemand ?? 0,
      holderCount: record.holderCount ?? record.candidates.length,
      eligibleCount: record.candidates.filter((candidate) => candidate.freeSlots > 0).length,
      freeSlots: sender?.freeSlots ?? null,
      active: sender?.active ?? null,
      reserved: sender?.reserved ?? null,
      maxUploadSlots: sender?.maxUploadSlots ?? null,
      heartbeatAgeMs: sender?.heartbeatAgeMs ?? null,
      attempts: sender?.attempts ?? null,
      successes: sender?.successes ?? null,
      upload: sender?.upload ?? null,
      receiver: record.receiver,
      pair: sender?.pair ?? null,
      candidates: record.candidates.map(candidateFeatures),
    },
    labels: record.choice === "peer"
      ? {
          withinBudget: record.attempt.withinBudget,
          verified: record.attempt.ok,
          durationMs: record.attempt.durationMs,
          reason: record.attempt.reason,
          final: record.final,
        }
      : {
          withinBudget: null,
          verified: record.final.status === "success",
          durationMs: record.final.cdnMs,
          reason: record.final.reason,
          final: record.final,
        },
  };
  await write(row);
}
db.close();
