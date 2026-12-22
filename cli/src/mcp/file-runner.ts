import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
let bundled:Promise<string>|undefined;
export function fileWorkerProgram():Promise<string> {
  bundled??=(async()=>{
    const result=await build({entryPoints:[fileURLToPath(new URL('./file-worker.ts',import.meta.url))],bundle:true,platform:'node',target:'node22',format:'cjs',write:false,minify:true,legalComments:'none'});
    // A worker-thread deadline can stop pathological regex/diff work even when its
    // event loop is blocked. Terminating docker exec alone would leave it running.
    return `const {Worker}=require('node:worker_threads');
const input=JSON.parse(process.argv[2]);
const worker=new Worker(${JSON.stringify(result.outputFiles[0].text)},{eval:true,workerData:input,resourceLimits:{maxOldGenerationSizeMb:192}});
let done=false;
const finish=result=>{if(done)return;done=true;clearTimeout(timer);process.stdout.write(JSON.stringify(result));void worker.terminate();};
const timer=setTimeout(()=>finish({ok:false,error:'File operation exceeded its time limit; narrow the query'}),12000);
worker.once('message',finish);
worker.once('error',()=>finish({ok:false,error:'File operation exceeded its resource limit or is unavailable'}));
worker.once('exit',()=>{if(!done)finish({ok:false,error:'File worker stopped before completing the read'});});`;
  })();
  return bundled;
}
