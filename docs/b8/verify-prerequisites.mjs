import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const checkpoint = 'b39c6483b9700faa7f28ae92fcd52d06e8f3f792';
const sources = {
  historical: '99f986d07e939eff966acfece0536dbc80310f1f',
  b7: '8aae5dbc5709bdbfcc4847853ffdc9ef562336e3',
  b5: '1eacf06d6c14fd541f66a334f4654e91b6039657',
  b6: '1edd058a2181e0e659cd5b485dfc7c3fa8deaebf',
};
for (const sha of [checkpoint, '66e532f3ad145d13977ccd2876e27148ea86121f', sources.b5, sources.b6, 'f536fc8ea4d26586fefaec5d43449d627251c620']) git('merge-base', '--is-ancestor', sha, 'HEAD');
git('merge-base', '--is-ancestor', sources.b5, 'c84520bdea6dd7620a03679f4a8b6306e5bc82e3');
git('merge-base', '--is-ancestor', sources.b6, '5d3b5e95f0136b95f3eecb9229217dda1e3c6d60');
const migrations = readdirSync('prisma/migrations').filter(n => /^\d{12}_/.test(n)).sort().map(name => {
  const ordinal = Number(name.slice(9, 12));
  if (ordinal < 1 || ordinal > 24) throw new Error(`unexpected migration ${name}`);
  const path = `prisma/migrations/${name}/migration.sql`;
  const source = ordinal <= 21 ? sources.historical : ordinal === 22 ? sources.b7 : ordinal === 23 ? sources.b5 : sources.b6;
  const actual = readFileSync(path);
  const accepted = execFileSync('git', ['show', `${source}:${path}`]);
  if (!actual.equals(accepted)) throw new Error(`migration drift ${path}`);
  return { ordinal, path, source, sha256: createHash('sha256').update(actual).digest('hex'), byte_identical: true };
});
if (migrations.length !== 24 || migrations.some((m, i) => m.ordinal !== i + 1)) throw new Error('migration inventory mismatch');
git('diff', '--exit-code', checkpoint, '--', 'prisma');
console.log(JSON.stringify({ head: git('rev-parse', 'HEAD'), checkpoint, sources, migrations, status: 'PASS', limitation: 'Static ancestry and byte identity only; not migration/database/security execution. Accepted B7 test-only correction 8aae5db is a byte-source for 022, NOT an ancestor; original B7 f536fc8 is integrated.' }, null, 2));
