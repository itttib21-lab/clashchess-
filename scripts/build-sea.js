'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const esbuild = require('esbuild');
const { inject } = require('postject');

const root = path.resolve(__dirname, '..');
const buildRoot = path.join(root, 'build', 'sea-win-x64');
const outputFile = path.join(root, 'release', 'SlashMate-Server.exe');
const sentinelFuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', ...options });
}

function npmPack(packageName, destination) {
  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npmCommand, ['pack', packageName, '--pack-destination', destination, '--silent'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: process.platform === 'win32'
  });
  if (result.status !== 0) throw new Error(`npm pack ${packageName} failed`);
  const fileName = result.stdout.trim().split(/\r?\n/).pop();
  if (!fileName) throw new Error(`npm pack ${packageName} did not report a tarball`);
  return path.join(destination, fileName);
}

async function walkFiles(directory) {
  const files = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

async function main() {
  const version = process.env.SLASHMATE_NODE_VERSION || process.versions.node;
  const major = Number(version.split('.')[0]);
  if (major < 22) throw new Error('SEA-сборка требует Node.js 22 или новее.');

  await fs.mkdir(buildRoot, { recursive: true });
  await fs.mkdir(path.dirname(outputFile), { recursive: true });

  console.log(`Скачиваю официальный Node.js ${version} для Windows x64 из npm…`);
  const windowsTarball = npmPack(`node-win-x64@${version}`, buildRoot);
  run('tar', ['-xzf', windowsTarball, '-C', buildRoot, 'package/bin/node.exe']);
  const windowsNode = path.join(buildRoot, 'package', 'bin', 'node.exe');

  console.log('Объединяю сервер и его зависимости…');
  const bundle = path.join(buildRoot, 'server-sea.cjs');
  await esbuild.build({
    entryPoints: [path.join(root, 'server.js')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    packages: 'bundle',
    external: ['node:sea'],
    sourcemap: false,
    minify: false,
    logLevel: 'info'
  });

  const publicFiles = await walkFiles(path.join(root, 'public'));
  const assets = {};
  for (const file of publicFiles) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    assets[relative] = file;
  }
  const seaConfigPath = path.join(buildRoot, 'sea-config.json');
  const blobPath = path.join(buildRoot, 'sea-prep.blob');
  await fs.writeFile(seaConfigPath, JSON.stringify({
    main: bundle,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets
  }, null, 2));

  let generator = process.execPath;
  if (process.platform === 'win32') {
    // Use the exact target runtime to avoid SEA header-version mismatches.
    generator = windowsNode;
  } else if (process.versions.node !== version) {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
      throw new Error(`Нужен Node.js ${version} для генерации SEA blob; текущий: ${process.version}.`);
    }
    console.log(`Скачиваю совместимый Node.js ${version} для генератора SEA…`);
    const linuxTarball = npmPack(`node-linux-x64@${version}`, buildRoot);
    run('tar', ['-xzf', linuxTarball, '-C', buildRoot, 'package/bin/node']);
    generator = path.join(buildRoot, 'package', 'bin', 'node');
    await fs.chmod(generator, 0o755);
  }

  console.log('Создаю встроенный SEA blob…');
  run(generator, ['--experimental-sea-config', seaConfigPath]);
  await fs.copyFile(windowsNode, outputFile);

  console.log('Встраиваю игру и сервер в EXE…');
  const blob = await fs.readFile(blobPath);
  await inject(outputFile, 'NODE_SEA_BLOB', blob, { sentinelFuse, overwrite: true });

  const stat = await fs.stat(outputFile);
  console.log(`Готово: ${path.relative(root, outputFile)} (${(stat.size / 1024 / 1024).toFixed(1)} MiB)`);
}

main().catch(error => {
  console.error(`Сборка завершилась с ошибкой: ${error.message}`);
  process.exitCode = 1;
});
