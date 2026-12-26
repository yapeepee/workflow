#!/usr/bin/env node
// UserPromptSubmit: when a prompt is about a feature with written requirements, name its file, so Claude reads the rules
// instead of answering from memory. Only file names go into the context, never the rules, and nothing at all when the
// prompt matches no feature. A source key (PROJ-52) that has no snapshot yet gets a reminder to /intake it, so a new
// card's requirements are written down before the conversation that discussed them is cleared.
// It is also where a turn begins, so it records what the checks verify at that moment, for the check guard.
import fs from 'node:fs';
import path from 'node:path';
import { snapshotChecks } from './check-guard.mjs';
import { loadState, readStdinJson, repoRoot, saveState } from './lib.mjs';
import { historyDir, readIndex, readText, reqDir } from './requirements.mjs';

const MAX_FILES = 5;

function main() {
  const input = readStdinJson();
  const prompt = String(input.prompt || '');
  const root = repoRoot(input.cwd || process.cwd());
  // A turn begins here: the Stop hook compares what the checks verify with this moment (check-guard.mjs).
  try {
    const checks = snapshotChecks(root);
    if (input.session_id) saveState(input.session_id, { ...loadState(input.session_id), checks });
  } catch {
    /* the guard then has nothing to compare with; the prompt goes on */
  }
  const index = prompt.trim() ? readIndex(root) : null;
  if (!index) return;
  const dir = reqDir(root);
  const hits = new Map(); // feature file → { name, why }
  const hit = (e, why) => {
    if (!hits.has(e.file)) hits.set(e.file, { name: e.name, why: new Set() });
    hits.get(e.file).why.add(why);
  };
  const lower = prompt.toLowerCase();
  for (const e of index.entries) for (const k of e.keywords) if (lower.includes(k.toLowerCase())) hit(e, k);

  // Key prefixes come from the snapshots /intake already keeps (`PROJ-52.md`), so UTF-8 or SHA-256 never look like a card,
  // and neither does a dated source such as `2026-10-27-call.md`.
  let sources = [];
  try {
    sources = fs.readdirSync(path.join(dir, 'sources'));
  } catch {
    /* no sources yet */
  }
  const prefixes = [...new Set(sources.map((n) => n.match(/^([A-Za-z][A-Za-z0-9]*)-\d+\.md$/i)?.[1]?.toUpperCase()).filter(Boolean))];
  const missing = [];
  const uncited = [];
  if (prefixes.length) {
    const found = prompt.matchAll(new RegExp(`(?<![A-Za-z0-9])(${prefixes.join('|')})-(\\d+)(?!\\d)`, 'gi'));
    for (const key of new Set([...found].map((m) => `${m[1].toUpperCase()}-${m[2]}`))) {
      const snapshot = sources.find((n) => n.toUpperCase().startsWith(key) && !/\d/.test(n.charAt(key.length)));
      if (!snapshot) {
        if (!/^\s*\/intake\b/.test(prompt)) missing.push(key);
        continue;
      }
      const cites = new RegExp(`(?<![A-Za-z0-9])${key}(?!\\d)`, 'i');
      // a card whose rules were all rewritten by a later one is cited only next to the old values, in the history
      const cited = (e) => cites.test(readText(path.join(dir, e.file)) || '') || cites.test(readText(path.join(historyDir(root), 'requirements', e.file)) || '');
      const citing = index.entries.filter(cited);
      for (const e of citing) hit(e, key);
      if (!citing.length) uncited.push(`[solo] ${key}: its source is .solo/requirements/sources/${snapshot}, and no feature file cites it yet.`);
    }
  }

  const lines = [];
  if (hits.size) {
    lines.push('[solo] This prompt is about features with written requirements. Read the file before you answer, plan or change anything about it:');
    const all = [...hits].sort((a, b) => b[1].why.size - a[1].why.size);
    for (const [file, h] of all.slice(0, MAX_FILES)) lines.push(`- ${h.name || file} → .solo/requirements/${file} (${[...h.why].join(', ')})`);
    if (all.length > MAX_FILES) lines.push(`- ${all.length - MAX_FILES} more: see .solo/requirements/index.md`);
  }
  lines.push(...uncited);
  for (const key of missing) lines.push(`[solo] ${key} has no snapshot in .solo/requirements/sources/ yet: run /intake ${key} before working from it, so its requirements outlive this conversation.`);
  if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
}

try {
  main();
} catch {
  /* a broken requirements folder must never get in the way of a prompt */
}
process.exit(0);
