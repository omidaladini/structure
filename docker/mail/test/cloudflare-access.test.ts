import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { parseAccessConfig, publicHost, verifyAccessToken } from '../src/web/cloudflare-access.js';
const config={hostname:'sample.app.example.com',issuer:'https://test-team.cloudflareaccess.com',audience:'codex-app-audience',emails:['person@example.com']};

test('Cloudflare authentication verifies signatures, issuer, audience, expiry and allowed human identity',async()=>{
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const keys=createLocalJWKSet({keys:[{...await exportJWK(publicKey),kid:'test-key',alg:'RS256'}]});
 const claims={iss:config.issuer,aud:[config.audience],sub:'user',email:'person@example.com',type:'app',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+300};
 const token=(change:object={},key=privateKey)=>new SignJWT({...claims,...change}).setProtectedHeader({alg:'RS256',kid:'test-key'}).sign(key);
 assert.equal(await verifyAccessToken(await token(),config,keys),true);
 for(const change of [{iss:'https://attacker.cloudflareaccess.com'},{aud:['other-app']},{exp:1},{nbf:claims.exp+100},{email:'other@example.com'},{type:'service'},{email:undefined},{sub:undefined},{exp:undefined}])
  assert.equal(await verifyAccessToken(await token(change),config,keys),false,JSON.stringify(change));
 const forged=await generateKeyPair('RS256');
 assert.equal(await verifyAccessToken(await token({},forged.privateKey),config,keys),false);
 for(const value of ['', 'not-a-token', 'a'.repeat(17000)])assert.equal(await verifyAccessToken(value,config,keys),false);
 const unsigned=Buffer.from(JSON.stringify({alg:'none'})).toString('base64url')+'.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.';
 assert.equal(await verifyAccessToken(unsigned,config,keys),false);
});
test('Access metadata restricts key lookup to the configured Cloudflare team and exact public host',()=>{
 assert.deepEqual(parseAccessConfig(config),config);
 assert.equal(parseAccessConfig(null),null);
 for(const issuer of ['http://test-team.cloudflareaccess.com','https://attacker.example','https://test-team.cloudflareaccess.com/other','https://test-team.cloudflareaccess.com@attacker.example'])assert.throws(()=>parseAccessConfig({...config,issuer}));
 assert.throws(()=>parseAccessConfig({...config,emails:[]}));
 assert(publicHost(config,'SAMPLE.APP.EXAMPLE.COM:443'));
 assert(!publicHost(config,'sample.app.example.com.attacker.example'));
 assert(!publicHost(config,'localhost:4546'));
});
