import test from 'node:test';
import assert from 'node:assert/strict';
import {tsImport} from 'tsx/esm/api';
const {workspaceAttachUser}=await tsImport('../src/commands/workspace.ts',import.meta.url);
test('attachment uses the final container identity before Linux startup remaps dev',()=>{
  assert.equal(workspaceAttachUser(['HOST_UID=1000','HOST_GID=1001']),'1000:1001');
  assert.equal(workspaceAttachUser(['HOST_UID=2042','HOST_GID=2043']),'2042:2043');
  assert.equal(workspaceAttachUser([]),'dev');
  for(const env of [['HOST_UID=1000'],['HOST_GID=1000'],['HOST_UID=bad','HOST_GID=1000']])assert.throws(()=>workspaceAttachUser(env));
});
