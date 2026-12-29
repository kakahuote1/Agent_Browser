export const text = { type: 'string', minLength: 1, maxLength: 2000 };
export const flag = { type: 'boolean' };
export const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
export const list = (items, maxItems, minItems = 0) => ({ type: 'array', minItems, maxItems, items });
export const object = (properties, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});
export const choice = (...values) => ({ type: 'string', enum: values });
export class ArgumentError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

export function validateArguments(check, value, path = '') {
  if (check(value)) return;
  const issue = check.errors[0];
  const parameter = issue.params.additionalProperty ?? issue.params.missingProperty;
  const field = path + issue.instancePath + (parameter ? '/' + parameter : '');
  const expected = issue.params.allowedValues ?? issue.params.allowedValue ?? issue.params.type;
  throw new ArgumentError(`${field || 'Arguments'} ${issue.message}.`, {
    field: field || '/',
    ...(expected !== undefined && { expected }),
    ...(issue.keyword === 'additionalProperties' && { hint: 'Use the fields shown by agent_browser_find for this operation.' }),
  });
}
export const label = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,48}$' };
const coordinate = { type: 'number', minimum: 0, maximum: 32768 };
export const clip = object(
  { x: coordinate, y: coordinate, width: integer(1, 8192), height: integer(1, 8192) },
  ['x', 'y', 'width', 'height'],
);
export const fields = {
  type: 'object',
  minProperties: 1,
  maxProperties: 15,
  propertyNames: label,
  additionalProperties: text,
};
export const responseFilter = object(
  {
    path: text,
    origin: text,
    status: integer(100, 599),
    method: choice('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'),
  },
  ['path'],
);
export const fileCheck = object({
  minBytes: integer(0, 2147483647),
  maxBytes: integer(0, 2147483647),
  extension: text,
  type: choice('png', 'jpeg', 'gif', 'pdf', 'zip', 'utf8'),
  sha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
});
export const taskPolicy = object({
  actions: list({ type: 'string', pattern: '^[a-z_]+(?:\\.[a-z_]+)?$' }, 60, 1),
  outputBytes: integer(1024, 262144),
});
export const device = object({
  preset: choice('desktop', 'mobile', 'tablet'),
  width: integer(240, 3840),
  height: integer(240, 3840),
  scale: { type: 'number', minimum: 0.5, maximum: 4 },
  touch: flag,
  landscape: flag,
  colorScheme: choice('light', 'dark'),
  reducedMotion: choice('reduce', 'no-preference'),
  locale: text,
  timezone: text,
  network: choice('normal', 'offline', 'slow'),
});
const rule = object(
  {
    path: text,
    resourceType: text,
    action: choice('abort', 'mock', 'delay', 'timeout'),
    delayMs: integer(0, 5000),
    status: integer(200, 599),
    body: { type: 'string', maxLength: 32000 },
    contentType: text,
  },
  ['action'],
);
const check = {
  ...object(
    { selector: text, contains: text, state: choice('visible', 'hidden', 'enabled', 'checked'), frame: text },
    ['selector'],
  ),
  if: { properties: { state: { const: 'hidden' } }, required: ['state'] },
  then: { properties: { contains: false } },
};
export const scenarioSchema = object(
  {
    urls: list(text, 2, 1),
    serviceWorkers: choice('block', 'allow'),
    serviceWorkersApproved: {
      ...flag,
      description: 'Set true only after the user explicitly approves Service Workers for this specific isolated scenario in chat.',
    },
    checks: list(check, 30),
    device,
    origins: list(text, 24, 1),
    rules: list(rule, 30),
    audit: list(choice('accessibility', 'react', 'vitals'), 3),
    scope: text,
    outputDirectory: text,
    mask: list(text, 20),
    annotate: list(text, 16),
    keyframes: flag,
    waitMs: integer(0, 3000),
    steps: list(
      object(
        {
          action: choice(
            'click',
            'fill',
            'check',
            'wait',
            'popup',
            'keyframe',
            'rightclick',
            'doubleclick',
            'offline',
            'online',
            'press',
          ),
          key: text,
          selector: text,
          value: { type: 'string', maxLength: 4000 },
          frame: text,
          condition: check,
          response: responseFilter,
        },
        ['action'],
      ),
      40,
    ),
    actions: list(
      choice(
        'click',
        'fill',
        'check',
        'wait',
        'popup',
        'keyframe',
        'rightclick',
        'doubleclick',
        'offline',
        'online',
        'press',
      ),
      11,
      1,
    ),
    fixture: object(
      {
        localStorage: {
          type: 'object',
          maxProperties: 16,
          propertyNames: label,
          additionalProperties: { type: 'string', maxLength: 1000 },
        },
        origin: text,
      },
      ['origin', 'localStorage'],
    ),
  },
  ['urls'],
);
// Each of the 200 executable steps can contribute two paths (screenshot_diff).
export const maxRecipeParameters = 400;
export const parameters = {
  type: 'object',
  maxProperties: maxRecipeParameters,
  propertyNames: label,
  additionalProperties: {
    anyOf: [{ type: 'string', maxLength: 16000 }, { type: 'number' }, flag, list(text, 20)],
  },
};
