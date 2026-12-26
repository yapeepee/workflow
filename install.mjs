#!/usr/bin/env node
// Solo AI Team — installer. Private by default: nothing it writes can show up in `git status`,
// be committed or be pushed, so it is safe to use inside a repo that your whole team pulls.
//
//   node install.mjs --user-only                 once per computer: skills, agents, status line, personal CLAUDE.md
//   node install.mjs <repo-root> [options]       once per project
//
//   <repo-root>     the folder you start `claude` in (normally the one that contains .git)
//   --user          also (re)install the personal CLAUDE.md and status line during a project install
//   --user-only     personal layer only, no project
//   --reconfigure   re-detect stacks and regenerate the check commands in .solo/config.json
//                   (after adding ESLint, Prettier or a test runner; the old file is kept as a backup)
//   --shared        treat the repo as shared even if you are its only recent committer
//   --personal      treat the repo as yours alone (default when git history has a single author)
//   --force         update kit-owned files (engine, skills, agents). Your config, rules, CLAUDE.local.md, product.md,
//                   architecture.md, requirements, questions, decisions, history and settings are never overwritten;
//                   .claude/settings.local.json is merged, an older CLAUDE.local.md only gets the imports a newer kit
//                   needs, and lines the kit itself wrote into those files are updated where they are found word for word.
//   --dry-run       print what would happen, change nothing
//
// Where things go
//   ~/.claude/skills, ~/.claude/agents     the kit's skills and subagents (personal, shared by all your projects)
//   <repo>/.solo/                           engine, config, rules, ledger, decisions, product and architecture
//                                           notes and the requirements index (imported by CLAUDE.local.md),
//                                           requirements per feature, open questions, task state, and history/:
//                                           the records no default read path loads (decision log, answered
//                                           questions, old values of rules, shipped tasks)
//   <repo>/CLAUDE.local.md                  your private project instructions (Claude Code's standard personal file)
//   <repo>/.claude/settings.local.json      hooks, model, permissions (Claude Code's standard personal settings file)
// All repo paths are added to .git/info/exclude — git's per-clone ignore list, which is never committed.
// The installer never edits tracked files (not even .gitignore) and never runs git commands that write.
// Shared repo (auto: more than one author in recent history): /wrap and /sweep never touch git, the
// formatter never reformats lines nobody changed, and nothing kit-specific is written into the code.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.join(HERE, 'kit');
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
// git reports the repo root in its real spelling (8.3 short names expanded, junctions and symlinks resolved). A target
// spelled any other way would put the exclude rules under the wrong prefix and leave the kit visible in git status.
const realPath = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p; // missing target: reported below
  }
};
const TARGET = realPath(path.resolve(argv.find((a) => !a.startsWith('--')) || process.cwd()));
const DRY = flags.has('--dry-run');
const FORCE = flags.has('--force');
const USER_ONLY = flags.has('--user-only');
const RECONFIGURE = flags.has('--reconfigure');
const MARK = 'solo-ai-team';
const log = [];
const notes = [];

const posix = (p) => p.split(path.sep).join('/');
const relT = (p) => posix(path.relative(TARGET, p)) || '.';
const shown = (p) => (p.startsWith(TARGET) ? relT(p) : p.replace(os.homedir(), '~'));

function write(file, content, { overwrite = FORCE } = {}) {
  const exists = fs.existsSync(file);
  if (exists && !overwrite) {
    log.push(`  keep    ${shown(file)} (already exists)`);
    return false;
  }
  log.push(`  ${exists ? 'update' : 'create'}  ${shown(file)}`);
  if (!DRY) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return true;
}

// Kit-owned files (engine, skills, agents) are replaced only with --force. Without it, an older copy stays in place,
// so remember which ones differ: a new CLAUDE.local.md next to last month's skills would contradict them.
const staleKitFiles = [];
function writeKit(file, content) {
  const cur = FORCE ? null : readText(file);
  if (cur !== null && cur !== content.toString()) staleKitFiles.push(shown(file));
  return write(file, content);
}

// One id for this copy of the kit: a hash of everything it installs. Skills and agents go to ~/.claude once per computer
// and the engine goes into each repo, and each is updated by its own run of this installer, so the two can end up
// months apart: a new skill then calls an engine command that the repo's engine does not have. Each layer records the id
// it was installed from, and the SessionStart hook says so when they differ.
const KIT_ID = (() => {
  const hash = createHash('sha1');
  const add = (file) => hash.update(`${posix(path.relative(KIT, file))}\0`).update(fs.readFileSync(file)).update('\0');
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else add(path.join(dir, e.name));
    }
  };
  for (const part of ['agents', 'engine', 'skills', 'templates']) walk(path.join(KIT, part));
  add(path.join(KIT, 'settings.json'));
  return hash.digest('hex').slice(0, 12);
})();
// Written only when every kit file of that layer is this kit's: a run without --force that kept older files changes nothing.
function stampKit(file) {
  if (readJson(file)?.kit === KIT_ID) return; // already says so: keep the day it was installed
  const d = new Date();
  const day = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  write(file, `${JSON.stringify({ kit: KIT_ID, installed: day })}\n`, { overwrite: true });
}

function copyDir(src, dst) {
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else writeKit(d, fs.readFileSync(s));
  }
}

function findFiles(dir, test, depth, acc = []) {
  if (depth < 0) return acc;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || ['node_modules', 'bin', 'obj', 'dist', 'build', 'coverage', 'vendor', 'wwwroot'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findFiles(p, test, depth - 1, acc);
    else if (test(e.name)) acc.push(p);
  }
  return acc;
}

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
const readText = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
};
const major = (v) => parseInt(String(v || '').replace(/^[^\d]*/, ''), 10) || null;
const lockfileUp = (dir, name) => {
  for (let d = dir; d.startsWith(TARGET); d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, name))) return true;
    if (d === TARGET) break;
  }
  return false;
};
// read-only git; GIT_OPTIONAL_LOCKS=0 so nothing (not even index.lock) is written
function git(args, cwd = TARGET) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

// A formatter is only switched on when the repo declares one. Otherwise a single edit could reformat a
// whole file and hand your teammates a huge formatting-only diff.
const PRETTIER_CONFIGS = ['.prettierrc', '.prettierrc.json', '.prettierrc.yaml', '.prettierrc.yml', '.prettierrc.json5', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', '.prettierrc.toml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs', 'prettier.config.ts'];
const hasPrettierConfig = (dir, pkg) => !!pkg?.prettier || [dir, TARGET].some((d) => PRETTIER_CONFIGS.some((f) => fs.existsSync(path.join(d, f))));

// A project whose node_modules is missing or half-installed fails every check with "Cannot find module".
// Check the direct dependencies once at install time: present, and their entry file really exists.
function dependencyHealth(dir, pkg) {
  const names = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
  const findPkg = (name) => {
    for (let d = dir; ; d = path.dirname(d)) {
      const p = path.join(d, 'node_modules', name);
      if (fs.existsSync(path.join(p, 'package.json'))) return p;
      if (path.resolve(d) === path.resolve(TARGET) || path.dirname(d) === d) return null;
    }
  };
  const entryFiles = (pj) => {
    const out = [];
    const pick = (e) => {
      if (!e) return;
      if (typeof e === 'string') out.push(e);
      else if (typeof e === 'object') for (const k of ['.', 'require', 'node', 'import', 'default']) pick(e[k]);
    };
    if (typeof pj?.main === 'string') out.push(pj.main);
    pick(pj?.exports);
    return out.filter((f) => /\.(c|m)?js$/.test(f));
  };
  const missing = [];
  const broken = [];
  for (const n of names) {
    const p = findPkg(n);
    if (!p) {
      missing.push(n);
      continue;
    }
    const files = entryFiles(readJson(path.join(p, 'package.json')));
    if (files.length && files.every((f) => !fs.existsSync(path.join(p, f)))) broken.push(n);
  }
  return { total: names.length, missing, broken };
}

// Checks must never change files. Team scripts often do (eslint --fix, prettier --write, jest -u), so those are
// never run as-is: a single eslint / ng lint call is re-run without --fix, anything else falls back to plain eslint.
const MUTATING = /(?:^|\s)--(?:fix|write)(?:[=\s]|$)|(?:^|\s)-u(?:\s|$)|--update-?snapshot/i;
function readOnlyLint(script, x) {
  if (!script || !MUTATING.test(script)) return null; // not mutating: caller runs the script itself
  const single = !/&&|\|\||[;|]/.test(script);
  const m = script.trim().match(/^(?:npx\s+(?:--no-install\s+)?)?(eslint|ng\s+lint)\b(.*)$/);
  if (!single || !m) return { run: `${x} eslint .`, note: 'its lint script does more than a single eslint call and changes files, so the kit runs plain `eslint .` instead' };
  const args = m[2].replace(/(?:^|\s)--fix(?:-dry-run)?(?:=\S+)?(?=\s|$)/g, '').replace(/\s+/g, ' ').trim();
  return { run: `${x} ${m[1].replace(/\s+/, ' ')}${args ? ` ${args}` : ''}`, note: 'its lint script uses --fix, so the kit runs the same command without --fix (checks never change your files)' };
}

// ---------------- stack detection ----------------
// Nx keeps one project.json per project, with "root" and "sourceRoot" relative to the workspace as in angular.json.
// A project whose targets come only from Nx plugins (inferred, nothing under "targets") is invisible here.
function nxProjects(dir) {
  const projects = {};
  for (const f of findFiles(dir, (n) => n === 'project.json', 4)) {
    const p = readJson(f);
    if (p?.targets) projects[p.name || path.basename(path.dirname(f))] = { root: posix(path.relative(dir, path.dirname(f))), ...p };
  }
  return projects;
}

function nodeStack(dir) {
  const pkg = readJson(path.join(dir, 'package.json'));
  if (!pkg) return null;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const has = (n) => n in deps;
  const scripts = pkg.scripts || {};
  const pm = lockfileUp(dir, 'pnpm-lock.yaml') ? 'pnpm' : lockfileUp(dir, 'yarn.lock') ? 'yarn' : 'npm';
  const x = { npm: 'npx --no-install', pnpm: 'pnpm exec', yarn: 'yarn' }[pm];
  const run = (s) => ({ npm: `npm run -s ${s}`, pnpm: `pnpm run -s ${s}`, yarn: `yarn -s ${s}` })[pm];
  const angular = has('@angular/core');
  const react = !angular && has('react');
  const kind = angular ? 'angular' : react ? 'react' : has('vue') ? 'vue' : 'node';
  if (kind === 'node' && !has('typescript') && !has('eslint') && !scripts.test && !scripts.build) return null; // tooling-only package.json

  const tsconfig = ['tsconfig.app.json', 'tsconfig.json'].find((f) => fs.existsSync(path.join(dir, f)));
  // `ng add angular-eslint` installs the single angular-eslint package since v18; the template parser comes inside it
  const lintOnly = angular && (has('@angular-eslint/template-parser') || has('angular-eslint')) ? ['**/*.{ts,js,html}'] : ['**/*.{ts,tsx,js,jsx,mjs,cjs,vue}'];
  const codeOnly = ['**/*.{ts,tsx,js,jsx,mjs,cjs,vue}'];
  const stop = [];
  const full = [];

  const angularJson = angular ? readJson(path.join(dir, 'angular.json')) : null;
  // An Nx workspace has no angular.json, so ng cannot run its projects there; nx runs the same builders instead
  const nx = angular && !angularJson && fs.existsSync(path.join(dir, 'nx.json'));
  const projects = angularJson?.projects || (nx ? nxProjects(dir) : {});
  const testAll = nx ? 'nx run-many -t test' : 'ng test';
  const target = (p, name) => p?.architect?.[name] || p?.targets?.[name];
  // Angular: ngc type-checks TypeScript AND templates (strictTemplates); plain tsc never sees template errors. It runs on
  // the tsconfig each project builds with by default (a library names it per configuration): with the projects under
  // projects/, the root tsconfig.json only references them ("files": []), so ngc on it checks nothing and always passes.
  const buildTsconfig = (p) => {
    const build = target(p, 'build');
    return build?.options?.tsConfig ?? build?.configurations?.[build.defaultConfiguration]?.tsConfig;
  };
  const ngcConfigs = [...new Set(Object.values(projects).map(buildTsconfig))].filter((f) => f && fs.existsSync(path.join(dir, f)));
  if (!ngcConfigs.length && tsconfig) ngcConfigs.push(tsconfig);
  const typecheck =
    angular && has('@angular/compiler-cli') && ngcConfigs.length
      ? { name: 'typecheck', run: ngcConfigs.map((f) => `${x} ngc -p ${f} --noEmit`).join(' && ') }
      : has('typescript') && tsconfig
        ? { name: 'typecheck', run: `${x} tsc --noEmit -p ${tsconfig}` }
        : null;
  const angularTests = Object.entries(projects).filter(([, p]) => target(p, 'test'));
  const angularHasTest = angularTests.length > 0;
  // Karma needs a headless browser. The unit-test builder (the default since Angular 21) runs Vitest in Node with jsdom,
  // unless its runner is set to karma. With several test projects the builders can differ, so the package decides.
  const singleTarget = angularTests.length === 1 ? target(angularTests[0][1], 'test') : null;
  const builder = singleTarget?.builder || singleTarget?.executor || '';
  const karma = /:karma$/.test(builder) || (/:unit-test$/.test(builder) ? singleTarget.options?.runner === 'karma' : has('karma'));
  const headless = karma ? ' --browsers=ChromeHeadless' : '';
  // --include is an option of Angular's own test builders; another runner (@nx/jest, for one) would fail on it every turn
  const takesInclude = /^@angular(?:-devkit\/build-angular|\/build):/.test(builder);

  if (has('eslint')) stop.push({ name: 'lint', run: `${x} eslint {files}`, only: lintOnly });
  if (typecheck) stop.push(typecheck);
  if (angularTests.length === 1 && takesInclude) {
    // `ng test --include` takes one path per flag, relative to the project's sourceRoot (<root>/src when angular.json names
    // none); a path from the project's root finds no spec, and ng test fails with "No tests found". The engine passes the
    // specs next to this turn's files (related: spec), so the Stop hook runs those instead of the whole suite.
    const [project, def] = angularTests[0];
    const sourceRoot = def.sourceRoot ?? path.posix.join(def.root || '', 'src');
    stop.push({
      name: 'tests',
      run: `${x} ${nx ? 'nx' : 'ng'} test ${project} --watch=false${headless} {files:--include}`,
      only: ['**/*.{ts,html}'],
      related: 'spec',
      ...(sourceRoot ? { relativeTo: sourceRoot } : {}),
      ...(typecheck ? { after: 'typecheck' } : {}),
    });
  } else if (!angular && has('vitest')) stop.push({ name: 'tests', run: `${x} vitest related --run --passWithNoTests {files}`, only: codeOnly });
  else if (!angular && has('jest')) stop.push({ name: 'tests', run: `${x} jest --ci --passWithNoTests --findRelatedTests {files}`, only: codeOnly });

  const ro = readOnlyLint(scripts.lint, x);
  if (ro) {
    full.push({ name: 'lint', run: ro.run });
    notes.push(`${relT(dir) === '.' ? 'repo root' : relT(dir)}: ${ro.note}.`);
  } else if (scripts.lint) full.push({ name: 'lint', run: run('lint') });
  else if (has('eslint')) full.push({ name: 'lint', run: `${x} eslint .` });
  const buildTypechecks = /\b(ng build|tsc)\b/.test(scripts.build || ''); // ng build / tsc already type-check
  if (typecheck && !buildTypechecks) full.push(typecheck);
  if (angular) {
    if (angularHasTest) full.push({ name: 'test', run: `${x} ${testAll} --watch=false${headless}` });
  } else if (has('vitest')) full.push({ name: 'test', run: `${x} vitest run --passWithNoTests` });
  else if (has('jest')) full.push({ name: 'test', run: `${x} jest --ci --passWithNoTests` });
  else if (scripts.test && !/no test specified/.test(scripts.test) && !MUTATING.test(scripts.test)) full.push({ name: 'test', run: run('test') });
  if (scripts.build) full.push({ name: 'build', run: run('build') });

  const label = relT(dir) === '.' ? 'repo root' : relT(dir);
  if (angularTests.length > 1)
    notes.push(`${label}: ${angularTests.length} Angular projects have a test target, so the Stop hook runs none of their specs (the full stage still runs ${testAll}). To run the specs next to changed files on every turn, add a "tests" step per project to "stop" in .solo/config.json.`);
  if (angularTests.length === 1 && !takesInclude)
    notes.push(`${label}: ${angularTests[0][0]} tests with ${builder || 'a target that names no builder'}, which takes no --include, so the Stop hook runs none of its specs (the full stage still runs ${testAll}).`);
  const restore = { npm: lockfileUp(dir, 'package-lock.json') ? 'npm ci' : 'npm install', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile' }[pm];
  const health = dependencyHealth(dir, pkg);
  if (health.total && health.missing.length === health.total)
    notes.push(`${label}: dependencies are not installed. Run \`${restore}\` there before the first check.`);
  else if (health.missing.length || health.broken.length) {
    const bad = [...health.broken, ...health.missing];
    notes.push(
      `${label}: node_modules looks incomplete (${bad.length} of ${health.total} direct dependencies missing or broken, e.g. ${bad.slice(0, 4).join(', ')}). Run \`${restore}\` there before the first check; otherwise every check fails with "Cannot find module".`,
    );
  }
  if (!has('eslint')) notes.push(`${label}: no ESLint found — the Stop hook can't lint. For Angular: ng add angular-eslint`);
  if (!stop.some((st) => st.name === 'tests') && !full.some((st) => st.name === 'test'))
    notes.push(`${label}: no test runner found — checks can only prove it compiles, not that it behaves. /test-first needs a runner.`);
  let format = null;
  if (has('prettier') && hasPrettierConfig(dir, pkg)) format = `${x} prettier --write ${major(deps.prettier) >= 3 ? '--log-level' : '--loglevel'} warn {file}`;
  else if (has('prettier')) notes.push(`${label}: Prettier is installed but the repo has no Prettier config, so format-on-edit stays off (it could reformat whole files for your teammates). Add a .prettierrc to turn it on.`);

  const ui = {
    enabled: has('playwright') || has('@playwright/test'),
    baseUrl: angular ? 'http://localhost:4200' : has('vite') ? 'http://localhost:5173' : 'http://localhost:3000',
    serve: scripts.start ? run('start') : scripts.dev ? run('dev') : '',
  };
  return {
    kind,
    angularMajor: angular ? major(deps['@angular/core']) : null,
    ui,
    stack: { name: kind, root: relT(dir), files: ['**/*.{ts,tsx,js,jsx,mjs,cjs,vue,html,css,scss,json,md}'], format, stop, full },
  };
}

function dotnetStack() {
  const slns = findFiles(TARGET, (n) => /\.(sln|slnx)$/i.test(n), 2);
  const projects = findFiles(TARGET, (n) => /\.csproj$/i.test(n), 4);
  const entry = slns[0] || projects[0];
  if (!entry) return null;
  if (slns.length > 1) notes.push(`Several solution files found; using ${relT(slns[0])}. Edit .solo/config.json if that's wrong.`);
  const dir = path.dirname(entry);
  const name = path.basename(entry);
  const testProjects = projects.filter((p) => /tests?\.csproj$/i.test(p));
  // `-v q` alone prints only a failing test's name; the console logger at minimal adds its assertion and file:line.
  const testFlags = '--nologo -v q --logger "console;verbosity=minimal"';
  const build = { name: 'build', run: `dotnet build "${name}" --nologo -v q -clp:ErrorsOnly` };
  // once the build passes: one `dotnet test` for each test project that is, or references, a changed file's project
  const tests = { name: 'tests', run: `dotnet test {file} ${testFlags}`, only: ['**/*.{cs,csproj,cshtml,razor}'], related: 'dotnet', each: true, after: 'build' };
  // Testcontainers start their containers afresh on every run and need Docker: on every turn they would stall the Stop
  // hook or fail it, so those tests stay in the full stage unless you add the step yourself.
  const containerTests = testProjects.filter((p) => /\bTestcontainers\b/i.test(readText(p) || ''));
  if (containerTests.length)
    notes.push(
      `${containerTests.map(relT).join(', ')} ${containerTests.length > 1 ? 'use' : 'uses'} Testcontainers, so the Stop hook runs no .NET tests; /check and /wrap still do. To run them on every turn anyway (Docker running), add this step to "stop" in .solo/config.json: ${JSON.stringify(tests)}`,
    );
  return {
    kind: 'dotnet',
    stack: {
      name: 'dotnet',
      root: relT(dir),
      files: ['**/*.{cs,csproj,cshtml,razor}'],
      format: null,
      stop: [build, ...(testProjects.length && !containerTests.length ? [tests] : [])],
      full: [build, ...(testProjects.length ? [{ name: 'test', run: `dotnet test "${name}" ${testFlags}` }] : [])],
    },
  };
}

function pythonStack() {
  const pyproject = path.join(TARGET, 'pyproject.toml');
  const req = path.join(TARGET, 'requirements.txt');
  if (!fs.existsSync(pyproject) && !fs.existsSync(req)) return null;
  const text = [pyproject, req].map(readText).filter(Boolean).join('\n');
  const ruff = /\[tool\.ruff/.test(text) || /^ruff\b/m.test(text);
  const pytest = /pytest/.test(text) || fs.existsSync(path.join(TARGET, 'tests'));
  return {
    kind: 'python',
    stack: {
      name: 'python',
      root: '.',
      files: ['**/*.py'],
      format: /\[tool\.ruff/.test(text) ? 'ruff format {file}' : null,
      stop: ruff ? [{ name: 'lint', run: 'ruff check {files}' }] : [],
      full: [...(ruff ? [{ name: 'lint', run: 'ruff check .' }] : []), ...(pytest ? [{ name: 'test', run: 'python -m pytest -q' }] : [])],
    },
  };
}

function detect() {
  const found = [];
  for (const d of findFiles(TARGET, (n) => n === 'package.json', 2).map((f) => path.dirname(f))) {
    const s = nodeStack(d);
    if (s) found.push(s);
  }
  const dn = dotnetStack();
  if (dn) found.push(dn);
  const py = pythonStack();
  if (py) found.push(py);
  // unique names: when a kind appears more than once, suffix every one with its folder (angular-admin, angular-frontend)
  const count = new Map();
  for (const f of found) count.set(f.stack.name, (count.get(f.stack.name) || 0) + 1);
  for (const f of found) if (count.get(f.stack.name) > 1 && f.stack.root !== '.') f.stack.name = `${f.stack.name}-${path.basename(f.stack.root)}`;
  return found;
}

// ---------------- settings merge ----------------
// On Windows, Claude Code can run commands through a PowerShell tool, and a rule written for Bash does not apply to it:
// with `Bash(git log *)` denied, the same command still ran through PowerShell (checked on Claude Code 2.1.358). So every
// Bash rule of the kit gets a PowerShell twin. They are generated here, not listed in kit/settings.json, so that the two
// cannot drift apart. Rules of your own are yours to write for both tools.
function withPowerShellRules(settings) {
  const permissions = { ...settings.permissions };
  for (const k of ['allow', 'ask', 'deny']) {
    permissions[k] = (permissions[k] || []).flatMap((rule) => (rule.startsWith('Bash(') ? [rule, `PowerShell(${rule.slice('Bash('.length)}`] : [rule]));
  }
  return { ...settings, permissions };
}

function mergeSettings(existing, ours) {
  const res = { ...ours, ...existing };
  // Older kits pinned "opusplan" (Opus plans, Sonnet builds) because Opus used to cost far more. The kit now leaves the
  // model to Claude Code's default, so it drops the value it wrote itself; any other model is your choice and stays.
  if (existing.model === 'opusplan') {
    delete res.model;
    notes.push('Removed "model": "opusplan", which older versions of the kit set: Claude Code\'s default model applies now. To save usage, switch back with /model opusplan.');
  }
  res.env = { ...(ours.env || {}), ...(existing.env || {}) };
  res.permissions = { ...(ours.permissions || {}), ...(existing.permissions || {}) };
  for (const k of ['allow', 'ask', 'deny']) {
    res.permissions[k] = [...new Set([...(existing.permissions?.[k] || []), ...(ours.permissions?.[k] || [])])];
  }
  res.hooks = { ...(existing.hooks || {}) };
  // the kit's own hook entries are replaced (older versions pointed at ${CLAUDE_PROJECT_DIR}/.solo/engine/...);
  // everything else you or Claude Code added stays
  const isKitHook = (g) => {
    const t = JSON.stringify(g);
    return t.includes('.solo') && /hook-(session-start|prompt|after-edit|stop)\.mjs/.test(t);
  };
  for (const [event, groups] of Object.entries(ours.hooks || {})) {
    res.hooks[event] = [...(res.hooks[event] || []).filter((g) => !isKitHook(g)), ...groups];
  }
  return res;
}

// ---------------- personal layer (~/.claude) ----------------
const HOME_CLAUDE = path.join(os.homedir(), '.claude');

// Skills the kit used to install under another name. Claude Code 2.1.333 added a /ship of its own (it commits, pushes and
// opens a pull request) and stopped loading a personal skill of that name wherever its own command is available; anywhere
// else the old copy would still run last version's instructions. Only the kit's own copy is removed, never one of yours.
const RENAMED_SKILLS = [{ was: 'ship', now: 'wrap', why: 'Claude Code has a /ship of its own, which commits, pushes and opens a pull request, and it runs instead of a personal skill with that name' }];
// `/ship` as a command: not `tasks/<slug>/ship.md`, which is data and keeps its name
const commandToken = (name) => new RegExp(`(?<![\\w>*}.])/${name}(?!\\.md|[\\w-])`);

function retireRenamedSkills() {
  for (const { was, now, why } of RENAMED_SKILLS) {
    const dir = path.join(HOME_CLAUDE, 'skills', was);
    const file = path.join(dir, 'SKILL.md');
    if (!(readText(file) || '').includes(MARK)) continue; // not installed, or a skill of your own
    const renamed = `The kit's /${was} is now /${now}: ${why}. Notes written before this upgrade (a progress.md, an older task card) may still say /${was}.`;
    if (!FORCE) {
      notes.push(`${renamed} ~/.claude/skills/${was} is the kit's old copy; remove it with: node install.mjs --user-only --force`);
      continue;
    }
    log.push(`  remove  ${shown(file)} (the kit's /${was} is now /${now})`);
    if (!DRY) {
      fs.rmSync(file);
      try {
        fs.rmdirSync(dir);
      } catch {
        /* files of your own next to it: the folder stays */
      }
    }
    notes.push(renamed);
  }
}

// A project's own files keep the lines an earlier kit wrote into them, and those lines are loaded by every session: one
// that still says /ship would send you to Claude Code's command. They are updated where found word for word; a line you
// reworded is left alone and named in the notes.
function renameCommandsIn(file, template) {
  const cur = readText(file);
  if (cur === null) return;
  let next = cur;
  for (const { was, now } of RENAMED_SKILLS) {
    const token = new RegExp(commandToken(now).source, 'g');
    for (const line of template.split('\n')) {
      const old = line.replace(token, `/${was}`);
      if (old !== line) next = next.split(old).join(line);
    }
  }
  if (next !== cur) {
    log.push(`  update  ${shown(file)} (the kit's own lines: ${RENAMED_SKILLS.map((r) => `/${r.was} is now /${r.now}`).join(', ')})`);
    if (!DRY) fs.writeFileSync(file, next);
  }
  for (const { was, now } of RENAMED_SKILLS) {
    const left = next.split('\n').filter((l) => commandToken(was).test(l)).length;
    if (left) notes.push(`${shown(file)} still says /${was} in ${left} line(s) the kit did not write. The kit's command is /${now} now, and /${was} runs Claude Code's own: change them by hand.`);
  }
}

// Skills and agents are personal tools, like editor settings: they live in ~/.claude and never in a repo.
function installSkillsAndAgents() {
  retireRenamedSkills();
  const staleBefore = staleKitFiles.length;
  for (const name of fs.readdirSync(path.join(KIT, 'skills'))) {
    const dst = path.join(HOME_CLAUDE, 'skills', name, 'SKILL.md');
    const cur = readText(dst);
    if (cur !== null && !cur.includes(MARK)) {
      notes.push(`~/.claude/skills/${name} already exists and is not from this kit — left untouched, so /${name} stays yours.`);
      continue;
    }
    writeKit(dst, fs.readFileSync(path.join(KIT, 'skills', name, 'SKILL.md')));
  }
  for (const f of fs.readdirSync(path.join(KIT, 'agents'))) {
    const dst = path.join(HOME_CLAUDE, 'agents', f);
    const cur = readText(dst);
    if (cur !== null && !cur.includes(MARK)) {
      notes.push(`~/.claude/agents/${f} already exists and is not from this kit — left untouched.`);
      continue;
    }
    writeKit(dst, fs.readFileSync(path.join(KIT, 'agents', f)));
  }
  if (staleKitFiles.length === staleBefore) stampKit(path.join(HOME_CLAUDE, 'solo-kit.json'));
}

function installPersonalFiles() {
  const userMd = path.join(HOME_CLAUDE, 'CLAUDE.md');
  const tpl = fs.readFileSync(path.join(KIT, 'templates', 'CLAUDE.user.md'), 'utf8');
  if (fs.existsSync(userMd)) {
    write(path.join(HOME_CLAUDE, 'CLAUDE.solo-suggested.md'), tpl, { overwrite: true });
    notes.push('You already have ~/.claude/CLAUDE.md. Merge what you want from ~/.claude/CLAUDE.solo-suggested.md.');
  } else write(userMd, tpl);
  const statusScript = path.join(HOME_CLAUDE, 'solo-statusline.mjs');
  write(statusScript, fs.readFileSync(path.join(KIT, 'engine', 'statusline.mjs')), { overwrite: true });
  const userSettingsFile = path.join(HOME_CLAUDE, 'settings.json');
  const us = readJson(userSettingsFile) || {};
  if (us.statusLine) notes.push(`You already have a statusLine. To use the budget line instead: "command": "node \\"${posix(statusScript)}\\""`);
  else {
    us.statusLine = { type: 'command', command: `node "${posix(statusScript)}"`, padding: 0 };
    write(userSettingsFile, `${JSON.stringify(us, null, 2)}\n`, { overwrite: true });
  }
}

function printLog(title) {
  if (staleKitFiles.length) {
    notes.push(
      `${staleKitFiles.length} installed kit file(s) are older than this kit and were kept (for example ${staleKitFiles[0]}), so the skills, agents or hooks may not match your CLAUDE.local.md. Update them: node install.mjs --user-only --force, then node install.mjs "<repo>" --force in each project.`,
    );
  }
  console.log(`\nsolo-ai-team → ${title}${DRY ? '  (dry run, nothing written)' : ''}\n`);
  if (log.length) console.log(`Files:\n${log.join('\n')}`);
  if (notes.length) console.log(`\nNotes:\n${notes.map((n) => `  - ${n}`).join('\n')}`);
}

// ---------------- main ----------------
if (USER_ONLY) {
  installSkillsAndAgents();
  installPersonalFiles();
  printLog('personal layer (~/.claude)');
  console.log('\nNext: install into a project with  node install.mjs "<repo root>"\n');
  process.exit(0);
}

const insideKit = (() => {
  const r = path.relative(HERE, TARGET);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
})();
if (insideKit) {
  console.error('Refusing to install into the kit folder itself. Pass the repo root: node install.mjs "<repo root>"  (or --user-only for the personal layer)');
  process.exit(1);
}
if (!fs.existsSync(TARGET)) {
  console.error(`Target not found: ${TARGET}`);
  process.exit(1);
}

const top = git(['rev-parse', '--show-toplevel']);
const commonDir = git(['rev-parse', '--git-common-dir']);
const excludeFile = commonDir ? path.resolve(TARGET, commonDir, 'info', 'exclude') : null;
// repo-relative prefix of TARGET, so exclude patterns still match when installing into a subfolder
const prefix = top ? posix(path.relative(realPath(top), TARGET)) : '';
const atTop = top !== null && prefix === '';
if (!top) notes.push('Not a git repository: nothing to hide the kit from. Hooks still work; /wrap and worktrees need git.');
else if (!atTop) notes.push(`The git root is ${posix(top)}. Start claude in ${posix(TARGET)} (the folder you installed into), or reinstall at the git root.`);
const statusBefore = top ? git(['status', '--porcelain']) : null;
// Shared = someone other than you committed here recently (a teammate's repo counts even if they are its only author).
// Without a git user.email on this computer, every author counts as someone else.
const me = (git(['config', 'user.email']) || '').toLowerCase();
const authorEmails = top ? [...new Set((git(['log', '-200', '--format=%ae']) || '').split('\n').filter(Boolean).map((e) => e.toLowerCase()))] : [];
const others = authorEmails.filter((e) => e !== me).length;
const sharedRepo = flags.has('--shared') ? true : flags.has('--personal') ? false : others > 0;

// Never take over a path the team already tracks: the kit's files have to stay private to this clone.
if (top) {
  const taken = (git(['ls-files', '--', '.solo', 'CLAUDE.local.md', '.claude/settings.local.json']) || '').split('\n').filter(Boolean);
  if (taken.length) {
    console.error(
      [
        `Stopped before writing anything: this repo already tracks ${taken.slice(0, 5).join(', ')}${taken.length > 5 ? ' …' : ''}.`,
        'Those are personal paths; if the kit wrote there, your changes would show up in git status and could be committed.',
        'Ask the team to untrack them (git rm --cached <path>), or use just the personal layer: node install.mjs --user-only',
      ].join('\n'),
    );
    process.exit(1);
  }
}

const detected = detect();
const stacks = detected.map((d) => d.stack);
if (!stacks.length) {
  stacks.push({ name: 'project', root: '.', files: ['**/*'], format: null, stop: [], full: [] });
  notes.push('No known stack detected. Fill in stop/full commands in .solo/config.json (see README), or rerun with --reconfigure after creating the project — until then hooks only track edits.');
}
const uiSource = detected.find((d) => d.ui?.enabled);

// Code intelligence (LSP) plugins let Claude see type errors right after each edit instead of at the Stop hook.
// They are personal (user scope), so the installer only checks and tells you the commands.
const onPath = (bin) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore', windowsHide: true }).status === 0;
const userPlugins = readJson(path.join(os.homedir(), '.claude', 'settings.json'))?.enabledPlugins || {};
const lsp = [];
if (detected.some((d) => d.stack.stop.some((st) => st.name === 'typecheck') || ['angular', 'react', 'vue'].includes(d.kind)))
  lsp.push({ plugin: 'typescript-lsp', bin: 'typescript-language-server', install: 'npm install -g typescript-language-server typescript' });
if (detected.some((d) => d.kind === 'dotnet')) lsp.push({ plugin: 'csharp-lsp', bin: 'csharp-ls', install: 'dotnet tool install --global csharp-ls' });
for (const l of lsp) {
  const id = `${l.plugin}@claude-plugins-official`;
  if (onPath(l.bin) && userPlugins[id]) continue;
  notes.push(
    `Optional, once per computer — type errors right after each edit: ${onPath(l.bin) ? '' : `${l.install}, then `}in Claude Code: /plugin install ${id}`,
  );
}

// /proto puts throwaway prototypes inside the app's source tree (so they compile) but in a folder git ignores
const protoDir = (() => {
  const web = detected.find((d) => ['angular', 'react', 'vue'].includes(d.kind));
  const root = web ? web.stack.root : '.';
  const inRoot = (p) => posix(path.join(root, p)).replace(/^\.\//, '');
  const candidate = !web ? '_proto' : web.kind === 'angular' && fs.existsSync(path.join(TARGET, root, 'src', 'app')) ? inRoot('src/app/_proto') : fs.existsSync(path.join(TARGET, root, 'src')) ? inRoot('src/_proto') : inRoot('_proto');
  if (top && git(['ls-files', '--', candidate])) return '.solo/proto'; // the team uses that folder name
  return candidate;
})();

// 1) personal skills and agents (needed by every project)
installSkillsAndAgents();
if (flags.has('--user')) installPersonalFiles();

// 2) engine
const staleBeforeEngine = staleKitFiles.length;
copyDir(path.join(KIT, 'engine'), path.join(TARGET, '.solo', 'engine'));
if (staleKitFiles.length === staleBeforeEngine) stampKit(path.join(TARGET, '.solo', 'engine', 'kit.json'));

// 3) config
const config = {
  '//': 'solo-ai-team config. stop = fast checks the Stop hook runs on edited files; full = /check and /wrap. {file}/{files} are paths relative to the stack root. shared = other people commit to this repo: the kit never touches git or reformats their lines.',
  shared: sharedRepo,
  stacks,
  ui: uiSource
    ? { enabled: true, root: uiSource.stack.root, baseUrl: uiSource.ui.baseUrl, serve: uiSource.ui.serve, routes: ['/'], viewports: [[1440, 900], [390, 844]], waitMs: 500 }
    : { enabled: false },
  tokenGuard: { enabled: false },
  ship: { mode: sharedRepo ? 'manual' : 'pr', base: '' },
  proto: { dir: protoDir },
};
const configFile = path.join(TARGET, '.solo', 'config.json');
const oldConfig = readJson(configFile);
const explicitMode = flags.has('--shared') || flags.has('--personal');
let effectiveShared = sharedRepo; // what the engine will actually see after this run
if (oldConfig && RECONFIGURE) {
  const merged = { ...oldConfig, shared: explicitMode || oldConfig.shared === undefined ? sharedRepo : oldConfig.shared, stacks, ui: oldConfig.ui?.enabled ? oldConfig.ui : config.ui };
  if (explicitMode || oldConfig.shared === undefined) merged.ship = { ...(oldConfig.ship || {}), mode: merged.shared ? 'manual' : 'pr' };
  if (!oldConfig.proto) merged.proto = config.proto;
  effectiveShared = merged.shared;
  write(path.join(TARGET, '.solo', 'config.backup.json'), `${JSON.stringify(oldConfig, null, 2)}\n`, { overwrite: true });
  write(configFile, `${JSON.stringify(merged, null, 2)}\n`, { overwrite: true });
  notes.push('Re-detected stacks and replaced "stacks" in .solo/config.json; tokenGuard, ship, limits and a working ui section were kept. Previous version: .solo/config.backup.json');
} else {
  write(configFile, `${JSON.stringify(config, null, 2)}\n`, { overwrite: false });
  if (oldConfig) {
    effectiveShared = oldConfig.shared === true;
    notes.push(
      explicitMode || oldConfig.shared === undefined
        ? 'Kept your existing .solo/config.json, so the shared/personal mode was not changed. Run again with --reconfigure to apply it.'
        : 'Kept your existing .solo/config.json. After adding ESLint, Prettier or a test runner, run again with --reconfigure.',
    );
  }
}

// 4) framework rules (imported by CLAUDE.local.md)
const prefixOf = (root) => (root === '.' ? '' : `${root}/`);
const ruleImports = [];
for (const d of detected) {
  let tpl = null;
  if (d.kind === 'angular') tpl = d.angularMajor && d.angularMajor < 17 ? 'angular-legacy.md' : 'angular.md';
  else if (d.kind === 'react') tpl = 'react.md';
  else if (d.kind === 'dotnet') tpl = 'dotnet.md';
  if (!tpl) continue;
  const raw = fs.readFileSync(path.join(KIT, 'templates', 'rules', tpl), 'utf8');
  const body = raw.replace(/^---\n[\s\S]*?\n---\n\n?/, '').replace(/^# (.*)$/m, `# $1 — applies to \`${prefixOf(d.stack.root) || './'}\``);
  write(path.join(TARGET, '.solo', 'rules', `${d.stack.name}.md`), body, { overwrite: false });
  ruleImports.push(`@.solo/rules/${d.stack.name}.md`);
}

// 5) ledger, decisions, inbox (noticed-but-not-done work), product and architecture notes
write(path.join(TARGET, '.solo', 'ledger.json'), `${JSON.stringify({ version: 1, threshold: 3, entries: [], enforced: {} }, null, 2)}\n`, { overwrite: false });
write(path.join(TARGET, '.solo', 'decisions.md'), fs.readFileSync(path.join(KIT, 'templates', 'decisions.md')), { overwrite: false });
write(path.join(TARGET, '.solo', 'inbox.md'), fs.readFileSync(path.join(KIT, 'templates', 'inbox.md')), { overwrite: false });
// Both are imported by CLAUDE.local.md, so every session and every custom subagent starts with the product's rules
// and the architecture's recipes. They start as two-line stubs that name the skill that writes them (/product, /architecture).
for (const f of ['product.md', 'architecture.md']) write(path.join(TARGET, '.solo', f), fs.readFileSync(path.join(KIT, 'templates', f)), { overwrite: false });
// Requirements: only the index is imported (one line per feature); the feature files, their sources and the open
// questions are read when the prompt hook or a skill points to them, so a long list of rules costs no context.
write(path.join(TARGET, '.solo', 'requirements', 'index.md'), fs.readFileSync(path.join(KIT, 'templates', 'requirements-index.md')), { overwrite: false });
write(path.join(TARGET, '.solo', 'questions.md'), fs.readFileSync(path.join(KIT, 'templates', 'questions.md')), { overwrite: false });
// Records: .solo/history/ keeps what no longer holds, out of every default read path. Until this kit version the decisions
// file was itself the log, so its entries seed the log once, before anyone trims that file to the decisions in effect.
const decisionLog = path.join(TARGET, '.solo', 'history', 'decisions.md');
if (!fs.existsSync(decisionLog)) {
  const header = fs.readFileSync(path.join(KIT, 'templates', 'history', 'decisions.md'), 'utf8');
  const decisions = readText(path.join(TARGET, '.solo', 'decisions.md')) || '';
  const first = decisions.search(/^## \d{4}-\d{2}-\d{2}/m);
  write(decisionLog, first < 0 ? header : `${header}\n${decisions.slice(first)}`);
}
write(path.join(TARGET, '.solo', 'history', 'questions.md'), fs.readFileSync(path.join(KIT, 'templates', 'history', 'questions.md')), { overwrite: false });
// Lines an earlier kit wrote into these files still say the records live there. They are replaced where found word for
// word; anything you reworded is left alone and named in the notes instead.
const templateLines = (name, first, last) => {
  const lines = fs.readFileSync(path.join(KIT, 'templates', name), 'utf8').split('\n');
  const from = lines.findIndex((l) => l.startsWith(first));
  return lines.slice(from, lines.findIndex((l, i) => i >= from && l.startsWith(last)) + 1).join('\n');
};
const KIT_TEXT = [
  {
    rel: '.solo/decisions.md',
    now: templateLines('decisions.md', 'The architectural decisions in effect', 'The architectural decisions in effect'),
    was: 'Append-only log of architectural decisions. Newest at the bottom. `/spec` reads this before planning; `/learn` appends to it.',
    say: 'it holds only the decisions in effect, and that the log is .solo/history/decisions.md',
  },
  {
    rel: '.solo/questions.md',
    now: templateLines('questions.md', 'Numbers are never reused', 'Numbers are never reused'),
    was: 'Numbers are never reused; a rule that waits for an answer says `open Q<n>`. When a question is answered, strike its line through (`~~…~~`), append `→ <answer> (<yyyy-mm-dd>, <who confirmed>)`, and update the rules it affects in the same turn.',
    say: 'an answered question moves to .solo/history/questions.md once the rules it affects say the answer',
  },
  {
    rel: '.solo/requirements/index.md',
    now: templateLines('requirements-index.md', '- feature file:', '- IDs:'),
    was: [
      '- feature file: `# <feature name>`, an optional `Code: <files that implement it>` line, `## Rules` with one line per rule, `- <ID> <rule> · <source: key, document, or who and when> · done (<task>) | todo (<task>) | open Q<n>`, and `## Change log` with `- <yyyy-mm-dd> · <source> · <what changed, old → new> · <IDs>`',
      '- IDs: a short prefix per feature and a number (DS1, DS2 …), unique in the project and never reused. A rule states what holds now: change it in place and log the old value. Open questions go to `.solo/questions.md`; sources as received to `sources/<key>.md` (no key: `sources/<yyyy-mm-dd>-<topic>.md`), appended and never edited.',
    ].join('\n'),
    say: 'a feature file has no Change log, because the old values go to .solo/history/requirements/<feature>.md',
  },
];
for (const t of KIT_TEXT) {
  const file = path.join(TARGET, t.rel);
  const cur = readText(file);
  if (cur === null || cur.includes(t.now)) continue;
  if (cur.includes(t.was)) {
    log.push(`  update  ${shown(file)} (the kit's own lines: records now go to .solo/history/)`);
    if (!DRY) fs.writeFileSync(file, cur.replace(t.was, t.now));
  } else notes.push(`${t.rel} words its instructions in its own way, so the kit left it alone. Say there that ${t.say}.`);
}
renameCommandsIn(path.join(TARGET, '.solo', 'requirements', 'index.md'), fs.readFileSync(path.join(KIT, 'templates', 'requirements-index.md'), 'utf8'));
// An install from before .solo/history/ keeps its records in the current files: say once how to move them.
const reqFolder = path.join(TARGET, '.solo', 'requirements');
const tasksFolder = path.join(TARGET, '.solo', 'tasks');
const answeredLeft = ((readText(path.join(TARGET, '.solo', 'questions.md')) || '').match(/^\s*-\s+~~\s*Q\d+/gm) || []).length;
const changeLogs = (fs.existsSync(reqFolder) ? fs.readdirSync(reqFolder) : []).filter((n) => n.endsWith('.md') && /^##\s+Change\s*log\b/im.test(readText(path.join(reqFolder, n)) || '')).length;
// shipped: ship.md has the Metrics line /wrap writes (in a shared repo /phase writes ship.md earlier, without it)
const shippedTasks = (fs.existsSync(tasksFolder) ? fs.readdirSync(tasksFolder) : []).filter((n) => /\bshipped\s+\d{4}-\d{2}-\d{2}/i.test(readText(path.join(tasksFolder, n, 'ship.md')) || '')).length;
if (answeredLeft || changeLogs || shippedTasks) {
  notes.push(`Records still sit in the current files: ${answeredLeft} answered question(s), ${changeLogs} Change log(s), ${shippedTasks} shipped task(s). Move them once, as docs/USAGE.md ("Records") describes; node .solo/engine/requirements.mjs lists what cannot move yet.`);
}

// 6) CLAUDE.local.md — Claude Code's standard personal instructions file; loads next to the team's CLAUDE.md
const commands = detected.length
  ? detected.map((d) => `- ${d.stack.name} (\`${d.stack.root}\`)${d.ui?.serve ? `: dev server \`${d.ui.serve}\`` : ''}`).join('\n')
  : '- TODO: how to run the app locally';
const topDirs = fs
  .readdirSync(TARGET, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'bin', 'obj', 'dist'].includes(e.name))
  .slice(0, 12)
  .map((e) => `- \`${e.name}/\` — TODO: one line`)
  .join('\n');
// A repo that relies on AGENTS.md stops loading it once a CLAUDE.local.md exists, unless we import it.
const needsAgentsImport = fs.existsSync(path.join(TARGET, 'AGENTS.md')) && !fs.existsSync(path.join(TARGET, 'CLAUDE.md'));
const KNOWLEDGE = ['@.solo/product.md', '@.solo/architecture.md', '@.solo/requirements/index.md'];
const imports = [...(needsAgentsImport ? ['@AGENTS.md'] : []), ...KNOWLEDGE, ...ruleImports];
let localMd = fs
  .readFileSync(path.join(KIT, 'templates', 'CLAUDE.local.md'), 'utf8')
  .replace('{{IMPORTS}}', imports.length ? `${imports.join('\n')}\n\n` : '')
  .replace('{{PROJECT}}', path.basename(TARGET))
  .replace('{{COMMANDS}}', commands)
  .replace('{{MAP}}', topDirs || '- TODO');
const SHARED_LINE = /^- This is a shared repo:.*\n/m;
const sharedLine = (localMd.match(SHARED_LINE) || [''])[0];
if (!effectiveShared) localMd = localMd.replace(SHARED_LINE, '');
const localMdFile = path.join(TARGET, 'CLAUDE.local.md');
const existingLocal = readText(localMdFile);
// Present in the Workflow section since the kit added the records rule, the newest of its Workflow rules.
const WORKFLOW_MARK = 'keeps what used to';
const mergeNote =
  'Ask Claude: "merge the Map, Workflow and Compact instructions sections of .solo/CLAUDE.local.suggested.md into CLAUDE.local.md and keep the lines I added" (or merge them by hand).';
if (existingLocal !== null && !existingLocal.includes('/learn proposes additions, /refresh prunes')) {
  write(path.join(TARGET, '.solo', 'CLAUDE.local.suggested.md'), localMd, { overwrite: true });
  notes.push('You already have a CLAUDE.local.md. Merge what you want from .solo/CLAUDE.local.suggested.md (at least the imports and the Workflow section).');
} else if (!write(localMdFile, localMd, { overwrite: false }) && existingLocal !== null) {
  // The kit's own CLAUDE.local.md from an earlier install: it holds your edits and /learn's lessons, so it is never
  // replaced. Only what a newer kit cannot work without is added in place; the rest is offered as a suggestion.
  let updated = existingLocal;
  const changes = [];
  const missingImports = KNOWLEDGE.filter((imp) => !updated.split(/\r?\n/).some((l) => l.trim() === imp));
  if (missingImports.length) {
    const lines = updated.split('\n');
    let at = 0;
    while (at < lines.length && lines[at].startsWith('@')) at++;
    if (at === 0) updated = `${missingImports.join('\n')}\n\n${updated}`;
    else {
      lines.splice(at, 0, ...missingImports);
      updated = lines.join('\n');
    }
    changes.push(`imports ${missingImports.map((i) => i.replace('@.solo/', '')).join(', ')}`);
  }
  if (effectiveShared && sharedLine && !updated.includes('This is a shared repo:')) {
    // switched to --shared later: add the shared-repo rule (the file is private either way)
    const anchor = updated.match(/^- Never commit or push.*\n/m);
    if (anchor) {
      updated = updated.replace(anchor[0], `${anchor[0]}${sharedLine}`);
      changes.push('added the shared-repo rule');
    } else notes.push(`Add this line to the Workflow section of CLAUDE.local.md: ${sharedLine.trim()}`);
  }
  if (changes.length) {
    log.push(`  update  CLAUDE.local.md (${changes.join('; ')})`);
    if (!DRY) fs.writeFileSync(localMdFile, updated);
  }
  if (!updated.includes(WORKFLOW_MARK)) {
    write(path.join(TARGET, '.solo', 'CLAUDE.local.suggested.md'), localMd, { overwrite: true });
    notes.push(`Your CLAUDE.local.md predates the Workflow rules for reading code yourself, following architecture.md, keeping requirements in .solo/requirements/ and records in .solo/history/, handling requirement changes and the fit check before a patch. ${mergeNote}`);
  }
}

renameCommandsIn(localMdFile, fs.readFileSync(path.join(KIT, 'templates', 'CLAUDE.local.md'), 'utf8'));
// The Workflow line that sent M tasks through plan mode. The plan is still required; the mode is not: some Claude Code
// clients show a plan in a tab or a side panel instead, and a line that names the mode sends Claude looking for it.
const PLAN_LINE_WAS =
  '- Non-trivial work starts with `/spec`. M tasks go through plan mode before any code; the approved plan is saved to `.solo/tasks/<slug>/plan.md` as short phases, and each phase runs with `/phase` (its own tests, checks, review and commit).';
const planLineNow = templateLines('CLAUDE.local.md', '- Non-trivial work starts with', '- Non-trivial work starts with');
const localNow = readText(localMdFile);
if (localNow !== null && localNow.includes(PLAN_LINE_WAS)) {
  log.push(`  update  ${shown(localMdFile)} (the kit's own line: an M task needs a plan you approve, not plan mode)`);
  if (!DRY) fs.writeFileSync(localMdFile, localNow.replace(PLAN_LINE_WAS, planLineNow));
} else if (localNow !== null && /\bplan mode\b/i.test(localNow)) {
  notes.push(`${shown(localMdFile)} still sends work through plan mode in a line the kit did not write. The kit now asks only for a plan you approve before any code: reword that line if your Claude Code has no plan mode to switch to.`);
}

// 7) .claude/settings.local.json — hooks, model, permissions (personal, merged with what is already there)
const ours = withPowerShellRules(readJson(path.join(KIT, 'settings.json')));
const settingsFile = path.join(TARGET, '.claude', 'settings.local.json');
const existingSettings = readJson(settingsFile);
if (existingSettings) write(settingsFile, `${JSON.stringify(mergeSettings(existingSettings, ours), null, 2)}\n`, { overwrite: true });
else write(settingsFile, `${JSON.stringify(ours, null, 2)}\n`);

// 8) worktrees: copy the private files into new `claude -w` worktrees
const wtInclude = path.join(TARGET, '.worktreeinclude');
let ownWorktreeInclude = false;
const wtPatterns = ['.solo/engine/**', '.solo/rules/**', '.solo/checks/**', '.solo/baseline/**', '.solo/config.json', '.solo/ledger.json', '.solo/decisions.md', '.solo/inbox.md', '.solo/security.md', '.solo/product.md', '.solo/architecture.md', '.solo/requirements/**', '.solo/questions.md', '.solo/history/decisions.md', '.solo/history/questions.md', '.solo/history/requirements/**', 'CLAUDE.local.md', '.claude/settings.local.json'];
const wtText = readText(wtInclude);
if (!atTop) {
  /* worktrees are created from the repo root; skip when installed into a subfolder */
} else if (wtText === null || wtText.includes(MARK)) {
  // ours (or missing): keep it in step with the kit's list of private files
  const fresh = `# ${MARK}: private files copied into new Claude Code worktrees\n${wtPatterns.join('\n')}\n`;
  if (wtText !== fresh) write(wtInclude, fresh, { overwrite: true });
  ownWorktreeInclude = true;
} else notes.push('The repo already has a .worktreeinclude (the team\'s). It was not changed, so `claude -w` worktrees will not get the kit — work in the main checkout.');

// 9) hide everything from git with the per-clone exclude file (never committed, never pushed)
const at = (p) => `/${prefix ? `${prefix}/` : ''}${p}`;
const protoInRepo = (readJson(configFile)?.proto?.dir || protoDir).replace(/\/+$/, '');
const excludeLines = [
  at('.solo/'),
  at('CLAUDE.local.md'),
  at('.claude/settings.local.json'),
  at('.claude/worktrees/'),
  ...(ownWorktreeInclude ? [at('.worktreeinclude')] : []),
  ...(protoInRepo.startsWith('.solo/') ? [] : [at(`${protoInRepo}/`)]),
];
if (excludeFile) {
  const cur = readText(excludeFile) || '';
  const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()));
  const missing = excludeLines.filter((l) => !have.has(l));
  if (missing.length) {
    log.push(`  append  ${posix(path.relative(TARGET, excludeFile))} (${missing.join(', ')})`);
    if (!DRY) {
      fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
      fs.writeFileSync(excludeFile, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}# ${MARK} (private, per-clone; never committed)\n${missing.join('\n')}\n`);
    }
  }
}

// ---------------- report ----------------
printLog(TARGET);
console.log('\nDetected stacks:');
for (const s of stacks) {
  console.log(`  ${s.name.padEnd(18)} root ${s.root.padEnd(12)} format: ${s.format ? 'on' : 'off'} · stop: ${s.stop.map((x) => x.name).join(', ') || '-'} · full: ${s.full.map((x) => x.name).join(', ') || '-'}`);
}
const why = explicitMode
  ? (flags.has('--shared') ? '--shared' : '--personal')
  : !authorEmails.length
    ? 'no commits yet'
    : others
      ? `commits by ${others} other ${others === 1 ? 'person' : 'people'} in the last 200`
      : 'only your commits in the last 200';
console.log(
  effectiveShared
    ? `\nMode: shared repo (${why}) → /wrap and /sweep leave git to you, the formatter never touches lines you did not change, no kit comments in the code.`
    : `\nMode: personal repo (${why}) → /wrap can commit and open a PR when you ask, and every commit or push still asks first. If others commit here later, rerun with --shared --reconfigure.`,
);
if (top && !DRY) {
  const statusAfter = git(['status', '--porcelain']);
  console.log(
    statusAfter === statusBefore
      ? '\ngit status: unchanged — nothing to commit, nothing your teammates can see.'
      : `\nWARNING: git status changed after install:\n${statusAfter}\nPlease report this; the kit should never show up in git status.`,
  );
}
console.log(`
Next:
  1. Read .solo/config.json and CLAUDE.local.md; fill in the TODO lines.
  2. Existing errors in the repo? Accept them once: node .solo/engine/check.mjs --update-baseline
  3. Sanity check: node .solo/engine/check.mjs --stage full
  4. Open ${posix(TARGET)} in VS Code (the repo root is simplest) or run claude there.
     Existing code: /architecture once (rules, recipes, reference files), then /clear. A project of your own: /product.
  5. Requirements (a Jira card, a document, notes from a call): /intake <key, file or pasted text> keeps them in
     .solo/requirements/, one file per feature, so they survive /clear.
  6. Then, for each task: /spec <task>
`);
