from pathlib import Path
source=Path('/opt/data/cardalog-team/workspace/handoffs/B1-CORE-REVIEW-062d9e8/coordinator-reproduction/adversarial.test.ts')
s=source.read_text()
s=s.replace("'/opt/data/cardalog-team/implementation/worktrees/b1-schema/tests/db/transactions/runtime-fixture'", "'./runtime-fixture'")
s=s.replace("'/opt/data/cardalog-team/implementation/worktrees/b1-schema/tests/db/transactions/completion-definition'", "'./completion-definition'")
s=s.replace("'/opt/data/cardalog-team/implementation/worktrees/b1-schema/tests/db/schema/completion-fixture'", "'../schema/completion-fixture'")
s=s.replace("'/opt/data/cardalog-team/implementation/worktrees/b1-schema/src/server/transactions/kernel'", "'../../../src/server/transactions/kernel'")
s=s.replace("'/opt/data/cardalog-team/implementation/worktrees/b1-schema/prisma/provision-job-owner'", "'../../../prisma/provision-job-owner'")
s=s.replace("const R='/opt/data/cardalog-team/workspace/handoffs/B1-CORE-REVIEW-062d9e8/coordinator-reproduction';", "const R='.verification';")
s='\n'.join(line for line in s.split('\n') if not line.startswith('async function entry('))
header='// Promoted verbatim core assertions from coordinator current 062d9e8 probe.\n// Imports/evidence destinations relocated; unused entry helper removed. Original immutable.\n/* eslint-disable @typescript-eslint/no-explicit-any */\n'
Path('tests/db/transactions/coordinator-core.test.ts').write_text(header+s)
