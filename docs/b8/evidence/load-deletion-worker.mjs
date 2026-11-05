// Compile/real NodeNext module-load smoke only, not a database worker run.
const worker=await import('../../../dist/worker/deletion/projection.js');
if(typeof worker.runDeletionProjectionStep!=='function') throw new Error('MISSING_DELETION_WORKER');
console.log('PASS compiled bounded deletion worker loads under Node server condition; scheduler/external authority NOT TESTED');
