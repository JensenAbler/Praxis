import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, symlinkSync, mkdirSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE_VALIDATION_COMMANDS, currentValidationCommands, projectScaffold } from '../src/git/projects.js';

test('node scaffold validates with a lockfile install before npm test', () => {
  const scaffold = projectScaffold('fresh-app', 'node');
  assert.deepEqual(scaffold.validationCommands, NODE_VALIDATION_COMMANDS);
  const [command] = scaffold.validationCommands;
  assert.equal(command[0], 'bash');
  assert.match(command[2], /npm ci --ignore-scripts/);
  assert.match(command[2], /npm test$/);
  assert.ok(command[2].length <= 500, 'fits the stored-command argument limit');
  assert.deepEqual(projectScaffold('py-app', 'python').validationCommands, [['python3', '-m', 'unittest', 'discover', '-v']]);
});

test('saved node projects with the old bare default read as the current default', () => {
  assert.deepEqual(currentValidationCommands({ template: 'node', validationCommands: [['npm', 'test']] }), NODE_VALIDATION_COMMANDS);
  const custom = [['npm', 'run', 'check']];
  assert.equal(currentValidationCommands({ template: 'node', validationCommands: custom }), custom);
  const adopted = [];
  assert.equal(currentValidationCommands({ template: 'adopted', validationCommands: adopted }), adopted);
  assert.deepEqual(currentValidationCommands({ template: 'static', validationCommands: [['npm', 'test']] }), [['npm', 'test']]);
  assert.deepEqual(currentValidationCommands({ template: 'node' }), []);
  const returned = currentValidationCommands({ template: 'node', validationCommands: [['npm', 'test']] });
  returned[0].push('mutated');
  assert.equal(NODE_VALIDATION_COMMANDS[0].length, 3, 'callers cannot mutate the shared default');
});

test('node validation installs locked dependencies into a fresh copy, replacing a node_modules link', { timeout: 120000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'praxis-node-validation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dependency = join(root, 'dep');
  mkdirSync(dependency);
  writeFileSync(join(dependency, 'package.json'), JSON.stringify({ name: 'local-dep', version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(dependency, 'index.js'), 'module.exports = 42;\n');
  const app = join(root, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'fresh-app', version: '0.1.0', private: true,
    scripts: { test: 'node -e "process.exit(require(\'local-dep\') === 42 ? 0 : 1)"' }, dependencies: { 'local-dep': 'file:../dep' } }));
  execFileSync('npm', ['install', '--package-lock-only', '--no-audit', '--no-fund'], { cwd: app, stdio: 'ignore' });
  symlinkSync(join(root, 'missing'), join(app, 'node_modules'));
  const [[file, ...args]] = NODE_VALIDATION_COMMANDS;
  execFileSync(file, args, { cwd: app, stdio: 'ignore' });
  assert.ok(existsSync(join(app, 'node_modules', 'local-dep')));
  assert.ok(!lstatSync(join(app, 'node_modules')).isSymbolicLink());
});
