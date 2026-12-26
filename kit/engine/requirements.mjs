#!/usr/bin/env node
// Requirements: the business rules of each feature, kept where /clear cannot erase them and read only when needed.
//   .solo/requirements/index.md      imported by CLAUDE.local.md: one line per feature, with the words people use for it
//   .solo/requirements/<feature>.md  its rules as they stand now (`- <ID> <rule> · <source> · <status>`)
//   .solo/requirements/sources/      what each rule came from (Jira text, documents, call notes), kept by /intake
//   .solo/questions.md               open questions; a rule that waits for one says `open Q<n>`
//   .solo/decisions.md               the decisions in effect
// The records live apart, in .solo/history/: the decision log, answered questions, the old values of each feature's
// rules, shipped tasks. Kept in the current files, they were loaded by every read of those files. Something moves there
// only after what still holds is written into a current file, and the check below enforces what a tool can see of that.
// The prompt hook names a feature's file when a prompt is about it (hook-prompt.mjs). The check runs after every edit
// of these files, and on its own:
//   node .solo/engine/requirements.mjs                     check
//   node .solo/engine/requirements.mjs archive <slug>      move a finished task to .solo/history/tasks/
//   node .solo/engine/requirements.mjs archive --shipped   the same for every shipped task except the active one
import fs from 'node:fs';
import path from 'node:path';
import { activeTask, isMain, repoRoot } from './lib.mjs';

export const reqDir = (root) => path.join(root, '.solo', 'requirements');
export const historyDir = (root) => path.join(root, '.solo', 'history');
const tasksDir = (root) => path.join(root, '.solo', 'tasks');
const MAX_INDEX_LINES = 120; // the index loads into every session
const KEYWORDS = /^keywords\s*[:：]\s*/i;
const ID = /\b[A-Z]{1,6}\d{1,4}\b/g; // DS3, AS12, P1, A2; card keys such as SHOP12345-48 do not match
const NOT_RULES = /^(Q|AC)\d+$/; // questions and acceptance lines carry ids of their own

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

const listDirs = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
};

// - `deposit-slip.md` Deposit slip (post office, credit union) · keywords: deposit slip, 存款單, DepositSlip
export function readIndex(root) {
  const text = readText(path.join(reqDir(root), 'index.md'));
  if (text === null) return null;
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+`([^`]+\.md)`\s*(.*)$/);
    if (!m) continue;
    const parts = m[2].split(/\s*·\s*/);
    const kw = parts.find((p) => KEYWORDS.test(p));
    entries.push({
      file: m[1],
      name: parts.filter((p) => !KEYWORDS.test(p)).join(' · ').trim(),
      keywords: kw ? kw.replace(KEYWORDS, '').split(/[,，、]/).map((k) => k.trim()).filter((k) => k.length >= 2) : [],
    });
  }
  return { entries, lineCount: text.split(/\r?\n/).length };
}

// A feature file is a top-level .md with a `## Rules` section; other notes in the folder are left alone.
export function featureFiles(root) {
  let names = [];
  try {
    names = fs.readdirSync(reqDir(root), { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'index.md').map((e) => e.name);
  } catch {
    return [];
  }
  return names.filter((n) => /^##\s+Rules\b/m.test(readText(path.join(reqDir(root), n)) || '')).sort();
}

// Rules are the top-level bullets under `## Rules` (### groups allowed); indented lines are details of the rule above.
export function rulesOf(text) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Rules\b/.test(l));
  if (start < 0) return [];
  const rules = [];
  for (let i = start + 1; i < lines.length && !/^#{1,2}\s/.test(lines[i]); i++) {
    if (!/^-\s/.test(lines[i])) continue;
    const parts = lines[i].split(/\s*·\s*/);
    rules.push({ line: i + 1, id: lines[i].match(/^-\s+([A-Z]+\d+)\b/)?.[1] || null, status: parts.length > 1 ? parts[parts.length - 1].trim() : '' });
  }
  return rules;
}

function allRules(root) {
  const rules = new Map(); // id → { file, status }
  for (const file of featureFiles(root)) for (const r of rulesOf(readText(path.join(reqDir(root), file)))) if (r.id && !rules.has(r.id)) rules.set(r.id, { file, status: r.status });
  return rules;
}

// The old values of a feature's rules, one file per feature: `.solo/history/requirements/<feature>.md`.
const oldValues = (root) => {
  const dir = path.join(historyDir(root), 'requirements');
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith('.md')).map((n) => readText(path.join(dir, n)) || '');
  } catch {
    return [];
  }
};

// Ids a record may point to: feature rules, product rules (P…), architecture rules (A…), and every id the old values
// mention, so a rule removed later (its removal is logged there) does not orphan the questions it once answered.
function knownIds(root, rules) {
  const ids = new Set(rules.keys());
  for (const f of ['product.md', 'architecture.md']) for (const m of (readText(path.join(root, '.solo', f)) || '').matchAll(/^\s*-\s+([A-Z]+\d+)\b/gm)) ids.add(m[1]);
  for (const text of oldValues(root)) for (const m of text.matchAll(ID)) ids.add(m[0]);
  return ids;
}

// `- Q12 · …` is open; `- ~~Q12 · …~~ → answer` is answered. An answered line moves to .solo/history/questions.md once
// the rules it affects say the answer, so reading the open questions no longer loads the settled ones.
const QUESTION = /^\s*-\s+(~~)?\s*Q(\d+)\b.*$/gm;
const AFFECTS = /(?:affects|影響)\s*[:：]\s*([^·~→\n]*)/i;
const questionsIn = (text) => [...String(text || '').matchAll(QUESTION)].map((m) => ({ id: `Q${m[2]}`, answered: !!m[1], line: m[0] }));
function readQuestions(root) {
  const current = questionsIn(readText(path.join(root, '.solo', 'questions.md')));
  const moved = questionsIn(readText(path.join(historyDir(root), 'questions.md')));
  return {
    open: new Set(current.filter((q) => !q.answered).map((q) => q.id)),
    answered: new Set([...current.filter((q) => q.answered), ...moved].map((q) => q.id)),
    left: current.filter((q) => q.answered),
    moved,
  };
}

// Every decision in effect is in the log too, which keeps each decision as it was made: a heading found only in
// .solo/decisions.md was never logged, so its history would be lost the day it changes.
const DECISION = /^##\s+(\d{4}-\d{2}-\d{2})\s+[—–-]\s+\S.*$/gm;
const decisionsIn = (text) => [...String(text || '').matchAll(DECISION)].map((m) => ({ heading: m[0].replace(/\s+/g, ' ').trim(), date: m[1] }));
// "decisions 2026-10-24" must name a date that still has a decision in effect: once a decision is replaced, a citation of
// the old one would send the reader into the log. The date is the only key, so citing one of several decisions made
// that day passes while any of them is in effect.
const DECISION_REF = /decisions(?:\.md)?`?\s*[:：]?\s*(\d{4}-\d{2}-\d{2})/g;

function checkDecisions(root) {
  const problems = [];
  const current = decisionsIn(readText(path.join(root, '.solo', 'decisions.md')));
  const log = readText(path.join(historyDir(root), 'decisions.md'));
  if (current.length && log === null) problems.push('.solo/history/decisions.md is missing: it is the log of every decision as it was made; create it with the entries of .solo/decisions.md');
  else if (current.length) {
    const logged = new Set(decisionsIn(log).map((d) => d.heading));
    for (const d of current) if (!logged.has(d.heading)) problems.push(`.solo/decisions.md: "${d.heading.replace(/^##\s+/, '')}" is not in .solo/history/decisions.md: append each decision to the log as it is made, with the same heading`);
  }
  const inEffect = new Set(current.map((d) => d.date));
  const citing = ['CLAUDE.local.md', '.solo/product.md', '.solo/architecture.md', ...featureFiles(root).map((f) => `.solo/requirements/${f}`), ...listDirs(tasksDir(root)).map((t) => `.solo/tasks/${t}/spec.md`)];
  for (const rel of citing) {
    const dates = new Set([...(readText(path.join(root, rel)) || '').matchAll(DECISION_REF)].map((m) => m[1]));
    for (const d of dates) if (!inEffect.has(d)) problems.push(`${rel}: cites decisions ${d}, but no decision of that date is in effect in .solo/decisions.md: cite the decision that replaced it`);
  }
  return problems;
}

export function checkRequirements(root) {
  const index = readIndex(root);
  if (!index) return [];
  const dir = reqDir(root);
  const problems = [];
  const listed = new Set(index.entries.map((e) => e.file));
  for (const e of index.entries) {
    if (!fs.existsSync(path.join(dir, e.file))) problems.push(`index.md lists ${e.file}, which does not exist`);
    else if (!e.keywords.length) problems.push(`index.md: ${e.file} has no keywords, so the prompt hook can never point to it`);
  }
  if (index.lineCount > MAX_INDEX_LINES) problems.push(`index.md has ${index.lineCount} lines and loads into every session: keep one short line per feature (under ${MAX_INDEX_LINES} lines)`);
  const questions = readQuestions(root);
  const seen = new Map();
  for (const file of featureFiles(root)) {
    const text = readText(path.join(dir, file));
    if (!listed.has(file)) problems.push(`${file} is not in index.md: add its line with keywords, or no prompt will find it`);
    if (/^##\s+Change\s*log\b/im.test(text)) problems.push(`${file}: its Change log belongs in .solo/history/requirements/${file}, so that reading the rules does not load their old values: move the lines there`);
    for (const r of rulesOf(text)) {
      const at = `${file}:${r.line}`;
      if (!r.id) {
        problems.push(`${at}: a rule line starts with its id (a short prefix and a number, such as DS3)`);
        continue;
      }
      if (seen.has(r.id)) problems.push(`${r.id} is used twice (${seen.get(r.id)} and ${at}): an id names one rule and is never reused`);
      else seen.set(r.id, at);
      const status = r.status.match(/^(done|todo|open)\b/i);
      if (!status) problems.push(`${at} ${r.id}: the line ends with its status: done (<task>), todo (<task>) or open Q<n>`);
      else if (status[1].toLowerCase() === 'open') {
        const q = r.status.match(/\bQ\d+\b/)?.[0];
        if (!q) problems.push(`${at} ${r.id}: say which question it waits for (open Q<n>)`);
        else if (questions.answered.has(q)) problems.push(`${at} ${r.id}: ${q} is answered, so the rule should say the answer now (status todo or done)`);
        else if (!questions.open.has(q)) problems.push(`${at} ${r.id}: ${q} is not in .solo/questions.md`);
      }
    }
  }
  for (const q of questions.left) problems.push(`.solo/questions.md: ${q.id} is answered: once the rules it affects say the answer, move its line to .solo/history/questions.md`);
  const known = knownIds(root, seen);
  for (const q of questions.moved) {
    if (questions.open.has(q.id)) problems.push(`${q.id} is in .solo/questions.md and in .solo/history/questions.md: a number names one question and is never reused`);
    const affects = q.line.match(AFFECTS);
    const ids = affects ? [...affects[1].matchAll(ID)].map((m) => m[0]).filter((id) => !NOT_RULES.test(id)) : [];
    if (!ids.length && !(affects && /^\s*(?:none\b|無|沒有)/i.test(affects[1]))) problems.push(`.solo/history/questions.md: ${q.id} names no rule that holds its answer: add affects: <rule ids> to its line, or affects: none`);
    for (const id of ids) if (!known.has(id)) problems.push(`.solo/history/questions.md: ${q.id} affects ${id}, which no feature file, product.md or architecture.md has`);
  }
  problems.push(...checkDecisions(root));
  return problems;
}

// A finished task moves to .solo/history/tasks/ only when what it settled is in the current files: every rule its spec
// cites exists, and none still waits for this task. A spec that cites no rule (written before the requirements existed)
// gives a tool nothing to check, so its rules go into the feature files first.
export function archiveTask(root, slug) {
  const from = path.join(tasksDir(root), slug);
  const to = path.join(historyDir(root), 'tasks', slug);
  if (!/^[\w.-]+$/.test(slug) || !fs.existsSync(from)) return { moved: false, reasons: [`no task folder .solo/tasks/${slug}`] };
  const reasons = [];
  const rules = allRules(root);
  const spec = readText(path.join(from, 'spec.md'));
  if (spec === null) reasons.push('no spec.md, so nothing shows which rules this task settled: make sure they are in .solo/requirements/ (/intake the files in this folder), then move the folder by hand');
  else {
    const line = spec.match(/^Requirements:\s*(.*)$/m)?.[1] || '';
    const cited = [...spec.matchAll(ID)].some((m) => rules.has(m[0]));
    if (!cited && !/^none\b/i.test(line.trim())) reasons.push(`spec.md cites no rule id: write the rules this task settled into their feature files (/intake .solo/tasks/${slug}/spec.md), or say Requirements: none`);
    const known = knownIds(root, rules);
    for (const id of new Set([...line.matchAll(ID)].map((m) => m[0]))) if (!NOT_RULES.test(id) && !known.has(id)) reasons.push(`spec.md cites ${id}, which no feature file has`);
  }
  const forThis = new RegExp(`^todo\\s*[(（]\\s*${slug.replace(/\./g, '\\.')}\\s*[)）]`, 'i');
  for (const [id, r] of rules) if (forThis.test(r.status)) reasons.push(`${id} in ${r.file} is still todo (${slug}): mark it done once it is proven, or hand it to the task that will do it`);
  if (fs.existsSync(to)) reasons.push(`.solo/history/tasks/${slug} already exists`);
  if (reasons.length) return { moved: false, reasons };
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  if (activeTask(root) === slug) fs.rmSync(path.join(root, '.solo', 'ACTIVE'), { force: true });
  return { moved: true, reasons };
}

// Shipped means ship.md has the Metrics line /wrap writes (`… · shipped 2026-10-28 · …`): in a shared repo /phase writes
// ship.md long before that, with only the commits of the phases done so far.
const SHIPPED = /\bshipped\s+\d{4}-\d{2}-\d{2}/i;
const shipped = (root, slug) => SHIPPED.test(readText(path.join(tasksDir(root), slug, 'ship.md')) || '');

function archive(root, which) {
  if (!which) {
    console.log('usage: node .solo/engine/requirements.mjs archive <slug> | --shipped');
    return 2;
  }
  const active = activeTask(root);
  const slugs = which === '--shipped' ? listDirs(tasksDir(root)).filter((s) => s !== active && shipped(root, s)) : [which];
  if (!slugs.length) console.log('ARCHIVE: no shipped task to move');
  let kept = 0;
  for (const slug of slugs) {
    const r = archiveTask(root, slug);
    if (r.moved) console.log(`ARCHIVED ${slug} → .solo/history/tasks/${slug}`);
    else {
      kept++;
      console.log(`KEPT ${slug}:\n${r.reasons.map((x) => `- ${x}`).join('\n')}`);
    }
  }
  return kept ? 1 : 0;
}

function main(args) {
  const root = repoRoot();
  if (args[0] === 'archive') return archive(root, args[1]);
  const index = readIndex(root);
  if (!index) {
    console.log('REQUIREMENTS: .solo/requirements/index.md is missing; reinstall the kit for this repo to create it');
    return 1;
  }
  const problems = checkRequirements(root);
  if (problems.length) {
    console.log(`REQUIREMENTS: ${problems.length} problem(s)`);
    for (const p of problems) console.log(`- ${p}`);
    return 1;
  }
  const rules = featureFiles(root).reduce((n, f) => n + rulesOf(readText(path.join(reqDir(root), f))).length, 0);
  console.log(`REQUIREMENTS: OK (${index.entries.length} features, ${rules} rules)`);
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
