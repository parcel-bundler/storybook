#!/usr/bin/env node

// Publishes staged `@parcel/tsdiffer-*` platform packages before `@parcel/tsdiffer`.
// Already-published versions are skipped so partial runs can be safely retried.

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const CRATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_STAGED_DIR = path.join(CRATE_DIR, 'npm');

const USAGE = `Usage: node scripts/publish-npm-packages.mjs [options]

Options:
  --dir=<path>         Staged packages or packed tarballs directory (default: crates/tsdiffer/npm)
  --pack-dir=<path>    Pack staged packages into .tgz tarballs in <path> instead of publishing
  --tag=<tag>          Explicit npm dist-tag (defaults to prerelease identifier or "latest")
  --dry-run            Pass --dry-run to npm publish and skip registry version checks
  -h, --help           Show this help message`;

export function parsePublishArgs(argv = process.argv.slice(2)) {
  let dir = DEFAULT_STAGED_DIR;
  let packDir = null;
  let tag = '';
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg.startsWith('--dir=')) {
      dir = path.resolve(arg.slice('--dir='.length));
    } else if (arg === '--dir' && i + 1 < argv.length) {
      dir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--pack-dir=')) {
      packDir = path.resolve(arg.slice('--pack-dir='.length));
    } else if (arg === '--pack-dir' && i + 1 < argv.length) {
      packDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    } else if (arg === '--tag' && i + 1 < argv.length) {
      tag = argv[++i];
    } else {
      throw new Error(`unknown argument: ${arg}\n\n${USAGE}`);
    }
  }

  return {dir, packDir, tag, dryRun, help};
}

export function distTag(version, explicitTag = '') {
  if (explicitTag) {
    return explicitTag;
  }
  const prerelease = version.split('-')[1];
  if (!prerelease) {
    return 'latest';
  }
  const identifier = prerelease.split('.')[0];
  return /^[a-zA-Z][a-zA-Z0-9-]*$/.test(identifier) ? identifier : 'next';
}

export function discoverStagedPackages(stagedDir) {
  if (!fs.existsSync(stagedDir)) {
    throw new Error(`staged packages directory does not exist: ${stagedDir}`);
  }

  const packages = [];
  for (const entry of fs.readdirSync(stagedDir, {withFileTypes: true})) {
    const entryPath = path.join(stagedDir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.tgz')) {
      const pkg = JSON.parse(
        execFileSync('tar', ['-xzOf', entryPath, 'package/package.json'], {encoding: 'utf8'})
      );
      packages.push({target: entryPath, pkg});
      continue;
    }
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name.startsWith('@')) {
      for (const scoped of fs.readdirSync(entryPath, {withFileTypes: true})) {
        if (!scoped.isDirectory()) {
          continue;
        }
        const pkgDir = path.join(entryPath, scoped.name);
        const manifestPath = path.join(pkgDir, 'package.json');
        if (fs.existsSync(manifestPath)) {
          packages.push({target: pkgDir, pkg: JSON.parse(fs.readFileSync(manifestPath, 'utf8'))});
        }
      }
    } else {
      const manifestPath = path.join(entryPath, 'package.json');
      if (fs.existsSync(manifestPath)) {
        packages.push({target: entryPath, pkg: JSON.parse(fs.readFileSync(manifestPath, 'utf8'))});
      }
    }
  }

  if (packages.length === 0) {
    throw new Error(`no staged packages found under ${stagedDir}`);
  }
  return packages;
}

export function publishOrder(packages) {
  const byName = new Map(packages.map(entry => [entry.pkg.name, entry]));
  const ordered = [];
  const placed = new Set();

  const sorted = [...packages].sort((a, b) => a.pkg.name.localeCompare(b.pkg.name));
  const wrappers = sorted.filter(
    entry => Object.keys(entry.pkg.optionalDependencies ?? {}).length > 0
  );
  const platforms = sorted.filter(entry => !wrappers.includes(entry));

  for (const entry of platforms) {
    ordered.push(entry);
    placed.add(entry.pkg.name);
  }

  for (const wrapper of wrappers) {
    const missing = Object.entries(wrapper.pkg.optionalDependencies ?? {})
      .filter(([depName, depVersion]) => {
        const staged = byName.get(depName);
        return !staged || staged.pkg.version !== depVersion;
      })
      .map(([depName, depVersion]) => `${depName}@${depVersion}`);
    if (missing.length > 0) {
      throw new Error(
        `refusing to publish ${wrapper.pkg.name}@${wrapper.pkg.version}: missing staged platform package(s): ${missing.join(', ')}`
      );
    }
    ordered.push(wrapper);
    placed.add(wrapper.pkg.name);
  }

  return ordered;
}

function defaultIsPublished(name, version) {
  let output;
  try {
    output = execFileSync('npm', ['view', name, 'versions', '--json', '--prefer-online'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    if (/\bE404\b/.test(`${err.stdout}${err.stderr}`)) {
      return false;
    }
    throw err;
  }
  return [JSON.parse(output)].flat().includes(version);
}

function defaultPublish(target, tag, dryRun) {
  const args = ['publish', target, '--access', 'public', '--tag', tag];
  if (dryRun) {
    args.push('--dry-run');
  }
  execFileSync('npm', args, {stdio: 'inherit'});
}

function defaultPack(pkgDir, packDir) {
  execFileSync('npm', ['pack', pkgDir, '--pack-destination', packDir], {stdio: 'inherit'});
}

export function publishPackages({
  argv = process.argv.slice(2),
  isPublishedFn = defaultIsPublished,
  publishFn = defaultPublish,
  packFn = defaultPack,
  log = console.log
} = {}) {
  const options = parsePublishArgs(argv);
  if (options.help) {
    log(USAGE);
    return {help: true, published: [], skipped: [], packed: []};
  }

  const packages = publishOrder(discoverStagedPackages(options.dir));
  if (options.packDir) {
    fs.rmSync(options.packDir, {recursive: true, force: true});
    fs.mkdirSync(options.packDir, {recursive: true});
    const packed = [];
    for (const {target, pkg} of packages) {
      log(`npm pack ${pkg.name}@${pkg.version}`);
      packFn(target, options.packDir);
      packed.push(`${pkg.name}@${pkg.version}`);
    }
    return {published: [], skipped: [], packed};
  }

  const published = [];
  const skipped = [];

  for (const {target, pkg} of packages) {
    if (!options.dryRun && isPublishedFn(pkg.name, pkg.version)) {
      log(`${pkg.name}@${pkg.version} is already published; skipping.`);
      skipped.push(`${pkg.name}@${pkg.version}`);
      continue;
    }

    const tag = distTag(pkg.version, options.tag);
    log(`${options.dryRun ? '[dry-run] ' : ''}npm publish ${pkg.name}@${pkg.version} --tag ${tag}`);
    publishFn(target, tag, options.dryRun);
    published.push(`${pkg.name}@${pkg.version}`);
  }

  return {published, skipped, packed: []};
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  publishPackages();
}
