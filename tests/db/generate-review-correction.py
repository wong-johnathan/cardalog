from pathlib import Path
root = Path('prisma/migrations')
s = (root/'202610260007_complete_admission/migration.sql').read_text()
def function(name, next_name):
    start=s.index('CREATE OR REPLACE FUNCTION @a@.'+name)
    end=s.index(next_name,start)
    return s[start:end]
prepare=function('prepare_write_v1()', 'CREATE OR REPLACE FUNCTION @g@.admit_v1()')
prepare=prepare.replace("LOOP INSERT INTO @g@.member_row(xid,relation_name,id) VALUES(c.xid,'Reservation',row_id); END LOOP;", "LOOP\n  INSERT INTO @g@.member_row(xid,relation_name,id,initial_version) SELECT c.xid,'Reservation',id,version FROM @a@.\"Reservation\" WHERE id=row_id;\n END LOOP;")
assert 'initial_version) SELECT' in prepare
seal=function('seal_write_v1(receipt_id uuid)', 'REVOKE EXECUTE ON FUNCTION')
seal=seal.replace('seal_write_v1(receipt_id uuid)','seal_domain_v1(receipt_id uuid)')
seal=seal.replace("OR NOT EXISTS(SELECT 1 FROM @a@.\"Reservation\" WHERE id=c.target AND status='COMPLETED' AND version=r.result_version)", "OR NOT EXISTS(SELECT 1 FROM @a@.\"Reservation\" res JOIN @g@.member_row m ON m.xid=c.xid AND m.relation_name='Reservation' AND m.id=res.id WHERE res.id=c.target AND res.status='COMPLETED' AND res.version=r.result_version AND res.version::bigint=m.initial_version::bigint+1)")
assert 'res.version::bigint=m.initial_version::bigint+1' in seal
w=(root/'202610260008_worker_fences/migration.sql').read_text()
lease=w[w.index('CREATE FUNCTION @j@.lease_v1('):w.index('CREATE FUNCTION @a@.claim_job_v1(')].replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION',1)
lease=lease.replace("OR action NOT IN", "OR action IS NULL OR action NOT IN")
out="""-- COORD-CR-01/02: bind locked Reservation version and close NULL dispatch.
-- Replacements retain existing function identity, ownership and exact ACLs.
-- No role, capability or product command is registered.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard'); j text:=pg_catalog.quote_ident(current_schema()||'_jobs');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace(pg_catalog.replace($ddl$
"""+prepare+seal+lease+"$ddl$,'@a@',a),'@g@',g),'@j@',j);\nEND $install$;\nCOMMIT;\n"
(root/'202610260009_review_corrections').mkdir(exist_ok=True)
(root/'202610260009_review_corrections/migration.sql').write_text(out)
