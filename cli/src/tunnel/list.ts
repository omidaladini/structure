import { request } from 'node:http';
import { appRoutes } from './router.js';

export interface AppStatus {
  url:string;
  port:number;
  status:number | 'offline' | 'timeout';
}

export function probeApp(name:string, port:number, domain:string, timeoutMs = 1500): Promise<AppStatus> {
  const host = `${name}.${domain}`;
  return new Promise(resolve => {
    let finished = false;
    const finish = (status:AppStatus['status']) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      req.destroy();
      resolve({url:`https://${host}/`, port, status});
    };
    // HEAD avoids downloading pages or following redirects/login flows. Any
    // final HTTP response means the app is responding, including 404/405/500.
    const req = request({
      hostname:'127.0.0.1', port, method:'HEAD', path:'/', agent:false,
      headers:{host, 'x-forwarded-host':host, 'x-forwarded-proto':'https'},
    }, res => { res.resume(); finish(res.statusCode ?? 'offline'); });
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    req.on('error', () => finish('offline'));
    req.end();
  });
}

export async function listApps(appsDir:string, domain:string): Promise<AppStatus[]> {
  const routes = [...await appRoutes(appsDir)];
  const results:AppStatus[] = new Array(routes.length);
  let next = 0;
  // Bound concurrent checks without making offline apps delay each other one
  // at a time. Preserve the registry's alphabetical order in the final output.
  await Promise.all(Array.from({length:Math.min(8, routes.length)}, async () => {
    while (next < routes.length) {
      const index = next++;
      const [name, port] = routes[index];
      results[index] = await probeApp(name, port, domain);
    }
  }));
  return results;
}

export function formatAppList(apps:AppStatus[], all = false): string {
  const visible = all ? apps : apps.filter(app => typeof app.status === 'number');
  const lines:string[] = [];
  if (visible.length) {
    const urlWidth = Math.max(3, ...visible.map(app => app.url.length));
    lines.push(`${'URL'.padEnd(urlWidth)}  PORT  HTTP`);
    for (const app of visible) lines.push(`${app.url.padEnd(urlWidth)}  ${app.port}  ${app.status}`);
  } else lines.push(apps.length ? 'No apps responded on their local ports.' : 'No apps found in the configured apps directory.');
  if (!all && apps.length > visible.length) lines.push(`\n${apps.length - visible.length} app(s) not responding. Use --all to include them.`);
  lines.push('\nChecks local HTTP responses; public availability also requires the foreground tunnel.');
  return lines.join('\n');
}
