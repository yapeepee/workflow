// Check guard: tells you when a turn changed what the checks verify.
//
// The checks decide whether the code is right. What they cover is decided somewhere else: the steps and the ignore and
// allow lists in .solo/config.json, the known issues in .solo/baseline/, the scripts in .solo/checks/ and this engine.
// Those files are private, so git shows no diff for them, and the Stop hook ignores .solo/. Switching a step off, or
// recording new failures as known, would turn everything green and leave no trace.
// The prompt hook records these files when a turn begins and the Stop hook compares. A finding blocks once, like the other
// guards, and then stays on the line you see until your next message.
// It stops the shortcut, not sabotage: a turn that rewrites the engine can rewrite this file too.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configPath, posix } from './lib.mjs';

const FOLDERS = ['.solo/baseline', '.solo/checks', '.solo/engine'];
const BASELINE = /^\.solo\/baseline\//;
const sha = (data) => createHash('sha1').update(data).digest('hex');

function filesUnder(dir, acc = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc; // no such folder yet
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) filesUnder(p, acc);
    else acc.push(p);
  }
  return acc;
}

export function snapshotChecks(root) {
  const files = {};
  for (const folder of FOLDERS) {
    for (const abs of filesUnder(path.join(root, folder))) {
      const rel = posix(path.relative(root, abs));
      try {
        const data = fs.readFileSync(abs);
        files[rel] = { hash: sha(data), ...(BASELINE.test(rel) ? { issues: data.toString('utf8').split('\n').filter((l) => l.trim()).length } : {}) };
      } catch {
        /* gone between the listing and the read */
      }
    }
  }
  const file = configPath(root);
  let config = null;
  try {
    config = fs.readFileSync(file, 'utf8');
  } catch {
    /* no config yet */
  }
  return { root, configFile: posix(path.relative(root, file)), config, files };
}

const clip = (v) => {
  const s = JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
};
const plain = (v) => v === null || typeof v !== 'object';
const named = (list) => list.every((x) => x && typeof x.name === 'string') && new Set(list.map((x) => x.name)).size === list.length;

// One line per value that differs. Stacks and steps are matched by name, so removing a step reads as that step removed,
// not as every later step changed.
function diff(was, now, at, lines) {
  if (JSON.stringify(was) === JSON.stringify(now)) return;
  if (was === undefined || now === undefined) {
    lines.push(was === undefined ? `${at}: added ${clip(now)}` : `${at}: removed (was ${clip(was)})`);
    return;
  }
  if (Array.isArray(was) && Array.isArray(now)) {
    if ([...was, ...now].every(plain)) {
      const added = now.filter((v) => !was.includes(v));
      const removed = was.filter((v) => !now.includes(v));
      for (const v of added) lines.push(`${at}: + ${clip(v)}`);
      for (const v of removed) lines.push(`${at}: - ${clip(v)}`);
      if (!added.length && !removed.length) lines.push(`${at}: reordered`);
      return;
    }
    if (named(was) && named(now)) {
      for (const name of new Set([...was, ...now].map((x) => x.name))) diff(was.find((x) => x.name === name), now.find((x) => x.name === name), `${at}[${name}]`, lines);
      return;
    }
    for (let i = 0; i < Math.max(was.length, now.length); i++) diff(was[i], now[i], `${at}[${i}]`, lines);
    return;
  }
  if (!plain(was) && !plain(now) && !Array.isArray(was) && !Array.isArray(now)) {
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) diff(was[key], now[key], at ? `${at}.${key}` : key, lines);
    return;
  }
  lines.push(`${at}: ${clip(was)} → ${clip(now)}`);
}

function configChanges(was, now) {
  if (now === null) return ['removed'];
  if (was === null) return ['created'];
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const after = parse(now);
  if (after === undefined) return ['is no longer valid JSON, so no check can run'];
  const before = parse(was);
  if (before === undefined) return ['rewritten (it was not valid JSON when the turn began)'];
  const lines = [];
  diff(before, after, '', lines);
  const MAX = 8;
  return lines.length > MAX ? [...lines.slice(0, MAX), `… ${lines.length - MAX} more`] : lines; // [] when only the layout changed
}

const baselineChange = (was, now) =>
  !was
    ? `new baseline, ${now.issues} known issue(s)`
    : !now
      ? `baseline removed (it held ${was.issues} known issue(s))`
      : was.issues === now.issues
        ? `known issues replaced (still ${now.issues})`
        : `${was.issues} → ${now.issues} known issue(s)`;

// before: the snapshot the prompt hook took when the turn began. Returns [{ file, text, hash }].
export function findCheckChanges(before, after) {
  const found = [];
  if (before.config !== after.config) {
    const hash = after.config === null ? '' : sha(after.config);
    for (const text of configChanges(before.config, after.config)) found.push({ file: after.configFile, text: `${after.configFile}: ${text}`, hash });
  }
  for (const rel of [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort()) {
    const was = before.files[rel];
    const now = after.files[rel];
    if (was?.hash === now?.hash) continue;
    const what = BASELINE.test(rel) ? baselineChange(was, now) : !was ? 'added' : !now ? 'removed' : 'modified';
    found.push({ file: rel, text: `${rel}: ${what}`, hash: now?.hash || '' });
  }
  return found;
}

// The content hash is part of it: a second, different change to the same file is a new finding.
export const signature = (findings) =>
  findings
    .map((f) => `${f.text}|${f.hash}`)
    .sort()
    .join('\n');

export function formatCheckChanges(findings) {
  return [
    'Check guard: this turn changed what the checks verify.',
    ...findings.slice(0, 12).map((f) => `  ${f.text}`),
    ...(findings.length > 12 ? [`  … ${findings.length - 12} more`] : []),
    'Put it back unless the user asked for this change. If they did, say so in one sentence and name what changed.',
    'Never switch a step off, widen an ignore or allow list, or record failures in a baseline to make checks pass.',
  ].join('\n');
}
