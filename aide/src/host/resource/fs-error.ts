/** Expected query failures exposed to callers without disclosing internal storage errors. */
export class FSQueryError extends Error {
  constructor(readonly code: "invalid" | "unavailable" | "changed", message: string) { super(message); }
}
