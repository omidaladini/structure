import test from 'node:test';
import assert from 'node:assert/strict';
import {tsImport} from 'tsx/esm/api';
const {workspaceAccess}=await tsImport('../src/workspace-access.ts',import.meta.url);
const config={cloudflare:{zone:'example.com',domain:'app.example.com',allowed_emails:'person@example.com'}};
const state={ready:true,zone:'example.com',domain:'app.example.com',teamName:'test-team',audience:'app-aud',tunnelSecret:'MUST-NOT-EXPORT',api_token:'MUST-NOT-EXPORT'};
test('workspace publishes only trusted public Access verification metadata',()=>{
 assert.deepEqual(workspaceAccess('sample',config,state),{hostname:'sample.app.example.com',issuer:'https://test-team.cloudflareaccess.com',audience:'app-aud',emails:['person@example.com']});
 assert.equal(workspaceAccess('sample',{},state),null);
 for(const invalid of [undefined,{...state,ready:false},{...state,domain:'other.example.com'},{...state,teamName:'team@evil.example'},{...state,audience:''}])assert.equal(workspaceAccess('sample',config,invalid),null);
 assert.throws(()=>workspaceAccess('../host',config,state));
});
