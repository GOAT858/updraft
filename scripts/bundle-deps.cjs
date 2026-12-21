// Copies every runtime dependency of the app into the bundle, found by walking
// package.json files the way Node resolves them. Dev dependencies (Electron) stay
// out. Usage: node scripts/bundle-deps.cjs <bundle app dir>
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const dest = path.resolve(process.argv[2]);
const found = new Set();

function resolveDir(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (dir === root || path.dirname(dir) === dir) return null;
  }
}

function walk(pkgDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const optional = { ...pkg.optionalDependencies, ...Object.fromEntries(Object.entries(pkg.peerDependenciesMeta || {}).filter(([, m]) => m.optional)) };
  const wanted = { ...pkg.dependencies, ...pkg.optionalDependencies, ...(pkgDir === root ? {} : pkg.peerDependencies) };
  for (const name of Object.keys(wanted)) {
    const dir = resolveDir(name, pkgDir);
    if (!dir) {
      if (!(name in optional)) throw new Error(`Missing dependency ${name} (needed by ${pkg.name || 'the app'}). Run npm install.`);
      continue;
    }
    if (found.has(dir)) continue;
    found.add(dir);
    walk(dir);
  }
}

walk(root);
for (const dir of found) fs.cpSync(dir, path.join(dest, path.relative(root, dir)), { recursive: true });
console.log(`Bundled ${found.size} runtime packages`);
