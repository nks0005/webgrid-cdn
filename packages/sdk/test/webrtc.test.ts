import { describe, expect, it } from "vitest";
import { connectionStats } from "../src/webrtc.ts";

function connection(...reports: Array<{ id: string; [key: string]: unknown }>) {
  const stats = new Map(reports.map((report) => [report.id, report]));
  return { getStats: async () => stats } as unknown as RTCPeerConnection;
}

describe("connectionStats", () => {
  it("uses the selected pair, converts seconds to ms and drops addresses", async () => {
    const pair = { type: "candidate-pair", state: "succeeded", nominated: true };
    const pc = connection(
      { type: "transport", id: "transport", selectedCandidatePairId: "chosen" },
      { ...pair, id: "chosen", localCandidateId: "a", remoteCandidateId: "b", currentRoundTripTime: 0.025 },
      { ...pair, id: "old", currentRoundTripTime: 2 },
      { id: "a", candidateType: "host", address: "192.0.2.1" },
      { id: "b", candidateType: "srflx", address: "192.0.2.2" },
    );
    expect(await connectionStats(pc)).toEqual({ localType: "host", remoteType: "srflx", rttMs: 25 });
  });

  it("reads the selected pair even when Chrome still reports it in progress", async () => {
    const pc = connection(
      { type: "transport", id: "transport", selectedCandidatePairId: "chosen" },
      {
        type: "candidate-pair", id: "chosen", state: "in-progress", nominated: true,
        localCandidateId: "a", remoteCandidateId: "b", currentRoundTripTime: 0.005,
      },
      { id: "a", candidateType: "prflx", address: "192.0.2.1" },
      { id: "b", candidateType: "host", address: "192.0.2.2" },
    );
    expect(await connectionStats(pc)).toEqual({ localType: "prflx", remoteType: "host", rttMs: 5 });
  });

  it("leaves absent stats unknown even when getStats fails", async () => {
    const pc = connection({ type: "candidate-pair", id: "one", state: "succeeded", nominated: true });
    const missing = { localType: null, remoteType: null, rttMs: null };
    expect(await connectionStats(pc)).toEqual(missing);
    pc.getStats = async () => { throw new Error("closed"); };
    expect(await connectionStats(pc)).toEqual(missing);
  });
});
