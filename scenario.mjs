import { BrowserRestriction } from './browser-restrictions.mjs';
import { ArgumentError } from './spec.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareAudit, auditPage } from './frontend-audit.mjs';
import { contactSheet, decorate } from './capture.mjs';
import { writeScreenshotDiff } from './screenshot-diff.mjs';

function http(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw Error('Use an HTTP(S) test URL without credentials.');
  return url;
}
function validateCheck(condition, field) {
  if (condition?.state === 'hidden' && condition.contains !== undefined)
    throw new ArgumentError('Cannot verify text on a hidden or absent element.', { field: field + '/contains' });
}
export function validateScenario(s) {
  if (s.serviceWorkers === 'allow' && (s.origins || s.rules?.length || s.device?.network === 'slow')) {
    throw Error('Service Worker testing requires a scenario without request interception.');
  }
  const metrics = deviceSettings(s.device);
  if (metrics.viewport.width * metrics.viewport.height * metrics.deviceScaleFactor ** 2 > 16000000)
    throw Error('Device viewport exceeds 16 megapixels.');
  const origins = s.origins?.map((value) => {
    const u = http(value);
    if (u.origin !== value) throw Error('Use exact origins with optional port.');
    return value;
  });
  for (const url of s.urls)
    if (origins && !origins.includes(http(url).origin)) throw new BrowserRestriction('scenario.scope', { setting: 'origins' });
    else http(url);
  if (s.fixture && (!origins || !origins.includes(s.fixture.origin)))
    throw Error('Fixture must name an explicitly allowed test origin.');
  if (s.outputDirectory && !isAbsolute(s.outputDirectory)) throw Error('Use an absolute outputDirectory.');
  if (
    (s.keyframes || s.annotate?.length || s.steps?.some((x) => x.action === 'keyframe')) &&
    !s.outputDirectory
  )
    throw Error('Visual artifacts require outputDirectory.');
  for (const [i, condition] of (s.checks ?? []).entries()) validateCheck(condition, '/scenario/checks/' + i);
  for (const [i, step] of (s.steps ?? []).entries()) {
    validateCheck(step.condition, '/scenario/steps/' + i + '/condition');
    if (s.actions && !s.actions.includes(step.action))
      throw new BrowserRestriction('scenario.scope', { setting: 'actions', action: step.action });
    if (!['keyframe', 'offline', 'online'].includes(step.action) && !step.selector)
      throw Error('A scenario step requires a selector.');
    if (step.action === 'press' && !step.key) throw Error('Press requires a key.');
    if (step.action === 'fill' && step.value === undefined) throw Error('Fill requires a value.');
  }
}
import { deviceSettings } from './devices.mjs';
function scopeLocator(page, step) {
  return (step.frame ? page.frameLocator(step.frame) : page).locator(step.selector);
}
// A locator may spend seconds waiting for actionability. Its invocation is not
// the point at which the page actually receives the input.
const inputEvents = {
  click: ['pointerdown'],
  doubleclick: ['pointerdown'],
  rightclick: ['pointerdown'],
  popup: ['pointerdown'],
  check: ['pointerdown'],
  press: ['keydown'],
  fill: ['beforeinput', 'input'],
};
const pageMarkers = new WeakMap();
async function responseGuard(page, locator, step) {
  const events = inputEvents[step.action];
  const requests = new WeakMap();
  const marker = Promise.withResolvers();
  let dispatched = !events;
  let channel;
  if (events) {
    channel = pageMarkers.get(page);
    if (!channel) {
      channel = { name: '__agentInput_' + randomUUID().replaceAll('-', '') };
      await page.exposeBinding(channel.name, (_, id, time) => channel.notify?.(id, time));
      pageMarkers.set(page, channel);
    }
    const id = randomUUID();
    await locator.evaluate((element, { name, id, events }) => {
      const view = element.ownerDocument.defaultView;
      const mark = (event) => {
        if (!event.composedPath().includes(element)) return;
        for (const type of events) view.removeEventListener(type, mark, true);
        void view[name](id, Date.now()).catch(() => {});
      };
      for (const type of events) view.addEventListener(type, mark, true);
    }, { name: channel.name, id, events });
    channel.notify = (token, time) => {
      if (id !== token || dispatched) return;
      dispatched = true;
      marker.resolve(time);
    };
  } else marker.resolve(0);
  const record = (request) => requests.set(request, dispatched);
  page.on('request', record);
  return {
    async match(response) {
      const url = new URL(response.url());
      const f = step.response;
      const request = response.request();
      if (url.pathname !== f.path || (f.origin && url.origin !== f.origin) ||
          (f.status && response.status() !== f.status) || (f.method && request.method() !== f.method))
        return false;
      // Match by request identity, including the start of a redirect chain.
      // Request timings become available on response. A binding can arrive
      // after a very fast request, so also compare the browser's wall clocks.
      const time = await marker.promise;
      if (time === undefined) return false;
      for (let r = request; r; r = r.redirectedFrom()) {
        if (!requests.has(r)) return false;
        const start = r.timing().startTime;
        if (requests.get(r) ? start > 0 && start < time : !(start > time)) return false;
      }
      return true;
    },
    close() {
      page.off('request', record);
      if (channel) channel.notify = undefined;
      marker.resolve();
    },
  };
}
async function check(page, condition) {
  const target = scopeLocator(page, condition);
  if (condition.state === 'hidden') {
    await target.waitFor({ state: 'hidden', timeout: 3500 });
    return;
  }
  await target.waitFor({ state: 'visible', timeout: 3500 });
  const until = Date.now() + 3500;
  for (;;) {
    const state = condition.state;
    if (
      (state !== 'checked' || (await target.isChecked())) &&
      (state !== 'enabled' || (await target.isEnabled())) &&
      (condition.contains === undefined || (await target.innerText()).includes(condition.contains))
    )
      return;
    if (Date.now() >= until) throw Error('Element condition timed out.');
    await delay(70);
  }
}
async function routing(context, s, log) {
  if (!s.origins && !s.rules?.length && s.device?.network !== 'slow') return {};
  let offline = false;
  const allowed = s.origins && new Set(s.origins);
  if (allowed)
    await context.routeWebSocket('**/*', (route) =>
      route.close({ code: 1000, reason: 'Restricted scenario' }),
    );
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    try {
      if (allowed && !allowed.has(url.origin)) {
        log('origin-blocked');
        return await route.abort('blockedbyclient');
      }
      if (offline) return await route.abort('internetdisconnected');
      const rule = s.rules?.find(
        (r) =>
          (!r.path || url.pathname === r.path) &&
          (!r.resourceType || request.resourceType() === r.resourceType),
      );
      if (rule?.delayMs || s.device?.network === 'slow') await delay(rule?.delayMs ?? 350);
      if (rule?.action === 'mock')
        return await route.fulfill({
          status: rule.status ?? 200,
          body: rule.body ?? '',
          contentType: rule.contentType ?? 'text/plain',
        });
      if (rule?.action === 'abort' || rule?.action === 'timeout') {
        log(rule.action);
        return await route.abort(rule.action === 'timeout' ? 'timedout' : 'failed');
      }
      if (allowed) {
        // Validate every redirect before the browser can follow it. Redirects are denied in restricted mode.
        const reply = await route.fetch({ maxRedirects: 0, timeout: 7000 });
        try {
          if (reply.status() >= 300 && reply.status() < 400 && reply.headers().location) {
            log('redirect-blocked');
            return await route.abort('blockedbyclient');
          }
          return await route.fulfill({ response: reply });
        } finally {
          await reply.dispose();
        }
      }
      await route.continue();
    } catch {
      await route.abort().catch(() => {});
    }
  });
  return {
    setOffline: (value) => {
      offline = value;
    },
  };
}
async function runUrl(browser, name, s, url, variant, out) {
  const context = await browser.newContext({
    ...deviceSettings(s.device),
    serviceWorkers: s.serviceWorkers ?? 'block',
  });
  const start = Date.now(),
    // Preserve every planned index on early exits, including for cross-engine comparisons.
    checks = (s.checks ?? []).map((_, i) => ({ index: i + 1, passed: null, notRun: true })),
    timeline = [],
    failures = [],
    messages = [],
    frames = [];
  let capturePhase;
  let currentStep = 0,
    page,
    dispatched = false;
  const limited = (arr, item) => {
    if (arr.length === 32) arr.shift();
    arr.push(item);
  };
  const log = (reason) => limited(failures, { reason });
  const result = { ok: false, variant, checks, timeline, failures, messages };
  async function capture(label) {
    if (!out) return;
    capturePhase = label;
    let image = await page.screenshot({
      animations: 'disabled',
      mask: (s.mask ?? []).map((css) => page.locator(css)),
      // A newly created Windows WebKit desktop can take several seconds to paint its first surface.
      timeout: name === 'webkit' && timeline.length === 0 ? 15000 : 6000,
    });
    if (s.annotate?.length) {
      const boxes = [];
      for (const css of s.annotate) {
        const box = await page
          .locator(css)
          .first()
          .boundingBox({ timeout: 1200 })
          .catch(() => null);
        if (box) boxes.push({ ...box, ref: css });
      }
      const decorated = decorate(image, boxes, { x: 0, y: 0, ...page.viewportSize() });
      image = decorated.bytes;
      result.legend = decorated.legend;
    }
    const path = join(out, variant + '-' + String(timeline.length).padStart(2, '0') + '.png');
    await writeFile(path, image, { flag: 'wx' });
    timeline.push({ label, ms: Date.now() - start, path });
    if (s.keyframes && frames.length < 12) frames.push(path);
    capturePhase = undefined;
    return path;
  }
  try {
    const network = await routing(context, s, log);
    const offline = async (value) => {
      network.setOffline?.(value);
      await context.setOffline(value);
    };
    if (s.fixture)
      await context.addInitScript((f) => {
        if (location.origin === f.origin)
          for (const [k, v] of Object.entries(f.localStorage)) localStorage.setItem(k, v);
      }, s.fixture);
    await prepareAudit(context, s.audit ?? []);
    page = await context.newPage();
    context.setDefaultTimeout(3500);
    context.on('requestfailed', (r) =>
      limited(failures, { type: r.resourceType(), reason: 'requestfailed' }),
    );
    context.on('response', (r) => {
      if (r.status() >= 400) limited(failures, { type: r.request().resourceType(), status: r.status() });
    });
    context.on('console', (m) => {
      if (['warning', 'error'].includes(m.type()))
        limited(messages, { type: m.type(), line: m.location().lineNumber });
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 9000 });
    if (s.device?.network === 'offline') await offline(true);
    if (s.keyframes) await capture('loaded');
    for (const [index, step] of (s.steps ?? []).entries()) {
      currentStep = index + 1;
      dispatched = false;
      const locator = step.selector && scopeLocator(page, step);
      const action = async () => {
        switch (step.action) {
          case 'popup':
          case 'click':
          case 'doubleclick':
          case 'rightclick':
            dispatched = true;
            await locator.click({
              button: step.action === 'rightclick' ? 'right' : 'left',
              clickCount: step.action === 'doubleclick' ? 2 : 1,
            });
            break;
          case 'press':
            dispatched = true;
            await locator.press(step.key);
            break;
          case 'fill':
            dispatched = true;
            await locator.fill(step.value);
            break;
          case 'check':
            dispatched = true;
            await locator.check();
            break;
          case 'wait':
            await check(page, { selector: step.selector, frame: step.frame });
            break;
          case 'keyframe':
            await capture('step-' + currentStep);
            break;
          case 'offline':
          case 'online':
            await offline(step.action === 'offline');
            break;
        }
      };
      const guard = step.response && await responseGuard(page, locator, step);
      let popup;
      try {
        const signals = [];
        if (guard) signals.push(page.waitForResponse(guard.match, { timeout: 3500 }));
        popup = step.action === 'popup' && page.waitForEvent('popup', { timeout: 3500 });
        if (popup) signals.push(popup);
        await Promise.all([...signals, action()]);
      } finally {
        guard?.close();
      }
      if (popup) {
        page = await popup;
        await page.waitForLoadState('domcontentloaded');
      }
      if (step.condition) await check(page, step.condition);
      if (s.keyframes && currentStep < 10 && step.action !== 'keyframe') await capture('step-' + currentStep);
    }
    for (const [i, c] of (s.checks ?? []).entries()) {
      try {
        await check(page, c);
        checks[i] = { index: i + 1, passed: true };
      } catch {
        checks[i] = { index: i + 1, passed: false };
      }
    }
    if (s.waitMs) await delay(s.waitMs);
    if (s.audit?.length) result.audit = await auditPage(page, s.audit, s.scope);
    result.environment = await page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
      touch: navigator.maxTouchPoints,
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      dark: matchMedia('(prefers-color-scheme:dark)').matches,
      reducedMotion: matchMedia('(prefers-reduced-motion:reduce)').matches,
    }));
    result.final = await capture('final');
    result.ok = checks.every((c) => c.passed);
  } catch (error) {
    result.error = String(error.message)
      .split('\n')[0]
      .replace(/https?:\/\/[^\s]+/g, '[url]')
      .slice(0, 260);
    result.failedStep = currentStep;
    if (capturePhase) result.capturePhase = capturePhase;
    result.dispatchAttempted = dispatched;
    if (page) await capture('failure').catch(() => {});
  } finally {
    await context.close();
  }
  if (frames.length) {
    result.sheet = join(out, variant + '-sheet.png');
    await contactSheet(frames, result.sheet);
  }
  return result;
}
export async function runScenario(browser, name, s) {
  validateScenario(s);
  let out;
  if (s.outputDirectory) {
    await mkdir(s.outputDirectory, { recursive: true });
    out = await mkdtemp(join(s.outputDirectory, name + '-'));
  }
  const pages = [];
  for (const [i, url] of s.urls.entries())
    pages.push(await runUrl(browser, name, s, url, 'v' + (i + 1), out));
  let comparison;
  if (pages.length === 2) {
    comparison = {
      checksChanged: pages[0].checks
        .filter((c, i) => c.passed !== pages[1].checks[i]?.passed)
        .map((c) => c.index),
    };
    if (pages.every((p) => p.final))
      comparison.visual = await compareImages(pages[0].final, pages[1].final, join(out, 'versions-diff.png'));
  }
  return { ok: pages.every((p) => p.ok), pages, comparison };
}
export async function compareImages(baselinePath, current, outputPath) {
  try {
    return await writeScreenshotDiff({ baselinePath, outputPath }, await readFile(current));
  } catch (error) {
    return { comparable: false, reason: error.message };
  }
}
