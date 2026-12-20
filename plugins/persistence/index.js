/**
 * Persistence plugin for camofox-browser.
 *
 * Saves and restores per-user browser storage state (cookies + localStorage
 * + IndexedDB) across session restarts using Playwright's storageState API.
 *
 * Configuration (camofox.config.json):
 *   {
 *     "plugins": {
 *       "persistence": {
 *         "enabled": true,
 *         "profileDir": "/data/profiles",
 *         "indexedDB": true
 *       }
 *     }
 *   }
 *
 * The profile directory can also be set via environment variable:
 *   CAMOFOX_PROFILE_DIR=/data/profiles
 *
 * Each userId gets a deterministic SHA256-hashed subdirectory under profileDir.
 * Storage state is checkpointed on cookie import, session close, and shutdown.
 * On session creation, saved state is restored into the new Playwright context
 * via the session:creating hook (mutates contextOptions.storageState).
 *
 * indexedDB (default: false): opt in to capturing all serializable IndexedDB
 * records in storageState(). This can preserve IndexedDB-backed logins, but
 * may make snapshots significantly larger and checkpoints slower.
 */

import fs from 'node:fs/promises';
import {
  getUserPersistencePaths,
  loadPersistedStorageState,
  persistStorageState,
} from '../../lib/persistence.js';
import { importBootstrapCookies } from '../../lib/cookies.js';

async function removeIfExists(p) {
  try {
    await fs.unlink(p);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

export async function register(app, ctx, pluginConfig = {}) {
  const { events, config, log } = ctx;

  // Resolve profileDir: env var > plugin config > global config default (~/.camofox/profiles)
  const profileDir = process.env.CAMOFOX_PROFILE_DIR || pluginConfig.profileDir || config.profileDir;
  if (!profileDir) {
    log('warn', 'persistence plugin: no profileDir configured, plugin disabled');
    return;
  }

  // IndexedDB capture is opt-in because it may persist large amounts of
  // application data and make checkpoints significantly slower.
  const indexedDB = pluginConfig.indexedDB === true;
  ctx.persistenceStorageStateOptions = indexedDB ? { indexedDB: true } : undefined;

  const logger = {
    warn: (msg, fields = {}) => log('warn', msg, fields),
  };

  log('info', 'persistence plugin enabled', { profileDir, indexedDB });

  // Track active sessions and serialize checkpoints per user. Resetting users
  // skip new checkpoints until their live context and saved state are gone.
  const activeSessions = new Map(); // userId -> context
  const checkpointPromises = new Map(); // userId -> latest queued checkpoint
  const resettingUsers = new Set();

  /**
   * Checkpoint storage state to disk for a userId.
   */
  async function checkpoint(userId, context, reason, storageState) {
    if ((!context && !storageState) || resettingUsers.has(userId)) return;

    const previous = checkpointPromises.get(userId) || Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      if (resettingUsers.has(userId)) return;
      const result = await persistStorageState({
        profileDir,
        userId,
        context,
        storageState,
        logger,
        indexedDB,
      });
      if (result.persisted) {
        log('info', 'storage state persisted', { userId, reason, path: result.storageStatePath });
      }
      return result;
    });
    checkpointPromises.set(userId, current);
    try {
      return await current;
    } finally {
      if (checkpointPromises.get(userId) === current) checkpointPromises.delete(userId);
    }
  }

  // --- Lifecycle hooks ---

  // Before session context is created: inject storageState if we have one saved
  events.on('session:creating', async ({ userId, contextOptions }) => {
    if (resettingUsers.has(userId)) return;
    const storageStatePath = await loadPersistedStorageState(profileDir, userId, logger);
    if (storageStatePath) {
      contextOptions.storageState = storageStatePath;
      log('info', 'restoring persisted storage state', { userId, storageStatePath });
    }
  });

  // After session is created: import bootstrap cookies if no persisted state,
  // and track the context for later checkpointing
  events.on('session:created', async ({ userId, context }) => {
    activeSessions.set(userId, context);

    // If no persisted state was restored, try bootstrap cookies
    const existingState = await loadPersistedStorageState(profileDir, userId, logger);
    if (!existingState) {
      const result = await importBootstrapCookies({
        cookiesDir: config.cookiesDir,
        context,
        logger,
      });
      if (result.imported > 0) {
        log('info', 'bootstrap cookies imported', { userId, count: result.imported, source: result.source });
        await checkpoint(userId, context, 'bootstrap_cookies');
      }
    }
  });

  // On cookie import: checkpoint
  events.on('session:cookies:import', async ({ userId }) => {
    const context = activeSessions.get(userId);
    if (context) {
      await checkpoint(userId, context, 'cookie_import');
    }
  });

  // When another plugin exports storage state, persist that exact snapshot so
  // the browser is serialized only once and the exported/checkpointed data match.
  events.on('session:storage:export', async ({ userId, storageState }) => {
    if (storageState) {
      await checkpoint(userId, undefined, 'storage_export', storageState);
    }
  });

  // On session destroying (pre-close): checkpoint while context is still alive
  events.on('session:destroying', async ({ userId, reason }) => {
    const context = activeSessions.get(userId);
    if (context) {
      if (reason !== 'storage_reset') {
        await checkpoint(userId, context, reason).catch(() => {});
      }
      activeSessions.delete(userId);
    }
  });

  // On session destroyed (post-close): cleanup tracking if not already done
  events.on('session:destroyed', async ({ userId }) => {
    activeSessions.delete(userId);
  });

  // On shutdown: checkpoint all remaining sessions
  events.on('server:shutdown', async () => {
    for (const [userId, context] of activeSessions) {
      await checkpoint(userId, context, 'shutdown').catch(() => {});
    }
    activeSessions.clear();
  });

  app.delete('/sessions/:userId/storage_state', ctx.auth(), async (req, res) => {
    const userId = ctx.normalizeUserId(req.params.userId);
    if (resettingUsers.has(userId)) {
      return res.status(409).json({ error: 'storage state reset already in progress' });
    }

    resettingUsers.add(userId);
    try {
      const clearedLive = await ctx.destroySession(userId, { reason: 'storage_reset' });
      await checkpointPromises.get(userId)?.catch(() => {});

      const { storageStatePath, metaPath } = getUserPersistencePaths(profileDir, userId);
      const removedPersisted = await removeIfExists(storageStatePath);
      await removeIfExists(metaPath);

      log('info', 'session storage state reset', {
        reqId: req.reqId,
        userId,
        clearedLive,
        removedPersisted,
      });
      res.json({ ok: true, userId, clearedLive, removedPersisted });
    } catch (err) {
      log('error', 'storage state reset failed', { reqId: req.reqId, userId, error: err.message });
      res.status(500).json({ error: ctx.safeError(err) });
    } finally {
      resettingUsers.delete(userId);
    }
  });

  // --- Cross-session OAuth/login inheritance ---
  //
  // POST /sessions/:userId/inherit { fromUserId }
  //
  // Copies another user's persisted storage state (cookies + localStorage)
  // onto THIS user, so a restored/new session can reuse logins completed in
  // a previous session (e.g. Google OAuth finished in agent-309, reused by
  // its successor agent-313 after a crash-restore).
  //
  // What it does:
  //   1. Loads the source user's storage-state.json from disk.
  //   2. Persists it into the TARGET user's hashed profile dir (so the very
  //      next session:creating hook restores it into the new context).
  //   3. If the target user has an ACTIVE live session, immediately imports
  //      the cookies into the running context too (context.addCookies) — the
  //      operator sees the login without restarting the session.
  //
  // Cookies are the critical auth carriers (Google SID/SAPISID/__Secure-*,
  // LinkedIn li_at/bcookie). localStorage origins are persisted to disk for
  // the next restart but cannot be injected into a live context without a
  // page on that origin — acceptable tradeoff.
  app.post('/sessions/:userId/inherit', ctx.auth(), async (req, res) => {
    const userId = ctx.normalizeUserId(req.params.userId);
    const fromUserId = ctx.normalizeUserId(req.body?.fromUserId);

    if (!fromUserId) {
      return res.status(400).json({ error: 'Missing "fromUserId" in request body' });
    }
    if (fromUserId === userId) {
      return res.status(400).json({ error: 'Cannot inherit from the same userId' });
    }

    try {
      // 1) Load the source state from disk.
      const { storageStatePath: fromPath } = getUserPersistencePaths(profileDir, fromUserId);
      let sourceState;
      try {
        sourceState = JSON.parse(await fs.readFile(fromPath, 'utf8'));
      } catch (err) {
        if (err?.code === 'ENOENT') {
          return res.status(404).json({
            error: `No persisted storage state for ${fromUserId}`,
            fromUserId,
          });
        }
        throw err;
      }
      if (!sourceState || !Array.isArray(sourceState.cookies)) {
        return res.status(422).json({ error: 'Source storage state is malformed (no cookies array)' });
      }

      // 2) Persist the source state into the target's profile dir.
      //    This makes the NEXT session for this user start logged-in.
      const result = await persistStorageState({
        profileDir,
        userId,
        storageState: sourceState,
        logger,
        indexedDB,
      });
      if (!result.persisted) {
        return res.status(500).json({ error: 'Failed to persist inherited storage state', detail: result.reason });
      }

      // 3) Live-import cookies if the target session is running right now.
      let liveImported = 0;
      const context = activeSessions.get(userId);
      if (context) {
        try {
          // Playwright storageState cookies are already in addCookies format.
          await context.addCookies(sourceState.cookies);
          liveImported = sourceState.cookies.length;
          log('info', 'inherited cookies imported into live session', {
            reqId: req.reqId,
            userId,
            fromUserId,
            count: liveImported,
          });
        } catch (err) {
          // Live import is best-effort — the on-disk copy already succeeded,
          // so the login survives the next session restart regardless.
          log('warn', 'live cookie import failed during inherit', {
            reqId: req.reqId,
            userId,
            fromUserId,
            error: err.message,
          });
        }
      }

      log('info', 'storage state inherited', {
        reqId: req.reqId,
        userId,
        fromUserId,
        cookieCount: sourceState.cookies.length,
        originCount: Array.isArray(sourceState.origins) ? sourceState.origins.length : 0,
        liveImported,
        path: result.storageStatePath,
      });

      res.json({
        ok: true,
        userId,
        fromUserId,
        cookieCount: sourceState.cookies.length,
        originCount: Array.isArray(sourceState.origins) ? sourceState.origins.length : 0,
        liveImported,
        storageStatePath: result.storageStatePath,
      });
    } catch (err) {
      log('error', 'storage state inherit failed', {
        reqId: req.reqId,
        userId,
        fromUserId,
        error: err.message,
      });
      res.status(500).json({ error: ctx.safeError(err) });
    }
  });

  log('info', 'persistence plugin: registered POST /sessions/:userId/inherit');
  log('info', 'persistence plugin: registered DELETE /sessions/:userId/storage_state');
}
