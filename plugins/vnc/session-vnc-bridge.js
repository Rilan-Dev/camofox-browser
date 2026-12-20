/**
 * Per-session VNC bridge.
 *
 * The global vnc-watcher (vnc-launcher.js) attaches ONE x11vnc to the whole
 * shared Xvfb display. That is fine for a single supervisor overview, but
 * every session's BrowserContext (see getSession() in server.js) opens its
 * own top-level browser window on that SAME display -- so a single VNC feed
 * shows every session's window overlaid on top of every other one, and
 * "the latest session" visually replaces whichever one a viewer had open.
 *
 * This module gives each session its own independently addressable live
 * view: on attach() it locates that session's specific X11 window and spins
 * up a DEDICATED x11vnc (clipped to just that window via -id) paired with a
 * dedicated websockify instance. The heavy parts (Xvfb, the browser process
 * itself) stay shared; only the VNC *capture* is isolated per session, which
 * is why this scales to many concurrent interactive sessions cheaply.
 *
 * Invariant this module exists to enforce: attaching, detaching, or closing
 * one session's view must never affect any other session's bridge -- there
 * is no shared/global "current" VNC connection here, only a Map keyed by
 * userId.
 */

import { spawn } from './spawn.js';
import { probeVncFrames } from './frame-probe.js';
import net from 'node:net';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WINDOW_LOOKUP_TIMEOUT_MS = 4000;
const WINDOW_LOOKUP_POLL_MS = 120;
const VNC_READY_TIMEOUT_MS = 2500;
const VNC_READY_POLL_MS = 100;
const VNC_PORT_RANGE_START = 16100;
const WS_PORT_RANGE_START = 16300;
const PORT_RANGE_SIZE = 400;
// How long to let a bridge child exit on SIGTERM before SIGKILLing it.
const PROC_KILL_GRACE_MS = 2000;
// How long the tab:created learner waits for a page's X11 window to show up
// before giving up (the window normally already exists by the time the event
// fires, so this only matters for the rare slow-path).
const PAGE_WINDOW_WAIT_MS = 8000;
const PAGE_WINDOW_POLL_MS = 250;

// server.js reaps a tab after TAB_INACTIVITY_MS (default 5 min) with no
// Playwright tool calls, and expires a whole session after SESSION_TIMEOUT_MS
// of no session.lastAccess update -- neither one has any way to know a human
// is watching a tab live over VNC, since watching never calls any of the
// REST endpoints that normally touch those fields. Left alone, a session an
// agent has stopped actively driving gets torn out from under a viewer
// mid-session purely because nobody happened to click anything. While a
// bridge is attached, touch the SAME activity fields the reaper reads --
// directly on the live `session`/`tabState` objects server.js already holds
// (this module receives that exact reference, not a copy) -- often enough
// to always beat the shortest configured inactivity window.
const KEEPALIVE_INTERVAL_MS = 30_000;

// There's no window manager on this Xvfb display, so every session's
// browser window opens "maximized" to the full screen regardless of how
// many sessions exist -- they all land on the exact same on-screen
// rectangle. x11vnc's -id mode has no COMPOSITE extension available on
// this Xvfb build to fall back on for capturing occluded/off-screen window
// content, so it just reads whatever's on top of that shared rectangle:
// only the most-recently-created window was ever visible, every other
// session's feed showed a black screen.
//
// Fix: give each concurrently-attached session its own non-overlapping
// slot in a grid on a much larger virtual screen (camofox.config.json's
// vnc.resolution must be >= GRID_COLS*CELL_WIDTH x GRID_ROWS*CELL_HEIGHT),
// and reposition (never resize) that session's window into its slot before
// spawning x11vnc. Repositioning only -- not resizing -- matters because
// server.js's contextOptions use `viewport: null`, so the OS window's size
// *is* the page's viewport; shrinking it to tile more sessions would change
// what an agent's automation actually sees mid-session. The grid is
// intentionally bounded rather than growing per session (unlike the port
// ranges above) so memory stays predictable regardless of MAX_SESSIONS.
const GRID_COLS = Number(process.env.VNC_GRID_COLS || 4);
const GRID_ROWS = Number(process.env.VNC_GRID_ROWS || 4);
const CELL_WIDTH = Number(process.env.VNC_GRID_CELL_WIDTH || 1920);
const CELL_HEIGHT = Number(process.env.VNC_GRID_CELL_HEIGHT || 1080);

function execFileP(execFileImpl, cmd, args, env) {
  return new Promise((resolve, reject) => {
    execFileImpl(cmd, args, { timeout: 3000, env }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

async function findFreePort(startFrom, taken) {
  for (let p = startFrom; p < startFrom + PORT_RANGE_SIZE; p++) {
    if (taken.has(p)) continue;
    const free = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (free) return p;
  }
  throw new Error(`no free port available starting from ${startFrom}`);
}

/**
 * Marks a session (and every one of its currently-open tabs) as recently
 * used, matching exactly what server.js's own request handlers already do
 * (`session.lastAccess = Date.now()`) and what its per-tab reaper reads
 * (`tabState._lastReaperCheck`) -- so a session/tab being watched live
 * over VNC reads as active to both of server.js's own inactivity checks,
 * without needing server.js to know anything about VNC at all.
 */
function touchSessionActivity(session) {
  session.lastAccess = Date.now();
  if (!session.tabGroups) return;
  const now = Date.now();
  for (const group of session.tabGroups.values()) {
    for (const tabState of group.values()) {
      tabState._lastReaperCheck = now;
    }
  }
}

async function waitForPortOpen(port, timeoutMs, pollMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect({ port, host: '127.0.0.1' }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
    });
    if (ok) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * Pick a real, currently-open tab's Page for this session.
 *
 * session.context.pages() is NOT reliable for this: Playwright/Camoufox
 * contexts commonly carry an extra untracked page (e.g. an initial
 * about:blank opened before the first navigation) that isn't one of the
 * server's own tabs, so pages()[0] can resolve to the wrong X11 window
 * entirely. server.js's own bookkeeping in session.tabGroups (a
 * Map<listItemId, Map<tabId, tabState>>, tabState.page) is the source of
 * truth for "which pages are actually this session's tabs" -- use that
 * first, and only fall back to context.pages() if it's empty.
 */
function pickActivePage(session) {
  // Prefer the page the operator most recently activated in the parent UI.
  // server.js's /tabs/:tabId/activate handler sets session.lastActivatedPage
  // after calling page.bringToFront(). This matters when a session has
  // multiple tabs whose pages live in SEPARATE X11 windows (OAuth popups,
  // "Sign in with Google", etc.) — without this preference, we'd always
  // resolve to the FIRST page in tabGroups (typically the session's original
  // tab), leaving the operator's selected popup window unattached and the
  // VNC framebuffer permanently black.
  if (session.lastActivatedPage && !session.lastActivatedPage.isClosed()) {
    return session.lastActivatedPage;
  }
  if (session.tabGroups) {
    for (const group of session.tabGroups.values()) {
      for (const tabState of group.values()) {
        if (tabState?.page && !tabState.page.isClosed()) return tabState.page;
      }
    }
  }
  const pages = session.context.pages().filter((p) => !p.isClosed());
  return pages[0] ?? null;
}

/** List every NAMED toplevel window on the display (utility/content windows are unnamed and skipped). */
async function listNamedWindows(display, execFileImpl) {
  const env = { ...process.env, DISPLAY: display };
  const idsOut = await execFileP(execFileImpl, 'xdotool', ['search', '--onlyvisible', ''], env);
  const ids = idsOut.trim().split('\n').filter(Boolean);
  const named = [];
  for (const id of ids) {
    try {
      const name = (await execFileP(execFileImpl, 'xdotool', ['getwindowname', id], env)).trim();
      if (name) named.push({ id, name });
    } catch {
      // window closed between search and getwindowname -- skip it
    }
  }
  return named;
}

/**
 * Resolve the X11 window id backing a session's active page.
 *
 * Three layers, in order of trust:
 *
 *   1. LEARNED MAPPING (windowByPage): every server-managed page emits
 *      tab:created, and headed Camoufox opens exactly ONE named toplevel
 *      X11 window per page. The learner (inside createSessionVncBridge)
 *      correlates pages to the newest not-yet-mapped named window at
 *      creation time, when the association is unambiguous -- no title
 *      guessing involved. This is the only layer that is safe when two
 *      sessions sit on the same page (identical window titles), because
 *      the mapping was learned per-page, not per-title.
 *
 *   2. TITLE MATCHING: Firefox names each toplevel window
 *      "<page title> — Camoufox". Matching the live page.title() against
 *      window names is read-only and reliable WHEN the title is unique
 *      among unclaimed windows.
 *
 *   3. Single-unclaimed-candidate: with no title to match on, accept the
 *      one unclaimed window if it is unambiguous.
 *
 * `claimedByOthers` -- the windows other live sessions are already bound
 * to -- is always excluded first, so one session's view can never resolve
 * onto another session's window. Anything still genuinely ambiguous
 * returns null rather than guessing wrong.
 */
async function resolveSessionWindowId(page, display, execFileImpl, log, claimedByOthers = new Set(), windowByPage = null) {
  if (!page) return null;

  const env = { ...process.env, DISPLAY: display };

  // Layer 1: the window learned at tab-creation time. Verified against the
  // live X server (the window may have closed since) and against the page's
  // current title when one is available -- a mismatch means the learned
  // mapping went stale (e.g. a transient probe window was captured), so we
  // fall through to title matching instead of trusting it blindly.
  if (windowByPage) {
    const cachedId = windowByPage.get(page);
    if (cachedId && !claimedByOthers.has(cachedId)) {
      try {
        const name = (await execFileP(execFileImpl, 'xdotool', ['getwindowname', cachedId], env)).trim();
        if (name) {
          const title = await page.title().catch(() => '');
          const consistent = !title || name === title || name.startsWith(`${title} — `) || name === 'Camoufox';
          if (consistent) return cachedId;
          log?.('info', 'learned page window failed title consistency check; falling back to title matching', { cachedId, title, name });
        }
      } catch {
        // window is gone -- fall through to the live lookup below
      }
    }
  }

  const deadline = Date.now() + WINDOW_LOOKUP_TIMEOUT_MS;

  for (;;) {
    const title = await page.title().catch(() => '');
    try {
      const idsOut = await execFileP(execFileImpl, 'xdotool', ['search', '--onlyvisible', ''], env);
      const ids = idsOut.trim().split('\n').filter(Boolean);

      // Only ever consider windows no other session has claimed, and skip
      // unnamed ones (Xvfb has a handful of nameless utility/root windows).
      const candidates = [];
      for (const id of ids) {
        if (claimedByOthers.has(id)) continue;
        try {
          const name = (await execFileP(execFileImpl, 'xdotool', ['getwindowname', id], env)).trim();
          if (name) candidates.push({ id, name });
        } catch {
          // window closed between search and getwindowname -- skip it
        }
      }

      if (title) {
        const titled = candidates.filter((c) => c.name === title || c.name.startsWith(`${title} — `));
        if (titled.length === 1) return titled[0].id;
        // Several unclaimed windows share this title. They can only belong to
        // this session (everyone else's are excluded above), so either is a
        // correct answer -- take the first rather than stalling.
        if (titled.length > 1) return titled[0].id;
      } else if (candidates.length === 1) {
        // No title to match on, but exactly one window is unspoken for, so it
        // is unambiguously this session's.
        return candidates[0].id;
      }
    } catch {
      // xdotool search itself failed -- keep polling
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, WINDOW_LOOKUP_POLL_MS));
  }
}

/**
 * @param {object} opts
 * @param {(msg: string, meta?: object) => void} opts.log - matches server.js's `log(level, msg, meta)`
 * @param {import('node:events').EventEmitter} opts.events - the shared pluginEvents bus
 * @param {() => string | null} opts.getDisplay - returns the shared Xvfb display (e.g. ":99"), or null if not ready
 * @param {boolean} [opts.viewOnly]
 * @param {string | null} [opts.passFile] - x11vnc rfbauth password file, or null for -nopw
 * @param {typeof spawn} [opts.spawnImpl] - injectable for tests; defaults to the real child_process.spawn
 * @param {typeof execFile} [opts.execFileImpl] - injectable for tests; defaults to the real child_process.execFile
 */
export function createSessionVncBridge({
  log,
  events,
  getDisplay,
  viewOnly = false,
  passFile = null,
  spawnImpl = spawn,
  execFileImpl = execFile,
  pageWindowWaitMs = PAGE_WINDOW_WAIT_MS,
  /** Plaintext VNC password, used ONLY by the frame probe to authenticate when the per-session x11vnc runs with -rfbauth (the auth itself still uses passFile). */
  vncPassword = null,
  /** Frame-paint probe implementation; injectable for tests. Pass null to disable probing entirely (not recommended). */
  probeFramesImpl = probeVncFrames,
  /** Overall probe budget per attach, ms. */
  probeTimeoutMs = Number(process.env.VNC_FRAME_PROBE_TIMEOUT_MS || 3500),
}) {
  /** @type {Map<string, { windowId: string, page: object | null, vncProc: import('node:child_process').ChildProcess, wsProc: import('node:child_process').ChildProcess, vncPort: number, wsPort: number, createdAt: number }>} */
  const bridges = new Map();
  const takenPorts = new Set();
  /** In-flight attach() calls, coalesced so concurrent attach requests for the same session don't race-spawn duplicate processes. */
  const pending = new Map();

  // ---------------------------------------------------------------------
  // Page -> X11 window learning.
  //
  // Headed Camoufox opens exactly ONE named toplevel X11 window per Playwright
  // page, and every server-managed page (REST-created tabs AND popup-adopted
  // tabs) emits tab:created the moment it is registered. So at tab:created
  // time the page's window is the NEWEST named window on the display that no
  // other page has been mapped to yet. Learning the mapping at creation time
  // is what makes per-tab live views deterministic even when several sessions
  // sit on the same page (identical "<title> — Camoufox" window names would
  // otherwise make title-based resolution pick another session's window).
  //
  // The mapping is a WeakMap: when a page closes and is GC'd, its entry goes
  // with it. Stale ids can't be resurrected because X never reuses window ids,
  // and resolveSessionWindowId() re-verifies the window still exists (and
  // still title-consistent) before trusting the cache.
  /** @type {WeakMap<object, string>} */
  const windowByPage = new WeakMap();
  /** Window ids already assigned to a page by the learner. */
  const mappedWindowIds = new Set();

  function onTabCreated({ page } = {}) {
    if (!page || typeof page.isClosed !== 'function') return;
    void (async () => {
      try {
        const display = getDisplay();
        if (!display) return;
        const deadline = Date.now() + pageWindowWaitMs;
        for (;;) {
          if (page.isClosed()) return; // page gone -- nothing to map
          const named = await listNamedWindows(display, execFileImpl);
          const unmapped = named.filter((w) => !mappedWindowIds.has(w.id));
          if (unmapped.length > 0) {
            // X window ids increase monotonically with creation, so the
            // highest id is the most recently created window -- the one
            // Firefox just opened for this page.
            const newest = unmapped.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
            mappedWindowIds.add(newest.id);
            windowByPage.set(page, newest.id);
            log?.('info', 'learned page -> x11 window', { windowId: newest.id, name: newest.name });
            return;
          }
          if (Date.now() >= deadline) return;
          await new Promise((r) => setTimeout(r, PAGE_WINDOW_POLL_MS));
        }
      } catch {
        // Best effort only -- title matching still works without the cache.
      }
    })();
  }

  events.on('tab:created', onTabCreated);

  const GRID_SLOTS = GRID_COLS * GRID_ROWS;
  /** userId -> slot index, and the reverse set of slots currently in use. */
  const slotByUserId = new Map();
  const usedSlots = new Set();
  /** Cached geometry (pixel dimensions) of the running Xvfb display. */
  let displayGeometry = null;

  /**
   * Actual pixel dimensions of the running Xvfb screen, via xdotool
   * getdisplaygeometry -- queried once per bridge. Returns null when it
   * cannot be determined; callers then assume the configured grid fits
   * (legacy behaviour).
   */
  async function getDisplayGeometry(display) {
    if (displayGeometry) return displayGeometry;
    try {
      const env = { ...process.env, DISPLAY: display };
      const out = await execFileP(execFileImpl, 'xdotool', ['getdisplaygeometry'], env);
      const match = out.trim().match(/^(\d+)\s+(\d+)$/);
      if (match) {
        displayGeometry = { width: Number(match[1]), height: Number(match[2]) };
        log?.('info', 'vnc display geometry', displayGeometry);
      }
    } catch {
      // xdotool missing or display not ready -- leave null, retry next attach.
    }
    return displayGeometry;
  }

  /**
   * Grid the ACTUAL screen can fit: floor to whole cells, at least 1x1 (a
   * single window on a small screen still captures correctly at the
   * origin). Clamped DOWN from the configured VNC_GRID_* when the running
   * Xvfb is smaller, because a window moved into an off-screen slot is
   * exactly the failure mode that leaves a live viewer with a permanently
   * black canvas while every port/health check stays green: x11vnc's -id
   * capture reads the screen area under the window, and off-screen reads
   * black. `assumed: true` means the geometry could not be verified and the
   * configured grid is trusted as before.
   */
  async function usableGrid(display) {
    const geo = await getDisplayGeometry(display);
    if (!geo) {
      return { cols: GRID_COLS, rows: GRID_ROWS, width: 0, height: 0, assumed: true };
    }
    const cols = Math.max(1, Math.floor(geo.width / CELL_WIDTH));
    const rows = Math.max(1, Math.floor(geo.height / CELL_HEIGHT));
    return { cols, rows, width: geo.width, height: geo.height, assumed: false };
  }

  function allocateSlot(userId, grid) {
    const existing = slotByUserId.get(userId);
    if (existing !== undefined) return existing;
    const capacity = grid.cols * grid.rows;
    for (let i = 0; i < capacity; i++) {
      if (!usedSlots.has(i)) {
        usedSlots.add(i);
        slotByUserId.set(userId, i);
        return i;
      }
    }
    throw Object.assign(
      new Error(
        `no free VNC display slot on the ${grid.width}x${grid.height} screen (fits ${grid.cols}x${grid.rows} cells of ${CELL_WIDTH}x${CELL_HEIGHT}${grid.assumed ? ', display size unverified' : ''}) -- detach another session's live view, raise VNC_RESOLUTION to at least ${GRID_COLS * CELL_WIDTH}x${GRID_ROWS * CELL_HEIGHT}, or shrink VNC_GRID_CELL_*`
      ),
      { statusCode: 503 }
    );
  }

  function releaseSlot(userId) {
    const slot = slotByUserId.get(userId);
    if (slot === undefined) return;
    slotByUserId.delete(userId);
    usedSlots.delete(slot);
  }

  /** Moves windowId to its assigned grid cell (of the USABLE grid, so every slot stays on-screen) so it no longer overlaps any other attached session's window. Never resizes it. */
  async function moveWindowToSlot(windowId, slot, display, grid) {
    const col = slot % grid.cols;
    const row = Math.floor(slot / grid.cols);
    const x = col * CELL_WIDTH;
    const y = row * CELL_HEIGHT;
    const env = { ...process.env, DISPLAY: display };
    await execFileP(execFileImpl, 'xdotool', ['windowmove', windowId, String(x), String(y)], env);
  }

  function releasePorts(vncPort, wsPort) {
    takenPorts.delete(vncPort);
    takenPorts.delete(wsPort);
  }

  /**
   * Stop a bridge child process for good.
   *
   * x11vnc is started with -forever, and in that mode it does NOT exit on
   * SIGTERM -- verified against real leaked processes, which sat there through
   * repeated SIGTERMs and only died on SIGKILL. Sending only SIGTERM (what
   * this code used to do on every detach) is why orphaned x11vnc processes
   * accumulated, each holding an rfbport until the container was restarted.
   * So: ask nicely, then insist.
   */
  function killProc(proc) {
    if (!proc || proc.exitCode !== null) return;
    try { proc.kill('SIGTERM'); } catch { return; }
    setTimeout(() => {
      if (proc.exitCode === null) {
        try { proc.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }, PROC_KILL_GRACE_MS).unref?.();
  }

  /**
   * Kill any x11vnc still bound to `windowId` that this bridge no longer
   * tracks. x11vnc is started with -forever, so it survives its client
   * disconnecting; if the process that owned it went away without a clean
   * detach (server restart, killed websockify partner, crash), it lingers
   * forever holding an rfbport and a slot's worth of memory. Scoped to the
   * one window we are about to attach to, so it can never disturb another
   * session's live bridge.
   */
  async function reapOrphanedVncForWindow(windowId, userId) {
    const live = new Set();
    for (const [otherUserId, entry] of bridges) {
      if (otherUserId !== userId && entry.vncProc && entry.vncProc.pid) live.add(entry.vncProc.pid);
    }
    try {
      const out = await execFileP(execFileImpl, 'pgrep', ['-fa', `x11vnc .*-id ${windowId} `], {});
      for (const line of out.trim().split('\n').filter(Boolean)) {
        const pid = Number(line.split(/\s+/)[0]);
        if (!pid || live.has(pid)) continue;
        try {
          // SIGKILL, not SIGTERM: x11vnc running with -forever does not exit
          // on SIGTERM (verified against the leaked processes this reaper
          // exists to clean up -- they survived repeated SIGTERMs and only
          // went away on SIGKILL). Nothing here needs a graceful shutdown;
          // the process is already orphaned by definition.
          process.kill(pid, 'SIGKILL');
          log('info', 'reaped orphaned x11vnc', { userId, windowId, pid });
        } catch {
          // already gone, or not ours to kill
        }
      }
    } catch {
      // pgrep exits non-zero when nothing matches -- that's the common case
    }
  }

  function isAlive(entry) {
    return !!entry && entry.vncProc.exitCode === null && entry.wsProc.exitCode === null;
  }

  /** Window ids every OTHER live bridge is bound to -- off-limits when resolving this session's window. */
  function claimedWindowIdsExcept(userId) {
    const claimed = new Set();
    for (const [otherUserId, entry] of bridges) {
      if (otherUserId !== userId && entry.windowId) claimed.add(entry.windowId);
    }
    return claimed;
  }

  async function doAttach(userId, session) {
    const display = getDisplay();
    if (!display) {
      throw Object.assign(new Error('VNC display is not ready yet'), { statusCode: 503 });
    }

    const page = pickActivePage(session);

    const existing = bridges.get(userId);
    if (isAlive(existing)) {
      // Reuse the live bridge unless the view it is clipping no longer
      // matches what the operator is looking at:
      //   * the operator switched tabs (session.lastActivatedPage, set by
      //     /tabs/:tabId/activate after page.bringToFront(), now points at a
      //     different page than the one this bridge was resolved from), or
      //   * the page this bridge watches has closed (its X11 window is gone).
      // Without this, every tab of a session showed the FIRST-attached tab's
      // window: switching tabs remounts the viewer and re-calls attach(), but
      // the old code returned the still-alive bridge without ever
      // re-resolving the window id.
      const activated = session.lastActivatedPage && !session.lastActivatedPage.isClosed()
        ? session.lastActivatedPage
        : null;
      const bridgePageGone = existing.page ? existing.page.isClosed() : false;
      const wantsDifferentPage = !!activated && existing.page !== activated;
      if (!bridgePageGone && !wantsDifferentPage) return { wsPort: existing.wsPort };

      if (page && existing.windowId) {
        // Cheap path first: several pages can legitimately share ONE X11
        // window (tabs of the same toplevel). Re-resolve the desired page's
        // window WITHOUT tearing the bridge down; if it is the same window
        // the bridge already clips to, just follow the pointer.
        const claimedByOthers = claimedWindowIdsExcept(userId);
        try {
          const windowId = await resolveSessionWindowId(page, display, execFileImpl, log, claimedByOthers, windowByPage);
          if (windowId && windowId === existing.windowId) {
            existing.page = page;
            log?.('info', 'session vnc bridge follows tab switch within the same window', { userId, windowId });
            return { wsPort: existing.wsPort };
          }
        } catch {
          // resolution failed -- fall through to a full re-attach
        }
      }

      log?.('info', 'session vnc bridge re-attaching to follow tab switch', {
        userId,
        previousWindowId: existing.windowId,
      });
      await doDetach(userId);
    } else if (existing) {
      await doDetach(userId);
    }

    if (!page) {
      throw Object.assign(new Error('No open page for this session'), { statusCode: 503 });
    }

    // Windows other live bridges are bound to are off-limits -- never resolve
    // one session's view onto another session's window.
    const claimedByOthers = claimedWindowIdsExcept(userId);

    const windowId = await resolveSessionWindowId(page, display, execFileImpl, log, claimedByOthers, windowByPage);
    if (!windowId) {
      throw Object.assign(
        new Error('Could not locate a browser window for this session'),
        { statusCode: 503 },
      );
    }

    // Any x11vnc left over from an earlier bridge for this same window would
    // keep holding its rfbport (x11vnc runs with -forever, so it outlives the
    // client that was watching it). Clear those out before spawning a new one
    // -- otherwise repeated attach/detach cycles pile up orphaned processes.
    await reapOrphanedVncForWindow(windowId, userId);

    // Claim (or reuse) this session's grid slot and move its window there --
    // every attach(), not just the first, so a stale position from a prior
    // attach/detach cycle can never linger. The slot grid is CLAMPED to what
    // the actual Xvfb screen fits (see usableGrid): a window moved beyond the
    // screen edge is invisible to x11vnc's -id capture and the live viewer
    // would show a permanently black canvas.
    const grid = await usableGrid(display);
    const slot = allocateSlot(userId, grid);
    try {
      await moveWindowToSlot(windowId, slot, display, grid);
    } catch (err) {
      releaseSlot(userId);
      throw Object.assign(new Error(`could not position this session's window: ${err.message}`), { statusCode: 503 });
    }

    const vncPort = await findFreePort(VNC_PORT_RANGE_START, takenPorts);
    takenPorts.add(vncPort);
    const wsPort = await findFreePort(WS_PORT_RANGE_START, takenPorts);
    takenPorts.add(wsPort);

    const logPath = path.join(os.tmpdir(), `camofox-x11vnc-${userId}.log`);
    const logFd = fs.openSync(logPath, 'a');

    // -nocursor: never send cursor shape/position updates to the client. The
    // X11 cursor never renders anyway (Xvfb -nocursor) and agent input is
    // browser-internal, so a client-side cursor shape would only fake a
    // "second cursor" under the viewer's own pointer. The agent's cursor is
    // the page overlay, streamed in the framebuffer.
    const vncArgs = [
      '-display', display,
      '-id', windowId,
      '-forever', '-shared', '-localhost',
      '-rfbport', String(vncPort),
      '-noxdamage', '-nocursor', '-quiet',
    ];
    if (viewOnly) vncArgs.push('-viewonly');
    if (passFile) vncArgs.push('-rfbauth', passFile);
    else vncArgs.push('-nopw');

    const vncProc = spawnImpl('x11vnc', vncArgs, { stdio: ['ignore', logFd, logFd] });
    fs.closeSync(logFd);

    const vncReady = await waitForPortOpen(vncPort, VNC_READY_TIMEOUT_MS, VNC_READY_POLL_MS);
    if (!vncReady) {
      killProc(vncProc);
      releaseSlot(userId);
      releasePorts(vncPort, wsPort);
      throw Object.assign(new Error('x11vnc did not become ready in time'), { statusCode: 503 });
    }

    const wsProc = spawnImpl('websockify', [`127.0.0.1:${wsPort}`, `127.0.0.1:${vncPort}`], { stdio: 'ignore' });

    // Wait for websockify to be listening before declaring the bridge ready.
    // Without this, the client's WebSocket handshake can hit the port before
    // websockify has bound to it — producing WS 1006 close codes and a
    // reconnect storm that the operator sees as "Connecting to browser…"
    // forever. websockify binds near-instantly in practice, but 'near' is
    // not 'always' under container CPU pressure.
    const wsReady = await waitForPortOpen(wsPort, VNC_READY_TIMEOUT_MS, VNC_READY_POLL_MS);
    if (!wsReady) {
      killProc(vncProc);
      killProc(wsProc);
      releaseSlot(userId);
      releasePorts(vncPort, wsPort);
      throw Object.assign(new Error('websockify did not become ready in time'), { statusCode: 503 });
    }

    // ---- CF-13 runtime integrity gate --------------------------------
    // A healthy RFB handshake proves nothing about pixels: the observed
    // production failure was a viewer showing "Live browser" over a canvas
    // that stayed black forever because the clipped X11 window was
    // off-screen/occluded. Before the ticket reaches the Manager viewer,
    // prove the freshly spawned x11vnc actually delivers TWO sequential
    // painted framebuffer updates. On failure, tear the pair down and fail
    // the attach with an actionable 503 -- the Manager viewer then falls
    // back to the (working) screenshot transport instead of presenting a
    // silently black "live" view.
    let probeEvidence = null;
    if (probeFramesImpl) {
      let probeResult = null;
      try {
        probeResult = await probeFramesImpl(vncPort, { password: vncPassword, timeoutMs: probeTimeoutMs });
      } catch (err) {
        killProc(vncProc);
        killProc(wsProc);
        releaseSlot(userId);
        releasePorts(vncPort, wsPort);
        log('warn', 'session vnc frame probe failed', {
          userId,
          windowId,
          phase: err?.phase,
          error: err?.message ?? String(err),
        });
        throw Object.assign(
          new Error(`live VNC frame probe failed (${err?.phase ?? 'unknown'} phase): ${err?.message ?? String(err)}`),
          { statusCode: 503 }
        );
      }
      const updates = probeResult?.updates ?? 0;
      if (updates < 2 || !probeResult?.painted) {
        killProc(vncProc);
        killProc(wsProc);
        releaseSlot(userId);
        releasePorts(vncPort, wsPort);
        log('warn', 'session vnc framebuffer did not paint', {
          userId,
          windowId,
          updates,
          width: probeResult?.width ?? 0,
          height: probeResult?.height ?? 0,
        });
        throw Object.assign(
          new Error(
            `live VNC framebuffer did not paint (${updates} update(s)${updates ? ', all pixels black' : ' received'}) -- the clipped X11 window is off-screen or occluded; verify the Xvfb screen fits the VNC_GRID cells (VNC_RESOLUTION >= ${GRID_COLS * CELL_WIDTH}x${GRID_ROWS * CELL_HEIGHT})`
          ),
          { statusCode: 503 }
        );
      }
      probeEvidence = {
        width: probeResult.width,
        height: probeResult.height,
        updates: probeResult.updates,
        ms: probeResult.ms ?? 0,
      };
      log('info', 'session vnc frame probe verified painted updates', { userId, windowId, ...probeEvidence });
    }

    touchSessionActivity(session); // don't wait a full KEEPALIVE_INTERVAL_MS for the first tick
    const keepAliveTimer = setInterval(() => touchSessionActivity(session), KEEPALIVE_INTERVAL_MS);

    const entry = { windowId, page, vncProc, wsProc, vncPort, wsPort, keepAliveTimer, probeEvidence, createdAt: Date.now() };
    bridges.set(userId, entry);

    const onExit = (who) => () => {
      const current = bridges.get(userId);
      if (current !== entry) return; // superseded by a newer attach()
      bridges.delete(userId);
      releasePorts(vncPort, wsPort);
      releaseSlot(userId);
      clearInterval(keepAliveTimer);
      log('warn', 'session vnc bridge process exited', { userId, who });
      killProc(entry.vncProc);
      killProc(entry.wsProc);
      events.emit('vnc:session:detached', { userId, reason: `${who}_exited` });
    };
    vncProc.on('exit', onExit('x11vnc'));
    wsProc.on('exit', onExit('websockify'));
    vncProc.on('error', (err) => log('error', 'x11vnc failed to start', { userId, error: err.message }));
    wsProc.on('error', (err) => log('error', 'websockify failed to start', { userId, error: err.message }));

    log('info', 'session vnc attached', { userId, windowId, vncPort, wsPort });
    events.emit('vnc:session:attached', { userId, windowId, frame: probeEvidence });
    return { wsPort };
  }

  async function attach(userId, session) {
    const inFlight = pending.get(userId);
    if (inFlight) return inFlight;
    const p = doAttach(userId, session).finally(() => pending.delete(userId));
    pending.set(userId, p);
    return p;
  }

  async function doDetach(userId) {
    const entry = bridges.get(userId);
    if (!entry) return false;
    bridges.delete(userId);
    releasePorts(entry.vncPort, entry.wsPort);
    releaseSlot(userId);
    clearInterval(entry.keepAliveTimer);
    killProc(entry.vncProc);
    killProc(entry.wsProc);
    log('info', 'session vnc detached', { userId });
    events.emit('vnc:session:detached', { userId, reason: 'explicit' });
    return true;
  }

  async function detach(userId) {
    // If an attach() for this session is still in flight, wait for it to
    // settle first -- otherwise it could finish *after* this detach and
    // leave a live bridge nobody asked for anymore.
    const inFlight = pending.get(userId);
    if (inFlight) {
      try { await inFlight; } catch { /* attach failed on its own -- nothing to detach */ }
    }
    pending.delete(userId);
    return doDetach(userId);
  }

  function status(userId) {
    const entry = bridges.get(userId);
    return {
      attached: isAlive(entry),
      windowId: entry?.windowId ?? null,
      /** Evidence from the frame-paint probe at (re)spawn time: proves the live transport actually painted. */
      frame: entry?.probeEvidence ?? null,
    };
  }

  function detachAll() {
    return Promise.all(Array.from(bridges.keys()).map((userId) => detach(userId)));
  }

  /** Express `server.on('upgrade', ...)` handler for `/vnc-ws/:userId` -- proxies the raw WS to that session's dedicated websockify instance. Never touches any other session's bridge. */
  function handleUpgrade(req, socket, head) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://internal').pathname;
    } catch {
      socket.destroy();
      return;
    }
    const match = pathname.match(/^\/vnc-ws\/([^/]+)\/?$/);
    if (!match) {
      socket.destroy();
      return;
    }
    const userId = decodeURIComponent(match[1]);
    const entry = bridges.get(userId);
    if (!isAlive(entry)) {
      // socket.end so the 404 flushes cleanly (see the ticket-403 note above:
      // write+destroy can RST mid-flush and read as a 502 through proxies).
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }

    const upstream = net.connect(entry.wsPort, '127.0.0.1', () => {
      let headerBlock = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerBlock += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      headerBlock += '\r\n';
      upstream.write(headerBlock);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const cleanup = () => { try { upstream.destroy(); } catch {} try { socket.destroy(); } catch {} };
    upstream.on('error', cleanup);
    socket.on('error', cleanup);
  }

  // Never leak a bridge past the session it belongs to.
  events.on('session:destroyed', ({ userId }) => { detach(userId).catch(() => {}); });
  events.on('server:shutdown', () => { detachAll().catch(() => {}); });

  return { attach, detach, status, handleUpgrade, detachAll };
}
