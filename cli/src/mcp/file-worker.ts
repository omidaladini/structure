import { parentPort, workerData } from 'node:worker_threads';
import { observeFiles } from './file-tools.js';
import { ReadError } from './file-scope.js';
observeFiles(workerData.root,workerData.op,workerData.args)
  .then(data=>parentPort!.postMessage({ok:true,data}))
  .catch(error=>parentPort!.postMessage({ok:false,error:error instanceof ReadError?error.message:'Project file or Git data is unavailable'}));
