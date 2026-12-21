import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { PRICES, WEB_SEARCH_USD, normalizeModel } from '../scripts/usage-lib.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const FIELDS = ['in', 'read', 'w5m', 'w1h', 'out'];

// Public API equivalents, not subscription charges. Published Haiku 5.5 prices change for the *whole request* above 100k
// input tokens.
function ratesOf(name, tokens, fast = false, scale = 1) {
  const base = PRICES[name] ?? ({
    'claude-haiku-5-5': { in: 0.1, read: 0.01, w5m: 0.125, w1h: 0.2, out: 0.5 },
    'claude-sonnet-5-5': { in: 2, read: 0.1, w5m: 2.5, w1h: 4, out: 10 },
  })[name];
  const rates = fast ? base?.fast : base;
  if (name === 'claude-haiku-5-5' && tokens.input + tokens.cache.read + tokens.cache.write > 100000) scale *= 5;
  return rates && FIELDS.every(k => Number.isFinite(rates[k])) ? Object.fromEntries(FIELDS.map(k => [k, rates[k] * scale])) : undefined;
}

// A request whose line in Claude Code's log is missing is priced by its model's name — "opus 5.5" is claude-opus-5-5 — with
// every cache write at the one-hour rate, the dearer of the two.
export function estimatedDetails(name, tokens) {
  if (!name || !tokens) return;
  const model = 'claude-' + name.replace(/ · .*$/, '').trim().replace(/[\s.]+/g, '-');
  const rates = ratesOf(model, tokens);
  return rates && { model, one: tokens.cache.write, five: 0, rates };
}

// Only inspect the exact native JSONL referenced by a new OpenCode receipt.
// Never enumerate requests to add to totals: history and token counts are OpenCode's.
export async function claudeDetails(requests, directory = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')) {
  const wanted = new Map(), hits = new Map();
  for (const r of requests) for (const ref of r.refs ?? []) {
    if (!uuid.test(ref.sessionID) || !uuid.test(ref.messageID)) continue;
    if (!wanted.has(ref.sessionID)) wanted.set(ref.sessionID, new Map());
    wanted.get(ref.sessionID).set(ref.messageID, r.id);
  }
  if (!wanted.size) return {};
  const dirs = await fs.promises.readdir(directory, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  for (const [sid, ids] of wanted) {
    for (const d of dirs.filter(d => d.isDirectory())) {
      const file = path.join(directory, d.name, `${sid}.jsonl`);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const stream = fs.createReadStream(file);
      try {
        for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
          if (!line.includes('"assistant"')) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          const owner = ids.get(row.uuid);
          if (!owner || row.type !== 'assistant' || row.sessionId !== sid || !row.message?.usage) continue;
          const key = row.requestId ?? row.message.id ?? row.uuid;
          if (!hits.has(owner)) hits.set(owner, new Map());
          hits.get(owner).set(key, { name: normalizeModel(row.message.model), u: row.message.usage,
            miss: row.message.prompt_cache?.miss_recache_tokens ?? row.prompt_cache?.miss_recache_tokens,
            reason: row.message.diagnostics?.cache_miss_reason?.type });
        }
      } finally { stream.destroy(); }
    }
  }
  const result = {};
  for (const r of requests) {
    const records = hits.get(r.id);
    if (records?.size !== 1) continue; // An aggregate with several internal calls has no unique write price.
    const [{ name, u, miss, reason }] = records.values();
    const t = r.tokens;
    if (!t || u.input_tokens !== t.input || u.cache_read_input_tokens !== t.cache.read ||
      u.cache_creation_input_tokens !== t.cache.write || u.output_tokens !== t.output + t.reasoning) continue;
    const one = u.cache_creation?.ephemeral_1h_input_tokens ?? 0, five = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
    if (one + five !== t.cache.write) continue;
    const rates = ratesOf(name, t, u.speed === 'fast', u.inference_geo === 'us' ? 1.1 : 1);
    const searches = u.server_tool_use?.web_search_requests;
    result[r.id] = { model: name, one, five,
      ...(Number.isInteger(searches) && searches > 0 ? { searchUSD: searches * WEB_SEARCH_USD } : {}),
      ...(Number.isInteger(miss) && miss > 0 && miss <= one + five ? { miss, reason } : {}),
      ...(rates ? { rates } : {}) };
  }
  return result;
}
