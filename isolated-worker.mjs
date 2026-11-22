import { parentPort, workerData } from 'node:worker_threads';
import './protect-snapshot.mjs';
import { chromium } from 'playwright';
import { createRequire } from 'node:module';

const { tools } = createRequire(import.meta.url)('playwright-core/lib/coreBundle');
const { config, endpoint, cwd } = workerData;
const browser = await chromium.connect(endpoint, { timeout: 15000 });
const context = await browser.newContext(config.browser.contextOptions);
const driver = new tools.BrowserBackend(config, context, tools.filteredTools(config));
await driver.initialize({ cwd, clientName: 'agent_browser' });

function extractDocument(mode) {
  if (mode === 'links')
    return Array.from(document.links)
      .slice(0, 120)
      .map((link) => ({ text: link.innerText, url: link.href.split(/[?#]/)[0] }));
  if (mode === 'jsonld')
    return Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .slice(0, 20)
      .map((el) => el.textContent.slice(0, 16000));
  if (mode === 'html') {
    const copy = document.documentElement.cloneNode(true);
    copy.querySelectorAll('script,style,input,textarea,iframe,object,embed').forEach((el) => el.remove());
    return copy.outerHTML.slice(0, 24000);
  }
  return (document.body?.innerText ?? '').slice(0, 24000);
}

parentPort.on('message', async ({ name, args }) => {
  try {
    const value =
      name === 'extract'
        ? await driver.callTool('browser_evaluate', {
            function:
              '() => (' + extractDocument.toString() + ')(' + JSON.stringify(args.mode ?? 'text') + ')',
          })
        : await driver.callTool(name, args);
    parentPort.postMessage({ value });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
});
