export function deviceSettings(d = {}) {
  const base = { desktop: [1280, 800, 1], mobile: [390, 844, 3], tablet: [820, 1180, 2] }[
    d.preset ?? 'desktop'
  ];
  let width = d.width ?? base[0],
    height = d.height ?? base[1];
  if (d.landscape && width < height) [width, height] = [height, width];
  return {
    viewport: { width, height },
    deviceScaleFactor: d.scale ?? base[2],
    hasTouch: d.touch ?? (d.preset === 'mobile' || d.preset === 'tablet'),
    colorScheme: d.colorScheme ?? 'light',
    reducedMotion: d.reducedMotion ?? 'no-preference',
    locale: d.locale ?? 'en-US',
    timezoneId: d.timezone ?? 'UTC',
    serviceWorkers: 'block',
    acceptDownloads: false,
  };
}

export async function withDevice(tab, d, send, run) {
  if (!d) return run();
  if (tab.unknownEmulation)
    throw Error('This tab has developer emulation overrides. Use a fresh owned tab for a scoped preset.');
  if (d.network && d.network !== 'normal' && !tab.contextId)
    throw Error('Use a disposable tab or isolated scenario for network simulation.');
  const s = deviceSettings(d);
  const undo = [];
  const apply = async (method, params, reset, defaults) => {
    const prior = tab.overrides?.get(method);
    await send(method, params);
    undo.push(() => send(prior ? method : reset, prior ?? defaults));
  };
  try {
    if (d.preset || d.width || d.height || d.scale || d.landscape !== undefined) {
      const mobile = d.preset === 'mobile' || d.preset === 'tablet';
      const metrics = {
        ...s.viewport,
        deviceScaleFactor: s.deviceScaleFactor,
        mobile,
        dontSetVisibleSize: true,
        screenOrientation: {
          type: d.landscape ? 'landscapePrimary' : 'portraitPrimary',
          angle: d.landscape ? 90 : 0,
        },
      };
      const base = tab.contextId || tab.owner
        ? { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }
        : undefined;
      await apply(
        'Emulation.setDeviceMetricsOverride',
        metrics,
        base ? 'Emulation.setDeviceMetricsOverride' : 'Emulation.clearDeviceMetricsOverride',
        base ?? {},
      );
    }
    if (d.touch !== undefined || d.preset)
      await apply(
        'Emulation.setTouchEmulationEnabled',
        { enabled: s.hasTouch },
        'Emulation.setTouchEmulationEnabled',
        { enabled: false },
      );
    if (d.timezone)
      await apply(
        'Emulation.setTimezoneOverride',
        { timezoneId: d.timezone },
        'Emulation.setTimezoneOverride',
        { timezoneId: '' },
      );
    if (d.locale)
      await apply('Emulation.setLocaleOverride', { locale: d.locale }, 'Emulation.setLocaleOverride', {
        locale: '',
      });
    if (d.colorScheme || d.reducedMotion) {
      const features = [];
      if (d.colorScheme) features.push({ name: 'prefers-color-scheme', value: d.colorScheme });
      if (d.reducedMotion) features.push({ name: 'prefers-reduced-motion', value: d.reducedMotion });
      await apply('Emulation.setEmulatedMedia', { features }, 'Emulation.setEmulatedMedia', { features: [] });
    }
    if (d.network) {
      const normal = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
      await apply(
        'Network.emulateNetworkConditions',
        d.network === 'slow'
          ? { offline: false, latency: 350, downloadThroughput: 150000, uploadThroughput: 75000 }
          : { ...normal, offline: d.network === 'offline' },
        'Network.emulateNetworkConditions',
        normal,
      );
    }
    return await run();
  } finally {
    const failed = [];
    for (const restore of undo.reverse()) {
      try {
        await restore();
      } catch (e) {
        failed.push(e.message);
      }
    }
    if (failed.length)
      throw Error('Could not restore all overrides on owned tab ' + tab.id + ': ' + failed.join(', '));
  }
}
