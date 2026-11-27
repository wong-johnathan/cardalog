import assert from 'node:assert/strict';
import { getRuntime,probeObject } from '../../src/server/photos/runtime';
const cfg=getRuntime().s3;
const key=process.argv[2];
if(!key?.includes('/staging/')) throw new Error('STAGING_KEY_REQUIRED');
assert.equal(await probeObject(cfg.endpoint,cfg.bucket,key,cfg),'MISSING','authenticated DELETE did not remove staging object');
console.log('PASS authenticated staging DELETE + HEAD absence (not writer closure)');
