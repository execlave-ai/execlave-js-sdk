#!/usr/bin/env node
// Runs @execlave/sdk's integrations against real installs of each supported
// framework version line (the oldest and the newest each integration
// supports), the JavaScript counterpart of sdk-python/noxfile.py.
//
//   node frameworks/run.mjs                 # every target
//   node frameworks/run.mjs langchain-1     # one target
//   node frameworks/run.mjs --list          # the targets as JSON (for CI)
//
// For each target it builds and packs the SDK, installs the tarball and the
// framework into frameworks/.work/<target>, and runs the target's tests with
// node:test (ESM and CommonJS consumers) and, where listed, a tsc type check
// of a TypeScript consumer. With EXECLAVE_REPORT_DIR set it writes JUnit XML
// and <target>.versions.json there, for the compatibility report.
//
// The Execlave API is a local stand-in inside the tests: no credentials, no
// live service.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SDK = path.resolve(HERE, '..');
const WORK = path.join(HERE, '.work');
const matrix = JSON.parse(fs.readFileSync(path.join(HERE, 'matrix.json'), 'utf8'));

const args = process.argv.slice(2);
if (args.includes('--list')) {
  process.stdout.write(JSON.stringify(matrix.map((t) => t.id)) + '\n');
  process.exit(0);
}
const wanted = args.length ? matrix.filter((t) => args.includes(t.id)) : matrix;
if (!wanted.length) {
  console.error(`No target named ${args.join(', ')}. Targets: ${matrix.map((t) => t.id).join(', ')}`);
  process.exit(2);
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const run = (cmd, cmdArgs, cwd, extraEnv = {}) =>
  execFileSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
    // Only the .cmd shims (npm, tsc) need a shell on Windows; node itself
    // must not go through one (its path has spaces).
    shell: process.platform === 'win32' && /\.cmd$/i.test(cmd),
  });

fs.mkdirSync(WORK, { recursive: true });
console.log('Building and packing @execlave/sdk');
run(npm, ['run', 'build'], SDK);
const packed = execFileSync(npm, ['pack', '--pack-destination', WORK, '--json'], {
  cwd: SDK,
  shell: process.platform === 'win32',
  encoding: 'utf8',
});
const tarball = path.join(WORK, JSON.parse(packed)[0].filename);

const reportDir = process.env.EXECLAVE_REPORT_DIR;
if (reportDir) fs.mkdirSync(reportDir, { recursive: true });
const failed = [];

for (const target of wanted) {
  console.log(`\n=== ${target.id}`);
  const dir = path.join(WORK, target.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  const deps = { '@execlave/sdk': `file:${tarball}`, ...target.dependencies };
  if (target.typecheck) Object.assign(deps, { typescript: '^5.6.0', '@types/node': '^22.0.0' });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: `execlave-fw-${target.id}`, private: true, type: 'module', dependencies: deps }, null, 2),
  );
  for (const file of fs.readdirSync(path.join(HERE, 'tests'))) {
    fs.copyFileSync(path.join(HERE, 'tests', file), path.join(dir, 'tests', file));
  }
  try {
    run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error'], dir);
    const versions = {};
    for (const name of Object.keys(target.dependencies)) {
      versions[name] = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version;
    }
    console.log('Installed:', versions);
    const reporters = reportDir
      ? ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=junit',
         `--test-reporter-destination=${path.join(reportDir, `${target.id}.xml`)}`]
      : [];
    run(process.execPath, ['--test', ...reporters, ...target.tests.map((t) => path.join('tests', t))], dir);
    if (target.typecheck) {
      const files = target.typecheck.map((t) => path.join('tests', t));
      // The docs page's TypeScript quick start (TS_QUICKSTART in its
      // examples.ts) is compiled too, so the published snippet cannot drift
      // from the SDK's types. The public sdk-js mirror has no frontend, so
      // the file is optional.
      const docs = target.docs && path.resolve(SDK, '..', target.docs);
      if (docs && fs.existsSync(docs)) {
        const match = /^export const TS_QUICKSTART = `(.*?)`;$/ms.exec(fs.readFileSync(docs, 'utf8'));
        if (!match) throw new Error(`${target.docs} has no TS_QUICKSTART constant`);
        fs.writeFileSync(path.join(dir, 'tests', 'docs-quickstart.ts'), match[1]);
        files.push(path.join('tests', 'docs-quickstart.ts'));
      } else if (docs) {
        console.log('Docs example not present, skipped:', target.docs);
      }
      fs.writeFileSync(
        path.join(dir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true, noEmit: true, module: 'nodenext', moduleResolution: 'nodenext',
            target: 'es2022', skipLibCheck: true, types: ['node'],
          },
          files,
        }),
      );
      run(path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc'), ['-p', '.'], dir);
      console.log('Type check passed:', files.join(', '));
    }
    if (reportDir) {
      fs.writeFileSync(path.join(reportDir, `${target.id}.versions.json`), JSON.stringify({ target: target.id, versions }, null, 2));
    }
  } catch (err) {
    console.error(`${target.id} FAILED: ${err.message}`);
    failed.push(target.id);
  }
}

console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : `\nAll ${wanted.length} targets passed.`);
process.exit(failed.length ? 1 : 0);
