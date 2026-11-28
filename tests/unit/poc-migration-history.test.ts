import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';

const migrations = readdirSync('prisma/migrations').filter(name => /^\d{12}_/.test(name)).sort();
const completed = () => migrations.map(migration_name => ({ migration_name, finished_at: new Date(0), rolled_back_at: null }));
const history = () => import('../../ops/poc/migration-history');

describe('PoC accepted migration history', () => {
  it('replaces the stale 28-row probe with identity and completion validation', () => {
    const probe = readFileSync('ops/poc/probe.ts', 'utf8');
    expect(probe).not.toMatch(/rows\[0\]\.n,28/);
    expect(probe).toContain('assertAcceptedMigrationHistory(');
  });

  it('pins all checked-in accepted identities, including R7 migration029', async () => {
    const { acceptedMigrations, assertAcceptedMigrationHistory } = await history();
    expect(acceptedMigrations).toEqual(migrations);
    expect(acceptedMigrations).toHaveLength(29);
    expect(acceptedMigrations.at(-1)).toBe('202611280029_catalogue_query_indexes');
    expect(() => assertAcceptedMigrationHistory(completed().reverse())).not.toThrow();
  });

  it.each(['missing', 'extra', 'wrong identity', 'duplicate', 'unfinished', 'rolled back'] as const)('rejects %s history', async defect => {
    const { assertAcceptedMigrationHistory } = await history();
    const rows: { migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[] = completed();
    if (defect === 'missing') rows.pop();
    if (defect === 'extra') rows.push({ ...rows[0]!, migration_name: '202611280030_unaccepted' });
    if (defect === 'wrong identity') rows[28]!.migration_name = '202611280029_wrong';
    if (defect === 'duplicate') rows[28] = { ...rows[0]! };
    if (defect === 'unfinished') rows[28]!.finished_at = null;
    if (defect === 'rolled back') rows[28]!.rolled_back_at = new Date(1);
    expect(() => assertAcceptedMigrationHistory(rows)).toThrow();
  });
});
