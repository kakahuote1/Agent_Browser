import { BrowserRestriction } from './browser-restrictions.mjs';
import { constants as fileFlags } from 'node:fs';
import { writeFile } from 'node:fs/promises';

import { setTimeout as pause } from 'node:timers/promises';
import { readSnapshot } from './snapshots.mjs';

import { fileCheck, responseFilter, clip, fields, choice, list, text, object, flag, integer, ArgumentError } from './spec.mjs';
import { checkFile, verifiedDownload, validateFilePath } from './task-files.mjs';

const locatorSchema = {
  type: 'object',
  properties: {
    label: text,
    placeholder: text,
    testId: text,
    within: text,
    css: { type: 'string' },
    ref: { type: 'string', description: 'Element ref from the latest snapshot on this owned tab and frame.' },
    text: { type: 'string' },
    role: { type: 'string' },
    name: { type: 'string' },
    x: { type: 'number' },
    y: { type: 'number' },
  },
  minProperties: 1,
  additionalProperties: false,
};
const locatorList = { type: 'array', minItems: 1, maxItems: 5, items: locatorSchema };
const locatorFields = { locator: locatorSchema, locators: locatorList };
const urlMatch = {
  ...choice('exact', 'ignore_trailing_slash'),
  description: 'Defaults to exact. The alternative ignores one trailing pathname slash on an HTTP(S) URL.',
};
export const observationSchema = {
  anyOf: [flag, object({ selector: text, since: text, maxNodes: integer(1, 100) })],
  description: 'Return a compact interactive snapshot after success. Use since to request a delta.',
};
const operations = [
  'navigate',
  'reload',
  'find',
  'wait',
  'assert',
  'click',
  'hover',
  'fill',
  'type',
  'press',
  'select',
  'drag',
  'upload',
  'drop',
  'extract',
  'snapshot',
  'screenshot',
  'screenshot_diff',
  'download',
  'if',
  'repeat',
  'check',
  'scroll_to',
  'open_link',
  'paste',
];
export const stepsSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 30,
  items: {
    type: 'object',
    required: ['action'],
    additionalProperties: false,
    properties: {
      action: { type: 'string', enum: operations },
      state: choice('visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked'),
      ready: choice('interactive', 'complete'),
      urlIs: text,
      urlMatch,
      response: responseFilter,
      button: choice('left', 'right'),
      clicks: { type: 'integer', minimum: 1, maximum: 2 },
      checked: { type: 'boolean' },
      row: text,
      fields,
      limit: { type: 'integer', minimum: 1, maximum: 200,
        description: 'Maximum rows, links or JSON-LD items. In text and HTML modes, maximum characters.' },
      fileCheck,
      allFrames: { type: 'boolean' },
      clip,
      mask: list(text, 20),
      annotate: { type: 'boolean' },
      tabName: text,
      clipboard: choice('task', 'system'),
      ...locatorFields,
      observe: observationSchema,
      to: locatorList,
      url: { type: 'string' },
      value: { type: 'string' },
      key: { type: 'string', description: 'Use Enter, Escape, Space, PageUp, PageDown, or a shortcut such as Control+a.' },
      values: { type: 'array', minItems: 1, items: { type: 'string' } },
      files: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } },
      contains: { type: 'string' },
      clickMode: {
        type: 'string',
        enum: ['auto', 'native', 'dom'],
        description:
          'Auto uses DOM activation for semantic controls in a hidden tab. Coordinates use native pointer input on ordinary tabs. Choose native when trusted pointer events are required.',
      },
      mode: { type: 'string', enum: ['text', 'links', 'html', 'jsonld'] },
      depth: { type: 'integer', minimum: 0, maximum: 20, description: 'Accessibility snapshot depth.' },
      maxNodes: {
        type: 'integer',
        minimum: 1,
        maximum: 200,
        description: 'Maximum accessibility nodes returned.',
      },
      selector: {
        type: 'string',
        minLength: 1,
        maxLength: 2000,
        description: 'Limit the snapshot, extraction or screenshot to one element matched by this CSS selector.',
      },
      interactive: { type: 'boolean', description: 'Return only interactive controls in the snapshot.' },
      since: {
        type: 'string',
        minLength: 1,
        maxLength: 80,
        description: 'Snapshot revision to compare. Older or incompatible revisions return a full snapshot.',
      },
      outputPath: { type: 'string' },
      baselinePath: {
        type: 'string',
        description: 'Absolute path to the baseline PNG for screenshot comparison.',
      },
      tolerance: {
        type: 'integer',
        minimum: 0,
        maximum: 255,
        description: 'Ignore channel differences up to this value. Default 8.',
      },
      timeoutMs: { type: 'integer', minimum: 100, maximum: 45000 },
      framePath: {
        type: 'array',
        maxItems: 5,
        items: { type: 'string' },
        description: 'CSS selectors for nested iframe elements.',
      },
      expect: {
        type: 'object',
        additionalProperties: false,
        properties: {
          state: choice('visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked'),
          response: responseFilter,
          ready: choice('interactive', 'complete'),
          urlIs: text,
          urlMatch,
          ...locatorFields,
          contains: { type: 'string' },
        },
        description: 'For input actions, wait for this result after one dispatch.',
      },
      count: { type: 'integer', minimum: 1, maximum: 10 },
      steps: {
        type: 'array',
        items: { type: 'object' },
        description: 'Then branch or repeated workflow steps.',
      },
      elseSteps: { type: 'array', items: { type: 'object' }, description: 'Else branch for an if step.' },
    },
  },
};

const pointerActions = new Set(['click', 'hover', 'drag', 'drop', 'download']);
export const checkedActions = new Set([
  'click',
  'fill',
  'type',
  'press',
  'select',
  'drag',
  'drop',
  'upload',
  'check',
  'paste',
]);
export const observedActions = new Set([...checkedActions, 'navigate', 'reload']);
const requiredLocators = new Set([
  'find',
  'wait',
  'assert',
  'fill',
  'type',
  'select',
  'upload',
  'if',
  'check',
  'paste',
  'scroll_to',
  'open_link',
  ...pointerActions,
]);
const keys = {
  Enter: 'Enter',
  Tab: 'Tab',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Space: ' ',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
};
const keyCodes = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Space: 32,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
};
const keyNames = new Map(Object.keys(keys).map((name) => [name.toLowerCase(), name]));
keyNames.set('esc', 'Escape');
keyNames.set('spacebar', 'Space');
const modifierNames = new Map([
  ['control', 'Control'], ['ctrl', 'Control'], ['alt', 'Alt'], ['shift', 'Shift'],
  ['meta', 'Meta'], ['cmd', 'Meta'], ['command', 'Meta'],
]);

export function normalizeLocatorFields(value, path) {
  if (value.locator === undefined) return value;
  if (value.locators !== undefined) {
    throw new ArgumentError(`Supply only one of ${path}/locator and ${path}/locators.`, {
      field: path + '/locator', hint: 'Use locator for one target or locators for ordered alternatives.',
    });
  }
  const { locator, ...rest } = value;
  return { ...rest, locators: [locator] };
}

function normalizeKey(value) {
  if (typeof value !== 'string') return;
  if (value === ' ') return 'Space';
  const pieces = value.split('+').map((piece) => piece.trim());
  const last = pieces.pop();
  const modifiers = pieces.map((piece) => modifierNames.get(piece.toLowerCase()));
  const key = keyNames.get(last.toLowerCase()) ?? (/^[A-Za-z0-9]$/.test(last) ? last : undefined);
  if (key && modifiers.length <= 3 && modifiers.every(Boolean) && new Set(modifiers).size === modifiers.length)
    return [...modifiers, key].join('+');
}
const extractionModes = new Set(['text', 'links', 'html', 'jsonld']);

export { validateFilePath } from './task-files.mjs';

function validateLocators(list, allowPoint = false, path = '/locators') {
  if (!Array.isArray(list) || list.length < 1 || list.length > 5)
    throw new ArgumentError('Provide one to five locators.', {
      field: path, hint: 'Use locator for one target or locators for ordered alternatives.',
    });
  for (const [index, locator] of list.entries()) {
    const field = `${path}/${index}`;
    if (!locator || typeof locator !== 'object') throw new ArgumentError('Invalid locator.', { field });
    const fields = Object.keys(locator).filter((k) => k !== 'within');
    if (locator.within !== undefined && (typeof locator.within !== 'string' || !locator.within.trim()))
      throw new ArgumentError('Use a nonempty CSS selector for the locator scope.', { field: field + '/within' });
    const validText = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 2000;
    if (
      (fields.length === 1 && ['css', 'text', 'ref', 'label', 'placeholder', 'testId']
        .some((field) => validText(locator[field]))) ||
      (fields.length === 2 && validText(locator.css) && validText(locator.text))
    )
      continue;
    if (
      validText(locator.role) &&
      fields.every((k) => k === 'role' || k === 'name') &&
      (locator.name === undefined || validText(locator.name))
    )
      continue;
    if (
      allowPoint &&
      fields.length === 2 &&
      Number.isFinite(locator.x) &&
      Number.isFinite(locator.y) &&
      locator.x >= 0 &&
      locator.y >= 0
    )
      continue;
    throw new ArgumentError('Use a ref, CSS with optional exact text, exact text, role/name, or a pointer coordinate.', { field });
  }
}

function validateCondition(condition, prefix) {
  for (const field of ['contains', 'state']) {
    if (condition[field] !== undefined && !condition.locators)
      throw new ArgumentError(field + ' requires a locator.', { field: prefix + '/' + field });
  }
  if (condition.state === 'hidden' && condition.contains !== undefined)
    throw new ArgumentError('Cannot verify text on a hidden or absent element.', { field: prefix + '/contains' });
}

function validateStep(step) {
  if (!step || !operations.includes(step.action)) throw new Error('Unknown workflow action.');
  if (
    step.timeoutMs !== undefined &&
    (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 100 || step.timeoutMs > 45000)
  ) {
    throw new Error('timeoutMs must be between 100 and 45000.');
  }
  const { action } = step;
  if (['wait', 'assert', 'if'].includes(action)) validateCondition(step, '');
  if (step.observe !== undefined && !observedActions.has(action))
    throw new ArgumentError('Use observe after navigation or an input action.', { field: '/observe' });
  if (step.urlMatch !== undefined && (!step.urlIs || !['wait', 'assert', 'if'].includes(action)))
    throw new ArgumentError('Use urlMatch with urlIs on a wait, assert or if.', { field: '/urlMatch' });
  if (step.response && !['wait', 'assert'].includes(action))
    throw Error('Use expect.response for actions or response on a wait.');
  if ((step.clicks || step.button) && action !== 'click')
    throw Error('Click options require a click action.');
  if (
    step.clickMode !== undefined &&
    (action !== 'click' || !['auto', 'native', 'dom'].includes(step.clickMode))
  ) {
    throw new Error('Set clickMode to auto, native or dom on click steps.');
  }
  if (
    step.framePath !== undefined &&
    (!Array.isArray(step.framePath) ||
      step.framePath.length > 5 ||
      step.framePath.some((item) => typeof item !== 'string' || !item.trim() || item.length > 2000))
  ) {
    throw new Error('Use up to five iframe selectors.');
  }
  if (action === 'repeat' && (!Number.isInteger(step.count) || step.count < 1 || step.count > 10)) {
    throw new Error('Repeat count must be between one and ten.');
  }
  const directDownload = action === 'download' && step.url !== undefined;
  if (directDownload && (typeof step.url !== 'string' || step.locators !== undefined)) {
    throw new Error('Use either the download URL or a locator.');
  }
  if (
    (!directDownload &&
      !(['wait', 'assert', 'if'].includes(action) && (step.ready || step.urlIs || step.response)) &&
      requiredLocators.has(action)) ||
    step.locators !== undefined
  ) {
    validateLocators(step.locators, pointerActions.has(action));
  }
  if (action === 'drag') validateLocators(step.to, true, '/to');
  if (action === 'navigate' && typeof step.url !== 'string') throw new Error('Provide a URL.');
  if (['fill', 'type'].includes(action) && typeof step.value !== 'string')
    throw new Error('Provide a text value.');
  if (step.contains !== undefined && typeof step.contains !== 'string')
    throw new Error('Text assertions require a string.');
  if (step.expect !== undefined) {
    const expect = step.expect;
    if (
      !checkedActions.has(action) ||
      !expect ||
      typeof expect !== 'object' ||
      Array.isArray(expect) ||
      Object.keys(expect).some(
        (key) => !['locators', 'contains', 'state', 'response', 'urlIs', 'urlMatch', 'ready'].includes(key),
      ) ||
      (expect.contains !== undefined && typeof expect.contains !== 'string')
    ) {
      throw new Error('Use expect.locators and optional expect.contains after an input action.');
    }
    validateCondition(expect, '/expect');
    if (expect.locators) validateLocators(expect.locators, false, '/expect/locators');
    else if (!expect.response && !expect.urlIs && !expect.ready)
      throw Error('Provide a verification condition.');
    if (expect.urlMatch !== undefined && !expect.urlIs)
      throw new ArgumentError('Use urlMatch with expect.urlIs.', { field: '/expect/urlMatch' });
  }
  if (action === 'press' && !step.key)
    throw new ArgumentError('Use a standard key name or a single letter or digit.', {
      field: '/key', hint: 'Examples: Enter, Escape, Space, PageDown, Control+a.',
    });
  if (
    action === 'select' &&
    (!Array.isArray(step.values) ||
      !step.values.length ||
      step.values.some((value) => typeof value !== 'string'))
  ) {
    throw new Error('Provide option values.');
  }
  if (['upload', 'drop'].includes(action)) {
    if (!Array.isArray(step.files) || !step.files.length || step.files.length > 20)
      throw new Error('Provide file paths.');
    step.files.forEach(validateFilePath);
  }
  if (action === 'extract') {
    if (step.mode !== undefined && !extractionModes.has(step.mode))
      throw new Error('Unknown extraction mode.');
    if (Boolean(step.row) !== Boolean(step.fields))
      throw new ArgumentError('Structured extraction requires both row and fields.',
        { field: step.row ? '/fields' : '/row' });
    if (step.row && step.mode !== undefined)
      throw new ArgumentError('Choose structured rows or a document mode.', { field: '/mode' });
  }
  if (action === 'snapshot') {
    const { depth = 8, maxNodes = 100, selector, interactive, since } = step;
    if (
      !Number.isInteger(depth) ||
      depth < 0 ||
      depth > 20 ||
      !Number.isInteger(maxNodes) ||
      maxNodes < 1 ||
      maxNodes > 200
    ) {
      throw new Error('Snapshot depth must be 0–20, with 1–200 output nodes.');
    }
    if (
      selector !== undefined &&
      (typeof selector !== 'string' || !selector.trim() || selector.length > 2000)
    ) {
      throw new Error('Provide a CSS selector up to 2000 characters.');
    }
    if (interactive !== undefined && typeof interactive !== 'boolean')
      throw new Error('interactive must be a boolean.');
    if (since !== undefined && (typeof since !== 'string' || !since.length || since.length > 80)) {
      throw new Error('Provide a snapshot revision up to 80 characters.');
    }
  }
  if (['screenshot', 'screenshot_diff', 'download'].includes(action)) validateFilePath(step.outputPath);
  if (action === 'screenshot_diff') {
    validateFilePath(step.baselinePath);
    if (
      step.tolerance !== undefined &&
      (!Number.isInteger(step.tolerance) || step.tolerance < 0 || step.tolerance > 255)
    ) {
      throw new Error('Screenshot tolerance must be an integer between 0 and 255.');
    }
  }
}

// This function runs in an isolated JavaScript world in the owned tab.
function inspectDocument(input, ...referencedNodes) {
  const { locators, action, contains, value, values, mode, activate } = input;
  const normalize = (text) => (text ?? '').trim().replace(/\s+/g, ' ');
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const selectors = {
    button: 'button,input[type=button],input[type=submit],input[type=reset]',
    link: 'a[href]',
    textbox:
      'input:not([type]),input[type=text],input[type=email],input[type=password],input[type=search],input[type=url],input[type=tel],textarea,[contenteditable=true]',
    combobox: 'select:not([multiple])',
    listbox: 'select[multiple]',
    checkbox: 'input[type=checkbox]',
    radio: 'input[type=radio]',
    heading: 'h1,h2,h3,h4,h5,h6',
    option: 'option',
  };
  const accessibleName = (el) => {
    const labelled = el
      .getAttribute('aria-labelledby')
      ?.split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    const labels = el.labels ? Array.from(el.labels, (label) => label.textContent).join(' ') : '';
    const buttonValue = el.matches('input[type=submit],input[type=button],input[type=reset]') ? el.value : '';
    return normalize(
      el.getAttribute('aria-label') ||
        labelled ||
        labels ||
        el.innerText ||
        buttonValue ||
        el.getAttribute('alt') ||
        el.getAttribute('title'),
    );
  };
  // Scope this cache to one evaluation. A later poll may have new shadow hosts.
  let roots;
  function query(selector) {
    if (!roots) {
      roots = [document];
      for (const root of roots) {
        for (const node of root.querySelectorAll('*')) {
          if (node.shadowRoot) roots.push(node.shadowRoot);
        }
      }
    }
    return roots.flatMap((root) => [...root.querySelectorAll(selector)]);
  }
  function elementAt(x, y) {
    let element = document.elementFromPoint(x, y);
    while (element?.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  }
  const windowRestriction = (el) => {
    const link = el.closest('a[target]');
    const control = el.closest('button,input') || el.closest('label')?.control;
    const target = link?.target || control?.formTarget || control?.form?.target || '';
    if (control?.matches('input[type=file]')) return 'workflow.file_picker';
    if (target && target.toLowerCase() !== '_self') return 'workflow.popup';
  };
  if (action === 'documentState' || (action === 'assert' && (input.urlIs || input.ready))) {
    function normalizedUrl(value) {
      const address = URL.parse(value);
      if (!address || !['https:', 'http:'].includes(address.protocol)) return value;
      if (address.pathname.length > 1) address.pathname = address.pathname.replace(/\/$/, '');
      return address.href;
    }
    const actual = location.href;
    const matchesUrl = !input.urlIs || actual === input.urlIs || (
      input.urlMatch === 'ignore_trailing_slash' && normalizedUrl(actual) === normalizedUrl(input.urlIs)
    );
    const readyState = document.readyState;
    const matched = matchesUrl && (!input.ready || readyState === input.ready ||
      (input.ready === 'interactive' && readyState === 'complete'));
    const observed = { readyState, ...(input.urlIs && { urlMatches: matchesUrl }) };
    if (action === 'documentState') return { matched, ...observed };
    if (!matched) return { issue: 'Document condition not met.', observed };
  }
  if (action === 'rows' || action === 'extract') {
    let scope = document;
    if (input.selector) {
      const matches = document.querySelectorAll(input.selector);
      if (matches.length !== 1) throw Error('Select exactly one extraction region.');
      scope = matches[0];
    }
    function elements(selector) {
      const items = Array.from(scope.querySelectorAll(selector));
      if (scope.matches?.(selector)) items.unshift(scope);
      return items;
    }
    const root = scope === document ? (document.body || document.documentElement) : scope;
    const clipText = value => input.limit === undefined ? value.slice(0, 24000)
      : Array.from(value.slice(0, input.limit * 2)).slice(0, input.limit).join('');
    if (action === 'rows') {
      const matches = scope.querySelectorAll(input.row);
      return {
        source: 'webpage',
        truncated: matches.length > input.limit,
        rows: [...matches].slice(0, input.limit).map((row) =>
          Object.fromEntries(
            Object.entries(input.fields).map(([key, selector]) => {
              const el = selector === ':scope' ? row : row.querySelector(selector);
              return [
                key,
                el && !el.matches('input,textarea,script,style')
                  ? (el.innerText ?? el.textContent ?? '').trim().slice(0, 1000)
                  : null,
              ];
            }),
          ),
        ),
      };
    }
    if (mode === 'jsonld') {
      return {
        items: elements('script[type="application/ld+json"]')
          .slice(0, input.limit ?? 12)
          .map((node) => node.textContent)
          .filter((source) => source.length <= 16000)
          .flatMap((source) => {
            try {
              return [JSON.parse(source)];
            } catch {
              return [];
            }
          }),
      };
    }
    if (mode === 'links') {
      return {
        links: elements('a[href]')
          .filter(el => ['http:', 'https:'].includes(el.protocol))
          .slice(0, input.limit ?? 120)
          .flatMap((el) => {
            const url = new URL(el.href, document.baseURI);
            if (!['http:', 'https:'].includes(url.protocol)) return [];
            return [{ text: normalize(el.innerText).slice(0, 280), url: url.origin + url.pathname }];
          }),
      };
    }
    if (mode === 'html') {
      const omit = 'script,style,template,input,textarea,iframe,object,embed';
      if (root.matches(omit)) return { html: '' };
      const clone = root.cloneNode(true);
      clone.querySelectorAll(omit).forEach((node) => node.remove());
      return { html: clipText(clone.outerHTML) };
    }
    return { text: clipText(root.innerText ?? '') };
  }

  let issue = 'No locator matched an actionable element.';
  let ambiguous;
  let invalidSelector;
  function ownsFocus(el) {
    let current = document.activeElement;
    while (current?.shadowRoot?.activeElement) current = current.shadowRoot.activeElement;
    return el.isConnected && current === el;
  }
  for (const [index, locator] of locators.entries()) {
    if (locator.x !== undefined) {
      if (locator.x >= innerWidth || locator.y >= innerHeight) continue;
      const element = elementAt(locator.x, locator.y);
      if (!element) continue;
      const windowBlock = windowRestriction(element);
      if ((action === 'click' || action === 'download') && windowBlock) return { windowBlock };
      if (action === 'contextmenu') {
        element.dispatchEvent(
          new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, composed: true }),
        );
        return { locatorIndex: index, input: 'dom' };
      }
      if (action === 'linkAddress') {
        const href = element.closest('a[href]')?.href;
        if (href) return { locatorIndex: index, href };
        continue;
      }
      if (activate) {
        (element.closest('a[href],button,[role=button],[role=link]') || element).click();
        return { locatorIndex: index, input: 'dom' };
      }
      return { x: locator.x, y: locator.y, locatorIndex: index };
    }

    let candidates;
    try {
      if (locator.ref) {
        const node = referencedNodes[locator.refIndex];
        candidates =
          node?.isConnected && node.ownerDocument === document && node.nodeType === 1 ? [node] : [];
      } else if (locator.css) {
        candidates = query(locator.css);
        if (locator.text !== undefined)
          candidates = candidates.filter((el) => normalize(el.innerText) === normalize(locator.text));
      }
      else if (locator.testId)
        candidates = query('[data-testid]').filter((el) => el.getAttribute('data-testid') === locator.testId);
      else if (locator.placeholder)
        candidates = query('[placeholder]').filter(
          (el) => el.getAttribute('placeholder') === locator.placeholder,
        );
      else if (locator.label)
        candidates = query('input,select,textarea,button,[aria-label],[aria-labelledby]').filter(
          (el) => accessibleName(el) === normalize(locator.label),
        );
      else if (locator.role) {
        const role = CSS.escape(locator.role);
        candidates = query(
          selectors[locator.role] ? '[role=' + role + '],' + selectors[locator.role] : '[role=' + role + ']',
        ).filter(
          (el) =>
            (!el.getAttribute('role') || el.getAttribute('role') === locator.role) &&
            (locator.name === undefined || accessibleName(el) === normalize(locator.name)),
        );
      } else {
        const matches = query('button,a,summary,label,[role],span,div,p,li,h1,h2,h3,h4').filter(
          (el) => normalize(el.innerText) === normalize(locator.text),
        );
        const interactive = matches.filter((el) =>
          el.matches('button,a,summary,label,[role=button],[role=link]'),
        );
        candidates = interactive.length
          ? interactive
          : matches.filter((el) => !matches.some((child) => child !== el && el.contains(child)));
      }
      if (locator.within) {
        // Parse the scope even when the primary selector has no matches.
        document.documentElement.matches(locator.within);
        candidates = candidates.filter((el) => el.closest(locator.within));
      }
    } catch (error) {
      if (error.name !== 'SyntaxError') throw error;
      invalidSelector ??= index;
      continue;
    }
    if (input.state === 'hidden' && !candidates.some(visible)) return { locatorIndex: index, matched: true };
    const hits = candidates.filter((node) => action === 'upload' || input.inspectFor === 'upload' || visible(node));
    if (hits.length !== 1) {
      if (hits.length > 1) {
        if (action === 'candidateNodes') return hits.slice(0, 3);
        issue = 'A locator matched multiple elements.';
        ambiguous = { locatorIndex: index, count: hits.length };
      }
      continue;
    }
    if (action === 'candidateNodes') return [];
    const el = hits[0];
    if (contains !== undefined && !(el.innerText ?? el.textContent ?? '').includes(contains)) {
      issue = 'The expected text is not present.';
      continue;
    }
    if (action === 'wait' || action === 'assert') {
      const disabled = el.matches(':disabled') || !!el.closest('[aria-disabled=true]');
      const checked =
        typeof el.checked === 'boolean'
          ? el.checked
          : el.hasAttribute('aria-checked')
            ? el.getAttribute('aria-checked') === 'true'
            : null;
      if (
        input.state === 'hidden' ||
        (input.state === 'enabled' && disabled) ||
        (input.state === 'disabled' && !disabled) ||
        (input.state === 'checked' && checked !== true) ||
        (input.state === 'unchecked' && checked !== false)
      )
        continue;
      return { locatorIndex: index, matched: true };
    }
    if (action === 'check') {
      if (!el.matches('input[type=checkbox],input[type=radio]') || el.disabled) continue;
      const dispatched = el.checked !== input.checked;
      if (dispatched) el.click();
      if (el.checked !== input.checked)
        return { blocked: 'The control rejected the requested checked state.', dispatched };
      return { locatorIndex: index, checked: el.checked, dispatched };
    }
    if (action === 'contextmenu') {
      el.dispatchEvent(
        new MouseEvent('contextmenu', {
          button: 2,
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
        }),
      );
      return { locatorIndex: index, input: 'dom' };
    }
    if (action === 'scroll_to') {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return { locatorIndex: index };
    }
    if (action === 'linkAddress') {
      const href = el.closest('a[href]')?.href;
      if (href) return { locatorIndex: index, href };
      continue;
    }
    if (action === 'find') {
      const { x, y, width, height } = el.getBoundingClientRect();
      return {
        locatorIndex: index,
        x,
        y,
        width,
        height,
        enabled: !el.matches(':disabled') && !el.closest('[aria-disabled=true]'),
      };
    }
    if (el.matches(':disabled') || el.closest('[aria-disabled=true]')) continue;
    if (action === 'focus' || action === 'fill' || action === 'type') {
      const inputControl = el.matches(
        'input:not([type=file]):not([type=checkbox]):not([type=radio]),textarea',
      );
      if (action !== 'focus' && ((!inputControl && !el.isContentEditable) || el.readOnly)) continue;
      const rejected = { code: 'VALUE_REJECTED', blocked: 'The control did not accept the requested value.' };
      const expected = el instanceof HTMLTextAreaElement ? value?.replace(/\r\n?/g, '\n') : value;
      if (action === 'fill' && inputControl) {
        // Native controls can silently coerce invalid input to empty. Test a detached copy first.
        const probe = el.cloneNode(false);
        probe.value = value;
        if (probe.value !== expected) return rejected;
      }
      el.focus({ preventScroll: true });
      const moved = { code: 'FOCUS_CHANGED', blocked: 'Focus moved away from the requested target.' };
      if (!ownsFocus(el)) return moved;
      if (action !== 'fill')
        return Promise.resolve().then(() => ownsFocus(el) ? { locatorIndex: index } : moved);
      if (inputControl) {
        const type = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
        Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(el, value);
      } else {
        el.textContent = value;
      }
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (!el.isConnected || (inputControl ? el.value : el.textContent) !== expected)
        return { ...rejected, dispatched: true };
      return { locatorIndex: index, dispatched: true };
    }
    if (action === 'select') {
      if (!(el instanceof HTMLSelectElement) || (!el.multiple && values.length !== 1)) continue;
      const options = [...el.options];
      if (
        !values.every((requested) =>
          options.some((option) => option.value === requested && !option.matches(':disabled')),
        )
      ) {
        issue = 'A requested option is missing or disabled.';
        continue;
      }
      const chosen = new Set(values.map(value =>
        options.find(option => option.value === value && !option.matches(':disabled'))));
      for (const option of options) option.selected = chosen.has(option);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      const selected = [...el.options].filter(option => option.selected);
      const actual = new Set(selected.map(option => option.value));
      if (!el.isConnected || selected.some(option => option.matches(':disabled')) ||
          selected.length !== chosen.size || !values.every(value => actual.has(value)))
        return { code: 'VALUE_REJECTED', blocked: 'The control rejected the selection.', dispatched: true };
      return { locatorIndex: index, dispatched: true };
    }
    if (action === 'upload') {
      if (!el.matches('input[type=file]')) continue;
      return el;
    }
    const windowBlock = windowRestriction(el);
    if ((action === 'click' || action === 'download') && windowBlock) return { windowBlock };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = el.getBoundingClientRect();
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    const hit = elementAt(x, y);
    if (!hit || !el.contains(hit)) {
      issue = 'The target is covered or outside the viewport.';
      continue;
    }
    if (
      activate ||
      (action === 'click' &&
        input.clickMode !== 'native' &&
        document.hidden &&
        el.matches(
          'button,a[href],input[type=button],input[type=submit],input[type=reset],input[type=checkbox],input[type=radio],summary,[role=button],[role=link]',
        ) &&
        typeof el.click === 'function')
    ) {
      el.click();
      return { locatorIndex: index, input: 'dom' };
    }
    return { locatorIndex: index, x, y };
  }
  if (action === 'candidateNodes') return [];
  if (invalidSelector !== undefined)
    return { blocked: 'A locator contains invalid selector syntax.', code: 'INVALID_ARGUMENT', invalidSelector };
  return { issue, ...(ambiguous && { ambiguous }) };
}

async function evaluate(scope, input, returnByValue = true, markDispatch) {
  const { send, frameId } = scope;
  const { executionContextId } = await send('Page.createIsolatedWorld', {
    frameId,
    worldName: 'agent-browser-workflow',
  });
  const refs = input.locators?.filter((locator) => locator.ref) ?? [];
  const canMutate = ['check', 'contextmenu', 'fill', 'select', 'click'].includes(input.action) || input.activate;
  const evaluateInPage = async (method, args) => {
    try {
      if (input.action === 'type' || input.action === 'focus') args.awaitPromise = true;
      // A hidden-tab click can fire synchronously inside this exact evaluation.
      // Discard requests seen during any earlier unsuccessful locator polls.
      if (canMutate) markDispatch?.('starting');
      const response = await send(method, args);
      const output = response.result?.value;
      if (output?.input === 'dom' || output?.dispatched) markDispatch?.('dispatched');
      else if (canMutate && response.exceptionDetails) markDispatch?.('dispatch-attempted');
      return response;
    } catch (error) {
      if (canMutate && !(error instanceof BrowserRestriction)) markDispatch?.('dispatch-attempted');
      throw error;
    }
  };
  let result;
  if (refs.length) {
    const handles = [];
    try {
      const locators = input.locators.map((locator) =>
        locator.ref ? { ...locator, refIndex: refs.indexOf(locator) } : locator,
      );
      for (const { ref } of refs) {
        const backendNodeId = scope.nodeForRef(ref);
        if (!backendNodeId)
          throw new LocatorError(
            'This ref belongs to another or expired snapshot. Take a fresh snapshot for this tab and frame.',
            { code: 'HANDLE_INVALID', hint: 'Take a snapshot of this tab and frame and use a current ref.' },
          );
        const { object } = await send('DOM.resolveNode', { backendNodeId, executionContextId });
        handles.push({ objectId: object.objectId });
      }
      result = await evaluateInPage('Runtime.callFunctionOn', {
        executionContextId,
        functionDeclaration: inspectDocument.toString(),
        arguments: [{ value: { ...input, locators } }, ...handles],
        returnByValue,
      });
    } finally {
      await Promise.allSettled(
        handles
          .filter((h) => h.objectId !== result?.result?.objectId)
          .map((h) => send('Runtime.releaseObject', h)),
      );
    }
  } else {
    result = await evaluateInPage('Runtime.evaluate', {
      contextId: executionContextId,
      expression: '(' + inspectDocument.toString() + ')(' + JSON.stringify(input) + ')',
      returnByValue,
    });
  }
  if (result.exceptionDetails) throw new Error('Could not inspect the document in the current tab.');
  return returnByValue ? result.result.value : result.result;
}

class LocatorError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

async function describeCandidates(scope, locator, inspectFor) {
  if (!scope.candidateRef) return [];
  const { objectId } = await evaluate(scope, { action: 'candidateNodes', locators: [locator], inspectFor }, false);
  if (!objectId) return [];
  const children = [];
  try {
    const { result } = await scope.send('Runtime.getProperties', { objectId, ownProperties: true }, 500);
    for (const item of result) {
      if (/^[0-2]$/.test(item.name) && item.value?.objectId) children.push(item.value.objectId);
    }
    return await Promise.all(children.map(async (id) => {
      const [{ node }, { result: info }] = await Promise.all([
        scope.send('DOM.describeNode', { objectId: id, depth: 0 }, 500),
        scope.send('Runtime.callFunctionOn', {
          objectId: id,
          functionDeclaration: `function () { return {
            role: this.getAttribute('role') || this.localName,
            name: (this.getAttribute('aria-label') || this.innerText || '').trim().slice(0, 120)
          }; }`,
          returnByValue: true,
        }, 500),
      ]);
      const ref = scope.candidateRef(node.backendNodeId);
      return { ...info.value, ...(ref && { ref }) };
    }));
  } finally {
    await Promise.allSettled([objectId, ...children].map((id) =>
      scope.send('Runtime.releaseObject', { objectId: id }, 500),
    ));
  }
}

async function locate(frame, step, deadline, activate = false, markDispatch) {
  let lastIssue;
  let observed;
  let ambiguous;
  let scope;
  do {
    const { action, locators, contains, value, values, clickMode } = step;
    scope = await frame(step.framePath, locators?.find((l) => l.ref)?.ref);
    const target = await evaluate(
      scope,
      {
        action,
        locators,
        contains,
        value,
        values,
        activate,
        clickMode,
        state: step.state,
        urlIs: step.urlIs,
        urlMatch: step.urlMatch,
        ready: step.ready,
        checked: step.checked ?? true,
      },
      action !== 'upload',
      markDispatch,
    );
    if (action === 'upload' && target.subtype === 'node') return { ...target, send: scope.send };
    if (step.action === 'upload' && target.objectId) {
      await scope.send('Runtime.releaseObject', { objectId: target.objectId }).catch(() => {});
    }
    if (target.windowBlock) {
      throw new BrowserRestriction(target.windowBlock, { action, beforeDispatch: true });
    }
    if (target.blocked) {
      if (target.code) throw new LocatorError(target.blocked, {
        code: target.code, locatorIndex: target.invalidSelector,
      });
      throw new Error(target.blocked);
    }
    if (target.locatorIndex !== undefined) {
      return target.x === undefined ? target : { ...target, x: target.x + scope.x, y: target.y + scope.y };
    }
    observed = target.observed;
    lastIssue = target.issue ?? 'No unique file input matched.';
    ambiguous = target.ambiguous;
    if (Date.now() < deadline) await pause(Math.min(120, deadline - Date.now()));
  } while (Date.now() < deadline);
  if (ambiguous) {
    const candidates = await describeCandidates(scope, step.locators[ambiguous.locatorIndex], step.action)
      .catch(() => []);
    throw new LocatorError(lastIssue, {
      code: 'LOCATOR_AMBIGUOUS', ...ambiguous, candidates,
      hint: 'Use a candidate ref or narrow the locator with a surrounding CSS selector.',
    });
  }
  throw new LocatorError(lastIssue, {
    ...(observed && { observed }),
    code: 'LOCATOR_NOT_READY', hint: 'Inspect this frame and refine the locator or wait for the requested state.',
  });
}

async function click(send, { x, y }, button = 'left', clicks = 1) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  for (let count = 1; count <= clicks; count++) {
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button,
      buttons: button === 'right' ? 2 : 1,
      clickCount: count,
    });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: count });
  }
}

async function execute(step, deadline, api, markDispatch) {
  const { frame, navigate, reload, download } = api;
  const action = step.action;
  const dispatch = async (run) => {
    try {
      markDispatch?.('starting');
      const result = await run();
      markDispatch?.('dispatched');
      return result;
    } catch (error) {
      if (!(error instanceof BrowserRestriction)) markDispatch?.('dispatch-attempted');
      throw error;
    }
  };
  const send = (method, params, timeout) => {
    const run = () => api.send(method, params, timeout);
    const writesPage = method.startsWith('Input.') &&
      (params.type !== 'mouseMoved' || action === 'hover');
    return writesPage || method === 'Page.navigate' ? dispatch(run) : run();
  };
  if (action === 'wait' || action === 'assert') return verify(step, deadline, api);
  if (action === 'open_link') {
    const target = await locate(frame, { ...step, action: 'linkAddress' }, deadline);
    const address = api.validateUrl(target.href);
    return dispatch(() => api.openLink(address, step.tabName));
  }
  if (action === 'paste') {
    const value = await api.clipboard(step.clipboard ?? 'task');
    await locate(frame, { ...step, action: 'type' }, deadline);
    await send('Input.insertText', { text: value });
    return { characters: value.length };
  }
  if (action === 'extract' && step.row) {
    return evaluate(await frame(step.framePath), { ...step, action: 'rows', limit: step.limit ?? 50 });
  }
  if (action === 'navigate' || action === 'reload') {
    const result = await dispatch(() => action === 'navigate' ? navigate(step.url, deadline) : reload(deadline));
    if (Date.now() > deadline) throw new LocatorError('Page load timed out.', { code: 'TIMEOUT' });
    return result;
  }
  if (action === 'extract')
    return evaluate(await frame(step.framePath), {
      action, mode: step.mode ?? 'text', selector: step.selector, limit: step.limit,
    });
  if (action === 'snapshot' && step.allFrames) return api.frameSnapshot(step);
  if (action === 'snapshot') {
    const scope = await frame(step.framePath);
    return scope.updateSnapshot(await readSnapshot(scope, step), step.since);
  }
  if (action === 'screenshot' || action === 'screenshot_diff') {
    const { cssVisualViewport } = await send('Page.getLayoutMetrics');
    let { pageX: x, pageY: y, clientWidth: width, clientHeight: height } = cssVisualViewport;
    if (step.selector) {
      const box = await locate(
        frame,
        { action: 'find', locators: [{ css: step.selector }], framePath: step.framePath },
        deadline,
      );
      x += box.x;
      y += box.y;
      width = box.width;
      height = box.height;
    } else if (step.clip) {
      x += step.clip.x;
      y += step.clip.y;
      width = step.clip.width;
      height = step.clip.height;
    }
    if (!(width > 0 && height > 0)) throw new Error('The background tab has no visible viewport.');
    if (width * height > 16_000_000) throw Error('Requested screenshot exceeds 16 megapixels.');
    const { data } = await send(
      'Page.captureScreenshot',
      {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        optimizeForSpeed: true,
        clip: { x, y, width, height, scale: 1 },
      },
      Math.max(100, deadline - Date.now()),
    );
    let bytes = Buffer.from(data, 'base64');
    let legend;
    if (step.mask?.length || step.annotate) {
      const { decorate } = await import('./capture.mjs');
      const scope = await frame(step.framePath);
      const overlay = await api.overlays(scope, step);
      ({ bytes, legend } = decorate(bytes, overlay, {
        x: x - cssVisualViewport.pageX,
        y: y - cssVisualViewport.pageY,
        width,
        height,
      }));
    }
    if (action === 'screenshot_diff') {
      const { writeScreenshotDiff } = await import('./screenshot-diff.mjs');
      return writeScreenshotDiff(step, bytes, { check: api.verifyInteraction });
    }
    await writeFile(step.outputPath, bytes, {
      flag: fileFlags.O_WRONLY | fileFlags.O_CREAT | fileFlags.O_EXCL,
    });
    return { path: step.outputPath, bytes: bytes.length, ...(legend && { legend }) };
  }
  if (action === 'press') {
    if (step.locators) await locate(frame, { ...step, action: 'focus' }, deadline);
    const parts = step.key.split('+');
    const last = parts.pop();
    const modifiers = parts.reduce((mask, part) => mask | { Alt: 1, Control: 2, Meta: 4, Shift: 8 }[part], 0);
    const key = keys[last] ?? last;
    const code = keyCodes[last] ?? key.toUpperCase().charCodeAt(0);
    const text = key.length === 1 ? key : key === 'Enter' ? '\r' : '';
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      windowsVirtualKeyCode: code,
      modifiers,
      text: modifiers ? '' : text,
    });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers, windowsVirtualKeyCode: code });
    return { key: step.key };
  }
  if (action === 'upload' || action === 'drop') {
    for (const path of step.files) {
      await checkFile(path, step.fileCheck);
    }
  }
  if (action === 'download')
    return api.trackDownload(() =>
      verifiedDownload(step.outputPath, step.fileCheck, async (destination) => {
        if (!api.canDownload) {
          const address =
            step.url ?? (await locate(frame, { ...step, action: 'linkAddress' }, deadline)).href;
          const scope = await frame(step.framePath);
          const url = api.validateUrl(address);
          return dispatch(() => api.sessionDownload(scope, url, destination, deadline));
        }
        return download(destination, deadline, async () => {
          if (step.url === undefined) return locate(frame, step, deadline, true, markDispatch);
          const response = await send('Page.navigate', { url: api.validateUrl(step.url) });
          if (!response.isDownload) throw new Error('The URL did not start a browser download.');
        });
      }),
    );
  if (step.button === 'right') return locate(frame, { ...step, action: 'contextmenu' }, deadline, false, markDispatch);
  if (step.clicks === 2) step = { ...step, clickMode: 'native' };
  const target = await locate(
    frame,
    step,
    deadline,
    action === 'click' && (api.canDownload || step.clickMode === 'dom'),
    markDispatch,
  );
  if (action === 'click' && target.input !== 'dom') await click(send, target, step.button, step.clicks);
  if (action === 'hover')
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
  if (action === 'type') await send('Input.insertText', { text: step.value });
  if (action === 'upload') {
    try {
      await dispatch(() => target.send('DOM.setFileInputFiles', { objectId: target.objectId, files: step.files }));
    } finally {
      await target.send('Runtime.releaseObject', { objectId: target.objectId }).catch(() => {});
    }
    return { files: step.files.length };
  }
  if (action === 'find') return target;
  if (action === 'drop') {
    const data = { items: [], files: step.files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await send('Input.dispatchDragEvent', { type, x: target.x, y: target.y, data });
    }
    return { files: step.files.length, locatorIndex: target.locatorIndex };
  }
  if (action === 'drag') {
    const to = await locate(frame, { action, locators: step.to, framePath: step.framePath }, deadline);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: target.x,
      y: target.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    try {
      for (const fraction of [0.25, 0.5, 0.75, 1]) {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          buttons: 1,
          x: target.x + (to.x - target.x) * fraction,
          y: target.y + (to.y - target.y) * fraction,
        });
      }
    } finally {
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left' });
    }
  }
  return { locatorIndex: target.locatorIndex, ...(target.input && { input: target.input }) };
}

async function verify(condition, deadline, api) {
  if (!condition.response && !condition.locators && !condition.urlIs && !condition.ready)
    throw Error('A wait requires an observable condition.');
  if (condition.response) await api.awaitResponse(condition.response, deadline);
  if (!condition.locators && (condition.ready || condition.urlIs)) {
    for (;;) {
      api.verifyInteraction();
      const { matched, ...observed } = await evaluate(await api.frame(condition.framePath), {
        action: 'documentState',
        ready: condition.ready,
        urlIs: condition.urlIs,
        urlMatch: condition.urlMatch,
      });
      if (matched) break;
      if (Date.now() >= deadline) throw new LocatorError('Document condition timed out.', {
        code: 'TIMEOUT', observed, hint: 'Check the current page and refine the expected URL or ready state.',
      });
      await pause(Math.min(80, deadline - Date.now()));
    }
  }
  if (condition.locators) await locate(api.frame, { ...condition, action: 'assert' }, deadline);
  return { matched: true };
}

export async function runSteps(steps, api, resume) {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 30)
    throw new Error('Provide one to thirty steps.');
  function prepare(raw, path, nesting = 0) {
    const step = { ...normalizeLocatorFields(raw, path) };
    if (step.expect && typeof step.expect === 'object' && !Array.isArray(step.expect))
      step.expect = normalizeLocatorFields(step.expect, path + '/expect');
    if (step.action === 'press') step.key = normalizeKey(step.key);
    try {
      validateStep(step);
    } catch (error) {
      let field = error.details?.field ?? '';
      if (raw.locator !== undefined) field = field.replace(/^\/locators\/0(?=\/|$)/, '/locator');
      if (raw.expect?.locator !== undefined)
        field = field.replace(/^\/expect\/locators\/0(?=\/|$)/, '/expect/locator');
      error.details = { ...error.details, field: path + field };
      throw error;
    }
    if (step.action === 'navigate' || (step.action === 'download' && step.url !== undefined))
      api.validateUrl(step.url);
    if (api.canDownload && ['hover', 'type', 'press', 'drag', 'drop'].includes(step.action)) {
      throw new Error('This input requires an ordinary background tab.');
    }
    if (api.canDownload && step.action === 'paste') throw Error('Paste requires an ordinary background tab.');
    if (api.canDownload && (step.clickMode === 'native' || step.clicks === 2))
      throw new Error('Native clicks require an ordinary background tab.');
    if (api.canDownload && ['screenshot', 'screenshot_diff'].includes(step.action)) {
      throw new Error(
        'Use a regular background Chrome tab or headless Edge for screenshots. This disposable Chrome target has no screenshot surface.',
      );
    }
    if (!['if', 'repeat'].includes(step.action)) return step;
    if (
      nesting >= 3 ||
      !Array.isArray(step.steps) ||
      !step.steps.length ||
      step.steps.length > 30 ||
      (step.elseSteps !== undefined &&
        (step.action !== 'if' || !Array.isArray(step.elseSteps) || step.elseSteps.length > 30))
    ) {
      throw new Error('Provide nested steps for the branch or loop, with at most three levels.');
    }
    step.steps = step.steps.map((child, index) => prepare(child, `${path}/steps/${index}`, nesting + 1));
    if (step.elseSteps) step.elseSteps = step.elseSteps.map((child, index) =>
      prepare(child, `${path}/elseSteps/${index}`, nesting + 1),
    );
    return step;
  }
  const prepared = [];
  for (const [index, step] of steps.entries()) {
    try {
      prepared.push(prepare(step, '/steps/' + index));
    } catch (error) {
      return { ok: false, failedStep: index + 1, phase: 'pending', code: 'INVALID_ARGUMENT',
        error: error.message, details: error.details, completed: [] };
    }
  }
  const completed = [];
  api.onPrepared?.();
  const deadline = Date.now() + (resume?.remainingMs ?? 90000);
  let count = resume?.count ?? 0;
  // Resume the original tree. Do not re-evaluate an already chosen branch or
  // flatten nested tails into a new array subject to the 30-step input limit.
  async function sequence(items, path = [], cursor) {
    for (const [index, step] of items.entries()) {
      if (cursor && index + 1 < cursor[0]) continue;
      const at = [...path, index + 1];
      if (cursor && index + 1 === cursor[0]) {
        const [, branch, ...child] = cursor;
        if (step.action === 'if') {
          const failed = await sequence(branch === 'else' ? step.elseSteps : step.steps, [...at, branch], child);
          if (failed) return failed;
        } else if (step.action === 'repeat') {
          for (let iteration = branch; iteration <= step.count; iteration++) {
            const failed = await sequence(step.steps, [...at, iteration], iteration === branch ? child : undefined);
            if (failed) return failed;
          }
        }
        // Leaf at the cursor was already dispatched and verified by the guard.
        continue;
      }
      const entry = { step: at[0], ...(path.length && { location: at }), action: step.action };
      const started = Date.now();
      let phase = 'pending';
      let disarm;
      try {
        if (Date.now() >= deadline || ++count > 200)
          throw new Error('The workflow execution limit was reached.');
        const defaultTimeout = step.action === 'download' ? 30000 : step.action === 'if' ? 250 : 4500;
        const stepDeadline = Math.min(deadline, Date.now() + (step.timeoutMs ?? defaultTimeout));
        if (step.action === 'if') {
          let matched = true;
          try {
            await verify(step, stepDeadline, api);
          } catch (error) {
            if (!(error instanceof LocatorError) ||
                !['LOCATOR_NOT_READY', 'TIMEOUT'].includes(error.details?.code)) throw error;
            matched = false;
          }
          api.verifyInteraction();
          completed.push({ ...entry, result: { matched } });
          const failed = await sequence(matched ? step.steps : (step.elseSteps ?? []), [
            ...at,
            matched ? 'then' : 'else',
          ]);
          if (failed) return failed;
        } else if (step.action === 'repeat') {
          for (let iteration = 1; iteration <= step.count; iteration++) {
            const failed = await sequence(step.steps, [...at, iteration]);
            if (failed) return failed;
          }
          completed.push({ ...entry, result: { iterations: step.count } });
        } else {
          api.startStep?.(step);
          const filter = step.expect?.response ?? step.response;
          if (filter) disarm = await api.armResponse(filter);
          const run = () => execute(step, stepDeadline, api, (outcome) => {
            if (phase === 'dispatched') return;
            if (outcome === 'starting') {
              if (filter) api.beginDispatch();
            } else phase = outcome;
          });
          const needsFocus = step.action === 'type' || step.action === 'paste' ||
            (step.action === 'press' && step.locators);
          const result = needsFocus ? await api.withInputFocus(run) : await run();
          api.verifyInteraction();
          const actionMs = Date.now() - started;
          const detail = { ...entry, result, actionMs, elapsedMs: actionMs };
          completed.push(detail);
          if (step.expect) {
            const verifying = Date.now();
            detail.verified = false;
            try {
              await verify({ ...step.expect, framePath: step.framePath }, stepDeadline, api);
            } catch (error) {
              if (error instanceof BrowserRestriction) throw error;
              throw new LocatorError(`The action completed but verification failed: ${error.message}`, {
                ...error.details, code: 'VERIFICATION_FAILED',
              });
            } finally {
              const now = Date.now();
              detail.verifyMs = now - verifying;
              detail.elapsedMs = now - started;
            }
            api.verifyInteraction();
            detail.verified = true;
          }
          if (step.observe) {
            const observing = Date.now();
            const options = step.observe === true ? {} : step.observe;
            try {
              api.verifyInteraction();
              detail.observation = await execute({
                action: 'snapshot', framePath: step.framePath, interactive: true, maxNodes: 25, ...options,
              }, stepDeadline, api);
            } catch (error) {
              if (error instanceof BrowserRestriction) throw error;
              detail.observationError = 'Could not read the page snapshot. Use snapshot to try the observation again.';
            } finally {
              const now = Date.now();
              detail.observeMs = now - observing;
              detail.elapsedMs = now - started;
            }
          }
        }
      } catch (error) {
        if (phase === 'dispatched' || phase === 'dispatch-attempted')
          api.interrupted?.({ location: at, count, remainingMs: Math.max(0, deadline - Date.now()) });
        return {
          ok: false,
          failedStep: at[0],
          ...(path.length && { location: at }),
          action: step.action,
          phase,
          ...(error.restriction && { restriction: error.restriction }),
          elapsedMs: Date.now() - started,
          lastConfirmed: completed.filter((c) => c.verified !== false).at(-1)?.step ?? 0,
          error: error.message,
          ...(error.details?.code && { code: error.details.code }),
          ...(error.details && { details: error.details }),
          completed,
        };
      } finally {
        if (disarm) await disarm();
      }
    }
  }
  return (await sequence(prepared, [], resume?.location)) ?? { ok: true, completed };
}
