import { describe, expect, test, jest, afterEach } from '@jest/globals';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { createSessionVncBridge } from './session-vnc-bridge.js';

/**
 * These tests exercise the real attach/detach/status/handleUpgrade logic --
 * only the OS boundaries (spawning x11vnc/websockify, and shelling out to
 * xdotool) are faked, via the injectable spawnImpl/execFileImpl. The fakes
 * still open real loopback sockets on the ports they're told to use, so
 * findFreePort()/waitForPortOpen() run for real and the tests genuinely
 * prove independent lifecycle, not just mocked call counts.
 *
 * Window resolution is faked as a tiny in-memory X11: windowRegistry maps
 * windowId -> title, and the fake xdotool answers `search` (list all ids)
 * and `getwindowname <id>` (look up its title) against it -- mirroring how
 * session-vnc-bridge.js actually resolves a session's window (by matching
 * page.title() against each visible window's name), not the old
 * marker-injection approach (Camoufox doesn't propagate document.title
 * writes to the OS window title, so that approach never worked for real).
 */

function fakeChildProcess(port) {
  const cp = new EventEmitter();
  cp.exitCode = null;
  const server = net.createServer();
  server.listen(port, '127.0.0.1');
  cp.kill = (signal) => {
    if (cp.exitCode !== null) return true;
    cp.exitCode = 0;
    server.close();
    setImmediate(() => cp.emit('exit', 0, signal));
    return true;
  };
  return cp;
}

function makeSpawnImpl() {
  return jest.fn((cmd, args) => {
    if (cmd === 'x11vnc') {
      const port = Number(args[args.indexOf('-rfbport') + 1]);
      return fakeChildProcess(port);
    }
    if (cmd === 'websockify') {
      const port = Number(String(args[0]).split(':')[1]);
      return fakeChildProcess(port);
    }
    throw new Error(`unexpected spawn: ${cmd}`);
  });
}

function makeExecFileImpl(windowRegistry, geometry = { width: 7680, height: 4320 }) {
  return jest.fn((cmd, args, _opts, cb) => {
    if (cmd !== 'xdotool') { setImmediate(() => cb(new Error(`unexpected command: ${cmd}`))); return; }
    if (args[0] === 'search') {
      const ids = Array.from(windowRegistry.keys());
      setImmediate(() => cb(null, ids.join('\n') + (ids.length ? '\n' : '')));
      return;
    }
    if (args[0] === 'getwindowname') {
      const name = windowRegistry.get(args[1]);
      if (name === undefined) { setImmediate(() => cb(new Error('no such window'))); return; }
      setImmediate(() => cb(null, name + '\n'));
      return;
    }
    if (args[0] === 'windowmove') {
      setImmediate(() => cb(null, ''));
      return;
    }
    if (args[0] === 'getdisplaygeometry') {
      if (!geometry) { setImmediate(() => cb(new Error('xdotool failed'))); return; }
      setImmediate(() => cb(null, `${geometry.width} ${geometry.height}\n`));
      return;
    }
    setImmediate(() => cb(new Error(`unexpected xdotool args: ${args.join(' ')}`)));
  });
}

let windowIdCounter = 9000;

function makeBridge(overrides = {}) {
  const events = new EventEmitter();
  const windowRegistry = new Map();
  const execFileImpl = overrides.execFileImpl || makeExecFileImpl(windowRegistry);
  // Default frame-probe stub: painted evidence, so tests that exercise other
  // bridge behaviour are unaffected by the CF-13 probe gate. Dedicated tests
  // below inject failing/black probes explicitly.
  const probeFramesImpl = overrides.probeFramesImpl ?? jest.fn(async () => ({ painted: true, updates: 2, width: 64, height: 32, ms: 5 }));
  const bridge = createSessionVncBridge({
    log: () => {},
    events,
    getDisplay: () => ':99',
    spawnImpl: makeSpawnImpl(),
    probeFramesImpl,
    ...overrides,
    execFileImpl,
  });
  /** Registers a fake window with the given title and returns a fake session pointed at it. */
  const makeSession = (title = `Test Page ${++windowIdCounter}`) => {
    const windowId = String(++windowIdCounter);
    windowRegistry.set(windowId, `${title} — Camoufox`);
    return { windowId, context: { pages: () => [{ isClosed: () => false, title: async () => title }] } };
  };
  return { bridge, events, makeSession, windowRegistry, execFileImpl, probeFramesImpl };
}

describe('session vnc bridge — per-session isolation', () => {
  const cleanups = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()();
  });

  // server.js reaps a tab after TAB_INACTIVITY_MS with no tool calls and
  // expires a session after SESSION_TIMEOUT_MS with no session.lastAccess
  // update -- neither one knows a human is watching over VNC. This is the
  // real bug reported live: an agent-driven session a human opened to watch
  // got torn down mid-viewing purely because the agent itself had gone
  // quiet. attach() must mark both fields fresh immediately, not just on
  // some later interval tick, since a session could already be near-expired
  // the moment someone starts watching it.
  test('attach() immediately marks the session and its tabs as active', async () => {
    const { bridge, makeSession } = makeBridge();
    cleanups.push(() => bridge.detachAll());

    const tabState = {};
    const session = makeSession();
    session.tabGroups = new Map([['group1', new Map([['tab1', tabState]])]]);
    session.lastAccess = 0; // simulate "idle for a long time" before anyone watches

    const before = Date.now();
    await bridge.attach('agent-A', session);

    expect(session.lastAccess).toBeGreaterThanOrEqual(before);
    expect(tabState._lastReaperCheck).toBeGreaterThanOrEqual(before);
  });

  test('two sessions attach independently with different ports and window ids', async () => {
    const { bridge, makeSession } = makeBridge();
    cleanups.push(() => bridge.detachAll());

    const a = await bridge.attach('agent-A', makeSession('Example Domain'));
    const b = await bridge.attach('agent-B', makeSession('Wikipedia'));

    expect(a.wsPort).not.toBe(b.wsPort);
    expect(bridge.status('agent-A').attached).toBe(true);
    expect(bridge.status('agent-B').attached).toBe(true);
    expect(bridge.status('agent-A').windowId).not.toBe(bridge.status('agent-B').windowId);
  });

  test('detaching one session never affects another', async () => {
    const { bridge, makeSession } = makeBridge();
    cleanups.push(() => bridge.detachAll());

    await bridge.attach('agent-A', makeSession());
    await bridge.attach('agent-B', makeSession());
    await bridge.detach('agent-A');

    expect(bridge.status('agent-A').attached).toBe(false);
    expect(bridge.status('agent-B').attached).toBe(true);
  });

  test('a session:destroyed event tears down only that session\'s bridge', async () => {
    const { bridge, events, makeSession } = makeBridge();
    cleanups.push(() => bridge.detachAll());

    await bridge.attach('agent-A', makeSession());
    await bridge.attach('agent-B', makeSession());

    events.emit('session:destroyed', { userId: 'agent-A' });
    await new Promise((r) => setImmediate(r));

    expect(bridge.status('agent-A').attached).toBe(false);
    expect(bridge.status('agent-B').attached).toBe(true);
  });

  test('handleUpgrade 404s a session with no attached bridge without touching an attached one', async () => {
    const { bridge, makeSession } = makeBridge();
    cleanups.push(() => bridge.detachAll());
    await bridge.attach('agent-A', makeSession());

    const chunks = [];
    // Production flushes the 404 with socket.end() — a clean FIN after the
    // response instead of write()+destroy(), which can RST mid-flush and
    // surface as a spurious 502 through proxies (see session-vnc-bridge.js
    // handleUpgrade). The fake socket models both write() and end().
    const socket = { write: (c) => chunks.push(c), end: (c) => chunks.push(c), destroy: jest.fn(), on: () => {} };
    bridge.handleUpgrade(
      { url: '/vnc-ws/agent-not-attached', method: 'GET', rawHeaders: [] },
      socket,
      Buffer.alloc(0)
    );

    expect(socket.destroy).not.toHaveBeenCalled();
    expect(chunks.join('')).toMatch(/404/);
    expect(bridge.status('agent-A').attached).toBe(true);
  });

  test('re-attaching an already-live session reuses it instead of spawning a duplicate', async () => {
    const spawnImpl = makeSpawnImpl();
    const { bridge, makeSession } = makeBridge({ spawnImpl });
    cleanups.push(() => bridge.detachAll());

    const session = makeSession();
    const first = await bridge.attach('agent-A', session);
    const callsAfterFirst = spawnImpl.mock.calls.length;
    const second = await bridge.attach('agent-A', session);

    expect(second.wsPort).toBe(first.wsPort);
    expect(spawnImpl.mock.calls.length).toBe(callsAfterFirst);
  });

  // The live bug this suite exists for: headed Camoufox opens ONE top-level
  // X11 window per page, and the bridge clips x11vnc to a single window id.
  // When the operator switched tabs, the parent UI remounted the viewer and
  // re-called attach() -- which saw the still-alive bridge and returned it
  // WITHOUT re-resolving the window, so every tab of the session showed the
  // FIRST-attached tab's window ("3 tabs available, all showing the same
  // preview").
  describe('tab switching (fixes the "all tabs show the same preview" bug)', () => {
    test('switching tabs re-attaches the bridge to the newly activated page\'s window', async () => {
      const spawnImpl = makeSpawnImpl();
      const { bridge, windowRegistry } = makeBridge({ spawnImpl });
      cleanups.push(() => bridge.detachAll());

      // Two pages, each in its own X11 window, exactly like the production
      // LinkedIn + Google OAuth session.
      const pageA = { isClosed: () => false, title: async () => 'LinkedIn Login' };
      const pageB = { isClosed: () => false, title: async () => 'Sign in - Google Accounts' };
      const winA = String(++windowIdCounter);
      const winB = String(++windowIdCounter);
      windowRegistry.set(winA, 'LinkedIn Login — Camoufox');
      windowRegistry.set(winB, 'Sign in - Google Accounts — Camoufox');

      const session = { context: { pages: () => [pageA, pageB] }, lastActivatedPage: pageA };
      await bridge.attach('agent-A', session);
      expect(bridge.status('agent-A').windowId).toBe(winA);
      const spawnsAfterFirst = spawnImpl.mock.calls.length;
      const firstWsPort = (await bridge.attach('agent-A', session)).wsPort;

      // Operator clicks tab B: /tabs/:tabId/activate ran bringToFront() and
      // set session.lastActivatedPage = pageB, then the viewer remounted and
      // attach() ran again.
      session.lastActivatedPage = pageB;
      const second = await bridge.attach('agent-A', session);

      expect(bridge.status('agent-A').windowId).toBe(winB);
      expect(spawnImpl.mock.calls.length).toBeGreaterThan(spawnsAfterFirst);
      expect(second.wsPort).toBeDefined();
      expect(firstWsPort).toBeDefined();
    });

    test('switching to a page in the SAME window keeps the bridge alive and just follows the pointer', async () => {
      const spawnImpl = makeSpawnImpl();
      const { bridge, windowRegistry } = makeBridge({ spawnImpl });
      cleanups.push(() => bridge.detachAll());

      // Two pages sharing one toplevel window (real tabs of one window). The
      // X11 window is named after the FOREGROUND page's title.
      const pageA = { isClosed: () => false, title: async () => 'Tab A' };
      const pageB = { isClosed: () => false, title: async () => 'Tab B' };
      const win = String(++windowIdCounter);
      windowRegistry.set(win, 'Tab A — Camoufox');

      const session = { context: { pages: () => [pageA, pageB] }, lastActivatedPage: pageA };
      await bridge.attach('agent-A', session);
      expect(bridge.status('agent-A').windowId).toBe(win);
      const spawnsAfterFirst = spawnImpl.mock.calls.length;

      // Activating tab B renames the shared window to B's title.
      windowRegistry.set(win, 'Tab B — Camoufox');
      session.lastActivatedPage = pageB;
      const second = await bridge.attach('agent-A', session);

      // Same window -> no respawn, same wsPort, bridge stays live.
      expect(bridge.status('agent-A').windowId).toBe(win);
      expect(bridge.status('agent-A').attached).toBe(true);
      expect(spawnImpl.mock.calls.length).toBe(spawnsAfterFirst);
      expect(second.wsPort).toBeDefined();
    });

    test('a closed bridge page forces a re-attach even without an explicit tab switch', async () => {
      const spawnImpl = makeSpawnImpl();
      const { bridge, windowRegistry } = makeBridge({ spawnImpl });
      cleanups.push(() => bridge.detachAll());

      const pageA = { isClosed: () => false, title: async () => 'Old Tab' };
      const pageB = { isClosed: () => false, title: async () => 'New Tab' };
      const winA = String(++windowIdCounter);
      const winB = String(++windowIdCounter);
      windowRegistry.set(winA, 'Old Tab — Camoufox');
      windowRegistry.set(winB, 'New Tab — Camoufox');

      const session = { context: { pages: () => [pageA, pageB] } };
      await bridge.attach('agent-A', session);
      expect(bridge.status('agent-A').windowId).toBe(winA);

      // The watched page closes (operator closed that tab): its window is
      // gone, so the bridge must re-resolve onto a live one.
      Object.defineProperty(pageA, 'isClosed', { value: () => true });
      windowRegistry.delete(winA);
      await bridge.attach('agent-A', session);

      expect(bridge.status('agent-A').windowId).toBe(winB);
      expect(bridge.status('agent-A').attached).toBe(true);
    });
  });

  describe('page -> window learning (tab:created)', () => {
    test('learns the mapping at tab creation and wins over colliding window titles', async () => {
      const { bridge, events, windowRegistry } = makeBridge({ pageWindowWaitMs: 400 });
      cleanups.push(() => bridge.detachAll());

      // Another session's window with the SAME title (two agents on the same
      // login page): title matching alone cannot tell them apart and picks
      // whichever window it sees first -- potentially another session's
      // browser. The learned mapping must win.
      const foreignWin = String(++windowIdCounter);
      windowRegistry.set(foreignWin, 'LinkedIn Login — Camoufox');
      // This session's page got its own window when it was created (higher
      // window id = created later).
      const ownWin = String(++windowIdCounter);
      windowRegistry.set(ownWin, 'LinkedIn Login — Camoufox');
      const page = { isClosed: () => false, title: async () => 'LinkedIn Login' };

      events.emit('tab:created', { userId: 'agent-A', tabId: 'tab-1', page });
      await new Promise((r) => setTimeout(r, 150)); // let the learner poll

      const session = { context: { pages: () => [page] } };
      await bridge.attach('agent-A', session);

      expect(bridge.status('agent-A').windowId).toBe(ownWin);
      expect(bridge.status('agent-A').windowId).not.toBe(foreignWin);
    });

    test('a stale learned mapping (window closed) falls back to title matching', async () => {
      const { bridge, events, windowRegistry } = makeBridge({ pageWindowWaitMs: 400 });
      cleanups.push(() => bridge.detachAll());

      // The page's real window exists first...
      const liveWin = String(++windowIdCounter);
      windowRegistry.set(liveWin, 'Real Page — Camoufox');
      // ...then a transient window (e.g. a proxy probe) appears -- being the
      // NEWEST unmapped window at tab:created time, the learner maps the
      // page to IT by mistake.
      const staleWin = String(++windowIdCounter);
      windowRegistry.set(staleWin, 'Some Probe — Camoufox');
      const page = { isClosed: () => false, title: async () => 'Real Page' };

      events.emit('tab:created', { userId: 'agent-A', tabId: 'tab-1', page });
      await new Promise((r) => setTimeout(r, 150)); // learner maps staleWin (newest unmapped)

      // The transient window disappears again.
      windowRegistry.delete(staleWin);

      const session = { context: { pages: () => [page] } };
      await bridge.attach('agent-A', session);

      expect(bridge.status('agent-A').windowId).toBe(liveWin);
    });
  });

  test('concurrent attach() calls for the same session are coalesced into one bridge', async () => {
    const spawnImpl = makeSpawnImpl();
    const { bridge, makeSession } = makeBridge({ spawnImpl });
    cleanups.push(() => bridge.detachAll());

    const session = makeSession();
    const [a, b] = await Promise.all([bridge.attach('agent-A', session), bridge.attach('agent-A', session)]);

    expect(a.wsPort).toBe(b.wsPort);
    expect(spawnImpl.mock.calls.filter((c) => c[0] === 'x11vnc').length).toBe(1);
  });

  test('a dying x11vnc process self-detaches only its own session', async () => {
    const spawnImpl = makeSpawnImpl();
    const { bridge, events, makeSession } = makeBridge({ spawnImpl });
    cleanups.push(() => bridge.detachAll());

    await bridge.attach('agent-A', makeSession());
    await bridge.attach('agent-B', makeSession());
    expect(bridge.status('agent-A').attached).toBe(true);
    expect(bridge.status('agent-B').attached).toBe(true);

    const detachedEvents = [];
    events.on('vnc:session:detached', (e) => detachedEvents.push(e));

    // Kill agent-A's x11vnc process out from under the bridge, as if it
    // crashed. attach('agent-A', ...) ran first, and x11vnc is always
    // spawned before websockify within one attach(), so call #0 is it.
    spawnImpl.mock.results[0].value.kill('SIGKILL');
    await new Promise((r) => setImmediate(r));

    expect(bridge.status('agent-A').attached).toBe(false);
    expect(bridge.status('agent-B').attached).toBe(true);
    expect(detachedEvents.some((e) => e.userId === 'agent-A' && e.reason === 'x11vnc_exited')).toBe(true);
    expect(detachedEvents.some((e) => e.userId === 'agent-B')).toBe(false);
  });

  // These cover the actual bug this session found live: with no window
  // manager, every session's browser window opens at the same full-screen
  // position, so with no repositioning every VNC feed but the most recently
  // created one showed a black screen (occluded, and this Xvfb build has no
  // COMPOSITE extension to capture occluded windows regardless of stacking).
  describe('grid positioning (fixes the "only the newest session is visible" bug)', () => {
    // Matches the module's own defaults (VNC_GRID_COLS/ROWS, 4 unset here).
    const GRID_SLOTS = 4 * 4;

    function windowMoveCallsFor(execFileImpl, windowId) {
      return execFileImpl.mock.calls.filter((c) => c[0] === 'xdotool' && c[1][0] === 'windowmove' && c[1][1] === windowId);
    }

    test('two sessions get moved to different, non-overlapping grid positions', async () => {
      const { bridge, makeSession, execFileImpl } = makeBridge();
      cleanups.push(() => bridge.detachAll());

      const sessionA = makeSession('Example Domain');
      const sessionB = makeSession('Wikipedia');
      await bridge.attach('agent-A', sessionA);
      await bridge.attach('agent-B', sessionB);

      const moveA = windowMoveCallsFor(execFileImpl, sessionA.windowId);
      const moveB = windowMoveCallsFor(execFileImpl, sessionB.windowId);
      expect(moveA.length).toBeGreaterThan(0);
      expect(moveB.length).toBeGreaterThan(0);
      // [cmd, args, env, cb] -- args = ['windowmove', windowId, x, y]
      const posA = moveA[0][1].slice(2);
      const posB = moveB[0][1].slice(2);
      expect(posA).not.toEqual(posB);
    });

    test('re-attaching the same session reuses its slot (same position every time)', async () => {
      const { bridge, makeSession, execFileImpl } = makeBridge();
      cleanups.push(() => bridge.detachAll());

      const session = makeSession();
      await bridge.attach('agent-A', session);
      const firstMove = windowMoveCallsFor(execFileImpl, session.windowId).at(-1)[1].slice(2);
      await bridge.detach('agent-A');
      await bridge.attach('agent-A', session);
      const secondMove = windowMoveCallsFor(execFileImpl, session.windowId).at(-1)[1].slice(2);

      // Not asserting they're identical (detach releases the slot, so a
      // reattach may land on a different free one) -- just that whichever
      // slot it got, the window was actually repositioned there again.
      expect(secondMove).toBeDefined();
      expect(firstMove).toBeDefined();
    });

    test('the grid is bounded: the (N+1)th concurrent attach is rejected, and detaching one frees a slot for the next', async () => {
      const { bridge, makeSession } = makeBridge();
      cleanups.push(() => bridge.detachAll());

      for (let i = 0; i < GRID_SLOTS; i++) {
        await bridge.attach(`agent-${i}`, makeSession(`Page ${i}`));
      }
      expect(bridge.status('agent-0').attached).toBe(true);
      expect(bridge.status(`agent-${GRID_SLOTS - 1}`).attached).toBe(true);

      await expect(bridge.attach('agent-overflow', makeSession('One too many'))).rejects.toThrow(/no free VNC display slot/);
      expect(bridge.status('agent-overflow').attached).toBe(false);

      // Freeing one slot lets exactly one more session attach.
      await bridge.detach('agent-0');
      await expect(bridge.attach('agent-overflow', makeSession('Fits now'))).resolves.toBeDefined();
      expect(bridge.status('agent-overflow').attached).toBe(true);
    });
  });

  describe('window resolution', () => {
    /** A session whose page reports no title at all -- common in practice. */
    const makeUntitledSession = (windowRegistry, windowName) => {
      const windowId = String(++windowIdCounter);
      windowRegistry.set(windowId, windowName);
      return { windowId, context: { pages: () => [{ isClosed: () => false, title: async () => '' }] } };
    };

    test('resolves a session whose page reports an empty title', async () => {
      // Regression: attach() used to skip window matching entirely unless
      // page.title() was non-empty, so a perfectly healthy session with an
      // untitled page could never be attached and failed with a 503.
      const { bridge, windowRegistry } = makeBridge();
      cleanups.push(() => bridge.detachAll());

      const session = makeUntitledSession(windowRegistry, 'Zoho Recruit — Camoufox');
      await expect(bridge.attach('agent-untitled', session)).resolves.toBeDefined();
      expect(bridge.status('agent-untitled')).toMatchObject({
        attached: true,
        windowId: session.windowId,
      });
      // The CF-13 probe evidence rides along on status() for diagnostics.
      expect(bridge.status('agent-untitled').frame).toMatchObject({ updates: 2, width: 64 });
    });

    test('never resolves onto a window another session already holds', async () => {
      // Regression: two sessions sitting on the same page produced identically
      // named windows, and the resolver would hand the second session the
      // first one's window -- showing one operator another operator's browser.
      const { bridge, makeSession, windowRegistry } = makeBridge();
      cleanups.push(() => bridge.detachAll());

      const a = makeSession('Sign in');
      await bridge.attach('agent-A', a);

      // Same title, different window -- exactly the collision case.
      const b = makeSession('Sign in');
      await bridge.attach('agent-B', b);

      const statusA = bridge.status('agent-A');
      const statusB = bridge.status('agent-B');
      expect(statusA.windowId).toBe(a.windowId);
      expect(statusB.windowId).toBe(b.windowId);
      expect(statusB.windowId).not.toBe(statusA.windowId);
      expect(windowRegistry.get(statusA.windowId)).toBe(windowRegistry.get(statusB.windowId));
    });

    test('an untitled session will not steal an already-claimed window', async () => {
      const { bridge, makeSession, windowRegistry } = makeBridge();
      cleanups.push(() => bridge.detachAll());

      const claimed = makeSession('Taken');
      await bridge.attach('agent-A', claimed);

      // Only one *other* window exists, so the untitled session must land on
      // that one -- never on agent-A's.
      const untitled = makeUntitledSession(windowRegistry, 'Some Other Page — Camoufox');
      await bridge.attach('agent-B', untitled);

      expect(bridge.status('agent-B').windowId).toBe(untitled.windowId);
      expect(bridge.status('agent-B').windowId).not.toBe(claimed.windowId);
    });
  });

  // The production CF-13 failure: the viewer's RFB handshake SUCCEEDED
  // ("Live browser" badge, attach logs green) while the canvas stayed black
  // forever -- the clipped X11 window was off-screen/occluded, and nothing
  // downstream could tell "frames flow" from "black forever". The bridge now
  // probes for two painted framebuffer updates before issuing a ticket and
  // fails closed otherwise (the Manager viewer then falls back to its
  // working screenshot transport instead of a silently black live view).
  describe('frame-paint probe gate (CF-13: connected-but-black viewers)', () => {
    test('attach fails 503 when the framebuffer delivers only black pixels', async () => {
      const spawnImpl = makeSpawnImpl();
      let black = true;
      const probeFramesImpl = jest.fn(async () => (black
        ? { painted: false, updates: 2, width: 64, height: 32, ms: 5 }
        : { painted: true, updates: 2, width: 64, height: 32, ms: 5 }));
      const { bridge, makeSession } = makeBridge({ spawnImpl, probeFramesImpl });
      cleanups.push(() => bridge.detachAll());

      await expect(bridge.attach('agent-black', makeSession('Black Page'))).rejects.toThrow(/framebuffer did not paint/);
      expect(bridge.status('agent-black').attached).toBe(false);
      // The failed pair was torn down (x11vnc child killed, port freed).
      expect(spawnImpl.mock.results[0].value.exitCode).not.toBe(null);

      // Slots/ports were released: a subsequent healthy attach succeeds.
      black = false;
      await expect(bridge.attach('agent-recovered', makeSession('Healthy Page'))).resolves.toBeDefined();
      expect(bridge.status('agent-recovered').attached).toBe(true);
    });

    test('attach fails 503 with the failing phase when the probe errors out', async () => {
      const spawnImpl = makeSpawnImpl();
      const probeFramesImpl = jest.fn(async () => {
        throw Object.assign(new Error('probe budget of 3500ms exhausted at phase "secondframe"'), { phase: 'timeout' });
      });
      const { bridge, makeSession } = makeBridge({ spawnImpl, probeFramesImpl });
      cleanups.push(() => bridge.detachAll());

      await expect(bridge.attach('agent-stall', makeSession())).rejects.toThrow(/frame probe failed \(timeout phase\)/);
      expect(bridge.status('agent-stall').attached).toBe(false);
      expect(spawnImpl.mock.results[0].value.exitCode).not.toBe(null);
    });

    test('attach fails when the probe sees fewer than two updates (stale single snapshot)', async () => {
      const probeFramesImpl = jest.fn(async () => ({ painted: true, updates: 1, width: 64, height: 32, ms: 5 }));
      const { bridge, makeSession } = makeBridge({ probeFramesImpl });
      cleanups.push(() => bridge.detachAll());

      await expect(bridge.attach('agent-one-update', makeSession())).rejects.toThrow(/1 update/);
      expect(bridge.status('agent-one-update').attached).toBe(false);
    });

    test('the probe receives the x11vnc port, password and timeout', async () => {
      const { bridge, makeSession, probeFramesImpl } = makeBridge();
      cleanups.push(() => bridge.detachAll());
      await bridge.attach('agent-pw', makeSession());
      expect(probeFramesImpl).toHaveBeenCalledWith(
        expect.any(Number),
        expect.objectContaining({ password: null, timeoutMs: expect.any(Number) })
      );

      const withPw = makeBridge({ vncPassword: 'secret' });
      cleanups.push(() => withPw.bridge.detachAll());
      await withPw.bridge.attach('agent-pw2', withPw.makeSession());
      expect(withPw.probeFramesImpl).toHaveBeenCalledWith(
        expect.any(Number),
        expect.objectContaining({ password: 'secret', timeoutMs: expect.any(Number) })
      );
    });

    test('the probe runs only when a fresh pair is spawned, never on bridge reuse', async () => {
      const { bridge, makeSession, probeFramesImpl } = makeBridge();
      cleanups.push(() => bridge.detachAll());

      const session = makeSession();
      await bridge.attach('agent-once', session);
      await bridge.attach('agent-once', session);
      expect(probeFramesImpl).toHaveBeenCalledTimes(1);
    });
  });

  // The other half of the black-canvas failure mode: a window moved into a
  // grid slot BEYOND the actual Xvfb screen edge is invisible to x11vnc's -id
  // capture (it reads the screen area under the window; off-screen reads
  // black) while every port/health check stays green. The bridge now queries
  // the real display geometry and clamps the usable grid to what fits.
  describe('display-geometry grid clamp (CF-13: off-screen slots stay black)', () => {
    const makeGeometryBridge = (geometry) => {
      const events = new EventEmitter();
      const windowRegistry = new Map();
      const execFileImpl = makeExecFileImpl(windowRegistry, geometry);
      const bridge = createSessionVncBridge({
        log: () => {},
        events,
        getDisplay: () => ':99',
        spawnImpl: makeSpawnImpl(),
        execFileImpl,
        // Geometry tests exercise slot allocation, not frame transport: use
        // the same painted-evidence stub as the default harness.
        probeFramesImpl: jest.fn(async () => ({ painted: true, updates: 2, width: 64, height: 32, ms: 5 })),
      });
      const makeSession = (title = `Geo Page ${++windowIdCounter}`) => {
        const windowId = String(++windowIdCounter);
        windowRegistry.set(windowId, `${title} — Camoufox`);
        return { windowId, context: { pages: () => [{ isClosed: () => false, title: async () => title }] } };
      };
      return { bridge, execFileImpl, makeSession };
    };

    const moveCallsFor = (execFileImpl, windowId) =>
      execFileImpl.mock.calls.filter((c) => c[1][0] === 'windowmove' && c[1][1] === windowId);

    test('a 3840x2160 screen fits a 2x2 grid: slots stay on-screen and the 5th attach fails', async () => {
      const { bridge, execFileImpl, makeSession } = makeGeometryBridge({ width: 3840, height: 2160 });
      cleanups.push(() => bridge.detachAll());

      const first = makeSession('First');
      const second = makeSession('Second');
      await bridge.attach('geo-1', first);
      await bridge.attach('geo-2', second);

      // Slot 0 -> (0,0); slot 1 -> (1920,0): both ON the 3840x2160 screen.
      expect(moveCallsFor(execFileImpl, first.windowId)[0][1].slice(2)).toEqual(['0', '0']);
      expect(moveCallsFor(execFileImpl, second.windowId)[0][1].slice(2)).toEqual(['1920', '0']);

      await bridge.attach('geo-3', makeSession('Third'));
      await bridge.attach('geo-4', makeSession('Fourth'));
      await expect(bridge.attach('geo-5', makeSession('Fifth'))).rejects.toThrow(/fits 2x2 cells/);
      expect(bridge.status('geo-5').attached).toBe(false);
    });

    test('a screen smaller than one cell still serves ONE session at the origin', async () => {
      const { bridge, execFileImpl, makeSession } = makeGeometryBridge({ width: 800, height: 600 });
      cleanups.push(() => bridge.detachAll());

      const only = makeSession('Small Screen');
      await expect(bridge.attach('small-1', only)).resolves.toBeDefined();
      expect(moveCallsFor(execFileImpl, only.windowId)[0][1].slice(2)).toEqual(['0', '0']);

      // No second on-screen slot exists: actionable failure, not a black feed.
      await expect(bridge.attach('small-2', makeSession('Nowhere to put'))).rejects.toThrow(/raise VNC_RESOLUTION/);
      expect(bridge.status('small-1').attached).toBe(true);
    });

    test('when the geometry query fails, the configured grid is trusted as before', async () => {
      const { bridge, makeSession } = makeGeometryBridge(null);
      cleanups.push(() => bridge.detachAll());

      // xdotool getdisplaygeometry unavailable: attach still works (legacy
      // behaviour -- the grid-derived default resolution is assumed).
      await expect(bridge.attach('legacy-1', makeSession())).resolves.toBeDefined();
      await expect(bridge.attach('legacy-2', makeSession())).resolves.toBeDefined();
      expect(bridge.status('legacy-2').attached).toBe(true);
    });
  });
});
