import { describe, expect, it } from "vitest";
import { createRng, rankCandidates, selectSender } from "../src/scheduler.ts";

const base = {
  active: 0,
  reserved: 0,
  maxUploadSlots: 2,
  heartbeatAgeMs: 100,
  attempts: 0,
  successes: 0,
};

describe("selectSender", () => {
  it("uses CDN when the remaining budget cannot cover fallback", () => {
    const result = selectSender({
      remainingMs: 1_000,
      cdnReserveMs: 1_500,
      candidates: [{ ...base, sessionId: "a", freeSlots: 2 }],
    });
    expect(result).toEqual({ path: "cdn", reason: "deadline" });
  });

  it("uses CDN when every holder is out of slots", () => {
    const result = selectSender({
      remainingMs: 8_000,
      cdnReserveMs: 1_500,
      candidates: [{ ...base, sessionId: "a", freeSlots: 0, active: 2 }],
    });
    expect(result).toEqual({ path: "cdn", reason: "no-candidate" });
  });

  it("prefers the holder with more free slots", () => {
    const ranked = rankCandidates([
      { ...base, sessionId: "busy", freeSlots: 1, active: 1 },
      { ...base, sessionId: "free", freeSlots: 2 },
    ]);
    expect(ranked[0].sessionId).toBe("free");
  });

  it("lets random choice pick either eligible holder with equal probability", () => {
    const candidates = [
      { ...base, sessionId: "a", freeSlots: 2 },
      { ...base, sessionId: "b", freeSlots: 1, active: 1 },
    ];
    const first = selectSender({
      remainingMs: 8_000,
      cdnReserveMs: 1_500,
      candidates,
      policy: "random",
      random: createRng(1),
    });
    const second = selectSender({
      remainingMs: 8_000,
      cdnReserveMs: 1_500,
      candidates,
      policy: "random",
      random: createRng(1),
    });
    expect(first).toEqual(second);
    expect(first.path).toBe("peer");
    if (first.path === "peer") {
      expect(["a", "b"]).toContain(first.sessionId);
      expect(first.probability).toBe(0.5);
    }
    const picks = new Set<string>();
    const random = createRng(7);
    for (let i = 0; i < 40; i += 1) {
      const choice = selectSender({
        remainingMs: 8_000,
        cdnReserveMs: 1_500,
        candidates,
        policy: "random",
        random,
      });
      if (choice.path === "peer") picks.add(choice.sessionId);
    }
    expect(picks).toEqual(new Set(["a", "b"]));
  });
});
