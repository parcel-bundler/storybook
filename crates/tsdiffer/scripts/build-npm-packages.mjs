#!/usr/bin/env node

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
export const TARGETS = [
  {
    suffix: 'darwin-arm64',
    rust: 'aarch64-apple-darwin',
    os: 'darwin',
    cpu: 'arm64',
    builder: 'native'
  },
  {
    suffix: 'darwin-x64',
    rust: 'x86_64-apple-darwin',
    os: 'darwin',
    cpu: 'x64',
    builder: 'native'
  },
  {
    suffix: 'win32-x64-msvc',
    rust: 'x86_64-pc-windows-msvc',
    os: 'win32',
    cpu: 'x64',
    builder: 'native'
  },
  {
    suffix: 'linux-x64-gnu',
    rust: 'x86_64-unknown-linux-gnu',
    os: 'linux',
    cpu: 'x64',
    libc: 'glibc',
    builder: 'zig',
    glibc: '2.26'
  },
  {
    suffix: 'linux-arm64-gnu',
    rust: 'aarch64-unknown-linux-gnu',
    os: 'linux',
    cpu: 'arm64',
    libc: 'glibc',
    builder: 'zig',
    glibc: '2.26'
  },
  {
    suffix: 'linux-x64-musl',
    rust: 'x86_64-unknown-linux-musl',
    os: 'linux',
    cpu: 'x64',
    libc: 'musl',
    builder: 'zig'
  },
  {
    suffix: 'linux-arm64-musl',
    rust: 'aarch64-unknown-linux-musl',
    os: 'linux',
    cpu: 'arm64',
    libc: 'musl',
    builder: 'zig'
  }
];

const USAGE = `Usage: node scripts/build-npm-packages.mjs [options]

Options:
  --no-build              Stage prebuilt binaries from target/<triple>/release/
  --zigbuild              Use \`cargo zigbuild\` (glibc 2.26) for Linux targets
  --targets=<list>        Comma-separated target suffixes to stage
  -h, --help              Show this help message

Known targets:
  ${TARGETS.map(t => t.suffix).join(', ')}`;

export function parseCliArgs(argv = process.argv.slice(2)) {
  let noBuild = false;
  let zigbuild = false;
  let help = false;
  let targetsArg = null;

  for (const arg of argv) {
    if (arg === '--no-build') {
      noBuild = true;
    } else if (arg === '--zigbuild') {
      zigbuild = true;
    } else if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg.startsWith('--targets=')) {
      targetsArg = arg;
    } else {
      throw new Error(`unknown argument: ${arg}\n\n${USAGE}`);
    }
  }

  return {noBuild, zigbuild, help, targetsArg};
}

export function selectedTargets(argv = process.argv.slice(2)) {
  const {targetsArg} = parseCliArgs(argv);
  if (!targetsArg) {
    return TARGETS;
  }

  const wanted = targetsArg.slice('--targets='.length).split(',').filter(Boolean);
  if (wanted.length === 0) {
    throw new Error(
      `--targets requires at least one target.\nKnown: ${TARGETS.map(t => t.suffix).join(', ')}`
    );
  }
  const unknown = wanted.filter(w => !TARGETS.some(t => t.suffix === w));
  if (unknown.length > 0) {
    throw new Error(
      `unknown target(s): ${unknown.join(', ')}\nKnown: ${TARGETS.map(t => t.suffix).join(', ')}`
    );
  }
  return TARGETS.filter(t => wanted.includes(t.suffix));
}

export function cargoBuildArgs(target, {zigbuild = false} = {}) {
  const useZig = zigbuild && target.builder === 'zig';
  const rustTarget = useZig && target.glibc ? `${target.rust}.${target.glibc}` : target.rust;
  return [
    useZig ? 'zigbuild' : 'build',
    '--release',
    '-p',
    CRATE_NAME,
    '--bin',
    BIN_NAME,
    '--target',
    rustTarget
  ];
}

export function stagePackages({
  crateDir = CRATE_DIR,
  workspaceRoot = WORKSPACE_ROOT,
  outDir = OUT_DIR,
  argv = process.argv.slice(2),
  buildFn = build,
  log = console.log
} = {}) {
  const options = parseCliArgs(argv);
  if (options.help) {
    log(USAGE);
    return {help: true, wrapper: null, platformPackages: [], outDir};
  }

  const manifest = readJson(path.join(crateDir, 'package.json'));
  const shouldBuild = !options.noBuild;
  const targets = selectedTargets(argv);

  fs.rmSync(outDir, {recursive: true, force: true});
  fs.mkdirSync(outDir, {recursive: true});

  const staged = [];
  for (const target of targets) {
    if (shouldBuild) {
      buildFn(target, workspaceRoot, log, {zigbuild: options.zigbuild});
    }
    const executable = target.os === 'win32' ? `${BIN_NAME}.exe` : BIN_NAME;
    const binary = path.join(workspaceRoot, 'target', target.rust, 'release', executable);
    if (!fs.existsSync(binary)) {
      throw new Error(
        `missing binary for ${target.suffix} at ${path.relative(workspaceRoot, binary)}\n` +
          (shouldBuild
            ? ''
            : 'Run without --no-build, or collect the CI artifact for this target first.')
      );
    }
    staged.push(
      stagePlatformPackage(manifest, workspaceRoot, outDir, target, binary, executable, log)
    );
  }

  const allPlatformPackages = TARGETS.map(target => `${manifest.name}-${target.suffix}`);
  stageWrapper(manifest, crateDir, workspaceRoot, outDir, allPlatformPackages, log);

  log(`\nStaged ${staged.length + 1} packages in ${path.relative(process.cwd(), outDir)}`);
  if (staged.length < TARGETS.length) {
    log(
      `Warning: staged ${staged.length} of ${TARGETS.length} platform packages; ` +
        `do not publish ${manifest.name} until all platform packages are built and published.`
    );
  } else {
    log(
      'Publish the platform packages before the wrapper, or its optionalDependencies will not resolve.'
    );
  }
  return {wrapper: manifest.name, platformPackages: staged, outDir};
}

function build(target, workspaceRoot, log = console.log, {zigbuild = false} = {}) {
  const args = cargoBuildArgs(target, {zigbuild});
  log(`building ${args[args.length - 1]}${args[0] === 'zigbuild' ? ' (zigbuild)' : ''}`);
  execFileSync('cargo', args, {
    cwd: workspaceRoot,
    stdio: 'inherit'
  });
}

function copyLicense(workspaceRoot, destDir) {
  const license = path.join(workspaceRoot, 'LICENSE');
  if (fs.existsSync(license)) {
    fs.copyFileSync(license, path.join(destDir, 'LICENSE'));
  }
}

function stagePlatformPackage(manifest, workspaceRoot, outDir, target, binary, executable, log) {
  const pkgName = `${manifest.name}-${target.suffix}`;
  const dir = path.join(outDir, pkgName);
  fs.mkdirSync(dir, {recursive: true});

  writeJson(path.join(dir, 'package.json'), {
    name: pkgName,
    version: manifest.version,
    description: `The ${manifest.name} binary for ${target.os} ${target.cpu}.`,
    license: manifest.license,
    repository: manifest.repository,
    publishConfig: manifest.publishConfig,
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc ? {libc: [target.libc]} : {}),
    // Keep binary unpacked on disk under PnP package managers.
    preferUnplugged: true,
    files: [executable]
  });

  // Copy (don't link) and ensure executable permissions.
  const dest = path.join(dir, executable);
  fs.copyFileSync(binary, dest);
  if (target.os !== 'win32') {
    fs.chmodSync(dest, 0o755);
  }
  copyLicense(workspaceRoot, dir);

  log(`  staged ${pkgName}`);
  return pkgName;
}

function stageWrapper(manifest, crateDir, workspaceRoot, outDir, platformPackages, log) {
  const dir = path.join(outDir, manifest.name);
  fs.mkdirSync(path.join(dir, 'bin'), {recursive: true});

  const published = {...manifest};
  // Strip repo-only fields before publishing.
  delete published.private;
  delete published.scripts;
  published.optionalDependencies = Object.fromEntries(
    platformPackages.map(pkg => [pkg, manifest.version])
  );

  writeJson(path.join(dir, 'package.json'), published);
  fs.copyFileSync(path.join(crateDir, 'bin', BIN_NAME), path.join(dir, 'bin', BIN_NAME));
  fs.chmodSync(path.join(dir, 'bin', BIN_NAME), 0o755);
  fs.copyFileSync(path.join(crateDir, 'README.md'), path.join(dir, 'README.md'));
  copyLicense(workspaceRoot, dir);

  log(`  staged ${manifest.name}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  stagePackages();
}
