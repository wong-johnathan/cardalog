import json
from pathlib import Path
source=Path('.verification/guard-runtime-inventory.json')
data=json.loads(source.read_text())
objects={}
for col in data['columns']:
    objects.setdefault(col['relation'],{'kind':'v' if col['relation']=='ReadableRetainedEvidence' else 'r','columns':[]})['columns'].append(col['column'])
Path('prisma/protected-objects.json').write_text(json.dumps(objects,indent=2)+'\n')
print('Frozen observed objects:',len(objects),'columns:',sum(len(v['columns']) for v in objects.values()))
