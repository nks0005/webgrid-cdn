import { CHUNK_BYTES, MAX_OBJECT_BYTES } from "@webgrid/protocol";

export { CHUNK_BYTES, MAX_OBJECT_BYTES };
export const CHUNK_HEADER_BYTES = 5;

export interface Chunk {
  seq: number;
  payload: Uint8Array;
}

export function encodeChunk(seq: number, payload: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(CHUNK_HEADER_BYTES + payload.byteLength);
  out[0] = 1;
  new DataView(out.buffer).setUint32(1, seq);
  out.set(payload, CHUNK_HEADER_BYTES);
  return out.buffer;
}

export function decodeChunk(buffer: ArrayBuffer): Chunk {
  if (buffer.byteLength < CHUNK_HEADER_BYTES) throw new Error("short-chunk");
  const view = new DataView(buffer);
  if (view.getUint8(0) !== 1) throw new Error("bad-chunk-version");
  return {
    seq: view.getUint32(1),
    payload: new Uint8Array(buffer, CHUNK_HEADER_BYTES),
  };
}

export function splitChunks(buffer: ArrayBuffer): ArrayBuffer[] {
  if (buffer.byteLength > MAX_OBJECT_BYTES) throw new Error("object-too-large");
  const bytes = new Uint8Array(buffer);
  const chunks: ArrayBuffer[] = [];
  let seq = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
    chunks.push(encodeChunk(seq, bytes.subarray(offset, offset + CHUNK_BYTES)));
    seq += 1;
  }
  return chunks;
}

export class ChunkAssembler {
  private readonly parts: Uint8Array[] = [];
  private nextSeq = 0;
  private received = 0;

  constructor(private readonly expectedBytes: number) {
    if (expectedBytes < 0 || expectedBytes > MAX_OBJECT_BYTES) {
      throw new Error("invalid-size");
    }
  }

  push(buffer: ArrayBuffer): void {
    const chunk = decodeChunk(buffer);
    if (chunk.seq !== this.nextSeq) throw new Error("unexpected-seq");
    this.received += chunk.payload.byteLength;
    if (this.received > this.expectedBytes) throw new Error("overflow");
    this.parts.push(chunk.payload);
    this.nextSeq += 1;
  }

  finish(): ArrayBuffer {
    if (this.received !== this.expectedBytes) throw new Error("incomplete");
    const out = new Uint8Array(this.expectedBytes);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return out.buffer;
  }
}
