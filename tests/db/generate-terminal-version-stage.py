from pathlib import Path
root=Path('prisma/migrations')
s=(root/'202610260007_complete_admission/migration.sql').read_text()
s=s[s.index('CREATE OR REPLACE FUNCTION @g@.admit_v1()'):s.index('CREATE OR REPLACE FUNCTION @a@.seal_write_v1(')]
old="AND ((OLD.status='PENDING' AND NEW.status='PROCESSING') OR (OLD.status='PROCESSING' AND NEW.status='COMPLETED'))"
new="""AND OLD.version=(SELECT initial_version FROM @g@.member_row WHERE xid=c.xid AND relation_name='Reservation' AND id=OLD.id)
    AND ((OLD.status='PENDING' AND NEW.status='PROCESSING' AND NEW.version=OLD.version) OR (OLD.status='PROCESSING' AND NEW.status='COMPLETED'))"""
assert s.count(old)==1
s=s.replace(old,new)
out="""-- Preserve the locked initial version through PROCESSING. A callback cannot
-- compensate an earlier version jump at the terminal write and satisfy the seal.
BEGIN;
DO $install$
DECLARE a text:=pg_catalog.quote_ident(current_schema()); g text:=pg_catalog.quote_ident(current_schema()||'_guard');
BEGIN
EXECUTE pg_catalog.replace(pg_catalog.replace($ddl$
"""+s+"$ddl$,'@a@',a),'@g@',g);\nEND $install$;\nCOMMIT;\n"
(root/'202610260012_terminal_version_stages').mkdir(exist_ok=True)
(root/'202610260012_terminal_version_stages/migration.sql').write_text(out)
