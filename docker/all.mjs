import { mkdtempSync, writeFileSync, copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const quote = value => JSON.stringify(String(value));
const clean = value => String(value).replace(/[^\x20-\x7e]/g, '');

export function setupHint(entry, app) {
  return `structure setup --harness ${entry.name}${entry.name === 'codex' ? ` ${app}` : ''}`;
}

export function setupMessage(entry, app) {
  const reason = entry.name === 'codex'
    ? `Codex needs a separate login for ${app}.\nNo app-specific login was available when this container started.`
    : `${entry.label} needs authentication setup.`;
  return `${reason}\n\nExit All (Ctrl+Y then q), exit the container (0), then run on the host:\n${setupHint(entry, app)}\nRestart Structure after setup.`;
}

export function wrapHarness(entry) {
  if (entry.name === 'codex' && entry.command && process.env.STRUCTURE_PERSISTENT === '1')
    return ['node', '/usr/local/lib/structure/mail/dist/codex-session.mjs', ...entry.command];
  return process.env.STRUCTURE_MAIL_ADMIN && entry.command
    ? ['node', '/usr/local/lib/structure/mail/dist/wrapper.mjs', entry.name, ...entry.command]
    : entry.command;
}

export function allLayout(config, cwd) {
  const panels = [
    {name:'mailbox',label:'Mailbox',command:['node','/usr/local/lib/structure/mail/dist/monitor.mjs']},
    {name:'observe',label:'Observe',command:['node','/usr/local/lib/structure/mail/dist/observe-panel.mjs']},
  ];
  return `layout {\n${[...config.entries,...panels].map((entry, index) => {
    const command = (panels.includes(entry) ? entry.command : wrapHarness(entry)) || ['node', '-e', `console.log(${JSON.stringify(setupMessage(entry, config.app))})`];
    return `    tab name=${quote(entry.label)}${index === 0 ? ' focus=true' : ''} {
        pane size=1 borderless=true { plugin location="file:/usr/local/lib/structure/structure-ui.wasm" { role "spacer"; }; }
        pane split_direction="vertical" {
            pane size=1 borderless=true { plugin location="file:/usr/local/lib/structure/structure-ui.wasm" { role "spacer"; }; }
            pane {
                pane size=1 borderless=true {
                    plugin location="file:/usr/local/lib/structure/structure-ui.wasm" { app ${quote(clean(config.app))}; }
                }
                pane name=${quote(`${clean(config.app)} / ${entry.label}  |  Ctrl+Y: 1/2/3/4/5 tabs, q menu`)} command=${quote(command[0])} close_on_exit=false focus=true {
                    cwd ${quote(cwd)}
                    ${command.length > 1 ? `args ${command.slice(1).map(quote).join(' ')}` : ''}
                }
                pane size=2 borderless=true { plugin location="zellij:status-bar"; }
            }
            pane size=1 borderless=true { plugin location="file:/usr/local/lib/structure/structure-ui.wasm" { role "spacer"; }; }
        }
        pane size=1 borderless=true { plugin location="file:/usr/local/lib/structure/structure-ui.wasm" { role "spacer"; }; }
    }`;
  }).join('\n')}\n}\n`;
}

export function prepareAll(config, cwd = process.cwd(), inheritedEnv = process.env) {
  const dir = mkdtempSync(join(tmpdir(), 'structure-all-'));
  try {
    const layout = join(dir, 'layout.kdl');
    const settings = join(dir, 'config.kdl');
    writeFileSync(layout, allLayout(config, cwd), {mode:0o600});
    copyFileSync(fileURLToPath(new URL('./zellij.kdl', import.meta.url)), settings);
    const env = {...inheritedEnv};
    // Never attach to the outer session, including when invoked from a shell
    // that passed through Zellij's environment. Other harness env stays intact.
    for (const key of Object.keys(env)) if (key.startsWith('ZELLIJ')) delete env[key];
    env.ZELLIJ_CONFIG_DIR = dir;
    env.ZELLIJ_SOCKET_DIR = join(dir, 'sockets');
    mkdirSync(env.ZELLIJ_SOCKET_DIR, {mode:0o700});
    const session = `container-${config.app.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0,32)}-${dir.split('-').at(-1)}`;
    return {
      command: ['zellij', '--config', settings, '--session', session, '--new-session-with-layout', layout],
      env,
      cleanup() {
        // Covers both Quit and unexpected client detach: All owns this exact
        // session only. Do not leave harnesses running behind the launcher.
        spawnSync('zellij', ['--config', settings, 'kill-session', session], {env, stdio:'ignore', timeout:5000});
        rmSync(dir, {recursive:true, force:true});
      },
    };
  } catch (error) { rmSync(dir, {recursive:true, force:true}); throw error; }
}
