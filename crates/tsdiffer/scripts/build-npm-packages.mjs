#!/usr/bin/env node
'use strict';

// Stages platform packages and the wrapper package under `npm/`.
// Wrapper `optionalDependencies` are generated here so the in-repo manifest stays installable.

import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const CRATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = path.resolve(CRATE_DIR, '../..');
const OUT_DIR = path.join(CRATE_DIR, 'npm');
const CRATE_NAME = 'tsdiffer';
const BIN_NAME = 'tsdiff';

// `os`/`cpu`/`libc` must match `process.platform`/`process.arch` used by `bin/tsdiff`.
const TARGETS = [
  {suffix: 'darwin-arm64', rust: 'aarch64-apple-darwin', os: 'darwin', cpu: 'arm64'},
  {suffix: 'darwin-x64', rust: 'x86_64-apple-darwin', os: 'darwin', cpu: 'x64'},
  {
    suffix: 'linux-x64-gnu',
    rust: 'x86_64-unknown-linux-gnu',
    os: 'linux',
    cpu: 'x64',
    libc: 'glibc'
  },
  {
    suffix: 'linux-arm64-gnu',
    rust: 'aarch64-unknown-linux-gnu',
    os: 'linux',
    cpu: 'arm64',
    libc: 'glibc'
  },
  {
    suffix: 'linux-x64-musl',
    rust: 'x86_64-unknown-linux-musl',
    os: 'linux',
    cpu: 'x64',
    libc: 'musl'
  },
  {
    suffix: 'linux-arm64-musl',
    rust: 'aarch64-unknown-linux-musl',
    os: 'linux',
    cpu: 'arm64',
    libc: 'musl'
  }
];

const manifest = readJson(path.join(CRATE_DIR, 'package.json'));
const {name, version} = manifest;
const shouldBuild = !process.argv.includes('--no-build');
const targets = selectedTargets();

fs.rmSync(OUT_DIR, {recursive: true, force: true});
fs.mkdirSync(OUT_DIR, {recursive: true});

const staged = [];
for (const target of targets) {
  if (shouldBuild) {
    build(target);
  }
  const executable = target.os === 'win32' ? `${BIN_NAME}.exe` : BIN_NAME;
  const binary = path.join(WORKSPACE_ROOT, 'target', target.rust, 'release', executable);
  if (!fs.existsSync(binary)) {
    throw new Error(
      `missing binary for ${target.suffix} at ${path.relative(WORKSPACE_ROOT, binary)}\n` +
        (shouldBuild
          ? ''
          : 'Run without --no-build, or collect the CI artifact for this target first.')
    );
  }
  staged.push(stagePlatformPackage(target, binary, executable));
}

stageWrapper(staged);

console.log(`\nStaged ${staged.length + 1} packages in ${path.relative(process.cwd(), OUT_DIR)}`);
console.log(
  'Publish the platform packages before the wrapper, or its optionalDependencies will not resolve.'
);

function build(target) {
  console.log(`building ${target.rust}`);
  execFileSync(
    'cargo',
    ['build', '--release', '-p', CRATE_NAME, '--bin', BIN_NAME, '--target', target.rust],
    {
      cwd: WORKSPACE_ROOT,
      stdio: 'inherit'
    }
  );
}

function selectedTargets() {
  const arg = process.argv.find(a => a.startsWith('--targets='));
  if (!arg) {
    return TARGETS;
  }

  const wanted = arg.slice('--targets='.length).split(',').filter(Boolean);
  const unknown = wanted.filter(w => !TARGETS.some(t => t.suffix === w));
  if (unknown.length > 0) {
    throw new Error(
      `unknown target(s): ${unknown.join(', ')}\nKnown: ${TARGETS.map(t => t.suffix).join(', ')}`
    );
  }
  return TARGETS.filter(t => wanted.includes(t.suffix));
}

function stagePlatformPackage(target, binary, executable) {
  const pkgName = `${name}-${target.suffix}`;
  const dir = path.join(OUT_DIR, pkgName);
  fs.mkdirSync(dir, {recursive: true});

  writeJson(path.join(dir, 'package.json'), {
    name: pkgName,
    version,
    description: `The ${name} binary for ${target.os} ${target.cpu}.`,
    license: manifest.license,
    repository: manifest.repository,
    publishConfig: manifest.publishConfig,
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc ? {libc: [target.libc]} : {}),
    // Keep binary unpacked on disk under Yarn PnP.
    preferUnplugged: true,
    files: [executable]
  });

  // Copy (don't link) and ensure executable permissions.
  const dest = path.join(dir, executable);
  fs.copyFileSync(binary, dest);
  fs.chmodSync(dest, 0o755);

  console.log(`  staged ${pkgName}`);
  return pkgName;
}

function stageWrapper(platformPackages) {
  const dir = path.join(OUT_DIR, name);
  fs.mkdirSync(path.join(dir, 'bin'), {recursive: true});

  const published = {...manifest};
  // Strip repo-only fields before publishing.
  delete published.private;
  delete published.scripts;
  published.optionalDependencies = Object.fromEntries(platformPackages.map(pkg => [pkg, version]));

  writeJson(path.join(dir, 'package.json'), published);
  fs.copyFileSync(path.join(CRATE_DIR, 'bin', BIN_NAME), path.join(dir, 'bin', BIN_NAME));
  fs.chmodSync(path.join(dir, 'bin', BIN_NAME), 0o755);
  fs.copyFileSync(path.join(CRATE_DIR, 'README.md'), path.join(dir, 'README.md'));
  const license = path.join(WORKSPACE_ROOT, 'LICENSE');
  if (fs.existsSync(license)) {
    fs.copyFileSync(license, path.join(dir, 'LICENSE'));
  }

  console.log(`  staged ${name}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
