import { describe, expect, test, afterEach } from '@jest/globals';
import net from 'node:net';
import crypto from 'node:crypto';
import { probeVncFrames, vncDesKey, desChallengeResponse } from './frame-probe.js';

/**
 * Fake RFB servers speaking just enough protocol for the probe: greeting,
 * RFB 3.3 security (None, or classic VNC DES auth), ServerInit, then Raw
 * framebuffer updates on demand. These mirror what x11vnc actually does for
 * a 3.3 client, so the probe is exercised against the real wire contract.
 */

/** Build one Raw framebuffer-update message for w x h pixels. */
function framebufferUpdate(w, h, pixels) {
  const msg = Buffer.alloc(4 + 12 + pixels.length);
  msg[0] = 0; // FramebufferUpdate
  msg[1] = 0; // padding
  msg.writeUInt16BE(1, 2); // one rectangle
  msg.writeUInt16BE(0, 4); // x
  msg.writeUInt16BE(0, 6); // y
  msg.writeUInt16BE(w, 8);
  msg.writeUInt16BE(h, 10);
  msg.writeInt32BE(0, 12); // Raw encoding
  pixels.copy(msg, 16);
  return msg;
}

function paintedPixels(w, h) {
  const px = Buffer.alloc(w * h * 4); // black
  const idx = (1 * w + 1) * 4;
  px[idx] = 255; px[idx + 1] = 255; px[idx + 2] = 255; // one white pixel
  return px;
}

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/** Painted (non-black) frame; all-black frame; or custom pixel builders. */
function createFakeRfbServer({ password = null, frames = null, securityList = null, failAuth = false, stallAfter = null } = {}) {
  const W = 8;
  const H = 4;
  const defaultFrames = [paintedPixels(W, H), paintedPixels(W, H)];
  const effectiveFrames = frames ?? defaultFrames;

  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let phase = 'greeting';
    let framesSent = 0;
    let challenge = null;

    const send = (d) => sock.write(d);
    const sendServerInit = () => {
      const name = Buffer.from('fake-x11vnc', 'latin1');
      const init = Buffer.alloc(4 + 16 + 4 + name.length);
      init.writeUInt16BE(W, 0);
      init.writeUInt16BE(H, 2);
      // pixel format (overridden by the client anyway)
      init[4] = 32; init[5] = 24; init[6] = 0; init[7] = 1;
      init.writeUInt16BE(255, 8); init.writeUInt16BE(255, 10); init.writeUInt16BE(255, 12);
      init[14] = 16; init[15] = 8; init[16] = 0;
      init.writeUInt32BE(name.length, 20);
      name.copy(init, 24);
      send(init);
    };

    const handle = () => {
      for (;;) {
        if (phase === 'greeting-ack' && buf.length >= 12) {
          buf = buf.subarray(12);
          phase = 'security';
          if (securityList) {
            // 3.8 style: count + types. The client answers with one byte.
            send(Buffer.from([securityList.length, ...securityList]));
            phase = 'security-result';
          } else if (password) {
            challenge = crypto.randomBytes(16);
            const t = Buffer.alloc(4);
            t.writeUInt32BE(2, 0);
            send(t);
            send(challenge);
            phase = 'auth-response';
          } else {
            const t = Buffer.alloc(4);
            t.writeUInt32BE(1, 0);
            send(t);
            phase = 'client-init';
          }
          continue;
        }
        if (phase === 'auth-response' && buf.length >= 16) {
          const response = buf.subarray(0, 16);
          buf = buf.subarray(16);
          const expected = desChallengeResponse(challenge, password);
          const ok = !failAuth && response.equals(expected);
          const verdict = Buffer.alloc(4);
          verdict.writeUInt32BE(ok ? 0 : 1, 0);
          send(verdict);
          phase = 'client-init';
          continue;
        }
        if (phase === 'client-init' && buf.length >= 1) {
          buf = buf.subarray(1);
          phase = 'run';
          sendServerInit();
          continue;
        }
        if (phase === 'security-result' && buf.length >= 1) {
          // 3.8 list path: client sent the chosen type; reply SecurityResult 0.
          buf = buf.subarray(1);
          const verdict = Buffer.alloc(4);
          verdict.writeUInt32BE(0, 0);
          send(verdict);
          phase = 'client-init';
          continue;
        }
        if (phase === 'run' && buf.length >= 1) {
          const type = buf[0];
          if (type === 0 && buf.length >= 20) { buf = buf.subarray(20); continue; } // SetPixelFormat
          if (type === 2 && buf.length >= 4) {
            const count = buf.readUInt16BE(2);
            const total = 4 + count * 4;
            if (buf.length >= total) { buf = buf.subarray(total); continue; }
          }
          if (type === 3 && buf.length >= 10) {
            buf = buf.subarray(10);
            if (stallAfter !== null && framesSent >= stallAfter) return; // go silent
            if (framesSent < effectiveFrames.length) {
              send(framebufferUpdate(W, H, effectiveFrames[framesSent]));
              framesSent += 1;
            }
            continue;
          }
          return; // incomplete message -- wait for more data
        }
        return;
      }
    };

    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      handle();
    });
    send(Buffer.from('RFB 003.008\n', 'latin1'));
    phase = 'greeting-ack';
  });
  cleanups.push(() => new Promise((r) => server.close(r)));
  return { server, start: () => listen(server), W, H };
}

describe('frame probe — vncDesKey / desChallengeResponse', () => {
  test('bit-reverses each password byte, truncating/padding to 8', () => {
    // 'a' = 0x61 (0b01100001) reversed -> 0b10000110 = 0x86
    expect(Array.from(vncDesKey('a'))).toEqual([0x86, 0, 0, 0, 0, 0, 0, 0]);
    // 'B' = 0x42 is a bit palindrome
    expect(Array.from(vncDesKey('B'))).toEqual([0x42, 0, 0, 0, 0, 0, 0, 0]);
    // truncated to the first 8 bytes
    expect(Array.from(vncDesKey('1234567890'))).toEqual(Array.from(vncDesKey('12345678')));
    // empty -> 8 zero bytes
    expect(Array.from(vncDesKey(''))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  test('challenge response is DES-ECB over the 16-byte challenge with the VNC key', () => {
    const challenge = Buffer.from('0123456789abcdeffedcba9876543210', 'hex'); // 16 bytes
    const response = desChallengeResponse(challenge, 'probe-pass');
    expect(response).toHaveLength(16);
    // Deterministic for the same password.
    expect(desChallengeResponse(challenge, 'probe-pass').equals(response)).toBe(true);
    // Different passwords -> different responses.
    expect(desChallengeResponse(challenge, 'other').equals(response)).toBe(false);
  });

  test('the DES primitive matches the published textbook ECB vector', () => {
    // Classic DES-ECB example (Schneier / standard test vector):
    //   key 0x0123456789ABCDEF, plaintext "Now is the time" (16 bytes)
    //   -> ciphertext 3FA40E8A984D4815 6A271787AB8883F9
    // This pins the degenerate-3DES single-DES emulation independently of
    // the implementation, including on OpenSSL builds without single DES.
    const key = Buffer.from('0123456789ABCDEF', 'hex');
    const plain = Buffer.from('Now is the time ', 'latin1'); // 16 bytes incl. trailing space
    const expected = Buffer.from('3FA40E8A984D48156A271787AB8883F9', 'hex');
    // Reach the primitive through the public challenge-response API: derive
    // the VNC key that maps back to the raw key by choosing the password
    // whose bit-reversed derivation IS the textbook key.
    const passwordBytes = Buffer.alloc(8);
    for (let i = 0; i < 8; i++) {
      let b = key[i];
      let reversed = 0;
      for (let bit = 0; bit < 8; bit++) { reversed = (reversed << 1) | (b & 1); b >>= 1; }
      passwordBytes[i] = reversed;
    }
    const response = desChallengeResponse(plain, passwordBytes.toString('latin1'));
    expect(response.equals(expected)).toBe(true);
  });

  test('rejects a malformed challenge length', () => {
    expect(() => desChallengeResponse(Buffer.alloc(8), 'x')).toThrow(/16 bytes/);
  });
});

describe('frame probe — probeVncFrames', () => {
  test('resolves painted:true with two updates against an unauthenticated RFB server', async () => {
    const fake = createFakeRfbServer();
    const port = await fake.start();
    const result = await probeVncFrames(port, { timeoutMs: 2000 });
    expect(result.painted).toBe(true);
    expect(result.updates).toBeGreaterThanOrEqual(2);
    expect(result.width).toBe(fake.W);
    expect(result.height).toBe(fake.H);
  });

  test('resolves painted:false when every delivered pixel is black', async () => {
    const W = 8;
    const H = 4;
    const fake = createFakeRfbServer({ frames: [Buffer.alloc(W * H * 4), Buffer.alloc(W * H * 4)] });
    const port = await fake.start();
    const result = await probeVncFrames(port, { timeoutMs: 2000 });
    expect(result.updates).toBeGreaterThanOrEqual(2);
    expect(result.painted).toBe(false);
  });

  test('completes VNC DES authentication with the correct password', async () => {
    const fake = createFakeRfbServer({ password: 'bridge-pass' });
    const port = await fake.start();
    const result = await probeVncFrames(port, { password: 'bridge-pass', timeoutMs: 2000 });
    expect(result.painted).toBe(true);
    expect(result.updates).toBeGreaterThanOrEqual(2);
  });

  test('reports auth failure for a wrong password', async () => {
    const fake = createFakeRfbServer({ password: 'bridge-pass' });
    const port = await fake.start();
    await expect(probeVncFrames(port, { password: 'wrong-pass', timeoutMs: 2000 }))
      .rejects.toMatchObject({ phase: 'auth' });
  });

  test('tolerates a server that negotiates with a 3.8-style security types list', async () => {
    const fake = createFakeRfbServer({ securityList: [1] });
    const port = await fake.start();
    const result = await probeVncFrames(port, { timeoutMs: 2000 });
    expect(result.painted).toBe(true);
    expect(result.updates).toBeGreaterThanOrEqual(2);
  });

  test('rejects with phase "timeout" when the server stalls mid-conversation', async () => {
    const fake = createFakeRfbServer({ stallAfter: 1 });
    const port = await fake.start();
    // Frame #1 arrives; frame #2 never does (stallAfter: 1).
    await expect(probeVncFrames(port, { timeoutMs: 400 })).rejects.toMatchObject({ phase: 'timeout' });
  });

  test('rejects when the port speaks something that is not RFB', async () => {
    const server = net.createServer((sock) => { sock.write('HTTP/1.1 200 OK\r\n\r\n'); });
    cleanups.push(() => new Promise((r) => server.close(r)));
    const port = await listen(server);
    await expect(probeVncFrames(port, { timeoutMs: 800 })).rejects.toMatchObject({ phase: 'greeting' });
  });
});
