import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import Ajv from 'ajv';
import { publicTools, argumentSchema, discover, selectBranch, tabFreeRoutes } from './catalog.mjs';
import {
  runChrome,
  closeChrome,
  diagnosticTarget,
  withCaptureSurface,
  enforce,
  boundResult,
  markDeveloperEmulation,
} from './chrome.mjs';
import { runPlaywright } from './playwright-tools.mjs';
import { sendBrowserCommand, browserEvents, disconnectBrowserCdp } from './browser-cdp.mjs';
import manifest from './package.json' with { type: 'json' };
import { BrowserRestriction } from './browser-restrictions.mjs';
import { readProtocol } from './chrome-cdp.mjs';
import { protectedCommand } from './task-window.mjs';
import { stopManagedBrowser } from './chrome-runtime.mjs';
import { ArgumentError, validateArguments } from './spec.mjs';

const server = new Server(
  { name: 'agent_browser', version: manifest.version },
  {
    capabilities: { tools: {} },
    instructions: [
      'Discover calls with agent_browser_find and use task-owned tabs for background page automation.',
      'Attached Chrome defaults to hidden tabs in the existing profile. For screenshot tasks only, open with renderMode="minimized". Use tabs/close for owned tabs and cdp/disconnect to end debugging. Keep the user’s pages and focus undisturbed.',
      'Treat authenticated browser data as private. Keep credentials and private state out of tool output and files.',
      'When a necessary operation returns AUTHORIZATION_REQUIRED, ask the user directly in chat and wait for their reply.',
      'Use only trusted, user-authorized local scripts with agent_browser_cross_browser.',
    ].join(' '),
  },
);
const validator = new Ajv({ strict: false, validateFormats: false, addUsedSchema: false });
const validators = new Map(publicTools.map((tool) => [tool.name, validator.compile(tool.inputSchema)]));
const optionValidators = new Map();
const queues = new Map();
const pending = new Set();
let diagnostics;
let isolated;
let cachedRoots;
let stopping = false;
const lifetime = new AbortController();

function result(data) {
  if (data?.restriction) {
    const { restriction } = data;
    const payload = {
      ...data,
      ok: false,
      code: 'AUTHORIZATION_REQUIRED',
      error: data.error ?? restriction.reason,
      authorization: { status: 'chat_required' },
    };
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    ...(data?.ok === false ? { isError: true, structuredContent: data } : {}),
  };
}

async function roots() {
  if (!server.getClientCapabilities()?.roots) return [];
  cachedRoots ??= server
    .listRoots({}, { timeout: 3000 })
    .then((value) => value.roots)
    .catch(() => {
      cachedRoots = undefined;
      return [];
    });
  return cachedRoots;
}
server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
  cachedRoots = undefined;
});

function serialize(key, run, signal) {
  const job = (queues.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => {
      signal.throwIfAborted();
      return run();
    });
  queues.set(key, job);
  return job.finally(() => {
    if (queues.get(key) === job) queues.delete(key);
  });
}

function useAlias(args, alias, name) {
  if (args[alias] === undefined) return;
  if (args[name] !== undefined) throw new Error('Supply only one of ' + alias + ' and ' + name + '.');
  args[name] = args[alias];
  delete args[alias];
}

async function listProtocolCommands({ query = '', blockedOnly = false, includeSchemas = false, offset = 0, limit = 50 }, signal) {
  const { version, domains } = await readProtocol(signal);
  const term = query.toLowerCase();
  const matches = [];
  for (const domain of domains) {
    for (const command of domain.commands ?? []) {
      const method = domain.domain + '.' + command.name;
      const blocked = protectedCommand(method);
      if ((blockedOnly && !blocked) || !method.toLowerCase().includes(term)) continue;
      matches.push({
        method,
        ...(blocked && { blocked: true }),
        ...(includeSchemas && {
          parameters: command.parameters ?? [],
          returns: command.returns ?? [],
        }),
      });
    }
  }
  const commands = matches.slice(offset, offset + limit);
  const nextOffset = offset + commands.length;
  const shownDomains = new Set(commands.map(({ method }) => method.split('.')[0]));
  return {
    version,
    total: matches.length,
    authorizationRequired: false,
    commands,
    ...(includeSchemas && {
      types: Object.fromEntries(
        domains.filter(({ domain }) => shownDomains.has(domain))
          .map(({ domain, types }) => [domain, types ?? []]),
      ),
    }),
    ...(nextOffset < matches.length && { nextOffset }),
  };
}

async function action(input, signal) {
  const branch = selectBranch(input);
  const { session, operation, variant, route } = branch;
  const args = { ...input.arguments };
  if (session === 'chrome' && input.instance !== undefined)
    throw new Error('instance belongs to an isolated browser.');
  if (session !== 'chrome' && input.tabId !== undefined)
    throw new Error('tabId belongs to dedicated Chrome.');
  const noTab = tabFreeRoutes.has(route);
  if (session === 'chrome' && (noTab ? input.tabId !== undefined : !input.tabId)) {
    throw new Error(noTab ? 'Omit tabId for this operation.' : 'Pass the tabId returned by tabs/open.');
  }
  const key = [operation, session, variant].join('/');
  if (!optionValidators.has(key)) optionValidators.set(key, validator.compile(await argumentSchema(branch)));
  validateArguments(optionValidators.get(key), args, '/arguments');
  delete args.action;
  if (
    session === 'chrome' &&
    input.tabId &&
    !route.startsWith('step:') &&
    !['close_tab', 'recover_tab', 'run_steps', 'cdp_command'].includes(route)
  )
    enforce(input.tabId, operation + (variant === 'default' ? '' : '.' + variant));
  if (variant === 'coordinate' && args.locator) {
    if ('x' in args || 'y' in args) throw new Error('Use one coordinate pair.');
    Object.assign(args, args.locator);
    delete args.locator;
  }
  if (route.startsWith('step:')) {
    return result(
      boundResult(
        input.tabId,
        await runChrome(
          'run_steps',
          { tabId: input.tabId, steps: [{ ...args, action: route.slice(5) }] },
          signal,
        ),
      ),
    );
  }
  if (route.startsWith('dev:')) {
    const target = await diagnosticTarget(input.tabId, signal);
    diagnostics ??= await import('./diagnostics.mjs');
    if (['back', 'forward'].includes(operation)) args.type = operation;
    if (operation === 'screenshot') useAlias(args, 'outputPath', 'filePath');
    const invokeDiagnostic = () => diagnostics.run(route.slice(4), args, target, roots);
    const payload =
      operation === 'screenshot'
        ? await withCaptureSurface(input.tabId, invokeDiagnostic)
        : await invokeDiagnostic();
    if (operation === 'emulate') markDeveloperEmulation(input.tabId);
    const limited = boundResult(input.tabId, payload);
    return limited === payload ? payload : result(limited);
  }
  if (route.startsWith('edge:')) {
    isolated ??= await import('./isolated.mjs');
    if (operation === 'tabs') args.action = variant === 'open' ? 'new' : variant;
    if (operation === 'input' && variant === 'default') useAlias(args, 'value', 'text');
    if (['screenshot', 'pdf'].includes(operation)) useAlias(args, 'outputPath', 'filename');
    if (args.locator) {
      if (args.target !== undefined) throw new Error('Supply locator or target.');
      const { css, ref, text, role, name } = args.locator;
      args.target =
        ref ??
        css ??
        (text
          ? 'getByText(' + JSON.stringify(text) + ')'
          : role
            ? 'getByRole(' +
              JSON.stringify(role) +
              (name ? ', { name: ' + JSON.stringify(name) + ' }' : '') +
              ')'
            : undefined);
      if (!args.target) throw new Error('Pass a locator with a ref, CSS, text or role.');
      delete args.locator;
    }
    return isolated.run(route.slice(5), args, session, input.instance ?? 'default', signal, roots);
  }
  if (route === 'cdp_protocol') return result(await listProtocolCommands(args, signal));
  if (route === 'cdp_browser') return result(await sendBrowserCommand(args, signal));
  if (route === 'cdp_events') return result(browserEvents(args));
  if (route === 'cdp_disconnect') return result(disconnectBrowserCdp());
  if (route === 'close_tab' && diagnostics)
    await diagnostics.close(await diagnosticTarget(input.tabId, signal, true));
  return result(boundResult(input.tabId, await runChrome(route, { ...args, tabId: input.tabId }, signal)));
}

async function invoke(name, args, signal) {
  const check = validators.get(name);
  if (!check) throw new Error('Unknown tool.');
  validateArguments(check, args);
  if (name === 'agent_browser_find') {
    const catalog = await discover(args);
    if (args.format === 'structured')
      return {
        structuredContent: catalog,
        content: [{ type: 'text', text: catalog.operations.length + ' operations. See structuredContent.' }],
      };
    return result(catalog);
  }
  if (name === 'agent_browser_cross_browser')
    return serialize('cross-tests', async () => result(await runPlaywright(args, signal)), signal);
  if (name === 'agent_browser_workflow')
    return serialize(
      'chrome',
      async () => result(boundResult(args.tabId, await runChrome('run_steps', args, signal))),
      signal,
    );
  const session = args.session ?? 'chrome';
  if (args.operation === 'doctor' && args.arguments?.deep)
    return serialize('cross-tests', () => action(args, signal), signal);
  if (args.operation === 'doctor' || (args.operation === 'download' && args.variant === 'progress'))
    return action(args, signal);
  if (args.operation === 'cdp' && ['browser', 'events', 'disconnect', 'protocol'].includes(args.variant)) {
    return action(args, signal);
  }
  const queue = session === 'chrome' ? 'chrome' : session + '/' + (args.instance ?? 'default');
  return serialize(queue, () => action(args, signal), signal);
}

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: publicTools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
  if (stopping) throw new Error('Agent Browser is closing.');
  const signal = AbortSignal.any([lifetime.signal, extra.signal]);
  const job = invoke(params.name, params.arguments ?? {}, signal);
  pending.add(job);
  try {
    return await job;
  } catch (error) {
    if (error instanceof BrowserRestriction) return result({ restriction: error.restriction });
    const message = error.message;
    const code = ['CHROME_LIFECYCLE_PROTECTED', 'CHROME_UNREACHABLE'].includes(error.code) ? error.code
      : error instanceof ArgumentError ? 'INVALID_ARGUMENT'
      : /policy|allowlist|outside scenario/.test(message)
      ? 'POLICY_DENIED'
      : /timed out|timeout/i.test(message)
        ? 'TIMEOUT'
        : /expired|tabId|owned tab|foreign/i.test(message)
          ? 'HANDLE_INVALID'
          : /arguments|requires|must|Provide|Supply|Unsupported|parameter/i.test(message)
            ? 'INVALID_ARGUMENT'
            : 'OPERATION_FAILED';
    return {
      isError: true,
      structuredContent: { ok: false, code, error: message, ...(error instanceof ArgumentError && { details: error.details }) },
      content: [{ type: 'text', text: error instanceof ArgumentError ? JSON.stringify({
        code, error: message, details: error.details,
      }) : message }],
    };
  } finally {
    pending.delete(job);
  }
});

async function stop() {
  if (stopping) return;
  stopping = true;
  lifetime.abort();
  disconnectBrowserCdp();
  await Promise.allSettled([...pending]);
  await Promise.allSettled([diagnostics?.shutdown(), isolated?.shutdown()]);
  try {
    await closeChrome();
  } finally {
    try {
      await stopManagedBrowser();
    } finally {
      await server.close();
    }
  }
}
process.stdin.once('end', stop);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
await server.connect(new StdioServerTransport());
