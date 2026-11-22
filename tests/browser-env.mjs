import { fileURLToPath } from 'node:url';

const names = [
  'AGENT_BROWSER_CDP_URL', 'AGENT_BROWSER_EXECUTABLE', 'AGENT_BROWSER_HEADLESS',
  'AGENT_BROWSER_PYTHON', 'PLAYWRIGHT_BROWSERS_PATH', 'SystemRoot',
  'PROGRAMFILES', 'LOCALAPPDATA', 'PATH', 'TEMP', 'TMP',
];

export function browserTestEnv() {
  return {
    ...Object.fromEntries(
      names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]),
    ),
    AGENT_BROWSER_STAGING: process.env.AGENT_BROWSER_STAGING ?? fileURLToPath(new URL('../tmp/', import.meta.url)),
  };
}
