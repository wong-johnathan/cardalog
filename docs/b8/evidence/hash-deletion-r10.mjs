import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const sql=readFileSync('prisma/migrations/202610290025_deletion_compaction/migration.sql','utf8');
const body=sql.split('CREATE FUNCTION @a@.retention_cutoff_v1(')[1].split('AS $fn$')[1].split('$fn$;')[0];
console.log('retention_cutoff_v1 body_sha256='+createHash('sha256').update(body).digest('hex'));
