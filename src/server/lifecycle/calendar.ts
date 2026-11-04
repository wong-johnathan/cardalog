import "server-only";

// Utility for orchestration only. Final committed deadlines must be calculated
// by PostgreSQL in UTC (including microseconds), not by a caller's clock.
export function addSixUtcCalendarMonths(completedAt: Date): Date {
  if (!Number.isFinite(completedAt.getTime())) throw new Error("INVALID_COMPLETION_TIME");
  const target = new Date(completedAt.getTime());
  const day = target.getUTCDate();
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() + 6);
  const last = new Date(target.getTime());
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  target.setUTCDate(Math.min(day, last.getUTCDate()));
  return target;
}
