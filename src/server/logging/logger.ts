import "server-only";
import { REDACTED } from "../privacy/redact";

// Structured, redaction-safe logging boundary (AC-060). The contract is an
// allowlist: a closed event vocabulary and a closed field vocabulary. Raw
// request payloads, headers, cookies, authorization values, bodies and
// free-form event strings are not part of the contract and therefore can never
// be accepted or emitted.

export type LogLevel = "error" | "warn" | "info" | "debug";

// Closed event vocabulary — a sensitive string can never be smuggled into a log
// as its "event".
export const LOG_EVENTS = [
  "auth.register",
  "auth.login",
  "auth.logout",
  "auth.reset_request",
  "auth.reset_confirm",
  "auth.change_password",
  "auth.verify_email",
  "auth.preferences_update",
  "auth.session_resolve",
  "auth.mutation_rejected",
] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];

// Closed field vocabulary. Only non-PII identifiers and counters are permitted;
// emails, names, contact data, bodies, payloads, headers and cookies are not
// fields here and are dropped if ever passed.
export type LogFields = Readonly<{
  request_id?: string;
  user_id?: string;
  session_id?: string;
  token_id?: string;
  duration_ms?: number;
  outcome?: "ok" | "denied" | "error";
}>;

const LOG_EVENT_SET: ReadonlySet<string> = new Set(LOG_EVENTS);
const FIELD_KEYS: ReadonlySet<string> = new Set(["request_id", "user_id", "session_id", "token_id", "duration_ms", "outcome"]);

export type Logger = Readonly<{
  error(event: LogEvent, fields?: LogFields): void;
  warn(event: LogEvent, fields?: LogFields): void;
  info(event: LogEvent, fields?: LogFields): void;
  debug(event: LogEvent, fields?: LogFields): void;
}>;

export type LoggerSink = (level: LogLevel, line: string) => void;

function sanitizeFields(fields?: LogFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [key, value] of Object.entries(fields)) {
    if (!FIELD_KEYS.has(key)) continue; // drop unknown keys — never log raw data
    if (value === undefined || value === null) continue;
    // TypeScript does not constrain JS/untyped callers. Never traverse or
    // serialize an unsupported value (including aliases, cycles and toJSON).
    const valid = key === "duration_ms"
      ? typeof value === "number" && Number.isFinite(value) && value >= 0
      : key === "outcome"
        ? value === "ok" || value === "denied" || value === "error"
        : typeof value === "string";
    out[key] = valid ? value : REDACTED;
  }
  return out;
}

function safeLine(level: LogLevel, event: string, fields?: LogFields): string {
  // Runtime defense for non-allowlisted events (typed callers cannot pass a
  // free-form string, but defensive JS callers can).
  const safeEvent = LOG_EVENT_SET.has(event) ? event : REDACTED;
  return JSON.stringify({ level, event: safeEvent, ...sanitizeFields(fields) });
}

export function createLogger(sink: LoggerSink = defaultSink): Logger {
  const log = (level: LogLevel, event: LogEvent, fields?: LogFields) => {
    sink(level, safeLine(level, event, fields));
  };
  return {
    error: (e, f) => log("error", e, f),
    warn: (e, f) => log("warn", e, f),
    info: (e, f) => log("info", e, f),
    debug: (e, f) => log("debug", e, f),
  };
}

function defaultSink(level: LogLevel, line: string): void {
  const fn = level === "error" || level === "warn" ? console.error : console.log;
  fn(line);
}
