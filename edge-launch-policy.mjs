import { statSync } from 'node:fs';

export const edgeLaunchMessage = 'Automatic Edge launch is disabled by the local Agent Browser policy. Use the configured Agent Chrome session.';

export function edgeLaunchBlocked(browser) {
  if (process.platform !== 'win32' || browser !== 'edge') return false;
  try {
    statSync(new URL('./.disable-edge-automation', import.meta.url));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function guardBrowserLaunch(browser) {
  if (edgeLaunchBlocked(browser)) throw new Error(edgeLaunchMessage);
}
