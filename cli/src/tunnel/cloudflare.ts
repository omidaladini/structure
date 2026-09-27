import { randomBytes } from 'node:crypto';
import { DNS_LABEL, type TunnelConfig } from './config.js';

export class CloudflareAPI {
  constructor(private token: string, private fetcher: typeof fetch = fetch, private signal?:AbortSignal) {}

  async call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await this.fetcher(`https://api.cloudflare.com/client/v4${path}`, {
      method, headers: {authorization:`Bearer ${this.token}`, 'content-type':'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
      signal:this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      redirect:'error',
    });
    const data = await response.json() as {success?: boolean; result:T; errors?: {code:number}[]};
    if (!response.ok || data.success !== true) {
      // Error payloads can echo request fields. Report status/codes, never tokens
      // or the request/response body.
      throw new Error(`Cloudflare ${method} ${path.split('?')[0]} failed (HTTP ${response.status}; codes ${(data.errors ?? []).map(e => e.code).join(',') || 'unknown'}). Check API token permissions and account settings.`);
    }
    return data.result;
  }

  async list<T>(path: string): Promise<T[]> {
    const all:T[] = [];
    for (let page = 1; page <= 100; page++) {
      const values = await this.call<T[]>(`${path}${path.includes('?') ? '&' : '?'}page=${page}&per_page=50`);
      if (!Array.isArray(values)) throw new Error(`Unexpected Cloudflare list response for ${path.split('?')[0]}.`);
      all.push(...values);
      if (values.length < 50) return all;
    }
    throw new Error('Cloudflare pagination exceeded its limit; no partial inventory will be used.');
  }
}

interface Zone {id:string; name:string; account:{id:string}}
interface Provider {id:string; type:string}
interface Certificate {status:string; hosts?:string[]; expires_on?:string}
export interface DNSRecord {id:string; name:string; type:string; content:string; proxied?:boolean}
interface AccessApp {id:string; domain?:string; name:string; aud:string; type:string; allowed_idps?:string[]; destinations?:{uri?:string}[]}
interface Policy {id:string; name:string; decision:string; include:unknown[]; require?:unknown[]; exclude?:unknown[]; reusable?:boolean}

export interface TunnelState {
  version:1;
  domain:string;
  zone:string;
  accountId:string;
  zoneId:string;
  teamName:string;
  name:string;
  tunnelSecret:string;
  tunnelId?:string;
  accessId?:string;
  audience?:string;
  ready:boolean;
}

export interface Inventory {
  zone:Zone;
  teamName:string;
  providerId:string;
  apps:AccessApp[];
  records:DNSRecord[];
}

const wildcard = (config:TunnelConfig) => `*.${config.domain}`;
const accessName = (config:TunnelConfig) => `Structure ${config.domain}`;
const policyBody = (config:TunnelConfig, providerId:string) => ({
  name:'Structure Google allowlist', decision:'allow', precedence:1,
  include:config.emails.map(email => ({email:{email}})),
  require:[{login_method:{id:providerId}}], exclude:[],
});

export async function inspectCloudflare(api:CloudflareAPI, config:TunnelConfig): Promise<Inventory> {
  const zones = await api.list<Zone>(`/zones?name=${encodeURIComponent(config.zone)}`);
  const zone = zones.find(z => z.name === config.zone);
  if (!zone) throw new Error(`Cloudflare zone ${config.zone} is not accessible with this token.`);
  const [org, providers, certificates, apps, records] = await Promise.all([
    api.call<{auth_domain:string}>(`/accounts/${zone.account.id}/access/organizations`),
    api.list<Provider>(`/accounts/${zone.account.id}/access/identity_providers`),
    api.list<Certificate>(`/zones/${zone.id}/ssl/certificate_packs?status=all`),
    api.list<AccessApp>(`/accounts/${zone.account.id}/access/apps`),
    api.list<DNSRecord>(`/zones/${zone.id}/dns_records`),
  ]);
  const teamName = /^([a-z0-9-]+)\.cloudflareaccess\.com$/.exec(org.auth_domain)?.[1];
  if (!teamName) throw new Error('Create your Cloudflare Zero Trust team before running tunnel setup.');
  const google = providers.filter(p => ['google', 'google-apps'].includes(p.type) && (!config.providerId || p.id === config.providerId));
  if (google.length !== 1) throw new Error(google.length ?
    'Multiple Google providers found. Set cloudflare.identity_provider_id in config.yaml.' :
    'Configure Google under Cloudflare Zero Trust > Integrations > Identity providers, then retry. See README for OAuth setup.');
  const covers = (c:Certificate) => c.status === 'active' && c.hosts?.includes(wildcard(config)) &&
    (!c.expires_on || Date.parse(c.expires_on) > Date.now());
  const custom = certificates.some(covers) ? [] : await api.list<Certificate>(`/zones/${zone.id}/custom_certificates`);
  if (![...certificates, ...custom].some(covers)) {
    throw new Error(`An active Cloudflare edge certificate covering ${wildcard(config)} is required. Add that wildcard to an Advanced or Custom certificate, wait for activation, then retry. Setup does not purchase certificates.`);
  }
  return {zone, teamName, providerId:google[0].id, apps, records};
}

export function namespaceApps(config:TunnelConfig, apps:AccessApp[]): AccessApp[] {
  return apps.filter(app => [app.domain, ...(app.destinations ?? []).map(d => d.uri)].some(value => {
    const host = value?.split('/')[0].toLowerCase();
    return host?.endsWith(`.${config.domain}`);
  }));
}

export function dnsChanges(config:TunnelConfig, records:DNSRecord[], tunnelId:string | undefined, migrateNgrok:boolean): DNSRecord[] {
  const changes:DNSRecord[] = [];
  const target = tunnelId ? `${tunnelId}.cfargotunnel.com` : undefined;
  for (const record of records) {
    if (!record.name.endsWith(`.${config.domain}`)) continue;
    const appLabel = record.name.slice(0, -config.domain.length - 1).split('.').at(-1)!;
    if (appLabel !== '*' && !DNS_LABEL.test(appLabel)) continue;
    // Exact DNS records shadow a wildcard, including non-address record types.
    if (record.type === 'CNAME' && record.content === target && record.proxied) continue;
    if (record.type === 'CNAME' && record.content === target) { changes.push(record); continue; }
    const ngrok = /(?:^|\.)(?:ngrok-cname\.com|ngrok\.io|ngrok\.app|ngrok-free\.app|ngrok\.dev)\.?$/i.test(record.content);
    if (migrateNgrok && record.type === 'CNAME' && ngrok) { changes.push(record); continue; }
    throw new Error(`DNS conflict: ${record.name} (${record.type}) already exists. ${ngrok ? 'Use structure tunnel setup --migrate-ngrok to move existing ngrok CNAMEs into this tunnel.' : 'Resolve this record explicitly before setup; Structure will not overwrite unrelated DNS.'}`);
  }
  return changes;
}

export async function provision(
  api:CloudflareAPI, config:TunnelConfig, inventory:Inventory, previous:TunnelState | undefined,
  save:(state:TunnelState) => Promise<void>, migrateNgrok = false, reconcileAccess = false,
): Promise<TunnelState> {
  const {zone, teamName, providerId} = inventory;
  if (previous && (previous.domain !== config.domain || previous.zoneId !== zone.id || previous.accountId !== zone.account.id)) {
    throw new Error('Tunnel state belongs to another domain/account. Restore its configuration or migrate that installation explicitly.');
  }
  const conflicts = namespaceApps(config, inventory.apps).filter(a => a.id !== previous?.accessId && !(previous && a.domain === wildcard(config) && a.name === accessName(config)));
  if (conflicts.length) throw new Error(`Existing Access applications overlap this namespace: ${conflicts.map(a => a.domain ?? a.name).join(', ')}. Resolve them before setup.`);
  const changes = dnsChanges(config, inventory.records, previous?.tunnelId, migrateNgrok);
  const recovered = inventory.apps.find(a => a.domain === wildcard(config) && a.name === accessName(config));
  const appId = previous?.accessId ?? recovered?.id;
  // Validate ownership before saving ready:false or updating any remote resource.
  const policies = appId ? await api.list<Policy>(`/accounts/${zone.account.id}/access/apps/${appId}/policies`) : [];
  const own = policies.find(p => p.name === 'Structure Google allowlist' && !p.reusable);
  if (!reconcileAccess && policies.length > (own ? 1 : 0)) {
    throw new Error(`Access application has policies Structure does not manage: ${policies.map(p => p.name).join(', ')}. To replace only this application's policy attachments with the configured Google/email allowlist, run structure tunnel setup --reconcile-access. Reusable policies and their other applications are preserved.`);
  }
  let state:TunnelState = previous ? {...previous} : {
    version:1, domain:config.domain, zone:config.zone, accountId:zone.account.id, zoneId:zone.id,
    teamName, name:config.name, tunnelSecret:randomBytes(32).toString('base64'), ready:false,
  };
  const base = `/accounts/${state.accountId}`;
  if (!state.tunnelId) {
    const existing = await api.list<{id:string; name:string; deleted_at?:string}>(`${base}/cfd_tunnel?name=${encodeURIComponent(state.name)}&is_deleted=false`);
    const tunnel = existing.find(t => t.name === state.name && !t.deleted_at);
    if (tunnel && !previous) throw new Error('A tunnel with this machine name already exists. Restore ~/.structure/tunnel/state.json to retain its credentials.');
    await save(state); // Persist the secret before creating the remote resource.
    state.tunnelId = tunnel?.id ?? (await api.call<{id:string}>(`${base}/cfd_tunnel`, 'POST', {
      name:state.name, config_src:'local', tunnel_secret:state.tunnelSecret,
    })).id;
  }
  state = {...state, teamName, ready:false};
  await save(state);
  const appBody = {
    name:accessName(config), domain:wildcard(config), type:'self_hosted',
    session_duration:'24h', allowed_idps:[providerId], auto_redirect_to_identity:true,
    app_launcher_visible:false,
    // An inline policy is exclusive to this app. Replacing its attachments
    // does not modify or delete any account-level reusable policy.
    ...(reconcileAccess ? {policies:[policyBody(config, providerId)]} : {}),
  };
  const app = await api.call<AccessApp>(`${base}/access/apps${appId ? `/${appId}` : ''}`, appId ? 'PUT' : 'POST', appBody);
  if (!app.id || !app.aud) throw new Error('Cloudflare did not return an Access application ID and audience.');
  state.accessId = app.id; state.audience = app.aud;
  await save(state);
  if (!reconcileAccess) {
    await api.call(`${base}/access/apps/${app.id}/policies${own ? `/${own.id}` : ''}`, own ? 'PUT' : 'POST', policyBody(config, providerId));
  }
  await verifyAccess(api, config, state, providerId);

  // Protection is present and verified before any DNS record is published.
  const recordBody = {type:'CNAME', content:`${state.tunnelId}.cfargotunnel.com`, proxied:true, ttl:1};
  for (const record of changes) await api.call(`/zones/${state.zoneId}/dns_records/${record.id}`, 'PATCH', {...recordBody, name:record.name});
  if (!inventory.records.some(r => r.name === wildcard(config))) {
    await api.call(`/zones/${state.zoneId}/dns_records`, 'POST', {...recordBody, name:wildcard(config), comment:'Structure foreground tunnel'});
  }
  state.ready = true;
  await save(state);
  return state;
}

export async function verifyAccess(api:CloudflareAPI, config:TunnelConfig, state:TunnelState, providerId:string): Promise<void> {
  const base = `/accounts/${state.accountId}/access/apps/${state.accessId}`;
  const [app, policies] = await Promise.all([api.call<AccessApp>(base), api.list<Policy>(`${base}/policies`)]);
  const expected = policyBody(config, providerId);
  const policy = policies[0];
  const canonical = (values:unknown[] | undefined) => JSON.stringify((values ?? []).map(v => JSON.stringify(v)).sort());
  if (app.type !== 'self_hosted' || app.domain !== wildcard(config) || app.aud !== state.audience ||
      JSON.stringify(app.allowed_idps) !== JSON.stringify([providerId]) || policies.length !== 1 ||
      policy.decision !== 'allow' || canonical(policy.include) !== canonical(expected.include) ||
      canonical(policy.require) !== canonical(expected.require) || (policy.exclude?.length ?? 0) !== 0) {
    throw new Error('Google Access protection differs from the configured allowlist. Run structure tunnel setup to reconcile it before starting.');
  }
}
