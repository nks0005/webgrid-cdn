export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function matchesManifest(
  buffer: ArrayBuffer,
  expectedBytes: number,
  expectedSha256: string,
): Promise<boolean> {
  if (buffer.byteLength !== expectedBytes) return false;
  return (await sha256Hex(buffer)) === expectedSha256;
}
