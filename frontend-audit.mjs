import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
function observeReact() {
  if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__) return;
  const stats = { renderers: [], commits: 0, tree: [], renders: Object.create(null), truncated: false };
  const hook = {
    supportsFiber: true,
    renderers: new Map(),
    inject(renderer) {
      const id = this.renderers.size + 1;
      this.renderers.set(id, renderer);
      stats.renderers.push(String(renderer.version ?? 'unknown').slice(0, 24));
      return id;
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onCommitFiberRoot(id, root) {
      stats.commits++;
      const tree = [],
        queue = [[root.current, 0]];
      let visited = 0;
      while (queue.length && visited++ < 2500) {
        const [fiber, level] = queue.pop(),
          type = fiber.type;
        const name =
          typeof type === 'function'
            ? type.displayName || type.name
            : typeof type === 'object' && type
              ? type.displayName || type.render?.displayName || type.render?.name
              : null;
        if (name && tree.length < 200) {
          const label = String(name).slice(0, 80);
          tree.push({ name: label, depth: level });
          if (
            (fiber.flags & 1 || !fiber.alternate) &&
            (Object.hasOwn(stats.renders, label) || Object.keys(stats.renders).length < 200)
          )
            stats.renders[label] = (stats.renders[label] ?? 0) + 1;
        }
        if (fiber.sibling) queue.push([fiber.sibling, level]);
        if (fiber.child) queue.push([fiber.child, level + (name ? 1 : 0)]);
      }
      stats.truncated = queue.length > 0 || tree.length === 200;
      stats.tree = tree;
    },
  };
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true });
  window.__agentReactSummary = () => ({
    ...stats,
    renders: Object.entries(stats.renders)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 80),
  });
}
export async function prepareAudit(context, requested) {
  if (requested.includes('react')) await context.addInitScript(observeReact);
  if (requested.includes('vitals')) {
    const bundle = await readFile(join(dirname(require.resolve('web-vitals')), 'web-vitals.iife.js'), 'utf8');
    await context.addInitScript({
      content:
        '(()=>{' +
        bundle +
        ';const m=Object.create(null);for(const name of ["CLS","LCP","INP","FCP","TTFB"]){try{webVitals["on"+name](v=>{m[name]={value:v.value,rating:v.rating}},{reportAllChanges:true})}catch{}}window.__agentReadVitals=()=>m;})();',
    });
  }
}
export async function auditPage(page, requested, scope) {
  const report = {};
  if (requested.includes('react'))
    report.react = await page.evaluate(() => window.__agentReactSummary?.() ?? { unavailable: true });
  if (requested.includes('vitals')) {
    const metrics = await page.evaluate(() => window.__agentReadVitals?.() ?? {});
    report.vitals = {
      metrics,
      unobserved: ['CLS', 'LCP', 'INP', 'FCP', 'TTFB'].filter((k) => !metrics[k]),
      source: 'single lab visit',
    };
  }
  if (requested.includes('accessibility')) {
    if (scope && (await page.locator(scope).count()) !== 1)
      throw Error('The audit scope must match exactly one region.');
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
    report.accessibility = await page.evaluate(async (selector) => {
      const result = await window.axe.run(selector || document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'] },
        resultTypes: ['violations', 'incomplete'],
      });
      return {
        engine: result.testEngine.version,
        passes: result.passes.length,
        incomplete: result.incomplete.length,
        violations: result.violations
          .map((v) => ({
            rule: v.id,
            impact: v.impact,
            count: v.nodes.length,
            targets: v.nodes.slice(0, 4).map((n) => n.target),
          }))
          .slice(0, 60),
      };
    }, scope ?? null);
  }
  return report;
}
