/** Expected query failures exposed to callers without disclosing internal storage errors. */
export class FSQueryError extends Error {
  constructor(readonly code: "invalid" | "unavailable" | "changed", message: string) { super(message); }
}

export class FSDirectoryError extends FSQueryError {
  constructor() { super("invalid", "Use ls to read a directory"); }
}
