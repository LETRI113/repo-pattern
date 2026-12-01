import { isUtf8 } from "node:buffer";
import { hash } from "./model.ts";

// Git converts line endings in text files on checkout. Use a one-byte encoding
// so comparing alternate representations never substitutes an invalid UTF-8 byte.
export function gitLf(bytes: Buffer): Buffer {
  if (!bytes.includes("\r\n")) return bytes;
  return Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
}

export function gitTextAtDigest(bytes: Buffer, digest: string): Buffer | undefined {
  if (hash(bytes) === digest) return bytes;
  const lf = gitLf(bytes);
  if (lf !== bytes && hash(lf) === digest) return lf;
  const crlf = Buffer.from(lf.toString("latin1").replaceAll("\n", "\r\n"), "latin1");
  return hash(crlf) === digest ? crlf : undefined;
}

// Compare complete checkout representations. A mixture of LF and CRLF can be
// an edit inside the file, so stripping every carriage return is insufficient.
export function matchesTextCheckout(expected: Uint8Array, actual: Buffer): boolean {
  const source = Buffer.from(expected);
  if (!isUtf8(source) || source.subarray(0, 2).toString() === "#!") return false;
  const lf = gitLf(source);
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(lf.toString("latin1"))) return false;
  const crlf = Buffer.from(lf.toString("latin1").replaceAll("\n", "\r\n"), "latin1");
  return (source.equals(lf) && actual.equals(crlf)) || (source.equals(crlf) && actual.equals(lf));
}
