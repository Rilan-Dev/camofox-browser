/**
 * Frame-paint probe — a minimal RFB client that proves a session's dedicated
 * x11vnc actually delivers PAINTED framebuffer updates before the bridge
 * hands a WebSocket ticket to the Manager viewer.
 *
 * Why this exists (CF-13): a successful RFB handshake proves NOTHING about
 * pixels. The observed production failure was: viewer connected, status said
 * "Live browser", the browser log recorded a VNC attach -- and the canvas
 * stayed black forever, because the X11 window x11vnc was clipped to was
 * off-screen or occluded. TCP-port liveness (the old only check) cannot
 * distinguish "frames flow" from "black forever". This probe makes the
 * difference observable at attach time:
 *
 *   * It speaks enough RFB (3.3, tolerating a 3.8 types-list) to log in
 *     (security type None, or classic VNC DES challenge/response when
 *     -rfbauth is set), set a 32bpp raw pixel format, and request TWO FULL
 *     framebuffer updates. A non-incremental update request forces the
 *     server to resend the whole framebuffer even when nothing changed, so
 *     "two sequential painted frames" is deterministic -- no input injection,
 *     no cursor nudging.
 *   * It scans the raw pixel data for any non-black pixel. A window that is
 *     off-screen/occluded yields uniform black -> painted:false, and the
 *     bridge refuses to hand out a ticket (the Manager viewer then falls
 *     back to the screenshot transport, which works, instead of showing a
 *     silently black "Live" badge).
 *
 * The probe never writes input (no pointer/key events), never touches other
 * sessions, and disconnects as soon as it has its evidence. x11vnc runs with
 * -shared/-forever, so the probe's short-lived connection never disturbs the
 * viewer that connects afterwards.
 */

import net from 'node:net';
import crypto from 'node:crypto';

const DEFAULT_TIMEOUT_MS = Number(process.env.VNC_FRAME_PROBE_TIMEOUT_MS || 3500);
/** Reject raw rectangles whose payload would exceed this (defensive cap). */
const MAX_FRAME_BYTES = 128 * 1024 * 1024;

/**
 * Single-DES-ECB over `data` (multiple of 8) with the 8-byte key.
 *
 * Implemented as degenerate 3DES with K1=K2=K3=K -- E(K,D(K,E(K,x))) === E(K,x)
 * -- because native single 'des-ecb' is unavailable whenever OpenSSL 3 ships
 * single DES only in the legacy provider (modern Node default), while 3DES
 * comes from the default provider everywhere. Output is byte-identical to
 * single DES; the classic textbook vector pins this in the tests.
 */
function desEcbEncrypt(data, key8) {
  const key24 = Buffer.concat([key8, key8, key8]);
  const cipher = crypto.createCipheriv('des-ede3-ecb', key24, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/**
 * Derive the classic VNC DES key from a password: truncate/pad to 8 latin-1
 * bytes, then bit-reverse each byte (VNC's DES consumes the key bits in the
 * opposite order from every other DES consumer on earth).
 */
export function vncDesKey(password) {
  const key = Buffer.alloc(8);
  Buffer.from(String(password ?? ''), 'latin1').copy(key, 0, 0, 8);
  for (let i = 0; i < 8; i++) {
    let b = key[i];
    let reversed = 0;
    for (let bit = 0; bit < 8; bit++) {
      reversed = (reversed << 1) | (b & 1);
      b >>= 1;
    }
    key[i] = reversed;
  }
  return key;
}

/** Respond to the 16-byte VNC-auth DES challenge (DES-ECB with the VNC key). */
export function desChallengeResponse(challenge, password) {
  if (!Buffer.isBuffer(challenge) || challenge.length !== 16) {
    throw new Error('VNC challenge must be 16 bytes');
  }
  return desEcbEncrypt(challenge, vncDesKey(password));
}

function probeError(phase, message) {
  return Object.assign(new Error(`frame probe ${phase}: ${message}`), { phase });
}

/** Any pixel whose RGB is not (0,0,0) counts as painted content. */
function containsNonBlack(raw32) {
  for (let i = 0; i + 3 < raw32.length; i += 4) {
    if (raw32[i] !== 0 || raw32[i + 1] !== 0 || raw32[i + 2] !== 0) return true;
  }
  return false;
}

/**
 * Probe the framebuffer of the x11vnc listening on 127.0.0.1:{port}.
 *
 * Resolves with evidence: { painted, updates, width, height, ms }.
 * `painted` is true only if at least one pixel was non-black across the
 * updates received. `updates` counts FramebufferUpdate messages received
 * (the caller requires >= 2: the forced full resend proves the update path
 * delivers continuously rather than one stale snapshot).
 *
 * Rejects with an Error carrying `.phase` ('security' | 'auth' |
 * 'serverinit' | 'encoding' | 'protocol' | 'timeout' | 'socket') when the
 * RFB conversation cannot be completed.
 *
 * @param {number} port
 * @param {object} [opts]
 * @param {string | null} [opts.password] plaintext VNC password (null when x11vnc runs -nopw)
 * @param {number} [opts.timeoutMs] overall budget, default 3500 (VNC_FRAME_PROBE_TIMEOUT_MS)
 */
export function probeVncFrames(port, opts = {}) {
  const timeoutMs = Math.max(250, Number(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const password = opts.password ?? null;

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    /** Mutable diagnostics -- mirrored into rejection errors for triage. */
    const result = { painted: false, updates: 0, width: 0, height: 0, phase: 'connect', ms: 0 };

    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      try { sock.destroy(); } catch { /* already gone */ }
      result.ms = Date.now() - startedAt;
      fn(value);
    };
    const failWith = (err) => settle(reject, Object.assign(err, { probe: { ...result, ms: Date.now() - startedAt } }));

    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.setNoDelay(true);

    // ---- buffered promise-based reader (one pending read at a time) ----
    let buffered = Buffer.alloc(0);
    let pendingRead = null; // { n, resolve, reject, phase }

    const tryDeliver = () => {
      while (pendingRead && buffered.length >= pendingRead.n) {
        const out = buffered.subarray(0, pendingRead.n);
        buffered = buffered.subarray(pendingRead.n);
        const r = pendingRead;
        pendingRead = null;
        r.resolve(out);
      }
    };

    sock.on('data', (d) => { buffered = Buffer.concat([buffered, d]); tryDeliver(); });
    sock.on('error', (err) => failWith(probeError('socket', err.message)));
    sock.on('close', () => {
      if (pendingRead) {
        const r = pendingRead;
        pendingRead = null;
        r.reject(probeError('socket', 'connection closed mid-conversation'));
      }
    });

    const watchdog = setTimeout(() => {
      failWith(probeError('timeout', `probe budget of ${timeoutMs}ms exhausted at phase "${result.phase}"`));
    }, timeoutMs);

    const write = (buf) => { try { sock.write(buf); } catch { /* socket errors surface via handlers */ } };
    const readExactly = (n, phase) =>
      new Promise((res, rej) => {
        if (pendingRead) { rej(probeError('protocol', `reader overlap at ${phase}`)); return; }
        pendingRead = { n, resolve: res, reject: rej, phase };
        tryDeliver();
      });

    // ---- the RFB conversation ----
    void (async () => {
      await new Promise((res, rej) => {
        sock.once('connect', res);
        sock.once('error', rej);
      });

      result.phase = 'greeting';
      const greeting = await readExactly(12, 'greeting');
      const greetingText = greeting.toString('latin1');
      if (!/^RFB \d{3}\.\d{3}\n$/.test(greetingText)) {
        throw probeError('greeting', `not an RFB server: ${JSON.stringify(greetingText.trim())}`);
      }

      // Declare RFB 3.3: x11vnc then selects the security type as a single
      // u32 with no negotiation round-trip and no SecurityResult for None.
      write(Buffer.from('RFB 003.003\n', 'latin1'));

      result.phase = 'security';
      // Disambiguate 3.3 (u32 type: first byte 0x00) from a server that
      // answers with the 3.8 types-list anyway (first byte = count N > 0).
      const first = (await readExactly(1, 'security'))[0];
      let securityType = 0;
      if (first === 0x00) {
        const rest = await readExactly(3, 'security');
        securityType = Buffer.concat([Buffer.from([first]), rest]).readUInt32BE(0);
      } else {
        const count = first;
        if (count === 0 || count > 12) throw probeError('security', `implausible security-type count ${count}`);
        const types = await readExactly(count, 'security');
        if (types.includes(1)) securityType = 1;
        else if (types.includes(2) && password) securityType = 2;
        else throw probeError('security', `no usable security type among [${Array.from(types).join(',')}]${password ? '' : ' (no VNC password supplied for auth)'}`);
        write(Buffer.from([securityType]));
        // 3.8 negotiation: the server answers with a u32 SecurityResult.
        const negotiation = await readExactly(4, 'security');
        if (negotiation.readUInt32BE(0) !== 0) throw probeError('auth', 'server rejected security negotiation');
      }

      if (securityType === 1) {
        // RFB 3.3 None: no SecurityResult follows; fall through.
      } else if (securityType === 2) {
        result.phase = 'auth';
        const challenge = await readExactly(16, 'auth');
        write(desChallengeResponse(challenge, password));
        const verdict = await readExactly(4, 'auth');
        if (verdict.readUInt32BE(0) !== 0) throw probeError('auth', 'VNC authentication rejected (wrong password)');
      } else {
        throw probeError('security', `unsupported security type ${securityType}`);
      }

      // ClientInit: share the connection (x11vnc runs -shared anyway).
      write(Buffer.from([1]));

      result.phase = 'serverinit';
      const dims = await readExactly(4, 'serverinit');
      result.width = dims.readUInt16BE(0);
      result.height = dims.readUInt16BE(2);
      if (result.width === 0 || result.height === 0) {
        throw probeError('serverinit', `empty framebuffer ${result.width}x${result.height} (clipped window likely missing)`);
      }
      if (result.width * result.height * 4 > MAX_FRAME_BYTES) {
        throw probeError('serverinit', `framebuffer ${result.width}x${result.height} exceeds the ${MAX_FRAME_BYTES}-byte raw cap`);
      }
      const serverPixelFormat = await readExactly(16, 'serverinit');
      void serverPixelFormat; // overridden below regardless
      const nameLen = (await readExactly(4, 'serverinit')).readUInt32BE(0);
      if (nameLen > 4096) throw probeError('serverinit', `implausible desktop name length ${nameLen}`);
      if (nameLen) await readExactly(nameLen, 'serverinit');

      // SetPixelFormat -> 32bpp, 24 depth, little-endian, true colour,
      // r/g/b max 255 with shifts 16/8/0 (0x00RRGGBB in memory).
      const setPixelFormat = Buffer.alloc(20);
      setPixelFormat[0] = 0; // message type; [1..3] padding stays zero
      setPixelFormat[4] = 32; // bits-per-pixel
      setPixelFormat[5] = 24; // depth
      setPixelFormat[6] = 0; // little-endian
      setPixelFormat[7] = 1; // true colour
      setPixelFormat.writeUInt16BE(255, 8); // red-max
      setPixelFormat.writeUInt16BE(255, 10); // green-max
      setPixelFormat.writeUInt16BE(255, 12); // blue-max
      setPixelFormat[14] = 16; // red-shift
      setPixelFormat[15] = 8; // green-shift
      setPixelFormat[16] = 0; // blue-shift
      write(setPixelFormat);

      // SetEncodings -> Raw only. 1 + 1 pad + u16 count + 4*count bytes (8 total for one).
      const setEncodings = Buffer.alloc(8);
      setEncodings[0] = 2;
      setEncodings.writeUInt16BE(1, 2);
      setEncodings.writeInt32BE(0, 4); // Raw
      write(setEncodings);

      const updateRequest = () => {
        const req = Buffer.alloc(10);
        req[0] = 3;
        req[1] = 0; // full (non-incremental) update
        req.writeUInt16BE(0, 2); // x
        req.writeUInt16BE(0, 4); // y
        req.writeUInt16BE(result.width, 6); // w
        req.writeUInt16BE(result.height, 8); // h
        return req;
      };

      /** Parse one FramebufferUpdate message: { sawContent, anyRect } */
      const readFramebufferUpdate = async () => {
        const header = await readExactly(3, 'frame');
        const rectCount = header.readUInt16BE(1);
        let sawContent = false;
        let anyRect = false;
        for (let i = 0; i < rectCount; i++) {
          const rect = await readExactly(12, 'frame');
          const w = rect.readUInt16BE(4);
          const h = rect.readUInt16BE(6);
          const encoding = rect.readInt32BE(8);
          if (encoding !== 0) {
            throw probeError('encoding', `server sent encoding ${encoding} although only Raw was requested`);
          }
          const bytes = w * h * 4;
          if (bytes <= 0 || bytes > MAX_FRAME_BYTES) {
            throw probeError('encoding', `implausible raw rectangle ${w}x${h}`);
          }
          const pixels = await readExactly(bytes, 'frame');
          anyRect = true;
          if (containsNonBlack(pixels)) sawContent = true;
        }
        return { sawContent, anyRect };
      };

      // ---- frame #1: full (non-incremental) update ----
      result.phase = 'firstframe';
      write(updateRequest());

      // ---- message loop ----
      for (;;) {
        const type = (await readExactly(1, 'frame'))[0];
        if (type === 0) {
          const { sawContent, anyRect } = await readFramebufferUpdate();
          result.updates += 1;
          if (sawContent) result.painted = true;
          result.emptyRects = result.emptyRects || !anyRect;

          if (result.updates === 1) {
            // Frame #2: ANOTHER full request forces x11vnc to resend the
            // complete framebuffer even when nothing changed -- proof the
            // update path delivers continuously, not one stale snapshot.
            result.phase = 'secondframe';
            write(updateRequest());
            continue;
          }
          // Two sequential updates received -> evidence complete.
          settle(resolve, result);
          return;
        }
        if (type === 1) {
          // SetColourMapEntries: pad u8, first-colour u16, n-colours u16, n*6
          const header = await readExactly(5, 'colormap');
          const n = header.readUInt16BE(3);
          if (n) await readExactly(n * 6, 'colormap');
          continue;
        }
        if (type === 2) continue; // Bell: no payload
        if (type === 3) {
          // ServerCutText: pad u8 + pad u16 + length u32 + text
          const header = await readExactly(7, 'cuttext');
          const len = header.readUInt32BE(3);
          if (len && len <= 1 << 20) await readExactly(len, 'cuttext');
          continue;
        }
        throw probeError('protocol', `unexpected server message type ${type}`);
      }
    })().catch((err) => {
      failWith(err instanceof Error ? err : probeError('protocol', String(err)));
    });
  });
}
