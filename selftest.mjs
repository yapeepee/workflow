#!/usr/bin/env node
// Self-test for the solo-ai-team engine. Run it on the machine where you use Claude Code:
//
//   node selftest.mjs
//
// It builds a throwaway git repo in your temp folder (with a space in its path, like "D:\My Projects"),
// wires a fake stack whose "linter" and "formatter" are tiny node scripts (no npm install needed),
// then drives the hooks exactly the way Claude Code does: node <script> with JSON on stdin.
// Nothing outside the temp folder is touched, and git runs with an empty config of its own, so your global
// git settings cannot change the result. Exit code 0 = everything passed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// install.mjs flags typed here by mistake used to be ignored: the run printed "82/82 passed" and installed nothing.
const stray = process.argv.slice(2);
if (stray.length) {
  const shown = stray.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  console.error(`selftest.mjs takes no arguments (got: ${shown}).\nTo install or upgrade the kit, run: node install.mjs ${shown}`);
  process.exit(2);
}

const KIT =path.join(path.dirname(fileURLToPath(import.meta.url)), 'kit');
// Fixtures use the canonical spelling of the temp folder, which os.tmpdir() may not (C:\Users\RUNNER~1\… on CI's
// Windows runner, /var → /private/var on macOS), so the path assertions below compare like with like.
// Other spellings of a repo path have checks of their own (junction or symlink).
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'solo selftest ')));
// Claude Code adds **/.claude/settings.local.json to the global git excludes. Inherited, that rule made a fixture's
// `git add -A` stage nothing, and let "git status is empty" pass without the installer's own exclude doing the work.
const gitConfig = path.join(base, 'git config');
fs.mkdirSync(gitConfig);
fs.writeFileSync(path.join(gitConfig, 'config'), '');
Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(gitConfig, 'config'), XDG_CONFIG_HOME: gitConfig });
const repo = path.join(base, 'my repo');
const solo = path.join(repo, '.solo', 'engine');
const results = [];
const check = (name, cond, detail = '') => results.push({ name, ok: !!cond, detail });

function git(...args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function hook(script, payload, cwd = repo) {
  const r = spawnSync(process.execPath, [path.join(solo, script)], { cwd, input: JSON.stringify(payload), encoding: 'utf8' });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}
function tool(script, args) {
  const r = spawnSync(process.execPath, [path.join(solo, script), ...args], { cwd: repo, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}
const write = (rel, text) => {
  const f = path.join(repo, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};

try {
  // ---------- setup ----------
  fs.mkdirSync(solo, { recursive: true });
  for (const f of fs.readdirSync(path.join(KIT, 'engine'))) fs.copyFileSync(path.join(KIT, 'engine', f), path.join(solo, f));
  git('init', '-q');
  git('config', 'user.email', 'selftest@example.com');
  git('config', 'user.name', 'selftest');
  write('tools/fmt.cjs', "const fs=require('fs');for(const f of process.argv.slice(2)){fs.writeFileSync(f,fs.readFileSync(f,'utf8').replace(/[ \\t]+$/gm,''))}\n");
  write(
    'tools/lint.cjs',
    "const fs=require('fs');let bad=0;for(const f of process.argv.slice(2)){fs.readFileSync(f,'utf8').split(/\\r?\\n/).forEach((l,i)=>{if(l.includes('BAD')){bad++;console.log(`${f}:${i+1}:1 error no-BAD token BAD is not allowed`)}})}if(bad){console.log(`Found ${bad} errors`);process.exit(1)}\n",
  );
  write(
    '.solo/config.json',
    JSON.stringify(
      {
        stacks: [
          {
            name: 'app',
            root: 'app',
            files: ['**/*.ts'],
            format: 'node ../tools/fmt.cjs {file}',
            stop: [{ name: 'lint', run: 'node ../tools/lint.cjs {files}' }],
            full: [{ name: 'lint', run: 'node ../tools/lint.cjs {files}' }],
          },
        ],
        tokenGuard: { enabled: true, files: ['**/*.css'] },
      },
      null,
      2,
    ),
  );
  write('app/src/ok.ts', 'export const ok = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'init');

  // ---------- lib: globs & paths ----------
  const lib = await import(pathToFileURL(path.join(solo, 'lib.mjs')).href);
  check('glob **/*.ts matches nested', lib.matchAny(['**/*.ts'], 'a/b/c.ts') && lib.matchAny(['**/*.ts'], 'c.ts'));
  check('glob braces', lib.matchAny(['src/**/*.{ts,html}'], 'src/x/y.html') && !lib.matchAny(['src/**/*.{ts,html}'], 'src/y.css'));
  check('glob dir/**', lib.matchAny(['**/auth/**'], 'web/src/auth/token.ts') && !lib.matchAny(['**/auth/**'], 'web/src/author.ts'));
  check('toRel inside / outside repo', lib.toRel(repo, path.join(repo, 'app', 'src', 'ok.ts')) === 'app/src/ok.ts' && lib.toRel(repo, base) === null);
  check('git reads never take optional index locks', fs.readFileSync(path.join(solo, 'lib.mjs'), 'utf8').includes("GIT_OPTIONAL_LOCKS: '0'"));
  check('repoRoot from a subfolder', lib.repoRoot(path.join(repo, 'app')).toLowerCase() === path.resolve(repo).toLowerCase());

  // ---------- PostToolUse: format + tracking (file name with a space) ----------
  const sid = `selftest-${Date.now()}`;
  const badFile = write('app/src/my file.ts', 'export const x = "BAD";   \n');
  let r = hook('hook-after-edit.mjs', { session_id: sid, cwd: repo, tool_name: 'Edit', tool_input: { file_path: badFile } });
  check('after-edit exits 0', r.code === 0, r.err);
  check('formatter ran on the edited file (path with spaces)', !/ +\n/.test(fs.readFileSync(badFile, 'utf8')), fs.readFileSync(badFile, 'utf8'));

  // ---------- Stop: block on failure, pass after fix ----------
  r = hook('hook-stop.mjs', { session_id: sid, cwd: repo, hook_event_name: 'Stop' });
  let j = r.out ? JSON.parse(r.out) : {};
  check('stop blocks when checks fail', j.decision === 'block' && /BAD is not allowed/.test(j.reason || ''), r.out || r.err);
  check('stop output is relative + compact', !(j.reason || '').includes(repo) && (j.reason || '').includes('full log: .solo/logs/'), j.reason);

  fs.writeFileSync(badFile, 'export const x = "fine";\n');
  hook('hook-after-edit.mjs', { session_id: sid, cwd: repo, tool_name: 'Edit', tool_input: { file_path: badFile } });
  r = hook('hook-stop.mjs', { session_id: sid, cwd: repo, hook_event_name: 'Stop' });
  j = r.out ? JSON.parse(r.out) : {};
  check('stop passes after the fix', !j.decision && /PASS/.test(j.systemMessage || ''), r.out || r.err);
  check('the PASS line shows how long each step took', /app\/lint \d+\.\d+s/.test(j.systemMessage || ''), j.systemMessage);
  r = hook('hook-stop.mjs', { session_id: sid, cwd: repo, hook_event_name: 'Stop' });
  check('stop is silent when nothing was edited', r.code === 0 && r.out === '', r.out);

  // ---------- retry cap ----------
  const sid2 = `${sid}-cap`;
  fs.writeFileSync(badFile, 'export const x = "BAD";\n');
  hook('hook-after-edit.mjs', { session_id: sid2, cwd: repo, tool_name: 'Write', tool_input: { file_path: badFile } });
  const decisions = [];
  for (let i = 0; i < 5; i++) {
    const o = hook('hook-stop.mjs', { session_id: sid2, cwd: repo }).out;
    decisions.push(o ? JSON.parse(o).decision || 'msg' : 'silent');
  }
  check('stop gives up after 3 rounds, then stays quiet', decisions.join(',') === 'block,block,block,msg,silent', decisions.join(','));
  fs.writeFileSync(badFile, 'export const x = "fine";\n');

  // ---------- subagent edits that must not be chased ----------
  const sid3 = `${sid}-agent`;
  hook('hook-after-edit.mjs', { session_id: sid3, cwd: repo, agent_type: 'test-author', tool_name: 'Write', tool_input: { file_path: badFile } });
  check('test-author edits are not tracked', hook('hook-stop.mjs', { session_id: sid3, cwd: repo }).out === '');

  // ---------- check guard: a turn that changes what the checks verify ----------
  // .solo/ is private and ignored by the Stop checks, so nothing else would notice these changes. They are made with fs
  // here, the way a shell command makes them: no Edit or Write event is recorded.
  const sidG = `${sid}-guard`;
  const turn = () => hook('hook-prompt.mjs', { session_id: sidG, cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'go on' });
  const stop = () => {
    const o = hook('hook-stop.mjs', { session_id: sidG, cwd: repo, hook_event_name: 'Stop' }).out;
    return o ? JSON.parse(o) : {};
  };
  const configFile = path.join(repo, '.solo', 'config.json');
  const configText = fs.readFileSync(configFile, 'utf8');
  turn();
  check('check guard: a turn that leaves the checks alone ends without a word', JSON.stringify(stop()) === '{}');
  // the shortcut it exists for: the code fails lint, and the step is switched off instead of the code being fixed
  fs.writeFileSync(badFile, 'export const x = "BAD";\n');
  hook('hook-after-edit.mjs', { session_id: sidG, cwd: repo, tool_name: 'Edit', tool_input: { file_path: badFile } });
  fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(configText), disabledSteps: ['app/lint'] }, null, 2));
  j = stop();
  check(
    'check guard: switching off the step that fails blocks once and names the change',
    j.decision === 'block' && /^Check guard:/.test(j.reason || '') && (j.reason || '').includes('.solo/config.json: disabledSteps: added ["app/lint"]') && !/BAD is not allowed/.test(j.reason || ''),
    JSON.stringify(j),
  );
  j = stop();
  check(
    'check guard: after that it does not block again, and the line you see keeps naming the change',
    !j.decision && (j.systemMessage || '').includes('⚠ this turn changed what the checks verify: .solo/config.json: disabledSteps: added ["app/lint"]'),
    JSON.stringify(j),
  );
  turn();
  check('check guard: your next message starts from the checks as they are now', JSON.stringify(stop()) === '{}');
  fs.writeFileSync(configFile, configText);
  fs.writeFileSync(badFile, 'export const x = "fine";\n');
  turn();
  write('.solo/baseline/app-lint.txt', 'app/src/my file.ts error no-BAD token BAD is not allowed\n');
  fs.appendFileSync(path.join(solo, 'patch-guard.mjs'), '\n// edited in this turn\n');
  j = stop();
  check(
    'check guard: failures recorded as known and an edited engine file are named, with no code edited at all',
    j.decision === 'block' && (j.reason || '').includes('.solo/baseline/app-lint.txt: new baseline, 1 known issue(s)') && (j.reason || '').includes('.solo/engine/patch-guard.mjs: modified'),
    JSON.stringify(j),
  );
  fs.rmSync(path.join(repo, '.solo', 'baseline'), { recursive: true });
  fs.copyFileSync(path.join(KIT, 'engine', 'patch-guard.mjs'), path.join(solo, 'patch-guard.mjs'));
  turn();
  fs.writeFileSync(configFile, '{ "stacks": [');
  j = stop();
  check('check guard: a config broken in this turn blocks, instead of the checks silently not running', j.decision === 'block' && /is no longer valid JSON, so no check can run/.test(j.reason || ''), JSON.stringify(j));
  fs.writeFileSync(configFile, configText);

  // ---------- token guard via PostToolUse ----------
  const css = write('app/src/button.css', ':root { --brand: #0055ff; }\n.btn { color: #fff; }\n');
  r = hook('hook-after-edit.mjs', { session_id: sid3, cwd: repo, tool_name: 'Write', tool_input: { file_path: css } });
  check('token guard exit 2 with the violation on stderr', r.code === 2 && /L2 hexColor/.test(r.err) && !/L1/.test(r.err), r.err);

  // token guard only reports lines changed vs HEAD (legacy raw values are not this edit's problem)
  write('app/src/legacy.css', '.old { color: #123456; }\n');
  git('add', '-A');
  git('commit', '-qm', 'legacy css');
  const legacyCss = write('app/src/legacy.css', '.old { color: #123456; }\n.new { color: #abcdef; }\n');
  r = hook('hook-after-edit.mjs', { session_id: sid3, cwd: repo, tool_name: 'Edit', tool_input: { file_path: legacyCss } });
  check('token guard ignores untouched legacy lines', r.code === 2 && /L2 hexColor/.test(r.err) && !/L1 /.test(r.err), r.err);

  // ---------- shared repo: the formatter never reformats lines nobody changed; no marker comments ----------
  const messy = `${Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};   `).join('\n')}\n`;
  write('app/src/team.ts', messy);
  write('app/src/tidy.ts', 'export const a = 1;\nexport const b = 2;\n');
  git('add', 'app/src/team.ts', 'app/src/tidy.ts');
  git('commit', '-qm', 'team files');
  const cfgFile = path.join(repo, '.solo', 'config.json');
  const cfgSaved = fs.readFileSync(cfgFile, 'utf8');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(cfgSaved), shared: true }, null, 2));
  const sidS = `${sid}-shared`;
  const teamEdit = `${messy}export const added = 1;   \n`;
  const teamFile = write('app/src/team.ts', teamEdit);
  hook('hook-after-edit.mjs', { session_id: sidS, cwd: repo, tool_name: 'Edit', tool_input: { file_path: teamFile } });
  check('shared: formatter undone when it would reformat lines nobody changed', fs.readFileSync(teamFile, 'utf8') === teamEdit, fs.readFileSync(teamFile, 'utf8').slice(-80));
  const tidyFile = write('app/src/tidy.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;   \n');
  hook('hook-after-edit.mjs', { session_id: sidS, cwd: repo, tool_name: 'Edit', tool_input: { file_path: tidyFile } });
  check('shared: formatter kept when it stays on the edited lines', fs.readFileSync(tidyFile, 'utf8') === 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n', JSON.stringify(fs.readFileSync(tidyFile, 'utf8')));
  const sharedCss = write('app/src/shared.css', '.x { color: #fff; }\n');
  r = hook('hook-after-edit.mjs', { session_id: sidS, cwd: repo, tool_name: 'Write', tool_input: { file_path: sharedCss } });
  check('shared: token guard never asks for marker comments in the code', r.code === 2 && /do not add token-guard-ignore/.test(r.err) && !/put a "token-guard-ignore/.test(r.err), r.err);
  r = hook('hook-after-edit.mjs', { session_id: sidS, cwd: repo, tool_name: 'Edit', tool_input: { file_path: sharedCss } });
  check('shared: a raw value kept on purpose is reported once per session', r.code === 0, r.err);
  fs.writeFileSync(cfgFile, cfgSaved);
  git('checkout', '--', 'app/src/team.ts', 'app/src/tidy.ts');
  fs.rmSync(sharedCss);

  // ---------- test guard: a test may not get weaker than in HEAD without being flagged ----------
  const tgm = await import(pathToFileURL(path.join(solo, 'test-guard.mjs')).href);
  check(
    'test guard ignores regex .test() calls and catches commented-out tests',
    tgm.compareTestFile("it('a', () => expect(/x/.test(s)).toBe(true));\nit('b', () => expect(1).toBe(1));", "it('a', () => expect(/x/.test(s)).toBe(true));\n// it('b', () => expect(1).toBe(1));", 'x.spec.ts').join() === 'tests 2 → 1,assertions 2 → 1' &&
      tgm.compareTestFile("it('a', () => expect(/x/.test(s)).toBe(true));", "it('a', () => expect(/x/.test(s)).toBe(true));", 'x.spec.ts').length === 0,
  );
  check(
    'test guard knows xUnit and pytest skips',
    tgm.compareTestFile('[Fact]\nvoid A() { Assert.True(x); }', '[Fact(Skip = "flaky")]\nvoid A() { Assert.True(x); }', 'ApiTests.cs').join() === 'skip/only markers +1' &&
      tgm.compareTestFile('def test_a():\n    assert x\n', '@pytest.mark.skip\ndef test_a():\n    assert x\n', 'test_api.py').join() === 'skip/only markers +1',
  );
  const specBefore = "describe('calc', () => {\n  it('adds', () => { expect(1 + 1).toBe(2); });\n  it('subtracts', () => { expect(2 - 1).toBe(1); });\n});\n";
  write('app/src/calc.spec.ts', specBefore);
  git('add', 'app/src/calc.spec.ts');
  git('commit', '-qm', 'calc tests');
  const sidT = `${sid}-tests`;
  const spec = write('app/src/calc.spec.ts', specBefore.replace("it('subtracts'", "it.skip('subtracts'"));
  hook('hook-after-edit.mjs', { session_id: sidT, cwd: repo, tool_name: 'Edit', tool_input: { file_path: spec } });
  r = hook('hook-stop.mjs', { session_id: sidT, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check('test guard blocks once when a test gets skipped', j.decision === 'block' && /Test guard/.test(j.reason || '') && /skip\/only markers \+1/.test(j.reason || ''), r.out || r.err);
  r = hook('hook-stop.mjs', { session_id: sidT, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check('…then lets it through and keeps showing it to you', !j.decision && /PASS/.test(j.systemMessage || '') && /tests weaker than HEAD.*calc\.spec\.ts/.test(j.systemMessage || ''), r.out || r.err);
  const sidT2 = `${sid}-tests2`;
  write('app/src/calc.spec.ts', `${specBefore.replace("  it('subtracts'", "  // it('subtracts'")}export const BAD = 1;\n`);
  hook('hook-after-edit.mjs', { session_id: sidT2, cwd: repo, tool_name: 'Edit', tool_input: { file_path: spec } });
  r = hook('hook-stop.mjs', { session_id: sidT2, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check(
    'failing checks and a commented-out test are reported together',
    j.decision === 'block' && /Automated checks failed/.test(j.reason || '') && /tests 2 → 1/.test(j.reason || ''),
    r.out || r.err,
  );
  write('app/src/calc.spec.ts', specBefore.replace("  it('subtracts'", "  // it('subtracts'"));
  hook('hook-after-edit.mjs', { session_id: sidT2, cwd: repo, tool_name: 'Edit', tool_input: { file_path: spec } });
  r = hook('hook-stop.mjs', { session_id: sidT2, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check('after the fix: PASS, test change still flagged, no second block', !j.decision && /tests weaker than HEAD/.test(j.systemMessage || ''), r.out || r.err);
  git('checkout', '--', 'app/src/calc.spec.ts');
  fs.rmSync(spec);
  r = tool('test-guard.mjs', []);
  check('test guard CLI reports a deleted test file', r.code === 1 && /calc\.spec\.ts: deleted/.test(r.out), r.out);
  write('app/src/moved/calc.spec.ts', specBefore);
  r = tool('test-guard.mjs', []);
  check('moving a test file (plain mv) is not a deletion', r.code === 0 && /PASS/.test(r.out), r.out);
  fs.rmSync(path.join(repo, 'app', 'src', 'moved'), { recursive: true, force: true });
  git('checkout', '--', 'app/src/calc.spec.ts');

  // ---------- patch guard: a suppression on a changed line blocks once; one already in HEAD is not this edit's ----------
  write('app/src/legacy-patch.ts', 'export const a = (globalThis as any).a;\n');
  git('add', 'app/src/legacy-patch.ts');
  git('commit', '-qm', 'legacy patch');
  const sidP = `${sid}-patch`;
  const patched = write('app/src/legacy-patch.ts', 'export const a = (globalThis as any).a;\nexport const b = (globalThis as any).b;\n');
  hook('hook-after-edit.mjs', { session_id: sidP, cwd: repo, tool_name: 'Edit', tool_input: { file_path: patched } });
  r = hook('hook-stop.mjs', { session_id: sidP, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check(
    'patch guard blocks once for a suppression on a changed line, not for the one already in HEAD',
    j.decision === 'block' && /Patch guard/.test(j.reason || '') && /legacy-patch\.ts:2 /.test(j.reason || '') && !/legacy-patch\.ts:1 /.test(j.reason || '') && /fit check/.test(j.reason || ''),
    r.out || r.err,
  );
  r = hook('hook-stop.mjs', { session_id: sidP, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check('…then lets it through and keeps flagging it to you', !j.decision && /PASS/.test(j.systemMessage || '') && /patches added.*legacy-patch\.ts/.test(j.systemMessage || ''), r.out || r.err);
  // the CLI looks at the whole branch, as /wrap does; test files are the test guard's job
  const trunk = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('switch', '-q', '-c', 'patches');
  write('app/src/branch-patch.ts', 'export const c = (globalThis as any).c;\n');
  git('add', 'app/src/branch-patch.ts');
  git('commit', '-qm', 'a patch on the branch');
  write('app/src/mock.spec.ts', "it('mocks', () => { expect((globalThis as any).m).toBe(1); });\n");
  r = tool('patch-guard.mjs', ['--base', 'auto']);
  check(
    'patch guard CLI lists what a branch adds, never test files or lines already on the main branch',
    r.code === 1 && /branch-patch\.ts:1 /.test(r.out) && /legacy-patch\.ts:2 /.test(r.out) && !/legacy-patch\.ts:1 /.test(r.out) && !/mock\.spec\.ts/.test(r.out),
    r.out,
  );
  fs.rmSync(path.join(repo, 'app', 'src', 'mock.spec.ts'));
  git('checkout', '--', 'app/src/legacy-patch.ts');
  git('switch', '-q', trunk);
  // whether a line is a patch depends on the architecture: a rule's pattern stops outside its owner and names the rule,
  // and the places the architecture means suppressions to be (generated code by default) are left alone
  const cfgPlain = fs.readFileSync(cfgFile, 'utf8');
  const withRule = JSON.parse(cfgPlain);
  withRule.patchGuard = { patterns: [{ rule: 'A2', name: 'tenant branch', in: ['js'], re: 'tenant(?:Id)?\\s*===', allow: ['app/src/tenants/**'] }] };
  fs.writeFileSync(cfgFile, JSON.stringify(withRule, null, 2));
  write('app/src/orders.ts', "export const late = (tenantId: string) => tenantId === 'acme';\n");
  write('app/src/tenants/policy.ts', "export const late = (tenantId: string) => tenantId === 'acme';\n");
  write('app/src/generated/client.ts', 'export const c = (globalThis as any).c;\n');
  write('app/src/vendor/maps.ts', 'export const m = (globalThis as any).maps;\n');
  const ruleOut = tool('patch-guard.mjs', []).out;
  withRule.patchGuard.allow = ['app/src/vendor/**'];
  fs.writeFileSync(cfgFile, JSON.stringify(withRule, null, 2));
  const allowOut = tool('patch-guard.mjs', []).out;
  check("an architecture rule's pattern stops outside its owner, not inside it, and names the rule", /orders\.ts:1 {2}A2 tenant branch/.test(ruleOut) && !/tenants\/policy\.ts/.test(ruleOut), ruleOut);
  check(
    'places the architecture means suppressions to be are left alone (generated code by default, then patchGuard.allow)',
    !/generated\/client\.ts/.test(ruleOut) && /vendor\/maps\.ts/.test(ruleOut) && !/vendor\/maps\.ts/.test(allowOut),
    `${ruleOut}\n${allowOut}`,
  );
  fs.writeFileSync(cfgFile, cfgPlain);
  for (const f of ['orders.ts', 'tenants', 'generated', 'vendor']) fs.rmSync(path.join(repo, 'app', 'src', f), { recursive: true, force: true });

  // ---------- test guard --structural: a structural phase may move tests, never change what they assert ----------
  write('app/src/price.spec.ts', "describe('price', () => {\n  it('totals', () => { expect(total([1, 2])).toBe(3); });\n  it('discounts', () => { expect(discount(10)).toBe(9); });\n});\n");
  git('add', 'app/src/price.spec.ts');
  git('commit', '-qm', 'price tests');
  write('app/src/price.spec.ts', "describe('price', () => {\n  it('totals', () => { expect(total([1, 2])).toBe(3); });\n});\n");
  write('app/src/discount.spec.ts', "describe('discount', () => {\n  it('discounts', () => { expect(discount(10)).toBe(9); });\n});\n");
  r = tool('test-guard.mjs', ['--structural']);
  check('test guard --structural: a test moved to another file is not a change', r.code === 0 && /structural\): PASS/.test(r.out), r.out);
  write('app/src/discount.spec.ts', "describe('discount', () => {\n  it('discounts', () => { expect(discount(10)).toBe(8); });\n});\n");
  r = tool('test-guard.mjs', ['--structural']);
  check('test guard --structural reports an assertion whose expected value changed', r.code === 1 && /assertion changed or removed: .*toBe\(9\)/.test(r.out), r.out);
  fs.rmSync(path.join(repo, 'app', 'src', 'discount.spec.ts'));
  git('checkout', '--', 'app/src/price.spec.ts');

  // ---------- environment failures (broken node_modules) go to the user, not to Claude ----------
  write('tools/envfail.cjs', "console.error(\"Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'node_modules/yargs/build/lib/yargs-factory.js' imported from node_modules/yargs/index.mjs\");process.exit(1)\n");
  const cfgKeep = fs.readFileSync(cfgFile, 'utf8');
  const envCfg = JSON.parse(cfgKeep);
  envCfg.stacks = [{ name: 'app', root: 'app', files: ['**/*.ts'], stop: [{ name: 'deps', run: 'node ../tools/envfail.cjs' }], full: [{ name: 'deps', run: 'node ../tools/envfail.cjs' }] }];
  fs.writeFileSync(cfgFile, JSON.stringify(envCfg, null, 2));
  r = tool('check.mjs', ['--stage', 'full']);
  check('check runner labels broken dependencies as ENV with the restore command', r.code === 1 && /ENV: /.test(r.out) && /environment, not code: run npm ci/.test(r.out), r.out);
  const sidE = `${sid}-env`;
  hook('hook-after-edit.mjs', { session_id: sidE, cwd: repo, tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'app', 'src', 'ok.ts') } });
  r = hook('hook-stop.mjs', { session_id: sidE, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check('Stop hook does not make Claude fight a broken environment', !j.decision && /could not run/.test(j.systemMessage || '') && /npm ci/.test(j.systemMessage || ''), r.out || r.err);
  r = tool('check.mjs', ['--update-baseline']);
  check('baseline refuses to record a broken environment as known issues', /baseline NOT saved/.test(r.out) && !fs.existsSync(path.join(repo, '.solo', 'baseline', 'app-deps.txt')), r.out);
  // a check must never change files (for example a team lint script with --fix)
  write('tools/mutate.cjs', "const fs=require('fs');fs.appendFileSync('src/ok.ts','// touched by a check\\n');\n");
  write('tools/norun.cjs', "console.log('ERROR [karma-server]: Error: Found 1 load error');process.exit(1)\n");
  envCfg.stacks = [
    {
      name: 'app',
      root: 'app',
      files: ['**/*.ts'],
      stop: [{ name: 'fixer', run: 'node ../tools/mutate.cjs' }],
      full: [{ name: 'fixer', run: 'node ../tools/mutate.cjs' }, { name: 'test', run: 'node ../tools/norun.cjs' }, { name: 'lint', run: 'node ../tools/lint.cjs src/ok.ts' }],
    },
  ];
  envCfg.disabledSteps = ['app/lint'];
  fs.writeFileSync(cfgFile, JSON.stringify(envCfg, null, 2));
  r = tool('check.mjs', ['--stage', 'full']);
  check('a check that changes a tracked file fails and names the file', r.code === 1 && /CHANGED FILES: this check modified app\/src\/ok\.ts/.test(r.out), r.out);
  check('a test suite that could not load is reported as not run', /SUITE DID NOT RUN/.test(r.out), r.out);
  check('disabledSteps skips a step and says why', /skip app\/lint — disabled in \.solo\/config\.json/.test(r.out), r.out);
  git('checkout', '--', 'app/src/ok.ts');
  const sidM = `${sid}-mutate`;
  hook('hook-after-edit.mjs', { session_id: sidM, cwd: repo, tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'app', 'src', 'ok.ts') } });
  r = hook('hook-stop.mjs', { session_id: sidM, cwd: repo });
  j = r.out ? JSON.parse(r.out) : {};
  check('Stop hook hands a file-changing check to you instead of blocking Claude', !j.decision && /CHANGED files/.test(j.systemMessage || ''), r.out || r.err);
  git('checkout', '--', 'app/src/ok.ts');
  envCfg.stacks[0].full = [{ name: 'test', run: 'node ../tools/norun.cjs' }];
  fs.writeFileSync(cfgFile, JSON.stringify(envCfg, null, 2));
  r = tool('check.mjs', ['--update-baseline']);
  check('baseline refuses a test suite that did not run', /baseline NOT saved: the test suite did not run/.test(r.out) && !fs.existsSync(path.join(repo, '.solo', 'baseline', 'app-test.txt')), r.out);
  fs.writeFileSync(cfgFile, cfgKeep);

  // ---------- SessionStart ----------
  write('.solo/ACTIVE', 'demo-task\n');
  write('.solo/tasks/demo-task/spec.md', '# Demo\nAcceptance:\n- [ ] works\n');
  write('.solo/tasks/demo-task/progress.md', 'Next:\n1. finish it\n');
  write(
    '.solo/tasks/demo-task/plan.md',
    '# Plan\n\n## Phase 1 — schema · status: done a1b2c3d\nFiles: db/schema.sql\n\n## Phase 2 — orders endpoint · status: todo\nFiles: api/orders.ts\nVerify: npm test -- orders\n\n## Phase 3 — list page · status: todo\nFiles: web/orders.tsx\n',
  );
  r = hook('hook-session-start.mjs', { session_id: sid, cwd: repo, source: 'clear' });
  check('session-start injects task card and progress', /active task: demo-task/.test(r.out) && /finish it/.test(r.out), r.out);
  check(
    'session-start injects the current phase from plan.md, and only that one',
    /current phase \(2 of 3\)/.test(r.out) && /Verify: npm test -- orders/.test(r.out) && !/Phase 1 — schema/.test(r.out) && !/Phase 3 — list page/.test(r.out),
    r.out,
  );
  write('.solo/tasks/demo-task/plan.md', '# Plan\n\n## Phase 1: schema\n\n## Phase 2: orders endpoint\n'); // written before phases had a status
  r = hook('hook-session-start.mjs', { session_id: sid, cwd: repo, source: 'clear' });
  check('a plan without status markers is not guessed at', /active task: demo-task/.test(r.out) && !/current phase/.test(r.out), r.out);
  // a requirement changed after approval must reach the next session, even when the card is longer than the injected head
  write(
    '.solo/tasks/demo-task/spec.md',
    `# Demo\n${Array.from({ length: 45 }, (_, i) => `- scope line ${i + 1}`).join('\n')}\nAcceptance:\n- [ ] AC1 works\n\n## Change log\n- 2026-09-30 · export as CSV too · AC3 added\n`,
  );
  r = hook('hook-session-start.mjs', { session_id: sid, cwd: repo, source: 'clear' });
  check(
    "session-start injects the spec's Change log even past the card's head",
    /Change log \(approved changes/.test(r.out) && /export as CSV too · AC3 added/.test(r.out) && /more lines in spec\.md/.test(r.out),
    r.out,
  );
  write('.solo/tasks/demo-task/spec.md', '# Demo\nAcceptance:\n- [ ] works\n\n## Change log\n\n## Notes\n- not a change\n');
  r = hook('hook-session-start.mjs', { session_id: sid, cwd: repo, source: 'clear' });
  check('an empty Change log adds nothing, and the next section is not read as changes', /# Demo/.test(r.out) && !/Change log \(approved/.test(r.out) && !/not a change/.test(r.out), r.out);
  // /spec sends an M task through /clear before the plan is written: that session must still get the phase format
  const planFile = path.join(repo, '.solo', 'tasks', 'demo-task', 'plan.md');
  const planKeep = fs.readFileSync(planFile, 'utf8');
  fs.rmSync(planFile);
  write('.solo/tasks/demo-task/spec.md', '# Demo\nSize: M\nAcceptance:\n- [ ] AC1 works\n');
  r = hook('hook-session-start.mjs', { session_id: sid, cwd: repo, source: 'clear' });
  check(
    'an M task without a plan gets the phase format, Type and Pattern lines included',
    /plan format for this M task/.test(r.out) && /Pattern: <recipe/.test(r.out) && /Type: behavior \| structural/.test(r.out) && /status: todo/.test(r.out),
    r.out,
  );
  fs.writeFileSync(planFile, planKeep);

  // ---------- requirements: an index in every session, feature files on demand, pointers from the prompt hook ----------
  write(
    '.solo/requirements/index.md',
    `${fs.readFileSync(path.join(KIT, 'templates', 'requirements-index.md'), 'utf8')}- \`deposit-slip.md\` 存款單（團體戶）· keywords: 存款單, DepositSlip\n- \`excel-export.md\` Voucher Excel export · keywords: Excel export, summary sheet\n`,
  );
  write(
    '.solo/requirements/deposit-slip.md',
    '# 存款單\nCode: src/DepositSlip.cs\n\n## Rules\n- DS1 one file per batch, a sheet per bank · SHOP-48 · done (deposit-slip)\n- DS2 25 rows per page · SHOP-52 · todo\n  - the sample prints exactly 25\n### Footer\n- DS3 no deposit date · SHOP-52 · open Q31\n',
  );
  // the old values live apart, so reading the rules does not load them
  write('.solo/history/requirements/deposit-slip.md', '# 存款單 — old values\n\n- 2026-10-27 · SHOP-52 · DS2 36 → 25 rows per page (the 36 came from SHOP-41) · DS2\n');
  const exportFile = write('.solo/requirements/excel-export.md', '# Voucher Excel export\n\n## Rules\n- EX1 the title is the voucher code and name · SHOP-52 · done (excel-export)\n');
  write('.solo/requirements/sources/SHOP-52.md', '## 2026-10-27 17:42 · Jira\n25 rows per page\n');
  const questionsFile = write('.solo/questions.md', `${fs.readFileSync(path.join(KIT, 'templates', 'questions.md'), 'utf8')}- Q31 · 2026-10-27 · drop the deposit date? · provisional: left blank · ask: the cashier · affects: DS3\n`);
  r = tool('requirements.mjs', []);
  check('requirements check passes on a well-formed store, the templates included', r.code === 0 && /OK \(2 features, 4 rules\)/.test(r.out), r.out);
  const ask = (prompt) => hook('hook-prompt.mjs', { session_id: 'req', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt });
  r = ask('存款單每頁要印幾筆？');
  check('prompt hook: a keyword names its feature file and no other (CJK text, no spaces)', r.code === 0 && /\.solo\/requirements\/deposit-slip\.md \(存款單\)/.test(r.out) && !/excel-export/.test(r.out), r.out);
  r = ask('the depositslip paging looks wrong');
  check('prompt hook: keywords match in any case', /deposit-slip\.md \(DepositSlip\)/.test(r.out), r.out);
  r = ask('What does shop-52 change?');
  check('prompt hook: a source key names every feature that cites it', /deposit-slip\.md \(SHOP-52\)/.test(r.out) && /excel-export\.md \(SHOP-52\)/.test(r.out) && !/\/intake/.test(r.out), r.out);
  write('.solo/requirements/sources/call-2026-10-27.md', '## 2026-10-27 15:10 · call with the cashier\nprint the clerk in the footer\n'); // a dated source, named topic first
  r = ask('SHOP-53 is in; the file is UTF-8 and signed with SHA-256; notes in call-2026');
  check(
    'prompt hook: a new key with a known prefix gets a reminder to /intake it; UTF-8, SHA-256 and a dated source name are not keys',
    /run \/intake SHOP-53/.test(r.out) && !/UTF-8|SHA-256|CALL-2026/i.test(r.out),
    r.out,
  );
  check('prompt hook: silent for /intake itself and for unrelated or empty prompts', ask('/intake SHOP-53').out === '' && ask('refactor the login flow').out === '' && ask('').out === '');
  r = hook('hook-prompt.mjs', { session_id: 'req', cwd: base, prompt: '存款單' }, base);
  check('prompt hook: a silent no-op where there is no requirements folder', r.code === 0 && r.out === '' && r.err === '', r.out + r.err);
  // what would make a rule unfindable or ambiguous is reported, and the edit hook hands it straight back to Claude
  const exportKeep = fs.readFileSync(exportFile, 'utf8');
  const questionsKeep = fs.readFileSync(questionsFile, 'utf8');
  fs.appendFileSync(exportFile, '- DS2 a second rule with an id in use · SHOP-52 · todo\n- EX2 a rule with no status · SHOP-52\n- EX3 waits for a question nobody asked · SHOP-52 · open Q99\n');
  write('.solo/requirements/orphan.md', '# Orphan\n\n## Rules\n- OR1 a rule no prompt can find · call · todo\n');
  write('.solo/requirements/notes.md', '# Meeting notes\nnot a feature file\n');
  fs.writeFileSync(questionsFile, questionsKeep.replace(/^- (Q31 · .*)$/m, '- ~~$1~~ → drop it (2026-10-28, the cashier)'));
  r = tool('requirements.mjs', []);
  check(
    'requirements check reports a reused id, a missing status, unknown and answered questions, and a feature file the index lacks',
    r.code === 1 && /DS2 is used twice/.test(r.out) && /EX2: the line ends with its status/.test(r.out) && /Q99 is not in/.test(r.out) && /DS3: Q31 is answered/.test(r.out) && /orphan\.md is not in index\.md/.test(r.out) && !/notes\.md/.test(r.out),
    r.out,
  );
  r = hook('hook-after-edit.mjs', { session_id: 'req', cwd: repo, tool_name: 'Edit', tool_input: { file_path: exportFile } });
  check('editing a requirement file runs the check and hands the problems back to Claude (exit 2)', r.code === 2 && /solo requirements: fix these/.test(r.err) && /orphan\.md/.test(r.err), r.err || r.out);
  fs.writeFileSync(exportFile, exportKeep);
  fs.writeFileSync(questionsFile, questionsKeep);
  fs.rmSync(path.join(repo, '.solo', 'requirements', 'orphan.md'));
  r = hook('hook-after-edit.mjs', { session_id: 'req', cwd: repo, tool_name: 'Edit', tool_input: { file_path: questionsFile } });
  check('a clean requirement edit passes silently, and the Stop hook does not chase it', r.code === 0 && r.err === '' && hook('hook-stop.mjs', { session_id: 'req', cwd: repo }).out === '', r.err);

  // ---------- records: .solo/history/ keeps what no longer holds, and takes it only once the current files say what does ----------
  const depositFile = path.join(repo, '.solo', 'requirements', 'deposit-slip.md');
  const depositKeep = fs.readFileSync(depositFile, 'utf8');
  fs.appendFileSync(depositFile, '\n## Change log\n- 2026-10-28 · SHOP-52 · DS2 30 → 25 rows per page · DS2\n');
  r = tool('requirements.mjs', []);
  check('records: a Change log left in a feature file is reported, with the history file it belongs in', r.code === 1 && /deposit-slip\.md: its Change log belongs in \.solo\/history\/requirements\/deposit-slip\.md/.test(r.out), r.out);
  fs.writeFileSync(depositFile, depositKeep);
  const answered = '- ~~Q31 · 2026-10-27 · drop the deposit date? · provisional: left blank · ask: the cashier · affects: DS3~~ → drop it (2026-10-28, the cashier)';
  fs.writeFileSync(questionsFile, questionsKeep.replace(/^- Q31 · .*$/m, answered));
  r = tool('requirements.mjs', []);
  check(
    'records: an answered question left in questions.md is reported until it moves to the history, and so is the rule still waiting for it',
    r.code === 1 && /questions\.md: Q31 is answered: once the rules it affects say the answer, move its line to \.solo\/history\/questions\.md/.test(r.out) && /DS3: Q31 is answered/.test(r.out),
    r.out,
  );
  fs.writeFileSync(questionsFile, questionsKeep.replace(/^- Q31 · .*\n/m, ''));
  const movedQuestions = write('.solo/history/questions.md', `# Answered questions\n\n${answered}\n`);
  r = tool('requirements.mjs', []);
  check('records: a question moved to the history before its rule says the answer is still caught', r.code === 1 && /DS3: Q31 is answered/.test(r.out) && !/move its line/.test(r.out), r.out);
  fs.writeFileSync(depositFile, depositKeep.replace('· open Q31', '· todo'));
  r = tool('requirements.mjs', []);
  check('records: once the rule says the answer, the moved question passes', r.code === 0, r.out);
  fs.appendFileSync(movedQuestions, '- ~~Q32 · 2026-10-27 · who signs? · ask: the cashier~~ → the clerk (2026-10-28)\n- ~~Q33 · 2026-10-27 · rows? · affects: DS9~~ → 25 (2026-10-28)\n- ~~Q34 · 2026-10-27 · ask again? · 影響：無~~ → no (2026-10-28)\n');
  fs.appendFileSync(questionsFile, '- Q34 · 2026-10-29 · a reused number · provisional: none · ask: me · affects: none\n');
  r = tool('requirements.mjs', []);
  check(
    'records: a moved question names the rules that hold its answer (or none), and a number is never reused',
    r.code === 1 && /Q32 names no rule that holds its answer/.test(r.out) && /Q33 affects DS9, which no feature file/.test(r.out) && /Q34 is in \.solo\/questions\.md and in \.solo\/history\/questions\.md/.test(r.out) && !/Q34 names no rule/.test(r.out) && !/Q31/.test(r.out),
    r.out,
  );
  fs.writeFileSync(questionsFile, questionsKeep);
  fs.writeFileSync(depositFile, depositKeep);
  fs.rmSync(movedQuestions);
  // the prompt hook still finds a feature by a card that is cited only next to its old values
  write('.solo/requirements/sources/SHOP-41.md', '## 2026-10-20 09:00 · Jira\n36 rows per page\n');
  r = ask('what did SHOP-41 ask for?');
  check('prompt hook: a card cited only next to a feature\'s old values in the history still names that feature', /deposit-slip\.md \(SHOP-41\)/.test(r.out) && !/no feature file cites it/.test(r.out), r.out);
  // decisions: each one in effect is also in the log, and whatever cites a decision cites one in effect
  const decisionsFile = write('.solo/decisions.md', '# Decisions\n\n## 2026-10-28 — PDFs are drawn with PDFsharp (replaces SkiaSharp, 2026-10-22)\n- Why: CJK fonts\n- Alternatives rejected: SkiaSharp (2026-10-22, see the log)\n');
  r = tool('requirements.mjs', []);
  check('decisions: a decision in effect with no log behind it is reported', r.code === 1 && /\.solo\/history\/decisions\.md is missing/.test(r.out), r.out);
  const decisionLog = write('.solo/history/decisions.md', '# Decision log\n\n## 2026-10-22 — PDFs are drawn with SkiaSharp\n- Why: already in use\n\n## 2026-10-28 — PDFs are drawn with PDFsharp (replaces SkiaSharp, 2026-10-22)\n- Why: CJK fonts\n');
  const archFile = write('.solo/architecture.md', '# Architecture\n## Rules\n- A1 MUST draw PDFs with one library (decisions 2026-10-22) · scope: src/ · enforced by: review\n- A2 MUST embed the fonts (`.solo/decisions.md` 2026-10-28) · scope: src/ · enforced by: review\n');
  r = tool('requirements.mjs', []);
  check('decisions: citing a replaced decision is reported, citing one in effect is not', r.code === 1 && /architecture\.md: cites decisions 2026-10-22, but no decision of that date is in effect/.test(r.out) && !/2026-10-28, but/.test(r.out) && !/is missing/.test(r.out), r.out);
  fs.writeFileSync(archFile, fs.readFileSync(archFile, 'utf8').replace('(decisions 2026-10-22)', '(decisions 2026-10-28)'));
  fs.appendFileSync(decisionsFile, '\n## 2026-10-30 — Fonts ship in the repo\n- Why: no network on the server\n');
  r = tool('requirements.mjs', []);
  check('decisions: a decision written in decisions.md but not in the log is reported', r.code === 1 && /"2026-10-30 — Fonts ship in the repo" is not in \.solo\/history\/decisions\.md/.test(r.out), r.out);
  fs.appendFileSync(decisionLog, '\n## 2026-10-30 — Fonts ship in the repo\n- Why: no network on the server\n');
  r = tool('requirements.mjs', []);
  check('decisions: logged, and cited only while in effect → the check passes', r.code === 0, r.out);
  fs.writeFileSync(archFile, fs.readFileSync(archFile, 'utf8').replace('(decisions 2026-10-28)', '(decisions 2026-10-22)'));
  r = hook('hook-after-edit.mjs', { session_id: 'req', cwd: repo, tool_name: 'Edit', tool_input: { file_path: archFile } });
  check('editing the architecture (like the decisions, a spec or a record) runs the same check and hands it back to Claude (exit 2)', r.code === 2 && /cites decisions 2026-10-22/.test(r.err), r.err || r.out);
  for (const f of [decisionsFile, decisionLog, archFile]) fs.rmSync(f);
  // archive: a finished task moves to .solo/history/tasks/ only when its rules are in place
  fs.writeFileSync(depositFile, depositKeep.replace('· SHOP-52 · todo\n', '· SHOP-52 · todo (ds-todo)\n'));
  // a shipped task's ship.md has the Metrics line /wrap writes; in a shared repo /phase writes ship.md before that
  const task = (slug, spec, shipped = true) => {
    write(`.solo/tasks/${slug}/spec.md`, spec);
    write(`.solo/tasks/${slug}/ship.md`, shipped ? 'Metrics: Started 2026-10-27 · shipped 2026-10-28 · 1 phases\n' : '## Commits\n- feat(build): phase 1, commit pending\n');
  };
  task('ds-done', '# One file per batch\nRequirements: deposit-slip.md DS1\n- [x] AC1 a sheet per bank (DS1)\n');
  task('ds-todo', '# 25 rows per page\nRequirements: deposit-slip.md DS2\n- [x] AC1 25 rows (DS2)\n');
  task('old-card', '# Written before the requirements existed\nAcceptance:\n- [x] AC1 exports the slip\n');
  task('typo', '# Cites a rule nobody wrote\nRequirements: deposit-slip.md DS7\n');
  task('tooling', '# Faster build\nRequirements: none\n');
  task('in-progress', '# Not shipped yet, its rules in place\nRequirements: none\n', false);
  write('.solo/ACTIVE', 'tooling\n');
  r = tool('requirements.mjs', ['archive', '--shipped']);
  const moved = (slug) => fs.existsSync(path.join(repo, '.solo', 'history', 'tasks', slug, 'ship.md')) && !fs.existsSync(path.join(repo, '.solo', 'tasks', slug));
  check(
    'archive --shipped: moves a shipped task whose rules are in place, keeps the ones that would leave a gap, and skips the active one and one whose ship.md holds only phase commits',
    r.code === 1 &&
      /ARCHIVED ds-done/.test(r.out) &&
      moved('ds-done') &&
      /KEPT ds-todo:\n- DS2 in deposit-slip\.md is still todo \(ds-todo\)/.test(r.out) &&
      /KEPT old-card:\n- spec\.md cites no rule id/.test(r.out) &&
      /KEPT typo:[\s\S]*cites DS7, which no feature file has/.test(r.out) &&
      !/tooling|in-progress/.test(r.out) &&
      ['ds-todo', 'old-card', 'typo', 'tooling', 'in-progress'].every((s) => fs.existsSync(path.join(repo, '.solo', 'tasks', s))),
    r.out,
  );
  r = tool('requirements.mjs', ['archive', 'tooling']);
  check('archive <slug>: the active task moves too (Requirements: none) and .solo/ACTIVE is cleared', r.code === 0 && /ARCHIVED tooling/.test(r.out) && moved('tooling') && !fs.existsSync(path.join(repo, '.solo', 'ACTIVE')), r.out);
  for (const s of ['ds-todo', 'old-card', 'typo', 'in-progress']) fs.rmSync(path.join(repo, '.solo', 'tasks', s), { recursive: true });
  fs.rmSync(path.join(repo, '.solo', 'history', 'tasks'), { recursive: true });
  fs.rmSync(path.join(repo, '.solo', 'requirements', 'sources', 'SHOP-41.md'));
  fs.writeFileSync(depositFile, depositKeep);
  write('.solo/ACTIVE', 'demo-task\n');
  r = tool('requirements.mjs', []);
  check('records tests leave the store as it was', r.code === 0, r.out);

  // ---------- hooks exactly as Claude Code runs them (exec form from kit/settings.json) ----------
  const kitSettings = JSON.parse(fs.readFileSync(path.join(KIT, 'settings.json'), 'utf8'));
  const runKitHook = (event, payload, startDir) => {
    const h = kitSettings.hooks[event][0].hooks[0];
    const res = spawnSync(h.command === 'node' ? process.execPath : h.command, h.args, {
      cwd: startDir,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: startDir },
    });
    return { code: res.status, out: res.stdout || '', err: res.stderr || '' };
  };
  const sub = path.join(repo, 'app'); // e.g. VS Code opened on frontend/ instead of the repo root
  r = runKitHook('SessionStart', { session_id: sid, cwd: sub, source: 'startup' }, sub);
  check('hooks find the kit when the session starts in a subfolder', r.code === 0 && /active task: demo-task/.test(r.out) && /started in app\//.test(r.out), r.out || r.err);
  const viaLauncher = write('app/src/launcher.ts', 'export const l = 1;   \n');
  r = runKitHook('PostToolUse', { session_id: `${sid}-launcher`, cwd: sub, tool_name: 'Write', tool_input: { file_path: viaLauncher } }, sub);
  check('PostToolUse through the launcher formats the edited file', r.code === 0 && fs.readFileSync(viaLauncher, 'utf8') === 'export const l = 1;\n', r.err);
  fs.rmSync(viaLauncher);
  r = runKitHook('UserPromptSubmit', { session_id: sid, cwd: sub, hook_event_name: 'UserPromptSubmit', prompt: '存款單的頁尾要改' }, sub);
  check('UserPromptSubmit through the launcher names the feature file from a subfolder too', r.code === 0 && /deposit-slip\.md/.test(r.out), r.out || r.err);
  r = runKitHook('Stop', { session_id: 'no-kit-here', cwd: base }, base);
  check('launcher is a silent no-op where the kit is not installed', r.code === 0 && r.out === '' && r.err === '', r.err);
  // A session started through a junction or symlink: git reports the real path, Claude Code passes the one it started in.
  const alias = path.join(base, 'alias');
  fs.symlinkSync(repo, alias, 'junction'); // no admin rights needed on Windows; a plain symlink elsewhere
  const aliasFile = path.join(alias, 'app', 'src', 'alias.ts');
  fs.writeFileSync(aliasFile, 'export const a = "BAD";   \n');
  hook('hook-after-edit.mjs', { session_id: `${sid}-alias`, cwd: alias, tool_name: 'Write', tool_input: { file_path: aliasFile } }, alias);
  const aliasFormatted = fs.readFileSync(aliasFile, 'utf8') === 'export const a = "BAD";\n';
  r = hook('hook-stop.mjs', { session_id: `${sid}-alias`, cwd: alias }, alias);
  j = r.out ? JSON.parse(r.out) : {};
  check('a repo opened through a junction or symlink: edits are still formatted and checked', aliasFormatted && j.decision === 'block' && /BAD is not allowed/.test(j.reason || ''), r.out || r.err);
  fs.rmSync(aliasFile);

  // ---------- check runner: baseline ----------
  write('app/src/legacy.ts', 'export const y = "BAD";\n');
  tool('check.mjs', ['--update-baseline']);
  r = tool('check.mjs', ['--stage', 'stop', '--files', 'app/src/legacy.ts']);
  check('baseline: known issue passes', r.code === 0 && /known issue/.test(r.out), r.out);
  write('app/src/legacy.ts', '// moved down\nexport const y = "BAD";\n');
  r = tool('check.mjs', ['--stage', 'stop', '--files', 'app/src/legacy.ts']);
  check('baseline: survives line shifts', r.code === 0, r.out);
  write('app/src/fresh.ts', 'export const z = "BAD";\n');
  r = tool('check.mjs', ['--stage', 'stop', '--files', 'app/src/fresh.ts']);
  check('baseline: new issue fails with its original line', r.code === 1 && /fresh\.ts:1:1 error/.test(r.out), r.out);

  // ---------- related tests: the Stop stage runs the tests that belong to this turn's files ----------
  const chk = await import(pathToFileURL(path.join(solo, 'check.mjs')).href);
  const perFlag = lib.expand('ng test {files:--include}', ['a.spec.ts', 'b c.spec.ts']);
  const dollar = lib.expand('x {files}', ['a$&b.ts']);
  check('{files:--include} passes one path per flag, and a $& in a file name stays as written', perFlag === 'ng test --include "a.spec.ts" --include "b c.spec.ts"' && dollar === 'x "a$&b.ts"', `${perFlag} | ${dollar}`);
  write('tools/exit.cjs', 'process.exit(Number(process.argv[2] || 0));\n');
  for (const f of ['total.ts', 'total.spec.ts', 'view.html', 'view.spec.ts', 'plain.ts']) write(`app/src/rel/${f}`, 'export const r = 1;\n');
  const specCfg = (extra = {}, typecheckExit = 0) => ({
    ...lib.loadConfig(repo),
    stacks: [
      {
        name: 'web',
        root: 'app',
        files: ['**/*.{ts,html}'],
        stop: [
          { name: 'typecheck', run: `node ../tools/exit.cjs ${typecheckExit}` },
          { name: 'tests', run: 'node ../tools/exit.cjs 0 {files:--include}', only: ['**/*.{ts,html}'], related: 'spec', after: 'typecheck', ...extra },
        ],
      },
    ],
  });
  const testsStep = (cfg, files) => chk.runStage({ root: repo, cfg, stage: 'stop', files }).results.find((x) => x.step === 'tests') || {};
  let rel = testsStep(specCfg(), ['app/src/rel/total.ts', 'app/src/rel/view.html', 'app/src/rel/plain.ts']);
  check(
    'related tests: each changed file runs the spec next to it (a.ts or a.html → a.spec.ts), one --include per spec',
    rel.status === 'pass' && / --include "src\/rel\/total\.spec\.ts" --include "src\/rel\/view\.spec\.ts"$/.test(rel.cmd || ''),
    rel.cmd || JSON.stringify(rel),
  );
  rel = testsStep(specCfg(), ['app/src/rel/plain.ts']);
  check('related tests: a change with no spec next to it skips the step', rel.status === 'skip' && rel.note === 'no related tests', JSON.stringify(rel));
  rel = testsStep(specCfg({ relativeTo: 'src' }), ['app/src/rel/total.ts']);
  check("related tests: spec paths relative to a project folder (an Angular project's sourceRoot)", / --include "rel\/total\.spec\.ts"$/.test(rel.cmd || ''), rel.cmd || JSON.stringify(rel));
  rel = testsStep(specCfg({}, 1), ['app/src/rel/total.ts']);
  check('a step with after: <step> is skipped once that step failed, so the same errors are not reported twice', rel.status === 'skip' && rel.note === 'typecheck failed', JSON.stringify(rel));
  write('dn/src/Core/Core.csproj', '<Project Sdk="Microsoft.NET.Sdk" />\n');
  write('dn/src/Core/Price.cs', 'class Price {}\n');
  write('dn/src/Api/Api.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /></ItemGroup></Project>\n');
  write('dn/tests/Api.Tests/Api.Tests.csproj', '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\..\\src\\Api\\Api.csproj" /></ItemGroup></Project>\n');
  write('dn/tests/Other.Tests/Other.Tests.csproj', '<Project Sdk="Microsoft.NET.Sdk" />\n');
  write('dn/tests/Other.Tests/OtherTests.cs', 'class OtherTests {}\n');
  const dnCfg = {
    ...lib.loadConfig(repo),
    stacks: [
      {
        name: 'dn',
        root: 'dn',
        files: ['**/*.{cs,csproj}'],
        stop: [
          { name: 'build', run: 'node ../tools/exit.cjs 0' },
          { name: 'tests', run: 'node ../tools/exit.cjs 0 {file}', only: ['**/*.{cs,csproj}'], related: 'dotnet', each: true, after: 'build' },
        ],
      },
    ],
  };
  rel = testsStep(dnCfg, ['dn/src/Core/Price.cs']);
  check(
    'related .NET tests: a library change runs the test projects that reach it through other projects (backslash references), not the rest',
    rel.status === 'pass' && rel.cmd === 'node ../tools/exit.cjs 0 "tests/Api.Tests/Api.Tests.csproj"',
    rel.cmd || JSON.stringify(rel),
  );
  rel = testsStep(dnCfg, ['dn/src/Core/Price.cs', 'dn/tests/Other.Tests/OtherTests.cs']);
  check(
    'related .NET tests: one dotnet test per test project, and a changed test project runs itself',
    rel.cmd === 'node ../tools/exit.cjs 0 "tests/Api.Tests/Api.Tests.csproj" && node ../tools/exit.cjs 0 "tests/Other.Tests/Other.Tests.csproj"',
    rel.cmd || JSON.stringify(rel),
  );
  fs.rmSync(path.join(repo, 'app', 'src', 'rel'), { recursive: true, force: true });
  fs.rmSync(path.join(repo, 'dn'), { recursive: true, force: true });
  const ngFail = [
    '❯ Building...',
    '✔ Building...',
    'Initial chunk files  | Names             |  Raw size',
    'spec-app-app.js      | spec-app-app      |  47.41 kB |',
    '                     | Initial total     |  53.73 kB',
    'Application bundle generation complete. [1.358 seconds] - 2026-10-23T04:12:12.007Z',
    ' FAIL  |demo| src/app/app.spec.ts > App > should render title',
    "AssertionError: expected 'Hello, demo' to contain 'Hello, nobody'",
    ' ❯ src/app/app.spec.ts:21:55',
  ].join('\n');
  const ngShown = lib.summarize(ngFail, 30);
  check(
    "the Angular CLI's bundle table never reaches Claude, the failing assertion does",
    !/Building|chunk files|spec-app-app\.js|Initial total|bundle generation/.test(ngShown) && /AssertionError/.test(ngShown) && /app\.spec\.ts:21:55/.test(ngShown),
    ngShown,
  );
  check(
    'an unreachable NuGet feed is an environment failure, not a code problem',
    chk.isEnvFailure('Shop.sln : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.') && !chk.isEnvFailure('Price.cs(3,5): error CS0029: Cannot implicitly convert type'),
  );

  // ---------- review gate, ledger, statusline ----------
  r = tool('check.mjs', ['--review-gate']);
  check('review gate answers, and names its base either way', /^REVIEW (REQUIRED|OPTIONAL)/m.test(r.out) && / vs [0-9a-f]{7,}/.test(r.out), r.out);
  write('app/src/big.ts', Array.from({ length: 450 }, (_, i) => `export const v${i} = ${i};`).join('\n'));
  const bigGate = tool('check.mjs', ['--review-gate']).out;
  fs.rmSync(path.join(repo, 'app', 'src', 'big.ts'));
  const smallGate = tool('check.mjs', ['--review-gate']).out;
  check('review gate suggests splitting only a large change', /SPLIT SUGGESTED/.test(bigGate) && !/SPLIT/.test(smallGate), `${bigGate}\n${smallGate}`);
  // one /phase is reviewed on its own: earlier phases are committed on the branch, --base HEAD leaves them out
  const mainBranch = git('rev-parse', '--abbrev-ref', 'HEAD');
  git('switch', '-q', '-c', 'feature');
  write('app/src/phase1.ts', Array.from({ length: 450 }, (_, i) => `export const p${i} = ${i};`).join('\n'));
  git('add', 'app/src/phase1.ts');
  git('commit', '-qm', 'phase 1');
  write('app/src/phase2.ts', 'export const q = 1;\n');
  const branchGate = tool('check.mjs', ['--review-gate']).out;
  const phaseGate = tool('check.mjs', ['--review-gate', '--base', 'HEAD']).out;
  check('review gate --base HEAD looks only at the uncommitted phase', /SPLIT SUGGESTED/.test(branchGate) && /^REVIEW /m.test(phaseGate) && !/SPLIT/.test(phaseGate), `${branchGate}\n${phaseGate}`);
  fs.rmSync(path.join(repo, 'app', 'src', 'phase2.ts'));
  git('switch', '-q', mainBranch);
  let last = '';
  for (let i = 1; i <= 3; i++) last = tool('ledger.mjs', ['add', 'null-handling', `lesson ${i}`, '--pattern', 'unchecked-optional', '--task', 'demo-task']).out;
  check('ledger escalates when the same mistake (pattern) happens a 3rd time', /ESCALATE/.test(last), last);
  let mixed = '';
  for (let i = 1; i <= 3; i++) mixed = tool('ledger.mjs', ['add', 'tooling', `unrelated lesson ${i}`, '--pattern', `one-off-${i}`]).out;
  check('three different mistakes in one category do not escalate', !/ESCALATE/.test(mixed) && /tooling/.test(tool('ledger.mjs', ['list']).out), mixed);
  const sl = spawnSync(process.execPath, [path.join(solo, 'statusline.mjs')], {
    input: JSON.stringify({ model: { display_name: 'Opus' }, workspace: { current_dir: repo }, context_window: { used_percentage: 64 }, rate_limits: { five_hour: { used_percentage: 20, resets_at: 1800000000 } } }),
    encoding: 'utf8',
  });
  check('statusline renders budget + task', /ctx 64%/.test(sl.stdout) && /5h 20%/.test(sl.stdout) && /task:demo-task/.test(sl.stdout), sl.stdout || sl.stderr);

  // ---------- installer: private by default, invisible to git, survives teammates' pulls ----------
  const INSTALL = path.join(path.dirname(KIT), 'install.mjs');
  const fakeHome = path.join(base, 'home dir');
  fs.mkdirSync(fakeHome, { recursive: true });
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
  const g = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
    return (r.stdout || '').trim();
  };
  const remote = path.join(base, 'remote.git');
  const team = path.join(base, 'team clone');
  const mine = path.join(base, 'my clone');
  g(base, 'init', '-q', '--bare', remote);
  g(base, 'clone', '-q', remote, team);
  fs.writeFileSync(path.join(team, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'tsc' }, devDependencies: { typescript: '5' } }));
  fs.writeFileSync(path.join(team, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(team, '.gitignore'), 'node_modules/\n');
  g(team, 'add', '-A');
  g(team, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(team, 'README.md'), '# app\n');
  g(team, 'add', '-A');
  g(team, '-c', 'user.email=u@example.com', 'commit', '-qm', 'docs', '--author', 'u <u@example.com>'); // a second author → shared repo
  g(team, 'push', '-q', 'origin', 'HEAD');
  g(base, 'clone', '-q', remote, mine);
  const gitignoreBefore = fs.readFileSync(path.join(mine, '.gitignore'), 'utf8');
  const inst = spawnSync(process.execPath, [INSTALL, mine], { encoding: 'utf8', env });
  check('installer runs', inst.status === 0, inst.stderr || inst.stdout);
  check('installer reports git status unchanged', /git status: unchanged/.test(inst.stdout), inst.stdout.slice(-600));
  check('git status is empty after install', g(mine, 'status', '--porcelain') === '', g(mine, 'status', '--porcelain'));
  check('.gitignore untouched', fs.readFileSync(path.join(mine, '.gitignore'), 'utf8') === gitignoreBefore);
  check(
    'private files exist in the repo',
    ['.solo/engine/check.mjs', '.solo/engine/test-guard.mjs', '.solo/config.json', '.solo/inbox.md', 'CLAUDE.local.md', '.claude/settings.local.json'].every((f) => fs.existsSync(path.join(mine, f))) &&
      ['.solo/inbox.md', '.solo/security.md'].every((p) => fs.readFileSync(path.join(mine, '.worktreeinclude'), 'utf8').includes(p)),
  );
  // every skill and agent carries the kit marker, which is how a later install knows it may update them
  const kitFiles = [
    ...fs.readdirSync(path.join(KIT, 'skills')).map((s) => path.join('skills', s, 'SKILL.md')),
    ...fs.readdirSync(path.join(KIT, 'agents')).map((a) => path.join('agents', a)),
  ];
  check(
    'every kit skill and agent went to ~/.claude, marked as the kit\'s',
    kitFiles.every((f) => fs.existsSync(path.join(fakeHome, '.claude', f)) && fs.readFileSync(path.join(fakeHome, '.claude', f), 'utf8').includes('solo-ai-team')),
    kitFiles.filter((f) => !fs.existsSync(path.join(fakeHome, '.claude', f))).join(', '),
  );
  check('git add -A would not stage any kit file', g(mine, 'add', '-A', '--dry-run') === '');
  const mineCfg = JSON.parse(fs.readFileSync(path.join(mine, '.solo', 'config.json'), 'utf8'));
  const mineLocal = fs.readFileSync(path.join(mine, 'CLAUDE.local.md'), 'utf8');
  check('two authors → shared mode: /wrap manual, shared-repo rule in CLAUDE.local.md', mineCfg.shared === true && mineCfg.ship.mode === 'manual' && /This is a shared repo/.test(mineLocal) && /Mode: shared repo/.test(inst.stdout), JSON.stringify({ shared: mineCfg.shared, ship: mineCfg.ship }));
  const wtNow = fs.readFileSync(path.join(mine, '.worktreeinclude'), 'utf8');
  check(
    'product.md and architecture.md start as stubs, imported by CLAUDE.local.md and copied into worktrees',
    ['product.md', 'architecture.md'].every((f) => /Not written yet/.test(fs.readFileSync(path.join(mine, '.solo', f), 'utf8')) && mineLocal.includes(`@.solo/${f}`) && wtNow.includes(`.solo/${f}`)),
    mineLocal.slice(0, 200),
  );
  const mineHooks = JSON.parse(fs.readFileSync(path.join(mine, '.claude', 'settings.local.json'), 'utf8')).hooks;
  check(
    'requirements start empty: the index is imported by CLAUDE.local.md, questions.md exists, both go into worktrees, and the prompt hook is wired',
    /## Features\s*$/.test(fs.readFileSync(path.join(mine, '.solo', 'requirements', 'index.md'), 'utf8')) &&
      /^# Open questions/.test(fs.readFileSync(path.join(mine, '.solo', 'questions.md'), 'utf8')) &&
      mineLocal.includes('@.solo/requirements/index.md') &&
      ['.solo/requirements/**', '.solo/questions.md'].every((p) => wtNow.includes(p)) &&
      JSON.stringify(mineHooks.UserPromptSubmit || []).includes('hook-prompt.mjs'),
    JSON.stringify(Object.keys(mineHooks)) + mineLocal.slice(0, 200),
  );
  const mineHistory = (f) => fs.readFileSync(path.join(mine, '.solo', 'history', f), 'utf8');
  check(
    'records start empty: .solo/history/ has the decision log and the answered questions, both go into worktrees, and CLAUDE.local.md says what the history is for',
    /^# Decision log/.test(mineHistory('decisions.md')) &&
      !/## \d{4}-|## YYYY/.test(mineHistory('decisions.md')) &&
      /^# Answered questions/.test(mineHistory('questions.md')) &&
      ['.solo/history/decisions.md', '.solo/history/questions.md', '.solo/history/requirements/**'].every((p) => wtNow.includes(p)) &&
      !wtNow.includes('.solo/history/tasks') &&
      mineLocal.includes('keeps what used to') &&
      /The architectural decisions in effect/.test(fs.readFileSync(path.join(mine, '.solo', 'decisions.md'), 'utf8')),
    wtNow,
  );
  // an older kit's CLAUDE.local.md: no imports, no triage or fit-check rules, plus a line of your own. The installer adds the
  // imports in place, never rewrites your lines, and offers the new Workflow as a suggestion to merge.
  // without --force, older kit files stay in place; say so, or a new CLAUDE.local.md sits next to last month's skills
  const specSkill = path.join(fakeHome, '.claude', 'skills', 'spec', 'SKILL.md');
  const specNow = fs.readFileSync(specSkill, 'utf8');
  fs.writeFileSync(specSkill, `${specNow}\n<!-- an older version -->\n`);
  const noForce = spawnSync(process.execPath, [INSTALL, mine], { encoding: 'utf8', env });
  check(
    'a reinstall without --force names the kit files it kept and the command that updates them',
    noForce.status === 0 && /older than this kit/.test(noForce.stdout) && /--user-only --force/.test(noForce.stdout) && fs.readFileSync(specSkill, 'utf8').includes('an older version'),
    noForce.stdout.slice(-700),
  );
  fs.writeFileSync(specSkill, specNow);
  const localFile = path.join(mine, 'CLAUDE.local.md');
  const older = mineLocal
    .replace(/^@\.solo\/(product\.md|architecture\.md|requirements\/index\.md)\n/gm, '')
    .replace(/^- Requirements live in files[\s\S]*?\n(?=- Done means)/m, '')
    .replace('## Gotchas\n', '## Gotchas\n- my own rule\n');
  fs.writeFileSync(localFile, older);
  fs.writeFileSync(path.join(mine, '.solo', 'architecture.md'), '# Architecture\n- A1 MUST keep mine\n');
  // ...and its records, from before .solo/history/: the decisions file was the log, answered questions stayed struck in
  // questions.md, and the index put a Change log inside each feature file
  fs.rmSync(path.join(mine, '.solo', 'history'), { recursive: true, force: true });
  fs.writeFileSync(
    path.join(mine, '.solo', 'decisions.md'),
    '# Decisions\n\nAppend-only log of architectural decisions. Newest at the bottom. `/spec` reads this before planning; `/learn` appends to it.\n\n## YYYY-MM-DD — <decision in one line>\n- Why:\n- Alternatives rejected:\n- Revisit when:\n\n## 2026-10-21 — keep my decision\n- Why: mine\n',
  );
  const indexFile = path.join(mine, '.solo', 'requirements', 'index.md');
  const oldFormat =
    '- feature file: `# <feature name>`, an optional `Code: <files that implement it>` line, `## Rules` with one line per rule, `- <ID> <rule> · <source: key, document, or who and when> · done (<task>) | todo (<task>) | open Q<n>`, and `## Change log` with `- <yyyy-mm-dd> · <source> · <what changed, old → new> · <IDs>`\n- IDs: a short prefix per feature and a number (DS1, DS2 …), unique in the project and never reused. A rule states what holds now: change it in place and log the old value. Open questions go to `.solo/questions.md`; sources as received to `sources/<key>.md` (no key: `sources/<yyyy-mm-dd>-<topic>.md`), appended and never edited.';
  fs.writeFileSync(indexFile, `${fs.readFileSync(indexFile, 'utf8').replace(/^- feature file:.*\n- old values:.*\n- IDs:.*$/m, oldFormat)}- \`mine.md\` Mine · keywords: mine\n`);
  fs.writeFileSync(
    path.join(mine, '.solo', 'questions.md'),
    '# Open questions\n\nNumbers are never reused; a rule that waits for an answer says `open Q<n>`. When a question is answered, strike its line through (`~~…~~`), append `→ <answer> (<yyyy-mm-dd>, <who confirmed>)`, and update the rules it affects in the same turn.\n- Q1 · 2026-10-27 · mine · provisional: none · ask: me · affects: none\n- ~~Q2 · 2026-10-26 · settled · affects: none~~ → yes (2026-10-27, me)\n',
  );
  const upgrade = spawnSync(process.execPath, [INSTALL, mine, '--force'], { encoding: 'utf8', env });
  const upgraded = fs.readFileSync(localFile, 'utf8');
  const newRules = ['Requirements live in files', 'keeps what used to', 'Requirement changes during the work', 'Design misfit during the work'];
  check(
    'an older CLAUDE.local.md gets the imports in place and the new Workflow as a suggestion, your lines and questions kept',
    upgrade.status === 0 &&
      ['product.md', 'architecture.md', 'requirements/index.md'].every((f) => (upgraded.match(new RegExp(`^@\\.solo/${f.replace('.', '\\.')}$`, 'gm')) || []).length === 1) &&
      upgraded.includes('- my own rule') &&
      newRules.every((rule) => !upgraded.includes(rule) && fs.readFileSync(path.join(mine, '.solo', 'CLAUDE.local.suggested.md'), 'utf8').includes(rule)) &&
      /CLAUDE\.local\.suggested\.md/.test(upgrade.stdout) &&
      fs.readFileSync(path.join(mine, '.solo', 'architecture.md'), 'utf8').includes('A1 MUST keep mine') &&
      fs.readFileSync(path.join(mine, '.solo', 'questions.md'), 'utf8').includes('Q1 · 2026-10-27 · mine') &&
      g(mine, 'status', '--porcelain') === '',
    upgrade.stdout.slice(-800) + upgraded.slice(0, 300),
  );
  const records = () => ['decisions.md', 'questions.md', 'requirements/index.md', 'history/decisions.md'].map((f) => fs.readFileSync(path.join(mine, '.solo', f), 'utf8'));
  const [mineDecisions, mineQuestions, mineIndex, mineLog] = records();
  check(
    "an older install's records: its decisions seed the log once, the kit's own lines are updated in place, your entries stay, and the notes say what to move",
    /^# Decision log/.test(mineLog) &&
      mineLog.includes('## 2026-10-21 — keep my decision') &&
      !mineLog.includes('## YYYY') &&
      mineDecisions.includes('## 2026-10-21 — keep my decision') &&
      mineDecisions.includes('The architectural decisions in effect') &&
      !mineDecisions.includes('Append-only log') &&
      mineIndex.includes('.solo/history/requirements/<feature>.md') &&
      !mineIndex.includes('and `## Change log` with') &&
      mineIndex.includes('- `mine.md` Mine') &&
      mineQuestions.includes('move the line to `.solo/history/questions.md`') &&
      mineQuestions.includes('~~Q2 · 2026-10-26 · settled') &&
      /Records still sit in the current files: 1 answered question/.test(upgrade.stdout),
    upgrade.stdout.slice(-900),
  );
  const rerun = spawnSync(process.execPath, [INSTALL, mine, '--force'], { encoding: 'utf8', env });
  check('a second run adds no duplicate imports', rerun.status === 0 && fs.readFileSync(localFile, 'utf8') === upgraded, rerun.stdout.slice(-400));
  check('a second run leaves the records and the updated lines as they were', records().join('\0') === [mineDecisions, mineQuestions, mineIndex, mineLog].join('\0'), rerun.stdout.slice(-400));
  // ---------- /ship became /wrap: Claude Code 2.1.333 has a /ship of its own and no longer loads a personal skill of that name ----------
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const skillNames = fs.readdirSync(path.join(KIT, 'skills'));
  const nameOf = (s) => (fs.readFileSync(path.join(KIT, 'skills', s, 'SKILL.md'), 'utf8').match(/^name:\s*(\S+)\s*$/m) || [])[1];
  const RESERVED = ['ship', 'ship-local', 'steward', 'synced', 'anthropic-skills'];
  check(
    'every kit skill is named after its folder, and none uses a name Claude Code keeps for itself',
    skillNames.every((s) => nameOf(s) === s && !RESERVED.includes(s)),
    skillNames.filter((s) => nameOf(s) !== s || RESERVED.includes(s)).join(', '),
  );
  const nameOfInstalled = (file) => (fs.readFileSync(file, 'utf8').match(/^name:\s*(\S+)\s*$/m) || [])[1];
  // A skill's model and effort hold only for the turn it starts in (measured on Claude Code 2.1.358), and on that turn
  // they replace the level you chose. So the kit sets neither: both are yours, through /model and /effort.
  const frontmatter = (s) => fs.readFileSync(path.join(KIT, 'skills', s, 'SKILL.md'), 'utf8').split(/^---$/m)[1] || '';
  const pinned = skillNames.filter((s) => /^(model|effort):/m.test(frontmatter(s)));
  check('no kit skill sets a model or an effort, and none sends you to plan mode or to /effort', pinned.length === 0 && !skillNames.some((s) => /plan mode|\/effort/i.test(fs.readFileSync(path.join(KIT, 'skills', s, 'SKILL.md'), 'utf8'))), pinned.join(', '));
  const shipCommand = /(?<![\w>*}.])\/ship(?!\.md|[\w-])/; // the command, not tasks/<slug>/ship.md
  const saysShip = ['skills', 'templates', 'agents', 'engine'].flatMap((d) => walk(path.join(KIT, d))).filter((f) => shipCommand.test(fs.readFileSync(f, 'utf8')));
  check('nothing the kit installs sends you to /ship, which would run Claude Code\'s command (commit, push, pull request)', saysShip.length === 0, saysShip.join(', '));
  // an install from before the rename: the kit's own /ship skill in ~/.claude, and its lines in the project's files
  const oldShip = path.join(fakeHome, '.claude', 'skills', 'ship', 'SKILL.md');
  const newWrap = path.join(fakeHome, '.claude', 'skills', 'wrap', 'SKILL.md');
  fs.mkdirSync(path.dirname(oldShip), { recursive: true });
  fs.writeFileSync(oldShip, fs.readFileSync(newWrap, 'utf8').replace(/^name: wrap$/m, 'name: ship'));
  const asBefore = (text) => text.replace(/\/wrap(?![\w-])/g, '/ship');
  const indexNow = fs.readFileSync(indexFile, 'utf8');
  // ...and the line that sent M tasks through plan mode, which the kit no longer names
  const planLine = mineLocal.split('\n').find((l) => l.startsWith('- Non-trivial work starts with'));
  const planLineBefore = planLine.replace('M tasks get a plan that I approve before any code', 'M tasks go through plan mode before any code');
  const olderLocal = `${asBefore(mineLocal).replace(planLine, planLineBefore)}- my own note: after /ship, tell the team\n`;
  fs.writeFileSync(localFile, olderLocal);
  fs.writeFileSync(indexFile, asBefore(indexNow));
  const kept = spawnSync(process.execPath, [INSTALL, mine], { encoding: 'utf8', env });
  const keptLocal = fs.readFileSync(localFile, 'utf8');
  check(
    "an install from before /ship was renamed: the kit's own lines in CLAUDE.local.md and the index now say /wrap and ask for an approved plan instead of plan mode, and a line of yours keeps /ship and is named in the notes",
    kept.status === 0 &&
      olderLocal.includes('M tasks go through plan mode before any code') &&
      keptLocal === `${mineLocal}- my own note: after /ship, tell the team\n` &&
      fs.readFileSync(indexFile, 'utf8') === indexNow &&
      /CLAUDE\.local\.md still says \/ship in 1 line\(s\) the kit did not write/.test(kept.stdout) &&
      g(mine, 'status', '--porcelain') === '',
    kept.stdout.slice(-900),
  );
  check(
    "without --force the kit's old /ship skill stays, and the notes say why it was renamed and how to remove it",
    fs.existsSync(oldShip) && /The kit's \/ship is now \/wrap/.test(kept.stdout) && /skills\/ship is the kit's old copy; remove it with: node install\.mjs --user-only --force/.test(kept.stdout),
    kept.stdout.slice(-900),
  );
  const forced = spawnSync(process.execPath, [INSTALL, mine, '--force'], { encoding: 'utf8', env });
  check(
    "with --force the kit's old /ship skill is removed with its folder, and /wrap is in place",
    forced.status === 0 && !fs.existsSync(path.dirname(oldShip)) && nameOfInstalled(newWrap) === 'wrap' && /remove\s+.*skills.ship.SKILL\.md/.test(forced.stdout),
    forced.stdout.slice(0, 600),
  );
  fs.mkdirSync(path.dirname(oldShip), { recursive: true });
  fs.writeFileSync(oldShip, '---\nname: ship\n---\nmy own way to ship\n');
  const yours = spawnSync(process.execPath, [INSTALL, mine, '--force'], { encoding: 'utf8', env });
  check('a /ship skill of your own is not the kit\'s to remove', yours.status === 0 && fs.readFileSync(oldShip, 'utf8').includes('my own way to ship'), yours.stdout.slice(0, 600));
  fs.rmSync(path.dirname(oldShip), { recursive: true });

  // ---------- kit version: the skills in ~/.claude and the engine in a repo are updated by separate runs ----------
  const stampOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const skillsStamp = path.join(fakeHome, '.claude', 'solo-kit.json');
  const engineStamp = path.join(mine, '.solo', 'engine', 'kit.json');
  const sessionStart = () =>
    spawnSync(process.execPath, [path.join(mine, '.solo', 'engine', 'hook-session-start.mjs')], { cwd: mine, input: JSON.stringify({ session_id: 'kit', cwd: mine, source: 'startup' }), encoding: 'utf8', env }).stdout;
  const kitNow = stampOf(engineStamp).kit;
  check(
    'the installer records the kit version next to the skills and next to the engine, and a session start says nothing while they match',
    /^[0-9a-f]{12}$/.test(kitNow) && stampOf(skillsStamp).kit === kitNow && /^\d{4}-\d{2}-\d{2}$/.test(stampOf(engineStamp).installed) && !/different versions of the kit/.test(sessionStart()),
    JSON.stringify([stampOf(skillsStamp), stampOf(engineStamp)]) + sessionStart(),
  );
  // last month's engine: one of its files is older than the kit's, and it carries the mark of the version it came from
  fs.appendFileSync(path.join(mine, '.solo', 'engine', 'ledger.mjs'), '\n// an older version\n');
  fs.writeFileSync(engineStamp, JSON.stringify({ kit: 'aaaaaaaaaaaa', installed: '2026-11-03' }));
  const drift = sessionStart();
  check(
    'a session start says when the skills and the engine come from different kit versions, with both dates and the command that fixes it',
    /different versions of the kit/.test(drift) && drift.includes('engine (installed 2026-11-03)') && /node install\.mjs "[^"]*my clone" --force/.test(drift),
    drift,
  );
  const lazy = spawnSync(process.execPath, [INSTALL, mine], { encoding: 'utf8', env });
  const stillOld = lazy.status === 0 && stampOf(engineStamp).kit === 'aaaaaaaaaaaa' && /different versions of the kit/.test(sessionStart());
  const fixed = spawnSync(process.execPath, [INSTALL, mine, '--force'], { encoding: 'utf8', env });
  check(
    'a run without --force that keeps older engine files leaves the engine marked as the version it is; --force updates both, and the session start is quiet again',
    stillOld && fixed.status === 0 && stampOf(engineStamp).kit === kitNow && !/different versions of the kit/.test(sessionStart()),
    lazy.stdout.slice(-300) + JSON.stringify(stampOf(engineStamp)),
  );
  fs.writeFileSync(localFile, mineLocal); // back to the fresh install for the tests below
  fs.mkdirSync(path.join(mine, mineCfg.proto.dir, 'idea', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(mine, mineCfg.proto.dir, 'idea', 'v1', 'a.ts'), 'export const p = 1;\n');
  check('prototype folder is invisible to git', g(mine, 'status', '--porcelain') === '', g(mine, 'status', '--porcelain'));
  fs.rmSync(path.join(mine, mineCfg.proto.dir), { recursive: true, force: true });
  // a teammate later commits Claude files of their own — my pull must still work
  fs.writeFileSync(path.join(team, 'CLAUDE.md'), '# team rules\n');
  fs.mkdirSync(path.join(team, '.claude', 'skills', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(team, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(team, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
  g(team, 'add', '-A');
  g(team, 'commit', '-qm', 'team claude setup');
  g(team, 'push', '-q', 'origin', 'HEAD');
  let pulled = true;
  try {
    g(mine, 'pull', '-q', '--no-rebase');
  } catch (e) {
    pulled = String(e.message);
  }
  check("pull works after teammates commit their own CLAUDE.md / .claude files", pulled === true, pulled);
  check('after the pull: my private files intact, status still clean', fs.existsSync(path.join(mine, 'CLAUDE.local.md')) && g(mine, 'status', '--porcelain') === '');

  // reinstalling (e.g. a newer kit) replaces the kit's own hook entries and keeps everyone else's
  const localSettings = path.join(mine, '.claude', 'settings.local.json');
  const sj = JSON.parse(fs.readFileSync(localSettings, 'utf8'));
  sj.hooks.Stop.push({ hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PROJECT_DIR}/.solo/engine/hook-stop.mjs'] }] }); // older kit version
  sj.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo mine' }] }); // a hook of your own
  sj.model = 'opusplan'; // what older kits wrote
  const freshRules = JSON.parse(JSON.stringify(sj.permissions));
  for (const k of ['allow', 'ask', 'deny']) sj.permissions[k] = sj.permissions[k].filter((rule) => !rule.startsWith('PowerShell(')); // an install from before the PowerShell rules
  sj.permissions.ask.push('Bash(make deploy *)'); // a rule of your own
  fs.writeFileSync(localSettings, JSON.stringify(sj));
  const again = spawnSync(process.execPath, [INSTALL, mine], { encoding: 'utf8', env });
  const merged = JSON.parse(fs.readFileSync(localSettings, 'utf8'));
  check(
    'reinstall replaces old kit hooks and keeps your own',
    again.status === 0 && merged.hooks.Stop.length === 2 && merged.hooks.Stop.some((grp) => JSON.stringify(grp).includes('echo mine')) && merged.hooks.SessionStart.length === 1 && merged.hooks.PostToolUse.length === 1 && merged.hooks.UserPromptSubmit.length === 1,
    again.stderr || JSON.stringify(merged.hooks.Stop).slice(0, 300),
  );
  // A rule written for Bash does not apply to Claude Code's PowerShell tool (Windows), so each of the kit's has a twin.
  const kitRules = JSON.parse(fs.readFileSync(path.join(KIT, 'settings.json'), 'utf8')).permissions;
  const twinned = (p) => ['allow', 'ask', 'deny'].every((k) => kitRules[k].filter((rule) => rule.startsWith('Bash(')).every((rule) => p[k].includes(rule) && p[k].includes(`PowerShell(${rule.slice(5)}`)));
  check(
    'every Bash rule the kit installs has a PowerShell twin, so ask and deny also hold for the PowerShell tool',
    twinned(freshRules) && freshRules.ask.includes('PowerShell(git push *)') && freshRules.deny.includes('PowerShell(git push --force *)'),
    JSON.stringify(freshRules.ask).slice(0, 300),
  );
  check(
    'recording failures as known (check.mjs --update-baseline) asks you first in both tools, while the other check commands stay pre-approved',
    ['Bash', 'PowerShell'].every((t) => freshRules.ask.includes(`${t}(node .solo/engine/check.mjs *--update-baseline*)`) && freshRules.allow.includes(`${t}(node .solo/engine/check.mjs *)`)),
    JSON.stringify(freshRules.ask.slice(0, 4)),
  );
  check(
    'an install from before the PowerShell rules gets them on the next run: nothing doubled, and a rule of your own is kept as you wrote it',
    twinned(merged.permissions) &&
      ['allow', 'ask', 'deny'].every((k) => new Set(merged.permissions[k]).size === merged.permissions[k].length) &&
      merged.permissions.ask.includes('Bash(make deploy *)') &&
      !merged.permissions.ask.includes('PowerShell(make deploy *)'),
    JSON.stringify(merged.permissions.ask).slice(0, 400),
  );
  const droppedOldModel = !('model' in merged);
  merged.model = 'sonnet'; // a model you chose yourself
  fs.writeFileSync(localSettings, JSON.stringify(merged));
  spawnSync(process.execPath, [INSTALL, mine], { encoding: 'utf8', env });
  check(
    'reinstall drops the model an older kit pinned (opusplan) and keeps one you chose',
    droppedOldModel && /opusplan/.test(again.stdout) && JSON.parse(fs.readFileSync(localSettings, 'utf8')).model === 'sonnet',
    again.stdout.slice(-500),
  );

  // git treats excluded files as expendable: if a teammate ever commits a file with the same name,
  // `git pull` silently replaces my copy. SessionStart keeps a backup and warns.
  const startHook = (cwd) =>
    spawnSync(process.execPath, [path.join(cwd, '.solo', 'engine', 'hook-session-start.mjs')], { cwd, input: JSON.stringify({ session_id: 'bk', cwd, source: 'startup' }), encoding: 'utf8', env }); // env: the hook reads ~/.claude
  fs.appendFileSync(path.join(mine, 'CLAUDE.local.md'), '- my own lesson\n');
  const quiet = startHook(mine);
  const myRules = fs.readFileSync(path.join(mine, 'CLAUDE.local.md'), 'utf8');
  fs.writeFileSync(path.join(team, 'CLAUDE.local.md'), 'team version\n');
  g(team, 'add', '-A');
  g(team, 'commit', '-qm', 'team commits a CLAUDE.local.md');
  g(team, 'push', '-q', 'origin', 'HEAD');
  g(mine, 'pull', '-q', '--no-rebase');
  const warned = startHook(mine);
  check(
    'team starts tracking CLAUDE.local.md → warning, my version kept in .solo/backup',
    quiet.stdout === '' &&
      /WARNING: the team repo now tracks CLAUDE\.local\.md/.test(warned.stdout) &&
      fs.existsSync(path.join(mine, '.solo', 'backup', 'CLAUDE.local.md')) &&
      fs.readFileSync(path.join(mine, '.solo', 'backup', 'CLAUDE.local.md'), 'utf8') === myRules,
    `${quiet.stdout}${warned.stdout}${warned.stderr}`,
  );

  // a repo that tracks one of the kit's personal paths: stop before writing anything
  const tracked = path.join(base, 'tracked repo');
  fs.mkdirSync(path.join(tracked, '.claude'), { recursive: true });
  g(tracked, 'init', '-q');
  fs.writeFileSync(path.join(tracked, '.claude', 'settings.local.json'), '{}\n');
  g(tracked, 'add', '-A');
  g(tracked, 'commit', '-qm', 'oops');
  const refused = spawnSync(process.execPath, [INSTALL, tracked], { encoding: 'utf8', env });
  check(
    'refuses to install over a path the team tracks, writes nothing',
    refused.status === 1 && /Stopped before writing anything/.test(refused.stderr) && !fs.existsSync(path.join(tracked, '.solo')) && g(tracked, 'status', '--porcelain') === '',
    refused.stderr || refused.stdout,
  );

  // a repo with a single author → personal mode; switching to shared later keeps everything private
  const own = path.join(base, 'own repo');
  fs.mkdirSync(own, { recursive: true });
  g(own, 'init', '-q');
  g(own, 'config', 'user.email', 't@example.com'); // me: the only author
  fs.writeFileSync(path.join(own, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(own, 'package.json'), JSON.stringify({ name: 'own', devDependencies: { typescript: '5' } }));
  fs.writeFileSync(path.join(own, 'tsconfig.json'), '{}');
  g(own, 'add', '-A');
  g(own, 'commit', '-qm', 'init');
  const ownInst = spawnSync(process.execPath, [INSTALL, own], { encoding: 'utf8', env });
  const ownCfg = () => JSON.parse(fs.readFileSync(path.join(own, '.solo', 'config.json'), 'utf8'));
  const ownLocal = () => fs.readFileSync(path.join(own, 'CLAUDE.local.md'), 'utf8');
  check(
    'one author → personal mode: /wrap pr, commit rule without the shared-repo rule',
    ownInst.status === 0 && ownCfg().shared === false && ownCfg().ship.mode === 'pr' && /Never commit or push/.test(ownLocal()) && !/This is a shared repo/.test(ownLocal()),
    ownInst.stderr || JSON.stringify(ownCfg()),
  );
  // a team lint script with --fix is never run as-is: the kit runs the same eslint call without --fix
  const fixer = path.join(base, 'fixer repo');
  fs.mkdirSync(fixer, { recursive: true });
  g(fixer, 'init', '-q');
  fs.writeFileSync(path.join(fixer, 'package.json'), JSON.stringify({ name: 'f', scripts: { lint: 'npx eslint "src/**/*.{ts,html}" --quiet --fix' }, devDependencies: { eslint: '9', typescript: '5' } }));
  fs.writeFileSync(path.join(fixer, 'tsconfig.json'), '{}');
  g(fixer, 'add', '-A');
  g(fixer, 'commit', '-qm', 'init');
  const fixInst = spawnSync(process.execPath, [INSTALL, fixer], { encoding: 'utf8', env });
  const fixCfg = JSON.parse(fs.readFileSync(path.join(fixer, '.solo', 'config.json'), 'utf8'));
  const fullLint = fixCfg.stacks[0].full.find((st) => st.name === 'lint')?.run || '';
  check(
    'installer strips --fix from a team lint script',
    fullLint === 'npx --no-install eslint "src/**/*.{ts,html}" --quiet' && /uses --fix/.test(fixInst.stdout),
    `${fullLint}\n${fixInst.stdout.slice(0, 400)}`,
  );

  // a teammate's repo where they are the only author is still shared
  const colleague = path.join(base, 'colleague repo');
  fs.mkdirSync(colleague, { recursive: true });
  g(colleague, 'init', '-q');
  g(colleague, 'config', 'user.email', 't@example.com'); // me
  fs.writeFileSync(path.join(colleague, 'README.md'), '# theirs\n');
  g(colleague, 'add', '-A');
  g(colleague, 'commit', '-qm', 'init', '--author', 'u <u@example.com>');
  const colInst = spawnSync(process.execPath, [INSTALL, colleague], { encoding: 'utf8', env });
  check(
    "someone else's repo is shared even when they are its only author",
    colInst.status === 0 && JSON.parse(fs.readFileSync(path.join(colleague, '.solo', 'config.json'), 'utf8')).shared === true && g(colleague, 'status', '--porcelain') === '',
    colInst.stderr || colInst.stdout.slice(-400),
  );

  check('installer notices dependencies that are not installed', /dependencies are not installed/.test(ownInst.stdout), ownInst.stdout.slice(0, 600));
  // a half-installed package: its package.json is there, its entry file is gone
  fs.mkdirSync(path.join(own, 'node_modules', 'typescript', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(own, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', main: './lib/typescript.js' }));
  const reInst = spawnSync(process.execPath, [INSTALL, own, '--shared', '--reconfigure'], { encoding: 'utf8', env });
  check('installer notices a half-installed node_modules', /node_modules looks incomplete .*typescript/.test(reInst.stdout), reInst.stdout.slice(0, 600));
  check(
    '--shared --reconfigure switches to shared mode and stays out of git',
    reInst.status === 0 && ownCfg().shared === true && ownCfg().ship.mode === 'manual' && /This is a shared repo/.test(ownLocal()) && g(own, 'status', '--porcelain') === '',
    reInst.stderr || reInst.stdout.slice(-500),
  );

  // the Stop stage runs related tests on Angular and .NET as well (it used to run only lint and typecheck, or the build)
  const ngRepo = (name, angularJson, tsconfigs = { 'tsconfig.app.json': '{}' }) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    g(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', devDependencies: { '@angular/core': '21', '@angular/compiler-cli': '21', typescript: '5', eslint: '9', karma: '6' } }));
    fs.writeFileSync(path.join(dir, 'angular.json'), JSON.stringify(angularJson));
    for (const [file, text] of Object.entries(tsconfigs)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'init');
    const res = spawnSync(process.execPath, [INSTALL, dir], { encoding: 'utf8', env });
    const stacks = res.status === 0 ? JSON.parse(fs.readFileSync(path.join(dir, '.solo', 'config.json'), 'utf8')).stacks : [];
    const stop = stacks.find((s) => s.name === 'angular')?.stop || [];
    return { res, stop, tests: stop.find((st) => st.name === 'tests') };
  };
  const vitestNg = ngRepo('ng vitest', { projects: { shop: { root: '', architect: { test: { builder: '@angular/build:unit-test' } } } } });
  check(
    'Angular: the Stop stage runs the specs next to changed files, paths from the default sourceRoot (unit-test builder: Vitest in Node, no browser flag)',
    vitestNg.tests?.run === 'npx --no-install ng test shop --watch=false {files:--include}' && vitestNg.tests.related === 'spec' && vitestNg.tests.after === 'typecheck' && vitestNg.tests.relativeTo === 'src',
    vitestNg.res.stderr || JSON.stringify(vitestNg.tests),
  );
  const karmaNg = ngRepo('ng karma', { projects: { shop: { root: 'projects/shop', sourceRoot: 'projects/shop/src', architect: { test: { builder: '@angular-devkit/build-angular:karma' } } } } });
  check(
    "Angular with Karma: ChromeHeadless, and spec paths relative to the project's sourceRoot, not its root",
    karmaNg.tests?.run === 'npx --no-install ng test shop --watch=false --browsers=ChromeHeadless {files:--include}' && karmaNg.tests.relativeTo === 'projects/shop/src',
    karmaNg.res.stderr || JSON.stringify(karmaNg.tests),
  );
  const projectsNg = ngRepo(
    'ng projects',
    {
      projects: {
        shop: { root: 'projects/shop', architect: { build: { options: { tsConfig: 'projects/shop/tsconfig.app.json' } }, test: { builder: '@angular/build:unit-test' } } },
        ui: {
          root: 'projects/ui',
          projectType: 'library',
          architect: { build: { configurations: { production: { tsConfig: 'projects/ui/tsconfig.lib.prod.json' }, development: { tsConfig: 'projects/ui/tsconfig.lib.json' } }, defaultConfiguration: 'production' } },
        },
      },
    },
    {
      'tsconfig.json': '{ "files": [], "references": [{ "path": "./projects/shop/tsconfig.app.json" }] }',
      'projects/shop/tsconfig.app.json': '{}',
      'projects/ui/tsconfig.lib.json': '{}',
      'projects/ui/tsconfig.lib.prod.json': '{}',
    },
  );
  check(
    "Angular with its projects under projects/: ngc checks the tsconfig each project builds with (a library's from its default configuration), not the root tsconfig.json that only references them",
    projectsNg.stop.find((st) => st.name === 'typecheck')?.run === 'npx --no-install ngc -p projects/shop/tsconfig.app.json --noEmit && npx --no-install ngc -p projects/ui/tsconfig.lib.prod.json --noEmit',
    projectsNg.res.stderr || JSON.stringify(projectsNg.stop),
  );
  // Nx has no angular.json: each project has a project.json, and nx (not ng) runs its targets
  const nxRepo = (name, projectJson) => {
    const dir = path.join(base, name);
    for (const [file, text] of [
      ['package.json', JSON.stringify({ name: 'shop', devDependencies: { '@angular/core': '21', '@angular/compiler-cli': '21', typescript: '5', eslint: '9', 'angular-eslint': '21', nx: '23' } })],
      ['nx.json', '{}'],
      ['tsconfig.base.json', '{}'],
      ['apps/admin/project.json', JSON.stringify(projectJson)],
      ['apps/admin/tsconfig.app.json', '{}'],
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    g(dir, 'init', '-q');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'init');
    const res = spawnSync(process.execPath, [INSTALL, dir], { encoding: 'utf8', env });
    const stack = res.status === 0 ? JSON.parse(fs.readFileSync(path.join(dir, '.solo', 'config.json'), 'utf8')).stacks.find((s) => s.name === 'angular') : null;
    return { res, stop: stack?.stop || [], full: stack?.full || [] };
  };
  const nxNg = nxRepo('nx vitest', {
    name: 'admin',
    root: 'apps/admin',
    sourceRoot: 'apps/admin/src',
    targets: { build: { executor: '@angular/build:application', options: { tsConfig: 'apps/admin/tsconfig.app.json' } }, test: { executor: '@angular/build:unit-test', options: { runner: 'vitest' } } },
  });
  const nxTests = nxNg.stop.find((st) => st.name === 'tests');
  check(
    'Nx (project.json, no angular.json): ngc checks the tsconfig the app builds with, the Stop stage runs the specs next to changed files through nx, the full stage runs every test target, and ESLint also checks templates',
    nxNg.stop.find((st) => st.name === 'typecheck')?.run === 'npx --no-install ngc -p apps/admin/tsconfig.app.json --noEmit' &&
      nxTests?.run === 'npx --no-install nx test admin --watch=false {files:--include}' &&
      nxTests.relativeTo === 'apps/admin/src' &&
      nxTests.related === 'spec' &&
      nxTests.after === 'typecheck' &&
      nxNg.full.find((st) => st.name === 'test')?.run === 'npx --no-install nx run-many -t test --watch=false' &&
      (nxNg.stop.find((st) => st.name === 'lint')?.only || []).some((p) => p.includes('html')),
    nxNg.res.stderr || JSON.stringify(nxNg),
  );
  const nxJest = nxRepo('nx jest', { name: 'admin', root: 'apps/admin', targets: { test: { executor: '@nx/jest:jest' } } });
  check(
    'Nx with a test runner that takes no --include (@nx/jest): no specs in the Stop stage, a note says why, and the full stage still runs them',
    !nxJest.stop.some((st) => st.name === 'tests') && /takes no --include/.test(nxJest.res.stdout) && nxJest.full.some((st) => st.name === 'test'),
    nxJest.res.stderr || nxJest.res.stdout.slice(-800),
  );
  const dotnetRepo = (name, testCsproj) => {
    const dir = path.join(base, name);
    for (const [file, text] of [
      ['Shop.sln', ''],
      ['src/Api/Api.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web" />\n'],
      ['tests/Api.Tests/Api.Tests.csproj', testCsproj],
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    g(dir, 'init', '-q');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-qm', 'init');
    const res = spawnSync(process.execPath, [INSTALL, dir], { encoding: 'utf8', env });
    const stack = res.status === 0 ? JSON.parse(fs.readFileSync(path.join(dir, '.solo', 'config.json'), 'utf8')).stacks.find((s) => s.name === 'dotnet') : null;
    return { res, stack };
  };
  const testFlags = '--nologo -v q --logger "console;verbosity=minimal"';
  const dn = dotnetRepo('dotnet repo', '<Project Sdk="Microsoft.NET.Sdk" />\n');
  const dnTests = dn.stack?.stop.find((st) => st.name === 'tests');
  check(
    '.NET: the Stop stage builds, then runs only the test projects that reach the changed files, with the failing assertion in the output',
    dn.stack?.stop[0]?.name === 'build' && dnTests?.related === 'dotnet' && dnTests.each === true && dnTests.after === 'build' && dnTests.run === `dotnet test {file} ${testFlags}` &&
      dn.stack.full.find((st) => st.name === 'test')?.run === `dotnet test "Shop.sln" ${testFlags}`,
    dn.res.stderr || JSON.stringify(dn.stack),
  );
  const tc = dotnetRepo('dotnet containers', '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Testcontainers.PostgreSql" /></ItemGroup></Project>\n');
  check(
    '.NET with Testcontainers: the Stop stage only builds, the full stage still tests, and the install note gives the step to add',
    tc.stack?.stop.map((st) => st.name).join() === 'build' && tc.stack.full.some((st) => st.name === 'test') && /Api\.Tests\.csproj uses Testcontainers[^\n]*"related":"dotnet"/.test(tc.res.stdout),
    tc.res.stderr || tc.res.stdout.slice(-800),
  );

  // installing through a junction or symlink: the exclude rules must land under the repo's real root
  const realRepo = path.join(base, 'real repo');
  fs.mkdirSync(realRepo, { recursive: true });
  g(realRepo, 'init', '-q');
  fs.writeFileSync(path.join(realRepo, 'README.md'), '# real\n');
  g(realRepo, 'add', '-A');
  g(realRepo, 'commit', '-qm', 'init');
  const linkToRepo = path.join(base, 'link to repo');
  fs.symlinkSync(realRepo, linkToRepo, 'junction');
  const linkInst = spawnSync(process.execPath, [INSTALL, linkToRepo], { encoding: 'utf8', env });
  check(
    'installing through a junction or symlink keeps the kit out of git status',
    linkInst.status === 0 && /git status: unchanged/.test(linkInst.stdout) && g(realRepo, 'status', '--porcelain') === '' && fs.existsSync(path.join(realRepo, '.worktreeinclude')),
    linkInst.stderr || linkInst.stdout.slice(-500),
  );
} catch (e) {
  check('selftest crashed', false, e.stack);
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `\n      ${String(r.detail).split('\n').slice(0, 8).join('\n      ')}` : ''}`);
}
console.log(`\n${results.length - failed}/${results.length} passed — node ${process.version} on ${process.platform}`);
process.exitCode = failed ? 1 : 0;
