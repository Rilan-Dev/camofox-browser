#!/usr/bin/env node
/// Release integrity gate (#169) — fail-closed static invariants.
///
/// Runs BEFORE any dependency install, build, or test step in CI. It only
/// reads files and asserts; it never executes project code and it never
/// installs anything. Any violation, any unexpected error, or any missing
/// expectation is a failure — the gate never passes silently.
///
/// Invariants (all derived from the 233486b / ea7beca reintroduction
/// forensics in docs/architecture/security/):
/// Standalone engine adaptation of the reviewed Manager gate (#169).
/// Static defense against known bootstrap regressions, not a full security audit.
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const ROOT = realpathSync(process.cwd());
const violations = [];
const violation = (rule, detail) => violations.push(`[integrity] ${rule}: ${detail}`);

// -- tracked file list (fail-closed if git is unusable) --------------------
let tracked;
try {
  tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 24 })
    .split('\0')
    .filter(Boolean);
  if (tracked.length === 0) violation('git ls-files', 'returned no tracked files — refusing to pass an unreadable tree');
} catch (error) {
  violation('git ls-files', `failed — ${error.message}`);
  process.exit(1);
}

// Check the actual worktree, including missing tracked files and unexpected
// filesystem entries at previously affected locations. Reject nonregular
// tracked files and redirected paths before scanning file contents.
function entry(path) {
  try { return lstatSync(`${ROOT}/${path}`); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
for (const path of tracked) {
  if (!entry(path)?.isFile() || realpathSync(`${ROOT}/${path}`) !== `${ROOT}/${path}`) {
    violation('tracked file', `${path} missing, redirected or not a regular file`);
  }
}

for (const required of ['package.json', '.gitignore', 'tools/windows-utm/build-fat-bootstrap.py']) {
  if (!tracked.includes(required)) violation('tracked file', `${required} is not tracked`);
}
if (violations.length) {
  process.stderr.write('release-integrity-gate: FAILED worktree validation\n' + violations.join('\n') + '\n');
  process.exit(1);
}

// Standalone engine does not contain the Manager PostCSS or mini-services tree.
if (entry('init')) violation('init dropper', 'unexpected root bootstrap file');
for (const path of tracked.filter(p => p === 'init' || p.endsWith('/init'))) {
  violation('init dropper', 'unexpected tracked file: '+path);
}

// -- invariant 3: secrets stay ignored --------------------------------------
try {
  const gitignore = readFileSync(`${ROOT}/.gitignore`, 'utf8');
  const lines = gitignore.split(/\r?\n/);
  for (const line of ['.env', '.env.*']) {
    if (!lines.includes(line)) {
      violation('.gitignore', `must ignore ${line} — its removal exposed secret files in 233486b/ea7beca`);
    }
  }
} catch (error) {
  violation('.gitignore', `unreadable or missing — ${error.message}`);
}

// Verify effective ignore policy, not just the presence of two literal lines.
const directories = new Set(['']);
for (const path of tracked) {
  const parts = path.split('/');
  const name = parts.pop();
  if (/^\.env(?:\.|$)/.test(name) && name !== '.env.example') {
    violation('tracked environment file', path);
  }
  for (let i = 1; i <= parts.length; i++) directories.add(parts.slice(0, i).join('/'));
}
const probes = [...directories].flatMap(dir =>
  ['.env', '.env.local', '.env.production', '.env.release-integrity-probe'].map(name => dir ? dir + '/' + name : name));
try {
  // No file contents are read. --no-index also checks paths already tracked.
  const ignored = new Set(execFileSync('git', ['-c','core.excludesFile=/dev/null','check-ignore','--no-index','--stdin','-z'], {
    cwd: ROOT, input: probes.join('\0') + '\0', encoding: 'utf8', maxBuffer: 1 << 24
  }).split('\0').filter(Boolean));
  for (const path of probes) if (!ignored.has(path)) violation('effective environment ignore', path);
} catch {
  violation('effective environment ignore', 'Git ignore verification failed or no probes were ignored');
}

// -- invariant 4: dead-drop loader directory absent -------------------------
if (entry('tools/windows-utm/utils')) violation('windows-utm utils', 'unexpected loader directory or file in worktree');
for (const path of tracked.filter((p) => /^tools\/windows-utm\/utils\//.test(p))) {
  violation('windows-utm utils', `${path} — the session.py dead-drop loader kit was restored through this directory`);
}

// -- invariant 5: no dropper chains in package scripts ----------------------
for (const path of tracked.filter((p) => /(^|\/)package\.json$/.test(p))) {
  try {
    const pkg = JSON.parse(readFileSync(`${ROOT}/${path}`, 'utf8'));
    for (const [name, value] of Object.entries(pkg.scripts ?? {})) {
      if (typeof value === 'string' && /(node\s+init\b|(^|[&;]\s*)init\s+&&)/.test(value)) {
        violation('package script', `${path} script "${name}" chains a bootstrap dropper: [redacted]`);
      }
    }
  } catch (error) {
    violation('package script', `${path} unparseable — ${error.message}`);
  }
}

// -- invariant 6: UTM bootstrap builders import only the standard library ---
for (const path of tracked.filter((p) => /^tools\/windows-utm\/.*\.py$/.test(p))) {
  let source;
  try { source = readFileSync(`${ROOT}/${path}`, 'utf8'); } catch (error) {
    violation('windows-utm import', `${path} unreadable — ${error.message}`);
    continue;
  }
  if (/^\s*import\s+utils\.(session|transport)\b/m.test(source) || /from\s+utils\.(session|transport)\s+import/m.test(source)) {
    violation('windows-utm import', `${path} imports the dead-drop loader — only stdlib imports are allowed here`);
  }
}

// -- invariant 7: IOC strings exist only in the forensic evidence docs ------
const IOC_PATTERNS = [
  /ethplorer/i,
  /0x87eeaf7a915e82e91c206a8d27621ae8f63eb1da/i,
  /ethereum\.publicnode\.com/i,
  /eval\(atob\(/,
];
const EVIDENCE_ALLOWLIST = new Set([
  'docs/architecture/security/sandbox-c2-loader-evidence-2026-12-04.md',
  'docs/architecture/security/sandbox-c2-reintroduction-evidence-2026-12-14.md',
  'docs/architecture/security/sandbox-c2-evil-merge-fourth-sweep-2026-12-23.md',
  // This checker necessarily spells out the IOCs it tests for.
  'scripts/release-integrity-gate.mjs',
]);
for (const path of tracked) {
  if (EVIDENCE_ALLOWLIST.has(path)) continue;
  if (!/\.(js|mjs|cjs|ts|tsx|py|json|ya?ml|sh|sql|prisma|txt|html|css)$/i.test(path) && !path.startsWith('.github/workflows/')) continue;
  let source;
  try { source = readFileSync(`${ROOT}/${path}`, 'utf8'); } catch (error) {
    violation('C2 IOC', `${path} unreadable — ${error.message}`);
    continue;
  }
  for (const pattern of IOC_PATTERNS) {
    if (pattern.test(source)) {
      violation('C2 IOC', `${path} contains a known dead-drop/C2 marker (${pattern})`);
      break;
    }
  }
}

// -- invariant 8: no obfuscated single-line payloads ------------------------
// The third sweep (evil merge 00806bb in camofox-manager, and the tracked
// 34,215-byte CRLF `init` dropper this repository carried) smuggled payloads
// that lived on single lines tens of thousands of characters long. This
// repository has no legitimate source or data line anywhere near that length
// (the longest genuine line is under 1,000 characters), so anything over the
// limit is treated as obfuscation and fails the release.
const LINE_LIMIT = 4000;
for (const path of tracked) {
  if (!/\.(js|mjs|cjs|ts|tsx|py|json|ya?ml|sh|sql|prisma|txt|html|css)$/i.test(path) && !path.startsWith('.github/workflows/')) continue;
  let source;
  try { source = readFileSync(`${ROOT}/${path}`, 'utf8'); } catch (error) {
    violation('long line', `${path} unreadable — ${error.message}`);
    continue;
  }
  for (const line of source.split('\n')) {
    if (line.length > LINE_LIMIT) {
      violation('long line', `${path} contains a ${line.length}-character line (limit ${LINE_LIMIT}) — obfuscated or minified payloads are not legitimate source`);
      break;
    }
  }
}

// -- verdict -----------------------------------------------------------------
if (violations.length > 0) {
  const unique = [...new Set(violations)];
  process.stderr.write(`release-integrity-gate: FAILED with ${unique.length} violation(s)\n`);
  for (const entry of unique) process.stderr.write(`  ${entry}\n`);
  process.stderr.write('Refusing to proceed to any install/build/test step with an unsafe tree.\n');
  process.exit(1);
}
process.stdout.write(`release-integrity-gate: PASS (${tracked.length} tracked files checked)\n`);
