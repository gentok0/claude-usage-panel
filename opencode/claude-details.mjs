import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { PRICES, WEB_SEARCH_USD, normalizeModel, isRealRequest, missCheck, tableSize } from '../scripts/usage-lib.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const FIELDS = ['in', 'read', 'w5m', 'w1h', 'out'];

// Public API equivalents, not subscription charges.
function ratesOf(name, tokens, fast = false, scale = 1) {
  const base = PRICES[name];
  const rates = fast ? base?.fast : base;
  if (base?.long && tokens.input + tokens.cache.read + tokens.cache.write > base.long.over) scale *= base.long.scale;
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
      // A miss is counted as the VS Code collector counts it: against the table of the journal's previous request.
      const misses = new Map();
      let table = 0;
      try {
        for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
          if (!line.includes('"assistant"')) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (row.type !== 'assistant' || !row.message?.usage) continue;
          const key = row.requestId ?? row.message.id ?? row.uuid;
          if (isRealRequest(row) && !misses.has(key)) {
            misses.set(key, missCheck(table, row.message.usage));
            table = tableSize(row.message.usage);
          }
          const owner = ids.get(row.uuid);
          if (!owner || row.sessionId !== sid) continue;
          if (!hits.has(owner)) hits.set(owner, new Map());
          hits.get(owner).set(key, { name: normalizeModel(row.message.model), u: row.message.usage,
            miss: misses.get(key), reason: row.message.diagnostics?.cache_miss_reason?.type });
        }
      } finally { stream.destroy(); }
    }
  }
  const result = {};
  for (const r of requests) {
    const records = [...(hits.get(r.id)?.values() ?? [])];
    const t = r.tokens;
    if (!records.length || !t) continue;
    // OpenCode reports a step of several calls by its last call's prompt and the output of all of them.
    const last = records.at(-1).u, output = records.reduce((n, x) => n + x.u.output_tokens, 0);
    if (last.input_tokens !== t.input || last.cache_read_input_tokens !== t.cache.read ||
      last.cache_creation_input_tokens !== t.cache.write || output !== t.output + t.reasoning) continue;
    const calls = records.map(({ name, u, miss, reason }) => {
      const one = u.cache_creation?.ephemeral_1h_input_tokens ?? 0, five = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
      if (one + five !== u.cache_creation_input_tokens) return null;
      const thinking = u.output_tokens_details?.thinking_tokens ?? 0;
      const tokens = { input: u.input_tokens, cache: { read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens },
        output: u.output_tokens - thinking, reasoning: thinking };
      const rates = ratesOf(name, tokens, u.speed === 'fast', u.inference_geo === 'us' ? 1.1 : 1);
      const searches = u.server_tool_use?.web_search_requests;
      return { model: name, tokens, one, five,
        ...(Number.isInteger(searches) && searches > 0 ? { searchUSD: searches * WEB_SEARCH_USD } : {}),
        ...(Number.isInteger(miss) && miss > 0 && miss <= one + five ? { miss, reason } : {}),
        ...(rates ? { rates } : {}) };
    });
    if (calls.includes(null)) continue;
    // One call is the step itself, priced by OpenCode's counters; several are priced each by its own.
    result[r.id] = calls.length === 1 ? (({ tokens, ...call }) => call)(calls[0]) : { model: calls.at(-1).model, calls };
  }
  return result;
}
