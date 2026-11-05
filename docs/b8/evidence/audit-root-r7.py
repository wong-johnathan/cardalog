"""Read-only reconciliation of the exact independently verified software input."""
import hashlib
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CANDIDATE = '5d4bc2b5e9c32662cf73e5ee17041ecaa7b56c0a'

def git(*args):
    return subprocess.check_output(['git', *args], cwd=ROOT, text=True).strip()

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

prerequisites = json.loads((ROOT / 'docs/b8/PREREQUISITES.json').read_text())
historical = prerequisites['migrations']
assert len(historical) == 24
for migration in historical:
    assert digest(ROOT / migration['path']) == migration['sha256'], migration['path']
files = sorted((ROOT / 'prisma/migrations').glob('*/migration.sql'))
assert len(files) == 25
numbers = [int(p.parent.name[8:12]) for p in files]
assert numbers == list(range(1, 26)), numbers
expected = {
    'prisma/migrations/202610290025_deletion_compaction/migration.sql': '710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0',
    'prisma/function-body-contract-025.json': '83d6a49ee7623f5e37a9d711d21514be5a1d1addf54a5d504b7500510e43de44',
    'prisma/protected-objects-025.json': 'd9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1',
    'tests/lifecycle/key-deadline-checkpoint.mjs': 'f14c1662f02c714dcd4873e1de086d325e994abb9a63b6bc9912a3e59d2f4c12',
}
for path, value in expected.items():
    assert digest(ROOT / path) == value, path
ancestors = [CANDIDATE, 'b39c6483b9700faa7f28ae92fcd52d06e8f3f792',
             '1eacf06d6c14fd541f66a334f4654e91b6039657',
             '1edd058a2181e0e659cd5b485dfc7c3fa8deaebf',
             '8aae5dbc5709bdbfcc4847853ffdc9ef562336e3',
             '9fa90553cd760fc087fff821569b21e996048eee',
             '3d25769bfc1d65d0c28d17aa7faf1cf18e5151dc',
             '69ad6f76ba842e984d926a3b92439656745531cc']
for ancestor in ancestors:
    subprocess.run(['git', 'merge-base', '--is-ancestor', ancestor, 'HEAD'], cwd=ROOT, check=True)
# The only permitted new tree content in this root phase is reconciliation evidence.
changes = git('diff', '--name-only', CANDIDATE, '--')
assert all(p.startswith('docs/b8/evidence/root-r7') or p == 'docs/b8/evidence/audit-root-r7.py'
           for p in changes.splitlines()), changes
report = Path('/opt/data/cardalog-team/workspace/qa-r4/B8/r7/TEST_REPORT.md')
assert CANDIDATE in report.read_text()
print(json.dumps({
    'root_head': git('rev-parse', 'HEAD'), 'reviewed_candidate': CANDIDATE,
    'historical_migrations_byte_identical': len(historical), 'migration_numbers': numbers,
    'sha256': expected, 'verified_ancestors': ancestors,
    'qa_report': str(report), 'qa_report_sha256': digest(report),
    'tracked_changes_from_candidate': changes.splitlines(),
    'disposition': 'Implemented backend software independently verified; B8/release BLOCKED. No external capability proven.'
}, indent=2))
