import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {TARGETS, selectedTargets, stagePackages} from './build-npm-packages.mjs';

const require = createRequire(import.meta.url);
const CRATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOT = path.resolve(CRATE_DIR, '../..');
const BIN_PATH = path.join(CRATE_DIR, 'bin', 'tsdiff');
const launcher = require(BIN_PATH);

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsdiff-npm-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function writeExecutableScript(filePath, script) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  fs.writeFileSync(filePath, script);
  fs.chmodSync(filePath, 0o755);
}

test('bin/tsdiff computes platform candidate packages in priority order', () => {
  assert.deepEqual(launcher.candidates('darwin', 'arm64', false), [
    '@parcel/tsdiffer-darwin-arm64'
  ]);
  assert.deepEqual(launcher.candidates('darwin', 'x64', false), ['@parcel/tsdiffer-darwin-x64']);
  assert.deepEqual(launcher.candidates('linux', 'x64', false), [
    '@parcel/tsdiffer-linux-x64-gnu',
    '@parcel/tsdiffer-linux-x64-musl'
  ]);
  assert.deepEqual(launcher.candidates('linux', 'x64', true), [
    '@parcel/tsdiffer-linux-x64-musl',
    '@parcel/tsdiffer-linux-x64-gnu'
  ]);
  assert.deepEqual(launcher.candidates('linux', 'arm64', true), [
    '@parcel/tsdiffer-linux-arm64-musl',
    '@parcel/tsdiffer-linux-arm64-gnu'
  ]);
  assert.deepEqual(launcher.candidates('win32', 'x64', false), ['@parcel/tsdiffer-win32-x64-msvc']);
  assert.equal(launcher.executableFor('win32'), 'tsdiff.exe');
  assert.equal(launcher.executableFor('linux'), 'tsdiff');
});

test('bin/tsdiff resolvePublished falls back across candidate packages', () => {
  const tried = [];
  const resolved = launcher.resolvePublished(
    ['@parcel/tsdiffer-linux-x64-gnu', '@parcel/tsdiffer-linux-x64-musl'],
    'tsdiff',
    spec => {
      tried.push(spec);
      if (spec.includes('musl')) {
        return '/fake/musl/tsdiff';
      }
      throw new Error('not found');
    }
  );
  assert.equal(resolved, '/fake/musl/tsdiff');
  assert.deepEqual(tried, [
    '@parcel/tsdiffer-linux-x64-gnu/tsdiff',
    '@parcel/tsdiffer-linux-x64-musl/tsdiff'
  ]);
});

test('bin/tsdiff resolves local release then debug builds and forwards args/exit code', t => {
  if (process.platform === 'win32') {
    t.skip('POSIX shell stub');
    return;
  }

  const root = makeTempDir(t);
  const crateRoot = path.join(root, 'crates', 'tsdiffer');
  const binCopy = path.join(crateRoot, 'bin', 'tsdiff');
  fs.mkdirSync(path.dirname(binCopy), {recursive: true});
  fs.copyFileSync(BIN_PATH, binCopy);

  // Neither published package nor local build exists.
  const missing = spawnSync(process.execPath, [binCopy, '--version'], {encoding: 'utf8'});
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /@parcel\/tsdiffer could not find its/);
  assert.match(missing.stderr, /cargo build --release -p tsdiffer/);

  // Debug build is picked up when release is absent.
  const debugBin = path.join(root, 'target', 'debug', 'tsdiff');
  writeExecutableScript(debugBin, '#!/bin/sh\necho "debug:$*"\nexit 7\n');
  const fromDebug = spawnSync(process.execPath, [binCopy, 'compare', '--ci'], {encoding: 'utf8'});
  assert.equal(fromDebug.status, 7);
  assert.equal(fromDebug.stdout.trim(), 'debug:compare --ci');

  // Release build takes precedence over debug build.
  const releaseBin = path.join(root, 'target', 'release', 'tsdiff');
  writeExecutableScript(releaseBin, '#!/bin/sh\necho "release:$*"\nexit 0\n');
  const fromRelease = spawnSync(process.execPath, [binCopy, '--version'], {encoding: 'utf8'});
  assert.equal(fromRelease.status, 0);
  assert.equal(fromRelease.stdout.trim(), 'release:--version');
});

test('selectedTargets defaults to all targets, filters subsets, and rejects unknown names', () => {
  assert.deepEqual(selectedTargets([]), TARGETS);
  assert.deepEqual(
    selectedTargets(['--targets=darwin-arm64,linux-x64-musl']).map(t => t.suffix),
    ['darwin-arm64', 'linux-x64-musl']
  );
  assert.throws(
    () => selectedTargets(['--targets=darwin-arm64,plan9-mips']),
    /unknown target\(s\): plan9-mips/
  );
});

test('stagePackages stages all platform packages and wrapper metadata cleanly', t => {
  const tmp = makeTempDir(t);
  const fakeWorkspace = path.join(tmp, 'workspace');
  const outDir = path.join(tmp, 'npm');
  fs.mkdirSync(fakeWorkspace, {recursive: true});
  fs.writeFileSync(path.join(fakeWorkspace, 'LICENSE'), 'MIT\n');

  for (const target of TARGETS) {
    const bin = path.join(fakeWorkspace, 'target', target.rust, 'release', 'tsdiff');
    fs.mkdirSync(path.dirname(bin), {recursive: true});
    fs.writeFileSync(bin, `fake-${target.suffix}`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(CRATE_DIR, 'package.json'), 'utf8'));
  const result = stagePackages({
    crateDir: CRATE_DIR,
    workspaceRoot: fakeWorkspace,
    outDir,
    argv: ['--no-build'],
    log: () => {}
  });

  assert.equal(result.platformPackages.length, TARGETS.length);

  for (const target of TARGETS) {
    const pkgName = `@parcel/tsdiffer-${target.suffix}`;
    const pkgDir = path.join(outDir, pkgName);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    assert.equal(pkgJson.name, pkgName);
    assert.equal(pkgJson.version, manifest.version);
    assert.deepEqual(pkgJson.os, [target.os]);
    assert.deepEqual(pkgJson.cpu, [target.cpu]);
    if (target.libc) {
      assert.deepEqual(pkgJson.libc, [target.libc]);
    } else {
      assert.equal(pkgJson.libc, undefined);
    }
    assert.equal(pkgJson.preferUnplugged, true);
    assert.deepEqual(pkgJson.files, ['tsdiff']);

    const stagedBin = path.join(pkgDir, 'tsdiff');
    assert.equal(fs.readFileSync(stagedBin, 'utf8'), `fake-${target.suffix}`);
    if (process.platform !== 'win32') {
      assert.notEqual(fs.statSync(stagedBin).mode & 0o111, 0);
    }
  }

  const wrapperDir = path.join(outDir, '@parcel/tsdiffer');
  const wrapperPkg = JSON.parse(fs.readFileSync(path.join(wrapperDir, 'package.json'), 'utf8'));
  assert.equal(wrapperPkg.private, undefined);
  assert.equal(wrapperPkg.scripts, undefined);
  assert.deepEqual(
    wrapperPkg.optionalDependencies,
    Object.fromEntries(
      TARGETS.map(target => [`@parcel/tsdiffer-${target.suffix}`, manifest.version])
    )
  );
  assert.ok(fs.existsSync(path.join(wrapperDir, 'bin', 'tsdiff')));
  assert.ok(fs.existsSync(path.join(wrapperDir, 'README.md')));
  assert.ok(fs.existsSync(path.join(wrapperDir, 'LICENSE')));
});

test('stagePackages fails clearly when a binary is missing under --no-build', t => {
  const tmp = makeTempDir(t);
  const fakeWorkspace = path.join(tmp, 'workspace');
  fs.mkdirSync(fakeWorkspace, {recursive: true});

  assert.throws(
    () =>
      stagePackages({
        crateDir: CRATE_DIR,
        workspaceRoot: fakeWorkspace,
        outDir: path.join(tmp, 'npm'),
        argv: ['--no-build', '--targets=darwin-arm64'],
        log: () => {}
      }),
    /missing binary for darwin-arm64/
  );
});

test('staged wrapper resolves and executes its staged platform package binary', t => {
  if (process.platform === 'win32') {
    t.skip('POSIX shell stub');
    return;
  }

  const currentCandidate = launcher.candidates()[0];
  const suffix = currentCandidate.replace(/^@parcel\/tsdiffer-/, '');
  const target = TARGETS.find(item => item.suffix === suffix);
  if (!target) {
    t.skip(`current platform ${suffix} is not in TARGETS`);
    return;
  }

  const tmp = makeTempDir(t);
  const fakeWorkspace = path.join(tmp, 'workspace');
  const nodeModules = path.join(tmp, 'app', 'node_modules');
  const bin = path.join(fakeWorkspace, 'target', target.rust, 'release', 'tsdiff');
  writeExecutableScript(bin, '#!/bin/sh\necho "staged:$*"\n');

  stagePackages({
    crateDir: CRATE_DIR,
    workspaceRoot: fakeWorkspace,
    outDir: nodeModules,
    argv: ['--no-build', `--targets=${target.suffix}`],
    log: () => {}
  });

  const stagedLauncher = path.join(nodeModules, '@parcel', 'tsdiffer', 'bin', 'tsdiff');
  const run = spawnSync(process.execPath, [stagedLauncher, 'inspect', '--json'], {
    encoding: 'utf8'
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'staged:inspect --json');
  assert.ok(fs.existsSync(path.join(WORKSPACE_ROOT, 'LICENSE')));
});
