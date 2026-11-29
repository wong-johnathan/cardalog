import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { googleAuthEnabled } from '../../../src/server/auth/config';
import { handleGoogleStart, handleGoogleCallback } from '../../../src/server/auth/http';
import { presignOperation, verifyPresignedPut } from '../../../src/server/photos/s3';
import { AuthService } from '../../../src/server/auth/service';
import type { TransactionalQueryable } from '../../../src/server/auth/session';

afterEach(() => vi.unstubAllEnvs());
describe('PoC password-only boundary', () => {
  it('keeps default Google behaviour but disables both direct routes explicitly', async () => {
    expect(googleAuthEnabled({})).toBe(true);
    expect(googleAuthEnabled({ AUTH_GOOGLE_ENABLED: 'false' })).toBe(false);
    vi.stubEnv('AUTH_GOOGLE_ENABLED', 'false');
    for (const handle of [handleGoogleStart, handleGoogleCallback]) {
      const result = await handle();
      expect(result.status).toBe(403);
      expect(result.setCookies).toEqual([]);
      expect(result.body).toMatchObject({ ok: false });
    }
  });
  it('signs each private server operation with its internal host and verb', () => {
    const cfg = { endpoint: 'http://storage:9000', region:'us-east-1', bucket:'private', accessKeyId:'fixture', secretAccessKey:'fixture-only' };
    const urls = ['GET','HEAD','DELETE'].map(method => presignOperation(cfg, method as 'GET', 'owner/a b'));
    expect(new Set(urls.map(url => new URL(url).searchParams.get('X-Amz-Signature'))).size).toBe(3);
    for (const url of urls) {
      expect(new URL(url).host).toBe('storage:9000');
      expect(new URL(url).pathname).toBe('/private/owner/a%20b');
      expect(verifyPresignedPut(cfg,url,'owner/a b')).toBe(false);
    }
  });
  it('delivers reset only after committed issuance; SMTP failure is honest and non-enumerating', async () => {
    const events: string[]=[];
    const query = vi.fn(async (sql: string) => ({ rows: sql.startsWith('SELECT id FROM') ? [{id:'user'}] : [], rowCount:1 }));
    const db: TransactionalQueryable = { query, transaction: async fn => { const result=await fn({query}); events.push('committed'); return result; } };
    let delivered = '';
    const service = new AuthService({ db, config:{enabled:true}, deliver: async mail => { events.push('smtp'); delivered=mail.token; throw new Error('SMTP_DOWN'); } });
    await expect(service.resetRequest('a@example.com')).resolves.toBeUndefined();
    expect(events).toEqual(['committed','smtp']);
    expect(delivered.length).toBeGreaterThan(32);
    expect(JSON.stringify(query.mock.calls)).not.toContain(delivered);
  });
});
