import { stepsSchema, observationSchema } from './workflow.mjs';
import { label, device, taskPolicy, text, flag, parameters, choice, list, fields, integer } from './spec.mjs';
const cdpMethod = { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*\\.[A-Za-z_][A-Za-z0-9_]*$', maxLength: 200 };
const tabId = {
  type: 'string',
  description: 'Task-owned tab ID returned by the tabs/open operation in this session.',
};
const url = { type: 'string', description: 'HTTP, HTTPS, data, or about:blank URL.' };
const networkFilters = {
  hostname: {
    type: 'string',
    minLength: 1,
    maxLength: 2048,
    description: 'Match the hostname. A bare host, host:port, or HTTP(S) URL is accepted; any port is ignored.',
  },
  resourceType: {
    type: 'string',
    minLength: 1,
    maxLength: 40,
    description: 'DevTools resource type, for example Document, Fetch, XHR, or Script.',
  },
  status: {
    type: 'integer',
    minimum: 0,
    maximum: 599,
    description: 'HTTP status, or 0 for requests without a response.',
  },
  statusClass: { type: 'string', enum: ['1xx', '2xx', '3xx', '4xx', '5xx'] },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 500,
    description: 'Maximum completed matching requests to return or export.',
  },
};

function tool(name, description, properties = {}, required = []) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export const chromeTools = [
  tool(
    'open_tab',
    'Open a background tab. Attached Chrome defaults to a hidden target in the existing profile. Request renderMode=minimized at open if screenshots are needed. Disposable tabs use a separate hidden context.',
    {
      url,
      name: label,
      policy: taskPolicy,
      renderMode: {
        type: 'string', enum: ['hidden', 'minimized'],
        description: 'Attached Chrome only. Default hidden has no visible window. For screenshots, explicitly choose minimized at open time to use a dedicated minimized window.',
      },
      disposable: {
        type: 'boolean',
        description: 'Use a disposable context and enable verified downloads. Defaults to false.',
      },
      background: { type: 'boolean', description: 'Accepted for compatibility. Owned tabs always open in the background.' },
      observe: observationSchema,
    },
    ['url'],
  ),
  tool('list_tabs', 'List only the tabs opened by this connection.', {}),
  tool(
    'release_tab',
    'Detach an owned regular tab. Use recover before further actions. Hidden tabs expire on MCP shutdown.',
    { tabId },
    ['tabId'],
  ),
  tool(
    'reap_sessions',
    'Close only this MCP process’s idle isolated browser sessions.',
    { idleMs: integer(0, 86400000) },
    ['idleMs'],
  ),
  tool(
    'recover_tab',
    'Reattach to exactly the same regular target in the same browser lifetime.',
    { tabId },
    ['tabId'],
  ),
  tool(
    'read_rows',
    'Read named row fields from up to eight owned tabs.',
    { tabIds: list(text, 8, 1), row: text, fields, selector: text, limit: integer(1, 100) },
    ['tabIds', 'row', 'fields'],
  ),
  tool(
    'clipboard_write',
    'Set this tab’s memory clipboard or explicitly write Windows clipboard.',
    { tabId, value: { type: 'string', maxLength: 64000 }, scope: choice('task', 'system') },
    ['tabId', 'value'],
  ),
  tool(
    'recipe_save',
    'Save an editable parameterized recipe JSON to a new file.',
    {
      tabId,
      outputPath: text,
      steps: { type: 'array', minItems: 1, maxItems: 30, items: { type: 'object' } },
    },
    ['tabId', 'outputPath', 'steps'],
  ),
  tool('recipe_read', 'Inspect an editable local recipe.', { path: text }, ['path']),
  tool('recipe_run', 'Validate and execute a saved recipe on this tab.', { tabId, path: text, parameters }, [
    'tabId',
    'path',
  ]),
  tool(
    'recipe_record',
    'Record subsequent successful workflow actions with inputs parameterized.',
    { tabId },
    ['tabId'],
  ),
  tool(
    'recipe_finish',
    'Save recorded actions to a new editable workflow file.',
    { tabId, outputPath: text },
    ['tabId', 'outputPath'],
  ),
  tool(
    'continue_steps',
    'Verify a failed step’s postcondition and continue without dispatching it again.',
    { tabId, token: text, guard: stepsSchema.items.properties.expect },
    ['tabId', 'token', 'guard'],
  ),
  tool('download_progress', 'Read byte counts for the current or last download.', { tabId }, ['tabId']),
  tool(
    'doctor',
    'Check MCP version, the dedicated Chrome endpoint and local Playwright executables without opening a browser unless deep is requested.',
    { deep: flag, browsers: list(choice('edge', 'chrome', 'chromium', 'firefox', 'webkit'), 5, 1) },
  ),
  tool('navigate_tab', 'Navigate an owned background tab and wait for the page to load.', { tabId, url, observe: observationSchema }, [
    'tabId',
    'url',
  ]),
  tool('reload_tab', 'Reload an owned background tab and wait for the page to load.', { tabId, observe: observationSchema }, ['tabId']),
  tool(
    'cdp_command',
    'Send a CDP method to the task tab. Attached Chrome protects browser and tab lifetimes. See protocol with blockedOnly.',
    {
      tabId,
      method: cdpMethod,
      params: { type: 'object' },
    },
    ['tabId', 'method'],
  ),
  tool(
    'cdp_browser',
    'Send a CDP command to Chrome. Omit sessionId for browser commands. For a target, use Target.attachToTarget with flatten:true and pass its sessionId. Use tabs for opening and closing, disconnect for debugging cleanup.',
    {
      method: cdpMethod,
      params: { type: 'object' },
      sessionId: text,
      timeoutMs: integer(100, 90000),
    },
    ['method'],
  ),
  tool(
    'cdp_events',
    'Page through events from the dedicated Chrome browser CDP connection. Pass nextCursor as after to continue, optionally filtering by session ID, full event name or domain prefix such as Network.',
    { after: integer(0, Number.MAX_SAFE_INTEGER), method: text, sessionId: text, limit: integer(1, 100) },
  ),
  tool('cdp_disconnect', 'Clear queued browser CDP events and detach this connection from its targets.'),
  tool(
    'cdp_protocol',
    'List methods in the live Chrome CDP protocol. Filter by name and optionally include schemas. Use blockedOnly to check for methods blocked by Agent Browser.',
    {
      query: text,
      blockedOnly: flag,
      includeSchemas: flag,
      offset: integer(0, Number.MAX_SAFE_INTEGER),
      limit: integer(1, 100),
    },
  ),
  tool(
    'page_environment',
    'Read viewport dimensions, pixel ratio, locale, time zone, and visibility of an owned tab.',
    { tabId },
    ['tabId'],
  ),
  tool(
    'network_responses',
    'Read HTTP status, MIME type and resource type for up to 50 responses on an owned tab after Network.enable.',
    { tabId },
    ['tabId'],
  ),
  tool(
    'network_start',
    'Start opt-in metadata recording on an owned tab. Start before navigating to capture the initial request.',
    { tabId },
    ['tabId'],
  ),
  tool(
    'network_stop',
    'Stop recording on the owned tab and keep its completed metadata available.',
    { tabId },
    ['tabId'],
  ),
  tool(
    'network_log',
    'Filter completed recorded requests by hostname, resource type or HTTP status. URLs contain only origins.',
    { tabId, ...networkFilters },
    ['tabId'],
  ),
  tool(
    'network_export',
    'Write filtered metadata to a new HAR 1.2 file. Paths, query strings, headers, cookies and bodies are omitted.',
    {
      tabId,
      ...networkFilters,
      outputPath: { type: 'string', description: 'Absolute path to a new .har file.' },
    },
    ['tabId', 'outputPath'],
  ),
  tool(
    'run_steps',
    'Run browser actions, branches and repeats on one owned background tab. Use framePath for iframes. Use disposable tabs for browser-managed downloads, or a direct HTTP link in a signed-in tab.',
    {
      tabId,
      steps: stepsSchema,
      failureScreenshot: text,
      diagnostics: flag,
      device,
    },
    ['tabId', 'steps'],
  ),
  tool('close_tab', 'Close a tab opened by this MCP session.', { tabId }, ['tabId']),
];
