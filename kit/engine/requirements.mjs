#!/usr/bin/env node
// Requirements: the business rules of each feature, kept where /clear cannot erase them and read only when needed.
//   .solo/requirements/index.md      imported by CLAUDE.local.md: one line per feature, with the words people use for it
//   .solo/requirements/<feature>.md  its rules as they stand now (`- <ID> <rule> · <source> · <status>`) and a Change log
//   .solo/requirements/sources/      what each rule came from (Jira text, documents, call notes), kept by /intake
//   .solo/questions.md               open questions; a rule that waits for one says `open Q<n>`
// The prompt hook names a feature's file when a prompt is about it (hook-prompt.mjs). The check below catches what would
// let a rule go unfound or be read wrong; it runs after every edit of these files, and on its own:
//   node .solo/engine/requirements.mjs
import fs from 'node:fs';
import path from 'node:path';
import { isMain, repoRoot } from './lib.mjs';

export const reqDir = (root) => path.join(root, '.solo', 'requirements');
const MAX_INDEX_LINES = 120; // the index loads into every session
const KEYWORDS = /^keywords\s*[:：]\s*/i;

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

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

// `- Q12 · …` is open; `- ~~Q12 · …~~ → answer` is answered.
function readQuestions(root) {
  const open = new Set();
  const answered = new Set();
  for (const m of (readText(path.join(root, '.solo', 'questions.md')) || '').matchAll(/^\s*-\s+(~~)?\s*Q(\d+)\b/gm)) (m[1] ? answered : open).add(`Q${m[2]}`);
  return { open, answered };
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
    if (!listed.has(file)) problems.push(`${file} is not in index.md: add its line with keywords, or no prompt will find it`);
    for (const r of rulesOf(readText(path.join(dir, file)))) {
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
        else if (questions.answered.has(q)) problems.push(`${at} ${r.id}: ${q} is answered in .solo/questions.md, so the rule should say the answer now (status todo or done)`);
        else if (!questions.open.has(q)) problems.push(`${at} ${r.id}: ${q} is not in .solo/questions.md`);
      }
    }
  }
  return problems;
}

function main() {
  const root = repoRoot();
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
  process.exitCode = main();
}
