import type { IceType } from "@webgrid/protocol";

interface Observation {
  at: number;
  ok: boolean;
  durationMs: number | null;
  bytesPerSecond: number | null;
  rttMs?: number | null;
  path?: IceType | null;
}

function metric(rows: Observation[], key: "durationMs" | "bytesPerSecond" | "rttMs", now: number) {
  const known = rows.filter((row) => row[key] != null);
  const latest = known.at(-1);
  return {
    samples: known.length,
    last: latest?.[key] ?? null,
    mean: known.length ? known.reduce((sum, row) => sum + row[key]!, 0) / known.length : null,
    ageMs: latest ? Math.max(0, now - latest.at) : null,
  };
}

// Session-local only. Each snapshot contains values, never references to future observations.
export class TransferHistory {
  private readonly recent: Observation[] = [];

  observe(sample: Observation): void {
    this.recent.push(sample);
    if (this.recent.length > 20) this.recent.shift();
  }

  snapshot(now: number) {
    const last = this.recent.at(-1);
    const successful = this.recent.filter((row) => row.ok);
    return {
      samples: this.recent.length,
      successes: successful.length,
      lastOk: last?.ok ?? null,
      ageMs: last ? Math.max(0, now - last.at) : null,
      successMs: metric(successful, "durationMs", now),
      failureMs: metric(this.recent.filter((row) => !row.ok), "durationMs", now),
      bytesPerSecond: metric(successful, "bytesPerSecond", now),
    };
  }

  pairSnapshot(now: number) {
    const paths = this.recent.filter((row) => row.path);
    const last = paths.at(-1);
    return {
      ...this.snapshot(now),
      rttMs: metric(this.recent, "rttMs", now),
      path: {
        samples: paths.length,
        last: last?.path ?? null,
        ageMs: last ? Math.max(0, now - last.at) : null,
      },
    };
  }
}
