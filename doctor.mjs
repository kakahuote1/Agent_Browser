import { edgeLaunchBlocked, edgeLaunchMessage } from './edge-launch-policy.mjs';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, isAbsolute, join } from 'node:path';
import manifest from './package.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const supported = [
  ['edge', 'msedge'],
  ['chrome', 'chrome'],
  ['chromium', 'chromium-headless-shell'],
  ['firefox', 'firefox'],
  ['webkit', 'webkit'],
];

async function available(path) {
  if (!path) return false;
  return access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
}

async function webkitLauncher() {
  if (process.platform !== 'win32') return true;
  const python = process.env.AGENT_BROWSER_PYTHON ?? 'python';
  if (isAbsolute(python)) return available(python);
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    if (await available(join(directory, python.endsWith('.exe') ? python : python + '.exe'))) return true;
  }
  return false;
}

async function checkPlaywright() {
  try {
    const { registry } = require('playwright-core/lib/coreBundle').registry;
    const launcherAvailable = await webkitLauncher();
    const browsers = await Promise.all(
      supported.map(async ([browser, executable]) => {
        const installed = await available(registry.findExecutable(executable)?.executablePath());
        if (edgeLaunchBlocked(browser)) return { browser, installed, available: false, reason: edgeLaunchMessage };
        const launcherMissing = browser === 'webkit' && !launcherAvailable;
        return {
          browser,
          installed,
          available: installed && !launcherMissing,
          ...(!installed
            ? { reason: 'browser executable missing' }
            : launcherMissing
              ? { reason: 'Windows Python launcher missing' }
              : {}),
        };
      }),
    );
    return { available: true, version: require('playwright-core/package.json').version, browsers };
  } catch {
    return { available: false, reason: 'Playwright installation could not be loaded', browsers: [] };
  }
}

export async function runDoctor(probeChrome, chromeConfig = {}) {
  const [chrome, playwright] = await Promise.all([
    probeChrome().then(
      (status) => status ?? { available: true, running: true },
      (error) => ({
        available: false, running: chromeConfig.mode === 'attach' ? null : false,
        reason: error.message, ...(error.code === 'CHROME_UNREACHABLE' && { code: error.code }),
      }),
    ),
    checkPlaywright(),
  ]);
  return {
    healthy: chrome.available && playwright.available,
    service: {
      name: 'agent_browser',
      version: manifest.version,
      nodeVersion: process.version,
      platform: process.platform,
    },
    chrome: { ...chromeConfig, ...chrome },
    playwright,
  };
}
