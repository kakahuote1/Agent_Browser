#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import manifest from '../package.json' with { type: 'json' };

const [command = 'serve', ...args] = process.argv.slice(2);

async function run() {
  switch (command) {
    case 'serve':
      if (args.length) throw new Error('Use environment variables to configure the stdio server.');
      return import('../main.mjs');
    case '--version':
    case '-v':
      console.log(manifest.version);
      return;
    case '--help':
    case '-h':
      console.log([
        'agent-browser-mcp [serve]       Start the local MCP server over stdio',
        'agent-browser-mcp install      Install the pinned Playwright Chromium build',
        'agent-browser-mcp install ...  Forward options and browser names to Playwright install',
        'agent-browser-mcp doctor       Check browser and runtime availability',
        'agent-browser-mcp --version    Print the installed MCP version',
      ].join('\n'));
      return;
    case 'install': {
      const require = createRequire(import.meta.url);
      const playwrightCli = resolve(dirname(require.resolve('playwright/package.json')), 'cli.js');
      const installation = spawnSync(process.execPath, [
        playwrightCli, 'install', ...(args.length ? args : ['chromium']),
      ], { stdio: 'inherit', windowsHide: true });
      if (installation.error) throw installation.error;
      process.exitCode = installation.status ?? 1;
      return;
    }
    case 'doctor': {
      if (args.length) throw new Error('doctor takes no arguments.');
      const { runChrome } = await import('../chrome.mjs');
      const health = await runChrome('doctor', {}, new AbortController().signal);
      console.log(JSON.stringify(health, null, 2));
      if (!health.healthy) process.exitCode = 1;
      return;
    }
    default:
      throw new Error('Unknown command: ' + command + '. Run agent-browser-mcp --help.');
  }
}

try {
  await run();
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
}
