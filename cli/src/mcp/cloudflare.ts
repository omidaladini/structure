import { CloudflareAPI, type Inventory, type TunnelState } from '../tunnel/cloudflare.js';
import { type TunnelConfig } from '../tunnel/config.js';
import { validateTunnel, mcpHostname, type McpConfig, type ProjectAccess } from './config.js';

export const oauthConfiguration = {
  enabled:true,
  dynamic_client_registration:{enabled:true,allow_any_on_localhost:false,allow_any_on_loopback:false,
    allowed_uris:['https://chatgpt.com/connector_platform_oauth_redirect','https://chatgpt.com/connector/oauth/*']},
  grant:{access_token_lifetime:'15m',session_duration:'336h'},
};
const canonical=(value:unknown)=>JSON.stringify(value);
const sorted=(values:unknown[]|undefined)=>(values??[]).map(v=>JSON.stringify(v)).sort().join('\n');
export function knownMcpApp(app:{id:string;domain?:string;destinations?:{uri?:string}[]}, config:McpConfig|null) {
  return Object.values(config?.projects??{}).some(p=>p.accessId===app.id&&p.hostname===app.domain&&(app.destinations??[]).every(d=>d.uri===p.hostname));
}
export async function verifyMcpProject(api:CloudflareAPI, name:string, project:ProjectAccess, config:McpConfig, providerId:string) {
  const path=`/accounts/${config.accountId}/access/apps/${project.accessId}`;
  const [app, policies]=await Promise.all([api.call<any>(path),api.list<any>(path+'/policies')]);
  const oauth=app.oauth_configuration;
  if(app.type!=='self_hosted'|| app.domain!==mcpHostname(name,config.domain) || app.aud!==project.audience ||
      (app.destinations??[]).some((d:any)=>d.uri!==project.hostname) || canonical(app.allowed_idps)!==canonical([providerId]) ||
      oauth?.enabled!==true || oauth.dynamic_client_registration?.enabled!==true ||
      oauth.dynamic_client_registration?.allow_any_on_localhost===true || oauth.dynamic_client_registration?.allow_any_on_loopback===true ||
      sorted(oauth.dynamic_client_registration?.allowed_uris)!==sorted(oauthConfiguration.dynamic_client_registration.allowed_uris) ||
      policies.length!==1 || policies[0].decision!=='allow' || policies[0].exclude?.length ||
      sorted(policies[0].include)!==sorted(project.emails.map(email=>({email:{email}}))) ||
      sorted(policies[0].require)!==sorted([{login_method:{id:providerId}}])) {
    throw new Error(`MCP access protection for ${name} differs from its configuration; access stays disabled until repaired`);
  }
}
export async function verifyMcpConfig(api:CloudflareAPI, config:McpConfig|null, settings:TunnelConfig, state:TunnelState, inventory:Inventory) {
  if(!config)return;
  validateTunnel(config,state);
  if(config.domain!==settings.domain||config.accountId!==state.accountId||config.teamName!==state.teamName) throw new Error('MCP configuration belongs to another tunnel');
  for(const [name,p] of Object.entries(config.projects)) {
    if(p.emails.some(email=>!settings.emails.includes(email))) throw new Error(`MCP allowlist for ${name} no longer matches the tunnel allowlist; reconcile its managed Access policy and private MCP registry`);
    if(p.enabled)await verifyMcpProject(api,name,p,config,inventory.providerId);
  }
}
export async function enableMcpProject(api:CloudflareAPI, name:string, config:McpConfig, settings:TunnelConfig, inventory:Inventory, save:(c:McpConfig)=>Promise<void>) {
  const host=mcpHostname(name,settings.domain);
  const previous=Object.hasOwn(config.projects,name)?config.projects[name]:undefined;
  const conflicts=inventory.apps.filter(app=>app.domain===host&&app.id!==previous?.accessId);
  if(conflicts.length)throw new Error('An existing Access application owns this MCP hostname; it will not be overwritten');
  if(previous) {
    await verifyMcpProject(api,name,previous,config,inventory.providerId);
    previous.enabled=true; await save(config);return previous;
  }
  const app=await api.call<any>(`/accounts/${config.accountId}/access/apps`,'POST',{
    name:`Structure MCP ${name}`,type:'self_hosted',domain:host,session_duration:'24h',
    app_launcher_visible:false,allowed_idps:[inventory.providerId],auto_redirect_to_identity:true,
    oauth_configuration:oauthConfiguration,
    policies:[{name:'Structure MCP project access',decision:'allow',precedence:1,
      include:settings.emails.map(email=>({email:{email}})),require:[{login_method:{id:inventory.providerId}}],exclude:[]}],
  });
  if(!app.id||!app.aud)throw new Error('Cloudflare did not return the MCP application identity');
  const project={hostname:host,accessId:app.id,audience:app.aud,emails:[...settings.emails],enabled:false};
  config.projects[name]=project;
  await save(config); // Retain ownership if verification fails; never expose it yet.
  await verifyMcpProject(api,name,project,config,inventory.providerId);
  project.enabled=true;await save(config);return project;
}
