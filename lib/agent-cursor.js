// Server-side agent-cursor driver — the managed browser's half of the ONE
// shared cursor codebase (v4).
//
// Shared pieces (canonical: browser-extension/src — the SAME files the
// Chrome extension ships; the Docker build copies them into /app/agent-cursor
// via the "cursorshared" named build context):
//   cursor-overlay.js — the visible cursor. Injected into every context via
//     addInitScript (a bootstrap global carries the operator's cursor config
//     + the session's last known position). Xvfb runs -nocursor, so the X11
//     pointer never renders and browser-internal input never moves it — this
//     overlay IS the managed browser's cursor, exactly one, no duplication.
//   humanize.js + cursory/ — the recorded-trajectory input planner: 2356 real
//     recorded human movements, morphed onto the requested endpoints, played
//     at the recording's own uneven timing with human click/wheel/typing
//     pacing. The extension's CDP path runs the identical module.
//
// The X11 cursor note: with Xvfb -nocursor the framebuffer never contains a
// cursor and XFIXES cursor shapes never describe a moving pointer (agent
// input is browser-internal). v2 injected an overlay AND believed the real
// X cursor rendered too ("duplicate"); v3 removed the overlay and lost the
// visible cursor entirely. v4: the overlay is the single source of truth.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import path from 'node:path';

const SHARED_ROOTS = [
  // This module is <app>/lib/agent-cursor.js in the image, and the Dockerfile
  // COPYs the shared sources to <app>/agent-cursor (one level up from lib/).
  new URL('../agent-cursor/', import.meta.url), // Docker image (Dockerfile COPY --from=cursorshared)
  // apps/browser/lib/ -> repo root -> browser-extension/src (dev checkout / tests).
  new URL('../../../browser-extension/src/', import.meta.url), // repo dev checkout / tests
];

function findShared(rel) {
  for (const root of SHARED_ROOTS) {
    try {
      const url = new URL(rel, root);
      readFileSync(url); // throws when missing
      return url;
    } catch { /* try the next root */ }
  }
  throw new Error(`shared agent-cursor file not found: ${rel} (looked in: ${SHARED_ROOTS.map(String).join(', ')}) — the Docker build must COPY the browser-extension sources (see Dockerfile "cursorshared")`);
}

/** The shared overlay source, as the per-context init-script string. */
export const overlaySource = readFileSync(findShared('cursor-overlay.js'), 'utf8');

/** The shared humanize module (lazy: its 2MB cursory recording database is a
 *  further lazy dynamic import inside, paid only when a session actually
 *  moves the mouse — the same deferral the extension applies). */
let humanizePromise = null;
export function humanize() {
  humanizePromise ??= import(fileURLToPath(findShared('humanize.js')));
  return humanizePromise;
}

// --- operator cursor configuration (managed hop of the settings distribution) --

const CONFIG_FILE = path.join(process.env.CAMOFOX_CURSOR_CONFIG_FILE || path.join(homedir(), '.camofox'), 'agent-cursor-config.json');

let cursorConfig = null;
try {
  const raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  const validated = validateCursorConfig(raw);
  if (validated.config) cursorConfig = validated.config;
} catch { /* no stored config yet — the manager's reaper pushes it */ }

/** Same rules the manager and the extension enforce (defense in depth). */
export function validateCursorConfig(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be an object' };
  }
  const raw = body.config && typeof body.config === 'object' ? body.config : body;
  const out = { icon: null, scale: 1, hotspot: 'corner' };
  if (raw.icon !== undefined && raw.icon !== null) {
    const icon = raw.icon;
    if (!icon || typeof icon !== 'object') return { error: 'icon must be an object or null' };
    if (!Number.isInteger(icon.width) || icon.width < 1 || icon.width > 128) return { error: 'icon.width must be an integer 1-128' };
    if (!Number.isInteger(icon.height) || icon.height < 1 || icon.height > 128) return { error: 'icon.height must be an integer 1-128' };
    if (!Array.isArray(icon.rgba) || icon.rgba.length !== icon.width * icon.height * 4) return { error: 'icon.rgba must be width*height*4 bytes' };
    for (const v of icon.rgba) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 255) return { error: 'icon.rgba values must be integers 0-255' };
    }
    out.icon = { width: icon.width, height: icon.height, rgba: icon.rgba };
  }
  if (raw.scale !== undefined) {
    const scale = Number(raw.scale);
    if (!Number.isFinite(scale) || scale < 0.5 || scale > 2) return { error: 'scale must be 0.5-2' };
    out.scale = scale;
  }
  if (raw.hotspot !== undefined) {
    if (raw.hotspot !== 'corner' && raw.hotspot !== 'center') return { error: 'hotspot must be "corner" or "center"' };
    out.hotspot = raw.hotspot;
  }
  return { config: out };
}

export function getCursorConfig() {
  return cursorConfig ? JSON.parse(JSON.stringify(cursorConfig)) : null;
}

export function setCursorConfig(config) {
  cursorConfig = config;
  try {
    mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    writeFileSync(CONFIG_FILE, JSON.stringify(config));
  } catch { /* in-memory is authoritative; the manager reaper re-pushes */ }
  return getCursorConfig();
}

/** Init script that precedes the overlay: the operator's config + the
 *  session's last known cursor position (so a fresh document shows the
 *  cursor in the right place from first paint). A session with no input
 *  yet carries a seedDefault marker instead — the overlay parks the cursor
 *  at its frame default from the FIRST paint, so the agent's presence is
 *  visible before the first interaction (the "initial cursor" acceptance:
 *  fresh agent-owned tabs show a single cursor from first load). */
export function cursorBootstrapScript(pos) {
  const boot = {
    ...(getCursorConfig() ? { config: getCursorConfig() } : {}),
    ...(pos ? { x: pos.x, y: pos.y } : { seedDefault: true }),
  };
  return `window.__cfAgentCursorBootstrap = ${JSON.stringify(boot)};`;
}

// --- humanized input driver (mirrors the extension's service-worker path) -----

const lastMousePos = new Map(); // tabId -> {x, y}
const sessionPos = new Map(); // userId -> {x, y} (context-wide, seeds new documents)

/** A believable previous position for a session's very first input (the
 *  extension invents the same origin when CDP starts from nowhere). */
function seedPrevPos(x, y) {
  return {
    x: Math.max(0, x - 90 - Math.random() * 70),
    y: Math.max(0, y - 60 - Math.random() * 50),
  };
}

export function sessionPosOf(userId) {
  return sessionPos.get(userId) || null;
}

/** Live state for the overlay cross-origin ask (exposeBinding payload):
 *  the CURRENT config + session position. Unlike the frozen bootstrap
 *  init script (positioned at context creation), this always reflects the
 *  latest pushed config and the latest agent input — a cross-origin
 *  document restores the real current cursor, not a creation-time snapshot. */
export function cursorStatePayload(userId) {
  const pos = sessionPos.get(userId) || null;
  const config = getCursorConfig();
  // seedDefault: a session with no input yet still shows the cursor — the
  // overlay parks at its frame default until the first real move replaces it.
  return { ...(config ? { config } : {}), ...(pos ? { x: pos.x, y: pos.y } : { seedDefault: true }) };
}

/** Drive the visible overlay through the same timed waypoints the real mouse
 *  events travel (best-effort: never blocks or fails input). */
function overlayMovePath(page, plan, from) {
  const pts = [from.x, from.y];
  const times = [0];
  for (const step of plan.steps) {
    pts.push(step.x, step.y);
    times.push(step.t);
  }
  void page
    .evaluate(([p, t]) => {
      try { globalThis.__cfAgentCursor?.movePath(p, t); } catch {}
    }, [pts, times])
    .catch(() => {});
}

/** Replay a recorded human trajectory from the last position to (x, y):
 *  every planned step becomes one real Playwright mouse move dispatched at
 *  its absolute planned time (Pacer semantics — a late dispatch delays only
 *  itself; past 1.5x the budget the plan fast-forwards; the destination
 *  always dispatches), while the overlay glides the same waypoints at the
 *  same moments. This is the exact planner the extension's CDP path runs. */
export async function humanMouseMove(page, tabId, x, y, userId = null) {
  const { planHumanMove, playPlan, moveDeadlineMs } = await humanize();
  const prev = lastMousePos.get(tabId) ?? seedPrevPos(x, y);
  const plan = await planHumanMove(prev, { x, y });
  lastMousePos.set(tabId, { x, y });
  if (userId) sessionPos.set(userId, { x, y });
  overlayMovePath(page, plan, prev);
  await playPlan(plan, async (step) => {
    await page.mouse.move(step.x, step.y);
  }, { deadlineMs: moveDeadlineMs() });
  return plan;
}

/** A person's click: glide the trajectory, dwell on the target, press, HOLD
 *  a human interval, release. Used by every click route in server.js. */
export async function humanizedClickSequence(page, tabId, userId, x, y) {
  const { hoverDwell, clickHold } = await humanize();
  await humanMouseMove(page, tabId, x, y, userId);
  await page.waitForTimeout(hoverDwell());
  await page.mouse.down();
  await page.waitForTimeout(clickHold());
  await page.mouse.up();
}

/** Human wheel: ~100px notches 18-60ms apart, total preserved. */
export async function humanWheel(page, deltaX, deltaY) {
  const { planWheelNotches, playPlan } = await humanize();
  const plan = planWheelNotches(deltaX, deltaY);
  await playPlan(plan, async (step) => {
    await page.mouse.wheel(step.deltaX, step.deltaY);
  });
}

/** Hot-swap the cursor config on every live page of a context (best-effort). */
export function applyCursorConfigToContext(context, config) {
  try {
    for (const page of context.pages()) {
      void page
        .evaluate((cfg) => {
          try { globalThis.__cfAgentCursor?.configure(cfg); } catch {}
        }, config)
        .catch(() => {});
    }
  } catch { /* context may be closing */ }
}
