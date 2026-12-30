import { zodToJsonSchema } from 'zod-to-json-schema';
import { debuggerEndpoint } from './chrome-cdp.mjs';
import { McpContext } from 'chrome-devtools-mcp/build/src/McpContext.js';
import { ToolHandler } from 'chrome-devtools-mcp/build/src/ToolHandler.js';
import { createTools } from 'chrome-devtools-mcp/build/src/tools/tools.js';
import { loadIssueDescriptions } from 'chrome-devtools-mcp/build/src/devtools/issueDescriptions.js';
import { Mutex, puppeteer } from 'chrome-devtools-mcp/build/src/third_party/index.js';

const settings = { experimentalVision: true, performanceCrux: false, redactNetworkHeaders: true };
const definitions = new Map(createTools(settings).map((tool) => [tool.name, tool]));
const connections = new Map();
const mutex = new Mutex();
puppeteer.setFollowSymlinks(false);
await loadIssueDescriptions();

function handler(name, context) {
  const definition = definitions.get(name);
  if (!definition) throw new Error('Unknown diagnostic operation.');
  return new ToolHandler(definition, settings, () => context, mutex);
}

export function schema(name) {
  return zodToJsonSchema(handler(name).registeredInputSchema, { $refStrategy: 'none' });
}

async function connect(targetId) {
  const browser = await puppeteer.connect({
    browserWSEndpoint: await debuggerEndpoint(),
    defaultViewport: null,
    // Chromium's tab targets are containers. Their child page is filtered by the exact owned target ID.
    protocolTimeout: 60000,
    // Chrome identifies protocol-only pages as type "other". Only promote
    // the exact target already verified by this MCP connection.
    _isPageTarget: target => target._targetId === targetId,
    targetFilter: (target) =>
      target.type() === 'tab' || target.type() === 'browser' || target._targetId === targetId,
  });
  try {
    const context = await McpContext.from(browser, () => {}, { performanceCrux: false });
    const page = context.getPages().find((item) => item.pptrPage.target()._targetId === targetId);
    if (!page || context.getPages().length !== 1) {
      context.dispose();
      throw new Error('Could not isolate diagnostics to the owned tab.');
    }
    context.selectPage(page);
    page.pptrPage.once('close', () => {
      if (connections.get(targetId)?.browser === browser) void close(targetId).catch(() => {});
    });
    return { browser, context };
  } catch (error) {
    await browser.disconnect();
    throw error;
  }
}

export async function run(name, args, targetId, roots) {
  let live = connections.get(targetId);
  if (!live?.browser.connected) {
    if (live) await close(targetId);
    live = await connect(targetId);
    connections.set(targetId, live);
  }
  live.context.setRoots(await roots());
  const tool = handler(name, live.context);
  return tool.handle(tool.registeredInputSchema.parse(args));
}

export async function close(targetId) {
  const active = connections.get(targetId);
  if (!active) return;
  connections.delete(targetId);
  try {
    active.context.dispose();
  } finally {
    await active.browser.disconnect();
  }
}

export async function shutdown() {
  await Promise.allSettled([...connections.keys()].map(close));
}
