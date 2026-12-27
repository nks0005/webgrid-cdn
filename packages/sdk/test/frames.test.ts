import { describe, expect, it } from "vitest";
import { ChunkAssembler, encodeChunk, splitChunks } from "../src/frames.ts";
import { matchesManifest, sha256Hex } from "../src/hash.ts";

describe("frames", () => {
  it("round-trips a buffer through sequenced chunks", () => {
    const input = new Uint8Array(40_000).map((_, index) => index % 251);
    const chunks = splitChunks(input.buffer);
    const assembler = new ChunkAssembler(input.byteLength);
    for (const chunk of chunks) assembler.push(chunk);
    expect(new Uint8Array(assembler.finish())).toEqual(input);
  });

  it("rejects an out-of-order chunk", () => {
    const assembler = new ChunkAssembler(4);
    assembler.push(encodeChunk(0, new Uint8Array([1, 2])));
    expect(() => assembler.push(encodeChunk(2, new Uint8Array([3, 4])))).toThrow(
      "unexpected-seq",
    );
  });
});

describe("hash", () => {
  it("accepts only the declared length and digest", async () => {
    const buffer = new TextEncoder().encode("webgrid").buffer;
    const digest = await sha256Hex(buffer);
    expect(await matchesManifest(buffer, buffer.byteLength, digest)).toBe(true);
    expect(await matchesManifest(buffer, buffer.byteLength + 1, digest)).toBe(false);
  });
});
