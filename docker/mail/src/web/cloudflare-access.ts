import { readFile } from 'node:fs/promises';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
export interface AccessConfig { hostname:string; issuer:string; audience:string; emails:string[] }
export function parseAccessConfig(value: any): AccessConfig | null {
  if (value === null) return null;
  if (!value || typeof value.hostname !== 'string' || !/^[a-z0-9.-]+$/.test(value.hostname) ||
      typeof value.issuer !== 'string' || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(value.issuer) ||
      typeof value.audience !== 'string' || !value.audience || !Array.isArray(value.emails) || !value.emails.length ||
      value.emails.some((email:any)=>typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email))) throw new Error('Invalid Cloudflare Access verification settings');
  return value;
}
export function publicHost(config:AccessConfig|null, host:string|undefined) {
  return !!config && host?.toLowerCase().replace(/:443$/,'') === config.hostname;
}
export async function verifyAccessToken(token:string, config:AccessConfig, keys:JWTVerifyGetKey) {
  if (!token || token.length>16384) return false;
  try {
    const {payload} = await jwtVerify(token,keys,{issuer:config.issuer,audience:config.audience,algorithms:['RS256'],requiredClaims:['exp','iat','sub','email']});
    return payload.type === 'app' && typeof payload.email === 'string' && config.emails.includes(payload.email.toLowerCase());
  } catch { return false; }
}
export class CloudflareAccess {
  private issuer = '';
  private keys?: JWTVerifyGetKey;
  constructor(private file:string) {}
  async config() {
    try { return parseAccessConfig(JSON.parse(await readFile(this.file,'utf8'))); }
    catch(e:any) { if(e.code==='ENOENT')return null; throw e; }
  }
  async verify(token:string,config:AccessConfig) {
    if (!this.keys || this.issuer !== config.issuer) {
      this.issuer=config.issuer;
      this.keys=createRemoteJWKSet(new URL(config.issuer+'/cdn-cgi/access/certs'),{timeoutDuration:5000,cooldownDuration:30000,cacheMaxAge:3600000});
    }
    return verifyAccessToken(token,config,this.keys);
  }
}
