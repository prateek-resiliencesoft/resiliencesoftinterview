/** Client-safe API key scope helpers (no crypto). */

export type ApiKeyEnvironment = "test" | "live";
export const API_KEY_SCOPES = [
  "*",
  "sessions:read",
  "results:read",
  "transcripts:read",
  "candidates:read",
  "batches:read",
  "invites:write",
  "interviews:read",
  "interviews:write",
  "forms:read",
  "applications:read",
  "applications:write",
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Plain labels for the key form. */
export const API_KEY_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  "*": "Full access",
  "sessions:read": "Read sessions",
  "results:read": "Read results and reports",
  "transcripts:read": "Read transcripts",
  "candidates:read": "Read candidates",
  "batches:read": "Read batches (job roles)",
  "invites:write": "Create invites (can send email/WhatsApp)",
  "interviews:read": "Read interviews",
  "interviews:write": "Manage interviews",
  "forms:read": "Read forms",
  "applications:read": "Read applications",
  "applications:write": "Submit applications",
};

const LEGACY_READ_IMPLIES: ApiKeyScope[] = ["sessions:read", "results:read", "transcripts:read", "candidates:read"];

/**
 * Older dlv_ keys read sessions/results through "interviews:read"; keep that
 * working. New rsi_ keys only get exactly what was ticked.
 */
export function effectiveScopes(scopes: string[] | null | undefined, keyPrefix: string | null | undefined): string[] {
  const s = scopes && scopes.length ? [...scopes] : ["*"];
  if ((keyPrefix ?? "").startsWith("dlv_") && (s.includes("interviews:read") || s.includes("interviews:write"))) {
    for (const x of LEGACY_READ_IMPLIES) if (!s.includes(x)) s.push(x);
  }
  return s;
}

export const CAREERS_KEY_SCOPES: ApiKeyScope[] = ["batches:read", "applications:write"];

/**
 * A careers-page key: list jobs and submit applications, nothing else. It may
 * sit in browser code, so "write implies read" never applies to it: visitors
 * must not be able to read other applicants' details with it.
 */
export function isCareersKey(scopes: string[] | null | undefined): boolean {
  return (
    !!scopes &&
    scopes.includes("batches:read") &&
    scopes.includes("applications:write") &&
    scopes.every((s) => s === "batches:read" || s === "applications:write")
  );
}

export function keyHasScope(scopes: string[] | null | undefined, needed: ApiKeyScope): boolean {
  const s = scopes && scopes.length ? scopes : ["*"];
  if (s.includes("*")) return true;
  if (s.includes(needed)) return true;
  if (isCareersKey(s)) return false;
  // write implies read for the same resource
  const [res, act] = needed.split(":");
  return act === "read" && s.includes(`${res}:write`);
}
