import { createHash } from "node:crypto";

export function isProbablyBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/**
 * CRLF is normalized so a note written on Windows stays "fresh" on a Linux checkout of the same commit
 * (git autocrlf would otherwise make every note look stale cross-platform).
 */
export function hashContent(buf: Buffer): string {
  const h = createHash("sha256");
  if (isProbablyBinary(buf)) {
    h.update(buf);
  } else {
    h.update(buf.toString("utf8").replace(/\r\n/g, "\n"));
  }
  return "sha256:" + h.digest("hex");
}
