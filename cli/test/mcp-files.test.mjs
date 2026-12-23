import nodeTest from 'node:test';
// This worker runs inside the workspace and pins paths with /proc/self/fd.
// On macOS, desktop-smoke.sh runs this suite in the Linux image.
const test = process.platform === 'linux' ? nodeTest : nodeTest.skip;
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link, rename, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { register } from 'tsx/esm/api';
register();
const {observeFiles}=await import('../src/mcp/file-tools.ts');
const {FileScope}=await import('../src/mcp/file-scope.ts');
const {fileWorkerProgram}=await import('../src/mcp/file-runner.ts');
const exec=promisify(execFile);
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'structure-file-tools-'));const root=join(dir,'project');await mkdir(root);
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const put=async(path,text)=>{await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),text);};
  return {dir,root,put,call:(op,args)=>observeFiles(root,op,args)};
}
async function git(root,...args){return (await exec('git',['-c','user.name=Test Developer','-c','user.email=test@example.com','-C',root,...args],{env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}})).stdout.trim();}
async function pages(call,op,args,key){let result,rows=[],rounds=0;do{result=await call(op,{...args,...(result?.next_cursor?{cursor:result.next_cursor}:{})});rows.push(...result[key]);assert(++rounds<30,'pagination terminates');}while(result.next_cursor);return rows;}

test('trees page compact metadata, respect depth and glob, and batch independent queries',async t=>{
  const {put,call}=await fixture(t);await put('src/a.ts','a\n');await put('src/b.ts','bb\n');await put('src/c.txt','ccc\n');await put('other.md','x');
  const all=await pages(call,'list_tree',{path:'.',depth:3,glob:'**/*.ts',page_size:1},'entries');
  assert.deepEqual(all.map(e=>e.path),['src','src/a.ts','src/b.ts']);
  assert.equal(all[1].size_bytes,2);assert.equal(all[1].type,'file');assert.match(all[1].modified_at,/^\d{4}-/);
  const shallow=await call('list_tree',{depth:1});assert(shallow.truncation_reasons.includes('depth_limit'));
  const batch=await call('list_tree',{requests:[{path:'src',glob:'**/*.ts'},{path:'missing'}]});
  assert.equal(batch.results[0].entries.length,2);assert(batch.results[1].error);
  await assert.rejects(call('list_tree',{path:'.',requests:[{}]}));
});

test('ignore rules include nested negation and tracked files; secrets are unavailable through every file tool',async t=>{
  const {root,put,call}=await fixture(t);
  await put('.gitignore','secret.txt\nblocked/\n*.tmp\n');await put('secret.txt','SENSITIVE');await put('blocked/visible.txt','SENSITIVE');
  await put('src/.gitignore','!keep.tmp\nprivate.txt\n');await put('src/keep.tmp','safe needle');await put('src/hide.tmp','SENSITIVE');await put('src/private.txt','SENSITIVE');await put('.env','SENSITIVE');
  await git(root,'init','-q');await git(root,'add','-f','secret.txt');await git(root,'commit','-qm','Fixture');
  for(const path of ['secret.txt','blocked/visible.txt','src/hide.tmp','src/private.txt','.env','.git/config'])await assert.rejects(call('read_file',{path}),/excluded/);
  assert.match(JSON.stringify(await call('read_file',{path:'src/keep.tmp'})),/safe needle/);
  const tree=await call('list_tree',{depth:4});assert(!JSON.stringify(tree).includes('secret.txt'));assert(!JSON.stringify(tree).includes('private.txt'));
  const result=await call('search_files',{query:'SENSITIVE',context_lines:2});assert.deepEqual(result.matches,[]);
});

test('outside paths, symlink parents, hardlinks, special files and symlinked ignore rules fail closed',async t=>{
  const {dir,root,put,call}=await fixture(t);await writeFile(join(dir,'outside'),'OUTSIDE');await put('safe','safe');
  await symlink('../outside',join(root,'link'));await symlink(dir,join(root,'directory'));await link(join(dir,'outside'),join(root,'hardlink'));
  await exec('mkfifo',[join(root,'pipe')]);
  for(const path of ['../outside','/etc/passwd','a/../../outside','directory/outside','link','hardlink','pipe','a\\..\\outside'])await assert.rejects(call('read_file',{path}));
  const scope=await new FileScope(root).init();
  t.after(()=>scope.close());await mkdir(join(root,'pinned'));await put('pinned/value','INSIDE');const handle=await scope.handle('pinned',true);
  await rename(join(root,'pinned'),join(root,'renamed'));await symlink(dir,join(root,'pinned'));
  assert.equal(await readFile(`/proc/self/fd/${handle.fd}/value`,'utf8'),'INSIDE');await scope.release(handle);
  await symlink('../outside',join(root,'.gitignore'));await assert.rejects(call('read_file',{path:'safe'}),/ignore rules/);
});

test('read_file has numbered inclusive ranges, tails, resumable pages and changed-file protection',async t=>{
  const {put,call}=await fixture(t);await put('log.txt',Array.from({length:9},(_,i)=>`line ${i+1}`).join('\n')+'\n');
  const range=await pages(call,'read_file',{path:'log.txt',start_line:2,end_line:7,page_size:2},'lines');
  assert.deepEqual(range.map(l=>l.line_number),[2,3,4,5,6,7]);
  const tail=await pages(call,'read_file',{path:'log.txt',tail_lines:3,page_size:2},'lines');assert.deepEqual(tail.map(l=>l.line_number),[7,8,9]);
  const first=await call('read_file',{path:'log.txt',page_size:1});await put('log.txt','changed');
  await assert.rejects(call('read_file',{path:'log.txt',page_size:1,cursor:first.next_cursor}),/stale/);
  await assert.rejects(call('read_file',{path:'log.txt',tail_lines:2,start_line:1}));
  await put('empty','');assert.equal((await call('read_file',{path:'empty'})).total_lines,0);
  await put('unterminated','first\nsecond');assert.equal((await call('read_file',{path:'unterminated'})).total_lines,2);
});

test('binary, invalid UTF-8 and long lines have explicit safe outcomes',async t=>{
  const {put,call}=await fixture(t);await put('binary',Buffer.from([65,0,66]));await put('invalid',Buffer.from([0xff,0xfe]));
  for(const path of ['binary','invalid'])await assert.rejects(call('read_file',{path}),/Binary/);
  await put('late-binary',Buffer.concat([Buffer.alloc(100000,65),Buffer.from([0])]));await assert.rejects(call('read_file',{path:'late-binary',end_line:1}),/Binary/);
  await put('long','x'.repeat(10000)+'\n');const out=await call('read_file',{path:'long'});assert.equal(out.lines[0].text.length,4000);assert(out.truncated);assert(out.lines[0].text_truncated);
});

test('search supports literal/regex queries, context, globs and nonduplicating pages across nested repos',async t=>{
  const {root,put,call}=await fixture(t);await put('one.txt','before\nneedle 1\nafter\nneedle 2\n');await put('nested/two.txt','needle 3\n');await git(join(root,'nested'),'init','-q');await put('binary.txt',Buffer.from([0,1]));
  const rows=await pages(call,'search_files',{query:'needle [1-3]',regex:true,glob:'**/*.txt',context_lines:1,page_size:1},'matches');
  assert.deepEqual(rows.map(m=>[m.path,m.line_number]),[['nested/two.txt',1],['one.txt',2],['one.txt',4]]);
  assert.equal(rows[1].context[0].text,'before');
  assert.deepEqual((await call('search_files',{query:'needle [1-3]'})).matches,[]);
  await assert.rejects(call('search_files',{query:'(',regex:true}),/regular expression/);
});

test('Git log and diff review nested repositories without exposing current or historically ignored contents',async t=>{
  const {root,put,call}=await fixture(t);await put('nested/.gitignore','hidden.txt\n');await put('nested/code.txt','before\n');await put('nested/hidden.txt','NEVER_RETURN');
  const repo=join(root,'nested');await git(repo,'init','-q');await git(repo,'add','.');await git(repo,'add','-f','hidden.txt');await git(repo,'commit','-qm','First');const first=await git(repo,'rev-parse','HEAD');
  await put('nested/code.txt','committed\n');await git(repo,'add','code.txt');await git(repo,'commit','-qm','Second');const second=await git(repo,'rev-parse','HEAD');
  await put('nested/code.txt','working\n');await put('nested/new.txt','new\n');await put('nested/hidden.txt','ALSO_NEVER_RETURN');
  const commits=await pages(call,'git_log',{repo_path:'nested',page_size:1},'commits');assert.deepEqual(commits.map(c=>c.hash),[second,first]);
  const since=await call('git_log',{repo_path:'nested',since:first});assert.equal(since.commits.length,1);assert.equal(since.since_reached,true);
  const diff=await pages(call,'git_diff',{repo_path:'nested',base:first,page_size:1},'changes');assert.deepEqual(diff.map(d=>d.path),['nested/code.txt','nested/new.txt']);assert.match(diff[0].patch,/-before/);assert.match(diff[0].patch,/\+working/);
  assert(!JSON.stringify(diff).includes('NEVER_RETURN'));
  const committed=await call('git_diff',{repo_path:'nested',base:first,target:second});assert.match(committed.changes[0].patch,/\+committed/);
  // Removing today's ignore rule must not expose a file ignored by the base commit.
  await put('nested/.gitignore','');const removedRule=await call('git_diff',{repo_path:'nested',base:first});assert(!JSON.stringify(removedRule).includes('NEVER_RETURN'));
});

test('Git inspection never invokes repository-controlled commands or follows metadata outside the project',async t=>{
  const {dir,root,put,call}=await fixture(t);await put('code.txt','a');await git(root,'init','-q');await git(root,'add','.');await git(root,'commit','-qm','First');
  const marker=join(dir,'executed');await git(root,'config','diff.external',`touch ${marker}`);await git(root,'config','core.fsmonitor',`touch ${marker}`);
  await git(root,'config','filter.evil.clean',`touch ${marker}`);await put('.gitattributes','*.txt filter=evil diff=evil\n');await git(root,'config','diff.evil.textconv',`touch ${marker}`);await put('code.txt','b');
  await call('git_diff',{});await call('git_log',{});await assert.rejects(readFile(marker));
  await rename(join(root,'.git'),join(dir,'outside-git'));await symlink('../outside-git',join(root,'.git'));await assert.rejects(call('git_log',{}),/symlink/);
});

test('the bundled worker terminates pathological regular expressions within its deadline', {timeout:20000},async t=>{
  const {root,put}=await fixture(t);await put('input.txt','a'.repeat(30000)+'!');
  const program=await fileWorkerProgram();
  const response=await new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,['-',JSON.stringify({root,op:'search_files',args:{query:'^(a+)+$',regex:true}})],{timeout:17000,maxBuffer:600000},(error,stdout)=>error?reject(error):resolve(JSON.parse(stdout)));
    child.stdin.end(program);
  });
  assert.equal(response.ok,false);assert.match(response.error,/time limit/);
});

test('Git diff paginates long patches and reports empty files, deletions and mode changes',async t=>{
  const {root,put,call}=await fixture(t);await put('long.txt',Array.from({length:500},(_,i)=>'before '+i+' '+ 'a'.repeat(100)).join('\n'));await put('deleted.txt','gone');await put('mode.txt','same');
  await git(root,'init','-q');await git(root,'add','.');await git(root,'commit','-qm','Before');
  await put('long.txt',Array.from({length:500},(_,i)=>'after '+i+' '+ 'b'.repeat(100)).join('\n'));await put('empty.txt','');await rm(join(root,'deleted.txt'));
  const {chmod}=await import('node:fs/promises');await chmod(join(root,'mode.txt'),0o755);
  const rows=await pages(call,'git_diff',{page_size:2},'changes');
  assert(rows.some(r=>r.path==='deleted.txt'&&r.status==='deleted'));
  assert(rows.some(r=>r.path==='empty.txt'&&r.status==='added'));
  assert(rows.some(r=>r.path==='mode.txt'&&r.old_mode==='100644'&&r.new_mode==='100755'));
  const patches=rows.filter(r=>r.path==='long.txt');assert(patches.length>1);assert.equal(patches[0].patch_start_line,1);
  assert(patches[1].patch_start_line>patches[0].patch_start_line);assert(patches[0].patch_truncated);assert.equal(patches.at(-1).patch_truncated,false);
  const combined=patches.map(r=>r.patch).join('');assert.equal(combined.match(/\+after 499 /g).length,1);assert.equal(combined.match(/-before 0 /g).length,1);
});


test('Git inspection reads large packs without increasing exposed file limits', {timeout:30000}, async t=>{
  const {root,put,call}=await fixture(t);const repo=join(root,'nested');
  await put('nested/.gitignore','large.dat\n');await put('nested/code.txt','before\n');
  await put('nested/large.dat','');await truncate(join(repo,'large.dat'),65*1024*1024);
  await git(repo,'init','-q');await git(repo,'add','.');await git(repo,'add','-f','large.dat');await git(repo,'commit','-qm','Packed fixture');
  await git(repo,'-c','pack.compression=0','repack','-ad','--window=0','--depth=0');
  await put('nested/code.txt','after\n');
  assert.equal((await call('git_log',{repo_path:'nested'})).commits.length,1);
  const result=await call('git_diff',{repo_path:'nested'});
  assert.deepEqual(result.changes.map(c=>c.path),['nested/code.txt']);assert.match(result.changes[0].patch,/\+after/);
  await assert.rejects(call('read_file',{path:'nested/large.dat'}),/excluded/);
  const {readdir,stat,chmod}=await import('node:fs/promises');
  const pack=join(repo,'.git/objects/pack',(await readdir(join(repo,'.git/objects/pack'))).find(p=>p.endsWith('.pack')));
  assert((await stat(pack)).size>64*1024*1024);
  await chmod(pack,0o600);await truncate(pack,513*1024*1024);
  await assert.rejects(call('git_diff',{repo_path:'nested'}),/512 MiB inspection budget/);
});
