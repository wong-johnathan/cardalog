import "server-only";
import { redactSensitive } from "../privacy/redact";

// Structured, redaction-safe logging boundary (AC-060). Never log raw request
// payloads, cookies, tokens, cost/cents or PII. Structured fields pass through
// key-hint redaction (top-level keys included) before serialization.

export type LogLevel = "error" | "warn" | "info" | "debug";

export type Logger = Readonly<{
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  debug(event: string, fields?: Readonly<Record<string, unknown>>): void;
}>;

export type LoggerSink = (level: LogLevel, line: string) => void;

function safeLine(level: LogLevel, event: string, fields?: Readonly<Record<string, unknown>>): string {
  const safeFields: Record<string, unknown> = fields ? (redactSensitive(fields) as Record<string, unknown>) : {};
  return JSON.stringify({ level, event, ...safeFields });
}

export function createLogger(sink: LoggerSink = defaultSink): Logger {
  const log = (level: LogLevel, event: string, fields?: Readonly<Record<string, unknown>>) => {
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
