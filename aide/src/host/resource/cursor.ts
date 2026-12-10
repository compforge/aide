import { FSQueryError } from "./fs-error.ts";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// A cursor may include a filtered storage key. Keep the continuation
// position opaque, bind it to its query and view, and expire it on Host restart.
const cursorKey = randomBytes(32);
export function encodeCursor(position: unknown, binding: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cursorKey, iv);
  cipher.setAAD(Buffer.from(binding));
  const body = Buffer.concat([cipher.update(JSON.stringify(position)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
export function decodeCursor<T>(token: string, binding: string): T {
  try {
    const data = Buffer.from(token, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", cursorKey, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(binding));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
  } catch { throw new FSQueryError("invalid", "Invalid or expired cursor; restart the query"); }
}
