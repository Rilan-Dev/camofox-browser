import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jest } from '@jest/globals';
import { createPluginEvents } from '../../lib/plugins.js';
import { getUserPersistencePaths } from '../../lib/persistence.js';
import { register } from './index.js';

describe('persistence/profile boundary', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'camofox-persistence-boundary-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeContext() {
    return {
      storageState: jest.fn(async ({ path: targetPath }) => {
        await fs.writeFile(
          targetPath,
          JSON.stringify({
            cookies: [{ name: 'sid', value: 'restart-proof', domain: '.example.test', path: '/' }],
            origins: [{
              origin: 'https://example.test',
              localStorage: [{ name: 'marker', value: 'restored' }],
            }],
          }),
        );
      }),
    };
  }

  function makeCtx(events) {
    return {
      events,
      config: {
        cookiesDir: path.join(tmpDir, 'cookies'),
        profileDir: tmpDir,
      },
      log: jest.fn(),
      auth: () => (_req, _res, next) => next(),
      normalizeUserId: (userId) => String(userId),
      safeError: (err) => err.message,
      destroySession: jest.fn(async () => true),
    };
  }

  test('restores the same filesystem profile after plugin re-registration (restart simulation)', async () => {
    const firstEvents = createPluginEvents();
    await register({ delete: jest.fn(), post: jest.fn() }, makeCtx(firstEvents), { profileDir: tmpDir });

    const firstContext = makeContext();
    await firstEvents.emitAsync('session:created', { userId: 'restart-user', context: firstContext });
    await firstEvents.emitAsync('session:destroying', { userId: 'restart-user', reason: 'shutdown' });

    const paths = getUserPersistencePaths(tmpDir, 'restart-user');
    const saved = JSON.parse(await fs.readFile(paths.storageStatePath, 'utf8'));
    expect(saved.cookies[0].value).toBe('restart-proof');

    // Simulate a fresh process/plugin lifecycle using the same filesystem volume.
    const secondEvents = createPluginEvents();
    const secondCtx = makeCtx(secondEvents);
    await register({ delete: jest.fn(), post: jest.fn() }, secondCtx, { profileDir: tmpDir });

    const contextOptions = {};
    await secondEvents.emitAsync('session:creating', {
      userId: 'restart-user',
      contextOptions,
    });

    expect(contextOptions.storageState).toBe(paths.storageStatePath);
    expect(secondCtx.log).toHaveBeenCalledWith(
      'info',
      'restoring persisted storage state',
      expect.objectContaining({ userId: 'restart-user', storageStatePath: paths.storageStatePath }),
    );
  });

  test('durable profile data remains filesystem-owned and metadata is a reference, not browser state', async () => {
    const events = createPluginEvents();
    await register({ delete: jest.fn(), post: jest.fn() }, makeCtx(events), { profileDir: tmpDir });

    const context = makeContext();
    await events.emitAsync('session:created', { userId: 'metadata-user', context });
    await events.emitAsync('session:destroying', { userId: 'metadata-user', reason: 'shutdown' });

    const { storageStatePath, metaPath } = getUserPersistencePaths(tmpDir, 'metadata-user');
    const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));

    expect(meta.userId).toBe('metadata-user');
    expect(meta.storageStatePath).toBe(storageStatePath);
    expect(typeof meta.storageStatePath).toBe('string');
    expect(meta).not.toHaveProperty('storageState');
    expect(meta).not.toHaveProperty('cookies');
    expect(meta).not.toHaveProperty('origins');
  });
});
