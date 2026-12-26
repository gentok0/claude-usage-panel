// Shared token/price logic for the status line and the summary report.
// Prices: https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-26).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';

const OPUS = { in: 5, w5m: 6.25, w1h: 10, read: 0.5, out: 25 };
const OPUS_FAST = { in: 10, w5m: 12.5, w1h: 20, read: 1, out: 50 };
// Opus 5.6 and 5.5 read their cache at 0.05x input, not the usual 0.1x.
const OPUS_55 = { in: 4, w5m: 5, w1h: 8, read: 0.2, out: 20 };
const OPUS_55_FAST = { in: 8, w5m: 10, w1h: 16, read: 0.4, out: 40 };
const FABLE_52 = { in: 8, w5m: 10, w1h: 16, read: 0.2, out: 40 };
const FABLE_52_FAST = { in: 16, w5m: 20, w1h: 32, read: 0.4, out: 80 };
const FABLE_51 = { in: 10, w5m: 12.5, w1h: 20, read: 0.25, out: 50 };
const FABLE_5 = { in: 10, w5m: 12.5, w1h: 20, read: 1, out: 50 };

const DEFAULT_PRICES = {
  'claude-opus-5-6': { ...OPUS_55, fast: OPUS_55_FAST },
  'claude-opus-5-5': { ...OPUS_55, fast: OPUS_55_FAST },
  'claude-opus-5': { ...OPUS, fast: OPUS_FAST },
  'claude-opus-4-8': { ...OPUS, fast: OPUS_FAST },
  'claude-opus-4-7': OPUS,
  'claude-opus-4-6': OPUS,
  'claude-opus-4-5': OPUS,
  'claude-fable-5-2': { ...FABLE_52, fast: FABLE_52_FAST },
  'claude-fable-5-1': FABLE_51,
  'claude-mythos-5-1': FABLE_51,
  'claude-fable-5': FABLE_5,
  'claude-mythos-5': FABLE_5,
  'claude-sonnet-5-6': { in: 2, w5m: 2.5, w1h: 4, read: 0.1, out: 10 },
  'claude-sonnet-5-5': { in: 2, w5m: 2.5, w1h: 4, read: 0.1, out: 10 },
  'claude-sonnet-5': { in: 2, w5m: 2.5, w1h: 4, read: 0.2, out: 10 },
  'claude-sonnet-4-6': { in: 3, w5m: 3.75, w1h: 6, read: 0.3, out: 15 },
  'claude-sonnet-4-5': { in: 3, w5m: 3.75, w1h: 6, read: 0.3, out: 15 },
  // Over 100 000 prompt tokens — input with cache reads and writes — the whole request pays five times these rates.
  'claude-haiku-5-5': { in: 0.1, w5m: 0.125, w1h: 0.2, read: 0.01, out: 0.5, long: { over: 100000, scale: 5 } },
  'claude-haiku-4-5': { in: 1, w5m: 1.25, w1h: 2, read: 0.1, out: 5 },
};

export const WEB_SEARCH_USD = 0.01; // $10 per 1000 searches
const DEFAULT_CHECKED = '2026-12-26';

// Rates are data, not code: prices.json in the plugin data directory replaces individual
// rows and `multiplier` applies a flat contracted discount, so refreshing them is one file
// instead of a release. Missing or broken file -> built-in table.
function readPricesFile() {
  const dirs = [
    process.env.CLAUDE_PLUGIN_DATA,
    process.env.CLAUDE_USAGE_DIR,
    path.join(os.homedir(), '.claude', 'usage-counter'),
  ].filter(Boolean);
  for (const dir of dirs) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'prices.json'), 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    } catch {
      /* not here, try the next one */
    }
  }
  return null;
}

function scaleRates(rates, k) {
  const out = {};
  for (const [field, value] of Object.entries(rates)) {
    out[field] = field === 'fast' ? scaleRates(value, k) : typeof value === 'number' ? value * k : value;
  }
  return out;
}

function buildPrices() {
  const table = { ...DEFAULT_PRICES };
  const file = readPricesFile();
  if (!file) return { table, checked: DEFAULT_CHECKED };

  for (const [model, rates] of Object.entries(file.models || {})) {
    if (rates && typeof rates === 'object') table[model] = { ...table[model], ...rates };
  }
  const k = Number(file.multiplier);
  if (k > 0 && k !== 1) {
    for (const model of Object.keys(table)) table[model] = scaleRates(table[model], k);
  }
  return { table, checked: file.checked || DEFAULT_CHECKED };
}

const built = buildPrices();
export const PRICES = built.table;
export const PRICES_CHECKED = built.checked;

// Claude Code logs local operations as "<synthetic>" records with empty usage:
// they are not requests and must not become the model, the table or the last turn.
export function isRealRequest(rec) {
  const u = rec?.message?.usage;
  if (!u || rec.message.model === '<synthetic>') return false;
  return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
    + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0) > 0;
}

// "claude-opus-5[1m]", "claude-opus-5-20260401" -> "claude-opus-5"
export function normalizeModel(id) {
  if (!id) return 'unknown';
  return String(id)
    .toLowerCase()
    .replace(/\[.*?\]/g, '')
    .replace(/-\d{8}$/, '')
    .trim();
}

export function emptyTotals() {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite1h: 0,
    cacheWrite5m: 0,
    output: 0,
    thinking: 0,
    webSearch: 0,
    requests: 0,
    usd: 0,
    usdInput: 0,
    usdCacheRead: 0,
    usdCacheWrite1h: 0,
    usdCacheWrite5m: 0,
    usdOutput: 0,
    usdWebSearch: 0,
    usdThinking: 0,
    miss: 0,
    usdMiss: 0,
  };
}

export function addTotals(a, b) {
  for (const k of Object.keys(a)) a[k] += b[k] || 0;
  return a;
}

// One transcript record -> per-request totals with price applied.
export function priceRecord(usage, model, missTokens = 0) {
  const key = normalizeModel(model);
  const base = PRICES[key];
  const fast = usage.speed === 'fast';
  const p = base ? (fast && base.fast ? base.fast : base) : null;
  const prompt = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  const geo = (usage.inference_geo === 'us' ? 1.1 : 1) * (base?.long && prompt > base.long.over ? base.long.scale : 1);

  const cc = usage.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens ?? 0;
  const w5m = cc.ephemeral_5m_input_tokens ?? 0;
  // Older records carry only the combined field; treat it as 5m when unsplit.
  const wTotal = usage.cache_creation_input_tokens ?? 0;
  const w5mFinal = w1h + w5m === 0 ? wTotal : w5m;

  const t = {
    input: usage.input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite1h: w1h,
    cacheWrite5m: w5mFinal,
    output: usage.output_tokens ?? 0,
    thinking: usage.output_tokens_details?.thinking_tokens ?? 0,
    webSearch: usage.server_tool_use?.web_search_requests ?? 0,
    requests: 1,
    usd: 0,
    usdInput: 0,
    usdCacheRead: 0,
    usdCacheWrite1h: 0,
    usdCacheWrite5m: 0,
    usdOutput: 0,
    usdWebSearch: 0,
    usdThinking: 0,
    miss: missTokens,
    usdMiss: 0,
  };

  if (p) {
    const rate = (tokens, price) => (geo * tokens * price) / 1e6;
    t.usdInput = rate(t.input, p.in);
    t.usdCacheRead = rate(t.cacheRead, p.read);
    t.usdCacheWrite1h = rate(t.cacheWrite1h, p.w1h);
    t.usdCacheWrite5m = rate(t.cacheWrite5m, p.w5m);
    t.usdOutput = rate(t.output, p.out);
    // Размышления входят в ответ и стоят по его ставке; промах — запись переписанных токенов минус их чтение.
    t.usdThinking = rate(t.thinking, p.out);
    if (missTokens) t.usdMiss = t.usdCacheWrite1h + t.usdCacheWrite5m - rate(missTokens, p.read);
  }
  t.usdWebSearch = t.webSearch * WEB_SEARCH_USD;
  t.usd =
    t.usdInput +
    t.usdCacheRead +
    t.usdCacheWrite1h +
    t.usdCacheWrite5m +
    t.usdOutput +
    t.usdWebSearch;
  return t;
}

// Claude Code counts a request as a cache miss when it re-processed more than 5%
// and at least 2000 tokens of what it could have read from cache (docs: /docs/en/costs).
const MISS_SHARE = 0.05;
const MISS_MIN_TOKENS = 2000;

export function missCheck(prevTable, usage) {
  const couldRead = prevTable;
  if (!couldRead) return 0;
  const shortfall = couldRead - (usage.cache_read_input_tokens ?? 0);
  if (shortfall < MISS_MIN_TOKENS || shortfall < couldRead * MISS_SHARE) return 0;
  return usage.cache_creation_input_tokens ?? 0;
}

export function tableSize(usage) {
  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}

// Цена промаха у хода из старого архива, где её ещё не посчитал сборщик: разница средних ставок записи и чтения хода.
export function missUsdOf(totals, missTokens) {
  const written = totals.cacheWrite1h + totals.cacheWrite5m;
  if (!missTokens || !written) return 0;
  const write = (totals.usdCacheWrite1h + totals.usdCacheWrite5m) / written;
  const read = totals.cacheRead ? totals.usdCacheRead / totals.cacheRead : 0;
  return missTokens * (write - read);
}

// Деньги размышлений и промаха сборщик считает в каждом запросе по ставкам его модели, поэтому они точны и у хода из запросов
// разных моделей — например, исполнителя и приёмщика. У хода из старого архива этих полей нет: там средняя ставка хода.
export const thinkingUsdOf = (t) => (typeof t.usdThinking === 'number' ? t.usdThinking : t.output ? (t.usdOutput * t.thinking) / t.output : 0);
export const turnMissUsd = (t, missTokens) => (typeof t.usdMiss === 'number' ? t.usdMiss : missUsdOf(t, missTokens));

// Причины промаха кэша, которые называет сборщик; панель держит у себя те же слова.
export const MISS_CAUSES = {
  media: 'клиент вырезал старые картинки',
  history: 'клиент изменил старую переписку',
  'pause-5m': 'пауза дольше 5 минут — кэш истёк',
  'pause-1h': 'пауза дольше часа — кэш истёк',
  model: 'сменилась модель',
  setup: 'изменился системный промпт или инструменты',
  unknown: 'причина не определена',
};

// Scan JSONL text, deduplicating by requestId; seen is a Set carried across calls.
// Returns the last priced record so callers can show the cost of one request.
export function scanTranscript(text, seen, byModel, ctx) {
  let last = null;
  for (const line of text.split('\n')) {
    if (!line || line.charCodeAt(0) !== 123 /* { */) continue;
    if (!line.includes('"usage"')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRealRequest(rec)) continue;
    const usage = rec.message.usage;
    const id = rec.requestId || rec.uuid;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const model = normalizeModel(rec.message.model);
    if (!byModel[model]) byModel[model] = emptyTotals();
    const miss = ctx ? missCheck(ctx.prevTable, usage) : 0;
    const priced = priceRecord(usage, rec.message.model, miss);
    if (ctx) {
      priced.missTokens = miss;
      ctx.prevTable = tableSize(usage);
      ctx.missTokens = (ctx.missTokens || 0) + miss;
    }
    addTotals(byModel[model], priced);
    last = priced;
  }
  return { byModel, last };
}

export function sumModels(byModel) {
  const out = emptyTotals();
  for (const m of Object.values(byModel)) addTotals(out, m);
  return out;
}

// Who sent a user record. Since client 2.1.229 a message a person typed carries origin.kind "human"
// and one a program sent carries turnOrigin "sdk"; what the client writes in the person's name itself —
// a safety-filter notice, a hook's refusal, a screenshot path — carries neither, and the summary after
// compaction, though it may carry turnOrigin "human", is marked isCompactSummary. true: a person or a
// program sent it; false: the client did; null: the journal has no marks, so the caller's list decides.
export const senderMarks = (text) => /"origin":\{"kind":"human"|"turnOrigin":"sdk"/.test(text);
export function sentByPerson(rec, marks) {
  const [a = 0, b = 0, c = 0] = String(rec.version || '').split('.').map(Number);
  if (!marks || a * 1e6 + b * 1e3 + c < 2001229) return null;
  return !rec.isCompactSummary && (rec.origin?.kind === 'human' || rec.turnOrigin === 'sdk');
}

// The client names a project's journal folder after the project's path: every character other than a
// Latin letter or digit becomes "-", and a name longer than 200 characters is cut and given a hash.
const foldCase = (s) => (process.platform === 'linux' ? s : s.toLowerCase());
export function namesJournalDir(name, dir) {
  const encoded = foldCase(String(dir).replace(/[^a-zA-Z0-9]/g, '-'));
  const n = foldCase(String(name));
  return encoded.length <= 200 ? n === encoded : n.startsWith(`${encoded.slice(0, 200)}-`);
}

// A project's journal folder, or null. By name first — for the path as given and for its real path,
// which is what the client sees on macOS, each with «й» and «ё» spelled as one character and as two:
// macOS hands out the spelling the folder was created with. Then by the working folder written in the
// journals themselves, so the folder is found whatever the client's naming turns out to be.
export function journalDirOf(dir, root = path.join(os.homedir(), '.claude', 'projects')) {
  const given = [String(dir)];
  try { given.push(fs.realpathSync(String(dir))); } catch {}
  const wants = given.flatMap((w) => [w.normalize('NFC'), w.normalize('NFD')]);
  let names;
  try { names = fs.readdirSync(root).filter((n) => fs.statSync(path.join(root, n)).isDirectory()); } catch { return null; }
  const named = names.find((n) => wants.some((w) => namesJournalDir(n, w)));
  if (named) return path.join(root, named);
  const same = (a, b) => foldCase(a.normalize('NFC')) === foldCase(b.normalize('NFC'));
  for (const n of names) {
    let cwd = null;
    for (const f of fs.readdirSync(path.join(root, n))) if (!cwd && f.endsWith('.jsonl')) cwd = firstCwd(path.join(root, n, f));
    if (cwd && wants.some((w) => same(w, cwd))) return path.join(root, n);
  }
  return null;
}

// The working folder sits in the first record that has one, after that record's message, and a first
// message with pictures runs to megabytes: the journal is read on until the field turns up.
function firstCwd(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const chunk = Buffer.alloc(65536);
    const decoder = new StringDecoder('utf8');
    let text = '';
    for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      text = text.slice(-65536) + decoder.write(chunk.subarray(0, n));
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(text);
      if (m) return JSON.parse(`"${m[1]}"`);
    }
    return null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Сессии, запущенные по делу треда: программа, которая запускает отдельный `claude -p` для треда — например, проверка в хуке
// конца хода, — до запуска кладёт файл <папка журналов проекта>/<номер треда>/children/<номер сессии>.json с полем turn —
// номером записи, открывшей ход. Такая сессия — не тред, а часть этого хода. Номер сессии → { parent, turn }.
export function childSessions(projectDir) {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(projectDir, { withFileTypes: true }); } catch { return out; }
  for (const d of names) {
    if (!d.isDirectory()) continue;
    const dir = path.join(projectDir, d.name, 'children');
    let kids = [];
    try { kids = fs.readdirSync(dir); } catch { continue; }
    for (const k of kids.filter((n) => n.endsWith('.json'))) {
      let link = {};
      try { link = JSON.parse(fs.readFileSync(path.join(dir, k), 'utf8')); } catch { /* связь без номера хода: ход найдётся по времени */ }
      out.set(k.slice(0, -5), { parent: d.name, turn: typeof link.turn === 'string' ? link.turn : null });
    }
  }
  return out;
}

// The same folder without creating it: a reader must leave no trace on disk.
export const cacheRoot = () => process.env.CLAUDE_USAGE_DIR || path.join(os.homedir(), '.claude', 'usage-counter');

export function cacheDir() {
  const dir = cacheRoot();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function fmtTokens(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'K';
  return String(n);
}

export function fmtUsd(n) {
  return (
    '$' + (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2))
  );
}
