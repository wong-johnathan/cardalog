// Negative feasibility evidence only. NOT an expiry implementation or attestation.
// Synthetic keys/data only; no project secrets, services or external destinations.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

const evidenceRoot = new URL('./checkpoint-storage/', import.meta.url);
await mkdir(evidenceRoot, { recursive: true });

test('NEGATIVE EVIDENCE: unlink of active key does not destroy a backup copy', async () => {
  const dir = await mkdtemp(join(evidenceRoot.pathname, 'synthetic-'));
  try {
    const active = join(dir, 'active.key');
    const backup = join(dir, 'backup.key');
    const key = randomBytes(32);
    const nonce = randomBytes(12);
    const plaintext = Buffer.from('synthetic retention evidence, no personal data');
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    await writeFile(active, key, { mode: 0o600 });
    await copyFile(active, backup);
    // Stronger than worker-down: even after the worker unlinks the active key,
    // the copied key remains sufficient. No simulated clock proves a deadline.
    await unlink(active);
    await assert.rejects(readFile(active), { code: 'ENOENT' });
    key.fill(0);
    const recoveredKey = await readFile(backup);
    const decipher = createDecipheriv('aes-256-gcm', recoveredKey, nonce);
    decipher.setAuthTag(tag);
    const recovered = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    assert.deepEqual(recovered, plaintext);
    recoveredKey.fill(0);
    console.log('UNSAFE CANDIDATE CONFIRMED: backup key decrypted ciphertext after active key unlink. Irreversible expiry NOT PROVEN.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
