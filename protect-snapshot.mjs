// This hook changes the pinned accessibility serializer in memory on the Playwright server side.
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const target = pathToFileURL(require.resolve('playwright-core/lib/coreBundle')).href;
const original = 'result.children = [element.value];';
const guarded = 'result.children = (element.type === "password" || element.autocomplete?.split(/ +/).some(t => ["one-time-code", "current-password", "new-password"].includes(t))) ? [] : [element.value];';

const hook = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== target) return loaded;
    hook.deregister();
    const source = loaded.source == null ? readFileSync(new URL(url), 'utf8') : Buffer.from(loaded.source).toString('utf8');
    if (!source.includes(guarded) && source.split(original).length !== 2) {
      throw new Error('Review the Playwright accessibility serializer before upgrading the browser backend.');
    }
    return { ...loaded, source: source.replace(original, guarded) };
  },
});
