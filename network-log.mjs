import { createHmac, randomBytes } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { ArgumentError } from './spec.mjs';

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']);
const resources = new Set([
  'Document',
  'Stylesheet',
  'Image',
  'Media',
  'Font',
  'Script',
  'TextTrack',
  'XHR',
  'Fetch',
  'Prefetch',
  'EventSource',
  'WebSocket',
  'Manifest',
  'SignedExchange',
  'Ping',
  'CSPViolationReport',
  'Preflight',
  'FedCM',
  'Other',
]);
const versions = new Map([
  ['http/1.0', 'HTTP/1.0'],
  ['http/1.1', 'HTTP/1.1'],
  ['h2', 'HTTP/2'],
  ['h3', 'HTTP/3'],
]);
const maxEntries = 500;

function milliseconds(start, end) {
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) * 1000)) : 0;
}

function matches(entry, { hostname, status, statusClass, resourceType }) {
  return (
    (!hostname || entry.hostname === hostname) &&
    (status === undefined || status === entry.status) &&
    (!statusClass || statusClass === Math.floor(entry.status / 100) + 'xx') &&
    (!resourceType || entry.resourceType.toLowerCase() === resourceType.toLowerCase())
  );
}

function parseHostname(value) {
  const input = value.trim();
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(input);
  const address = URL.parse(hasScheme ? input : `https://${input}`);
  if (!input || (!hasScheme && /[/?#\\@]/.test(input)) || !address ||
      !['https:', 'http:'].includes(address.protocol) || address.username || address.password || !address.hostname)
    throw new ArgumentError('Use a hostname, host:port, or HTTP(S) URL without credentials.', {
      field: '/arguments/hostname', hint: 'For example, example.com or https://example.com:8443.',
    });
  return address.hostname.toLowerCase();
}

function harEntry({
  startedDateTime,
  tookMs,
  waitMs,
  method,
  url,
  protocol,
  status,
  mimeType,
  resourceType,
  resourceId,
  failed,
}) {
  return {
    startedDateTime,
    time: tookMs,
    request: {
      method,
      url,
      httpVersion: protocol,
      headers: [],
      cookies: [],
      queryString: [],
      headersSize: -1,
      bodySize: -1,
    },
    response: {
      status,
      statusText: STATUS_CODES[status] ?? '',
      httpVersion: protocol,
      headers: [],
      cookies: [],
      content: { size: 0, mimeType },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
    },
    cache: {},
    timings: { send: 0, wait: waitMs, receive: tookMs - waitMs },
    _resourceId: resourceId,
    _resourceType: resourceType,
    _failed: failed,
  };
}

export class NetworkLog {
  #key = randomBytes(32);
  #inFlight = new Map();
  #entries = [];
  #dropped = 0;
  recording = true;

  #response(item, response, timestamp, type) {
    if (!item) return;
    item.status =
      Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
        ? response.status
        : 0;
    item.protocol = versions.get(response.protocol) ?? '';
    const mime = typeof response.mimeType === 'string' ? response.mimeType.split(';')[0] : '';
    item.mimeType = /^[a-z0-9!#$&^_.+-]{1,80}\/[a-z0-9!#$&^_.+-]{1,100}$/i.test(mime)
      ? mime
      : 'application/octet-stream';
    item.resourceType = resources.has(type) ? type : item.resourceType;
    item.responseAt = timestamp;
  }

  #finish(id, timestamp, failed = false) {
    const item = this.#inFlight.get(id);
    if (!item) return;
    this.#inFlight.delete(id);
    const { startAt, responseAt, ...entry } = item;
    const tookMs = milliseconds(startAt, timestamp);
    if (this.#entries.length === maxEntries) {
      this.#entries.shift();
      this.#dropped++;
    }
    this.#entries.push({
      ...entry,
      tookMs,
      waitMs: responseAt === undefined ? tookMs : Math.min(tookMs, milliseconds(startAt, responseAt)),
      failed,
    });
  }

  observe(method, params, sessionId) {
    if (!this.recording) return;
    const id = sessionId + '/' + params.requestId;
    if (method === 'Network.requestWillBeSent') {
      if (params.redirectResponse) {
        this.#response(this.#inFlight.get(id), params.redirectResponse, params.timestamp, params.type);
        this.#finish(id, params.timestamp);
      }
      const url = URL.parse(params.request.url);
      if (!url || !['http:', 'https:'].includes(url.protocol)) return;
      this.#inFlight.delete(id);
      if (this.#inFlight.size === maxEntries) {
        this.#inFlight.delete(this.#inFlight.keys().next().value);
        this.#dropped++;
      }
      const when = new Date(params.wallTime * 1000);
      if (!Number.isFinite(when.valueOf())) return;
      this.#inFlight.set(id, {
        startedDateTime: when.toISOString(),
        startAt: params.timestamp,
        method: methods.has(params.request.method) ? params.request.method : 'OTHER',
        url: url.origin + '/',
        hostname: url.hostname,
        resourceId: createHmac('sha256', this.#key)
          .update(url.origin + url.pathname)
          .digest('hex')
          .slice(0, 16),
        resourceType: resources.has(params.type) ? params.type : 'Other',
        status: 0,
        protocol: '',
        mimeType: 'application/octet-stream',
      });
    } else if (method === 'Network.responseReceived') {
      this.#response(this.#inFlight.get(id), params.response, params.timestamp, params.type);
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      this.#finish(id, params.timestamp, method === 'Network.loadingFailed');
    }
  }

  stop() {
    this.recording = false;
    this.#dropped += this.#inFlight.size;
    this.#inFlight.clear();
    return this.status();
  }

  status() {
    return {
      recording: this.recording,
      count: this.#entries.length,
      pending: this.#inFlight.size,
      dropped: this.#dropped,
    };
  }

  list(filter) {
    const hostname = filter.hostname === undefined ? undefined : parseHostname(filter.hostname);
    const applied = { ...filter, hostname };
    const entries = this.#entries.filter((entry) => matches(entry, applied));
    return { ...this.status(), ...(hostname && { hostname }), matches: entries.length,
      entries: entries.slice(-(filter.limit ?? 100)) };
  }

  async export({ outputPath, ...filter }) {
    const { entries, ...status } = this.list({ ...filter, limit: filter.limit ?? maxEntries });
    const archive = {
      log: {
        version: '1.2',
        creator: { name: 'agent_browser', version: '1' },
        comment:
          'Metadata only. URLs contain only the origin. Paths are represented by capture-local opaque IDs.',
        entries: entries.map(harEntry),
      },
    };
    await writeFile(outputPath, JSON.stringify(archive, null, 2), { flag: 'wx' });
    return { ...status, path: outputPath, exported: entries.length };
  }
}
