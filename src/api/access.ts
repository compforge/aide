import { createHash, timingSafeEqual } from "node:crypto";

export function hasLocalBearer(token: string | undefined, peer: string | undefined, authorization: string | undefined) {
  if (!token || !authorization || !peer || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer)) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${token}`));
}
