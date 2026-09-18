// Publish the manifest through which the hub finds a personal Pi. What the hub
// does with it is in packages/hub/src/shared-pi.ts.
//
//   node scripts/pi-manifest.mjs <state-dir> <node> <launcher> <pi-program>
//
// Exit 3: the program is not Pi's npm package (a self-contained binary, say).
// It has no package root to name, so it belongs in config.toml instead.
// Exit 1: the result would fail the hub's own checks, and nothing is written.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { personalPiManifest, readPiManifest } from '../packages/hub/dist/shared-pi.js';

const PACKAGE = '@earendil-works/pi-coding-agent';
const [stateDir, node, launcher, program] = process.argv.slice(2);
if (!program) {
  process.stderr.write('usage: pi-manifest.mjs <state-dir> <node> <launcher> <pi-program>\n');
  process.exit(2);
}

// The nearest package.json above the program decides: Pi's own, or not Pi.
let packageRoot = dirname(realpathSync(program));
while (!existsSync(join(packageRoot, 'package.json'))) {
  if (dirname(packageRoot) === packageRoot) {
    process.stderr.write('not an installed Pi package\n');
    process.exit(3);
  }
  packageRoot = dirname(packageRoot);
}
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
if (pkg.name !== PACKAGE) {
  process.stderr.write('not an installed Pi package\n');
  process.exit(3);
}

// A user-private-group umask (002, Ubuntu's default) leaves everything npm and
// tar create group-writable, and the hub rightly refuses to run code another
// account could change. Tighten what the installers made inside the state
// directory. Anything outside it is not ours to change, and the check below
// names it instead.
const state = realpathSync(stateDir);
const tighten = path => {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || info.uid !== process.getuid()) return;
  if (info.mode & 0o022) chmodSync(path, info.mode & 0o7755);
  if (info.isDirectory()) for (const entry of readdirSync(path)) tighten(join(path, entry));
};
if (lstatSync(state).mode & 0o022) chmodSync(state, lstatSync(state).mode & 0o7755);
const targets = [realpathSync(node), realpathSync(launcher), packageRoot];
for (const top of new Set(targets.map(target => relative(state, target).split(sep)[0]))) {
  if (top && top !== '..' && !top.startsWith(`..${sep}`)) tighten(join(state, top));
}

const path = personalPiManifest(stateDir);
mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
const staged = `${path}.${process.pid}`;
const manifest = { version: pkg.version, node: targets[0], launcher: targets[1], packageRoot };
writeFileSync(staged, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
chmodSync(staged, 0o644);
try {
  readPiManifest(staged, 'personal');
} catch (error) {
  rmSync(staged, { force: true });
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
renameSync(staged, path);
process.stdout.write(`${JSON.stringify({ manifest: path, version: pkg.version })}\n`);
