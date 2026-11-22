import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rm, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export class Downloads {
  #pending;

  constructor(stagingRoot) {
    this.stagingRoot = resolve(stagingRoot);
  }

  async configure(connection, contextId) {
    await mkdir(this.stagingRoot, { recursive: true });
    const stagingRoot = await realpath(this.stagingRoot);
    const directory = await mkdtemp(join(stagingRoot, 'agent-browser-download-'));
    try {
      await connection.send('Browser.setDownloadBehavior', {
        behavior: 'deny',
        browserContextId: contextId,
      });
      return directory;
    } catch (error) {
      await this.cleanup(directory);
      throw error;
    }
  }

  async cleanup(directory) {
    const stagingRoot = await realpath(this.stagingRoot);
    const actual = await realpath(directory).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!actual) return;
    if (
      actual !== directory ||
      dirname(actual) !== stagingRoot ||
      !basename(actual).startsWith('agent-browser-download-')
    ) {
      throw new Error('Invalid Agent Chrome download staging directory.');
    }
    await rm(actual, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
  }

  event(method, params) {
    const pending = this.#pending;
    if (!pending) return;
    if (
      method === 'Browser.downloadWillBegin' &&
      pending.frames.has(params.frameId) &&
      !pending.guid &&
      /^[0-9a-f-]{36}$/i.test(params.guid)
    ) {
      pending.guid = params.guid;
      pending.suggestedFilename = params.suggestedFilename;
      return;
    }
    if (method !== 'Browser.downloadProgress' || pending.guid !== params.guid) return;
    pending.tab.downloadProgress = {
      state: params.state === 'completed' ? 'verifying' : params.state,
      receivedBytes: params.receivedBytes,
      totalBytes: params.totalBytes,
    };
    if (params.state === 'completed') pending.resolve();
    if (params.state === 'canceled') pending.reject(new Error('The browser canceled the download.'));
  }

  async capture(connection, tab, destination, deadline, trigger) {
    if (!tab.contextId || !tab.downloadDirectory)
      throw new Error('Open a disposable tab with downloads enabled.');
    if (this.#pending) throw new Error('Another download is already being verified.');
    if (!(await stat(dirname(destination))).isDirectory())
      throw new Error('The output directory does not exist.');
    const existing = await lstat(destination).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) throw new Error('The destination already exists.');
    const { frameTree } = await connection.send('Page.getFrameTree', {}, tab.sessionId);
    const frameIds = (tree) => [tree.frame.id, ...(tree.childFrames ?? []).flatMap(frameIds)];
    const pending = { tab, frames: new Set(frameIds(frameTree)) };
    this.#pending = pending;
    let timer;
    let staged;
    try {
      await connection.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        browserContextId: tab.contextId,
        downloadPath: tab.downloadDirectory,
        eventsEnabled: true,
      });
      const completion = new Promise((resolve, reject) => {
        Object.assign(pending, { resolve, reject });
        timer = setTimeout(
          () => reject(new Error('The download did not finish before the timeout.')),
          Math.max(0, deadline - Date.now()),
        );
      });
      await Promise.all([trigger(), completion]);
      staged = join(tab.downloadDirectory, pending.guid);
      const info = await lstat(staged);
      if (!info.isFile()) throw new Error('The downloaded file could not be verified.');
      await copyFile(staged, destination, constants.COPYFILE_EXCL);
      return { path: destination, bytes: info.size, suggestedFilename: pending.suggestedFilename };
    } catch (error) {
      if (pending.guid) {
        await connection
          .send('Browser.cancelDownload', {
            guid: pending.guid,
            browserContextId: tab.contextId,
          })
          .catch(() => {});
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.#pending = undefined;
      await connection
        .send('Browser.setDownloadBehavior', {
          behavior: 'deny',
          browserContextId: tab.contextId,
        })
        .catch(() => {});
      if (staged) await unlink(staged).catch(() => {});
    }
  }
}

export async function saveSessionResource({ send, frameId }, address, destination, deadline, progress) {
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol))
    throw new Error('Use an HTTP or HTTPS download link for a signed-in tab.');
  const file = await open(destination, 'wx').catch((error) => {
    if (error.code === 'EEXIST') throw new Error('The destination already exists.');
    throw error;
  });
  let written = 0;
  let stream;
  let complete = false;
  try {
    const { resource } = await send(
      'Network.loadNetworkResource',
      {
        frameId,
        url: url.href,
        options: { includeCredentials: true, disableCache: true },
      },
      Math.max(1, deadline - Date.now()),
    );
    stream = resource.stream;
    const status = resource.httpStatusCode;
    if (!resource.success || !stream || !status || status < 200 || status >= 300) {
      throw new Error(
        status
          ? 'The download returned HTTP ' + status + '.'
          : 'Chrome could not load the download resource.',
      );
    }
    for (;;) {
      if (Date.now() >= deadline) throw new Error('The download did not finish before the timeout.');
      const part = await send('IO.read', { handle: stream, size: 196608 });
      const bytes = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8');
      await file.writeFile(bytes);
      written += bytes.length;
      progress?.(written);
      if (part.eof) break;
    }
    await file.close();
    complete = true;
    return { path: destination, bytes: written, status, source: 'current-session' };
  } finally {
    if (stream) await send('IO.close', { handle: stream }).catch(() => {});
    if (!complete) {
      await file.close().catch(() => {});
      await unlink(destination).catch(() => {});
    }
  }
}
