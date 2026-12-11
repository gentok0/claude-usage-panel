// One immutable boundary between the Claude Code window/archive and the OpenCode
// ledger. Keep the two legacy inputs separate: period filters use the window,
// while "all time" overlays the window on the monthly archives.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { mergeThreads } from './archive.mjs';

const month = /^\d{4}-\d{2}\.json$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const optional = file => fs.lstatSync(file, { throwIfNoEntry: false });

function sourceFiles(root) {
  const files = [];
  function add(relative) {
    if (!optional(path.join(root, relative))?.isFile()) throw new Error(`Не обычный файл панели: ${relative}`);
    files.push(relative);
  }
  if (optional(path.join(root, 'dashboard.json'))) add('dashboard.json');
  const archive = path.join(root, 'archive');
  if (optional(archive)) {
    if (!fs.lstatSync(archive).isDirectory()) throw new Error('archive должен быть каталогом');
    for (const name of fs.readdirSync(archive)) if (month.test(name)) add(`archive/${name}`);
    function walk(relative) {
      for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
        const key = `${relative}/${entry.name}`;
        if (entry.isDirectory()) walk(key); else add(key);
      }
    }
    const attachments = optional(path.join(archive, 'files'));
    if (attachments) {
      if (!attachments.isDirectory()) throw new Error('archive/files должен быть каталогом');
      walk('archive/files');
    }
  }
  return files.sort();
}

function readData(root) {
  const names = sourceFiles(root);
  const dashboard = names.includes('dashboard.json') ? load(path.join(root, 'dashboard.json')) : { threads: [] };
  const archived = names.filter(n => n.startsWith('archive/') && month.test(n.slice(8)))
    .flatMap(n => {
      const { threads } = load(path.join(root, n));
      if (!Array.isArray(threads)) throw new Error(`Нет списка тредов в ${n}`);
      return threads;
    });
  if (!Array.isArray(dashboard.threads)) throw new Error('Нет списка тредов в dashboard.json');
  for (const t of [...archived, ...dashboard.threads]) {
    if (typeof t.id !== 'string' || !Array.isArray(t.turns)) throw new Error('Повреждена строка исторического треда');
  }
  return { dashboard, archived };
}

function counts({ dashboard, archived }) {
  const all = mergeThreads([...archived, ...dashboard.threads]);
  const turns = all.flatMap(t => t.turns);
  return {
    windowThreads: dashboard.threads.length, threads: all.length, turns: turns.length,
    requests: turns.reduce((n, t) => n + (t.requests ?? 0), 0),
    usd: turns.reduce((n, t) => n + (t.usd ?? 0), 0),
  };
}

export function verifySnapshot(directory) {
  const record = load(path.join(directory, 'snapshot.json'));
  if (record.version !== 1) throw new Error('Неизвестный формат снимка панели');
  const names = sourceFiles(directory);
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(record.files).sort())) throw new Error('Изменился состав снимка панели');
  for (const f of names) {
    if (hash(fs.readFileSync(path.join(directory, f))) !== record.files[f]) throw new Error(`Не совпала контрольная сумма ${f}`);
  }
  if (JSON.stringify(counts(readData(directory))) !== JSON.stringify(record.totals)) throw new Error('Не совпали итоги исторической панели');
  return record;
}

export function captureSnapshot(source, destination) {
  const target = path.resolve(destination);
  if (optional(target)) return verifySnapshot(target);
  const from = fs.realpathSync(source);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const actualTarget = path.join(fs.realpathSync(path.dirname(target)), path.basename(target));
  const relation = path.relative(from, actualTarget);
  if (!relation || (!relation.startsWith(`..${path.sep}`) && !path.isAbsolute(relation))) throw new Error('Снимок должен находиться вне старого хранилища');
  const stage = fs.mkdtempSync(path.join(path.dirname(target), '.usage-snapshot-'));
  try {
    const names = sourceFiles(from);
    if (!names.some(n => n === 'dashboard.json' || month.test(n.slice(8)))) throw new Error('В источнике нет данных прежней панели');
    const files = {};
    for (const name of names) {
      const bytes = fs.readFileSync(path.join(from, name));
      const file = path.join(stage, name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      files[name] = hash(bytes);
    }
    // The old extension may be updating the window during capture. Never publish
    // a mixture as a successful snapshot. A retry starts afresh in its own stage.
    if (JSON.stringify(names) !== JSON.stringify(sourceFiles(from))
      || names.some(name => hash(fs.readFileSync(path.join(from, name))) !== files[name])) {
      throw new Error('Старая панель изменилась во время снимка; повторите после окончания хода');
    }
    const record = { version: 1, capturedAt: new Date().toISOString(), files, totals: counts(readData(stage)) };
    fs.writeFileSync(path.join(stage, 'snapshot.json'), JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    verifySnapshot(stage);
    try { fs.renameSync(stage, target); }
    catch (e) {
      // Another capture won the race: the first successfully published boundary wins.
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(e.code) || !optional(target)) throw e;
      return verifySnapshot(target);
    }
    return record;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

export function readLegacySnapshot(directory) {
  verifySnapshot(directory);
  const { dashboard, archived } = readData(directory);
  // Keep old prompts, captions, accounting and child breakdowns verbatim. Only
  // the local paths used to open embedded attachments move with the snapshot.
  const files = new Set(sourceFiles(directory).filter(name => name.startsWith('archive/files/')));
  function rebase(items) {
    for (const file of items ?? []) {
      if (typeof file.path !== 'string') continue;
      const normalized = file.path.replaceAll('\\', '/');
      const start = normalized.toLowerCase().lastIndexOf('/archive/files/');
      if (start < 0) continue;
      const key = 'archive/files/' + normalized.slice(start + '/archive/files/'.length);
      if (files.has(key)) file.path = path.join(directory, key);
    }
  }
  for (const row of [...dashboard.threads, ...archived]) for (const turn of row.turns) {
    rebase(turn.files);
    for (const followup of turn.followups ?? []) rebase(followup.files);
  }
  return { dashboard, archived };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [action, ...args] = process.argv.slice(2);
  try {
    let record;
    if (action === 'capture' && args.length === 2) record = captureSnapshot(...args);
    else if (action === 'verify' && args.length === 1) record = verifySnapshot(...args);
    else throw new Error('legacy-snapshot.mjs capture <старая папка панели> <новая папка> | verify <снимок>');
    console.log(JSON.stringify({ capturedAt: record.capturedAt, files: Object.keys(record.files).length, ...record.totals }, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
