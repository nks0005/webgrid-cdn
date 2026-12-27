export interface CandidateView {
  sessionId: string;
  freeSlots: number;
  active: number;
  reserved: number;
  maxUploadSlots: number;
  heartbeatAgeMs: number;
  attempts: number;
  successes: number;
}

export type Policy = "rule" | "random";

export interface SelectInput {
  remainingMs: number;
  cdnReserveMs: number;
  candidates: CandidateView[];
  policy?: Policy;
  random?: () => number;
}

export type SelectResult =
  | { path: "cdn"; reason: string }
  | { path: "peer"; sessionId: string; probability: number };

export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = Math.imul(state ^ (state >>> 15), 1 | state);
    next ^= next + Math.imul(next ^ (next >>> 7), 61 | next);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function successRate(candidate: CandidateView): number {
  if (candidate.attempts === 0) return 0.5;
  return candidate.successes / candidate.attempts;
}

export function rankCandidates(candidates: CandidateView[]): CandidateView[] {
  return [...candidates].sort((a, b) => {
    if (b.freeSlots !== a.freeSlots) return b.freeSlots - a.freeSlots;
    const loadA = (a.active + a.reserved) / a.maxUploadSlots;
    const loadB = (b.active + b.reserved) / b.maxUploadSlots;
    if (loadA !== loadB) return loadA - loadB;
    const rateA = successRate(a);
    const rateB = successRate(b);
    if (rateA !== rateB) return rateB - rateA;
    if (a.heartbeatAgeMs !== b.heartbeatAgeMs) {
      return a.heartbeatAgeMs - b.heartbeatAgeMs;
    }
    return a.sessionId.localeCompare(b.sessionId);
  });
}

export function selectSender(input: SelectInput): SelectResult {
  if (input.remainingMs <= input.cdnReserveMs) {
    return { path: "cdn", reason: "deadline" };
  }
  const usable = input.candidates.filter((candidate) => candidate.freeSlots > 0);
  if (usable.length === 0) {
    return { path: "cdn", reason: "no-candidate" };
  }
  if (input.policy === "random") {
    const index = Math.min(
      usable.length - 1,
      Math.floor((input.random ?? Math.random)() * usable.length),
    );
    return {
      path: "peer",
      sessionId: usable[index].sessionId,
      probability: 1 / usable.length,
    };
  }
  return {
    path: "peer",
    sessionId: rankCandidates(usable)[0].sessionId,
    probability: 1,
  };
}
