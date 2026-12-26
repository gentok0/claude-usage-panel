const { missCheck } = require('../scripts/miss.cjs');

// Project native OpenCode receipts onto the existing table's contract. The old
// table expects output INCLUDING thinking. OpenCode reports the two separately.
const iso = n => new Date(n).toISOString();
const modelKey = ref => ref && `${ref.providerID}/${ref.id}`;
const projectName = dir => dir.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || dir;
const pathKey = dir => dir.replaceAll('\\', '/').normalize('NFC');
const articles = ['input', 'cacheRead', 'cacheWrite1h', 'cacheWrite5m', 'cacheWriteUnknown', 'output', 'thinking',
  'usdInput', 'usdCacheRead', 'usdCacheWrite1h', 'usdCacheWrite5m', 'usdCacheWriteUnknown', 'usdOutput', 'usdThinking', 'usdMiss', 'usd', 'requests'];
const totals = () => Object.fromEntries(articles.map(k => [k, 0]));
const add = (a, b) => { for (const k of articles) a[k] += b[k] ?? 0; };

// API-equivalent Standard USD, not a ChatGPT subscription debit. Rates and the long-context threshold from the model pages:
// https://developers.openai.com/api/docs/models/gpt-6.2-astra , …/gpt-6.3-astra , …/gpt-6.2-sol ; write — 30 minutes.
// Without a TTL breakdown its separately reported writes cannot be priced this way.
const astra = [
  { input: 8, output: 40, cache: { read: 0.4, write: 10 } },
  { tier: { type: 'context', size: 272000 }, input: 16, output: 60, cache: { read: 0.8, write: 20 } },
];
const sol = [
  { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } },
  { tier: { type: 'context', size: 272000 }, input: 4, output: 15, cache: { read: 0.2, write: 5 } },
];
// What the panel knows about a provider, in one place; the judge's own table of providers reads the first two from here.
// `plan` — the subscription the line of percentages names, null for a provider paid by key; `cacheLife` — how long the provider keeps a prompt cached when its receipt does not say: the user's figure for every calculation;
// `rates` — the rates of models whose catalog has none; `journal` — each answer has its line in Claude Code's log.
const providers = {
  'claude-agent': { plan: 'Claude', cacheLife: 60 * 60e3, journal: true },
  openai: { plan: 'ChatGPT', cacheLife: 30 * 60e3, rates: { 'gpt-6.2-astra': astra, 'gpt-6.3-astra': astra, 'gpt-6.2-sol': sol } },
  anthropic: { plan: null, cacheLife: 60 * 60e3 },
};
const ratesOf = ref => providers[ref?.providerID]?.rates?.[ref.id];
// The table's denominator, as in Claude Code: about 967K of a million-token window, the window itself for a smaller one.
const compactAt = limit => (limit >= 1000000 ? 967000 : limit);
// A model under a name without a version — Claude Agent's "opus" — is named as its request in Claude Code's log says,
// "claude-opus-5-5" as "opus 5.5", else as the provider's catalog names it.
const claudeName = id => id?.replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-(\d+)$/, ' $1');
const labelOf = (receipt, model) => receipt.name ?? claudeName(receipt.claude?.model)
  ?? (/\d/.test(receipt.model.id) ? receipt.model.id : model?.name?.toLowerCase().replace(/^claude /, '') ?? receipt.model.id);

// Why a request missed the cache, as far as OpenCode's own records tell: the table's words for it are the VS Code collector's.
function missCause(before, receipt, input) {
  const life = providers[receipt.model.providerID]?.cacheLife, server = receipt.claude?.reason;
  if (server === 'model_changed' || before && modelKey(before.model) !== modelKey(receipt.model)) return 'model';
  if (['system_changed', 'tools_changed'].includes(server)) return 'setup';
  if (life && before && receipt.started - before.at > life) return life >= 3600e3 ? 'pause-1h' : 'pause-30m';
  if (['messages_changed', 'previous_message_not_found'].includes(server) || before && input < before.table) return 'history';
  return 'unknown';
}

function price(receipt, model, overrides) {
  const calls = receipt.claude?.calls;
  if (calls) {
    // A step of several calls: each is priced as the request it was; the table is the step's, its last call's prompt.
    const parts = calls.map(call => price({ ...receipt, tokens: call.tokens, cost: undefined, claude: call }, model, overrides));
    const t = totals();
    for (const p of parts) add(t, p.t);
    t.requests = 1;
    const u = receipt.tokens;
    return { t, input: u.input + u.cache.read + u.cache.write, unreported: false,
      totalUnknown: parts.some(p => p.totalUnknown), articlesUnknown: parts.some(p => p.articlesUnknown) };
  }
  const u = receipt.tokens;
  const input = u.input + u.cache.read + u.cache.write;
  const key = modelKey(receipt.model);
  const standard = !receipt.serviceTier || ['default', 'standard'].includes(receipt.serviceTier);
  const equivalent = !u.cache.write && standard ? ratesOf(receipt.model) ?? [] : [];
  const catalog = receipt.rates?.length ? receipt.rates : model?.cost;
  const published = standard && catalog?.some(r => r.input > 0 || r.output > 0 || r.cache?.read > 0 || r.cache?.write > 0);
  const configured = overrides[key] ?? (published ? catalog : equivalent);
  const rates = Array.isArray(configured) ? configured.filter(r => r &&
    [r.input, r.output, r.cache?.read, r.cache?.write].every(n => Number.isFinite(n) && n >= 0)) : [];
  const tier = rates.filter(r => r.tier?.type === 'context' && input > r.tier.size).sort((a, b) => b.tier.size - a.tier.size)[0] ??
    rates.find(r => !r.tier);
  // The ChatGPT sign-in reports no cache writes, while the API writes the uncached part of every prompt of 1024+ tokens.
  const unreported = configured === equivalent && equivalent.length > 0 && input >= 1024;
  const t = totals();
  Object.assign(t, { input: unreported ? 0 : u.input, cacheRead: u.cache.read, cacheWriteUnknown: unreported ? u.input : u.cache.write,
    thinking: u.reasoning, output: u.output + u.reasoning, requests: 1 });
  const details = receipt.claude;
  const split = details && details.one + details.five === u.cache.write;
  if (split) Object.assign(t, { cacheWriteUnknown: 0, cacheWrite1h: details.one, cacheWrite5m: details.five });
  const detailed = split && !overrides[key] && details.rates;
  if (detailed) {
    Object.assign(t, { usdInput: u.input * details.rates.in / 1e6, usdCacheRead: u.cache.read * details.rates.read / 1e6,
      usdCacheWrite1h: details.one * details.rates.w1h / 1e6, usdCacheWrite5m: details.five * details.rates.w5m / 1e6,
      usdOutput: t.output * details.rates.out / 1e6, usdThinking: t.thinking * details.rates.out / 1e6 });
    t.usd = t.usdInput + t.usdCacheRead + t.usdCacheWrite1h + t.usdCacheWrite5m + t.usdOutput;
  } else if (tier) {
    t.usdInput = t.input * tier.input / 1e6;
    t.usdCacheRead = t.cacheRead * tier.cache.read / 1e6;
    t.usdCacheWrite1h = t.cacheWrite1h * tier.cache.write / 1e6;
    t.usdCacheWrite5m = t.cacheWrite5m * tier.cache.write / 1e6;
    t.usdCacheWriteUnknown = t.cacheWriteUnknown * tier.cache.write / 1e6;
    t.usdOutput = t.output * tier.output / 1e6;
    t.usdThinking = t.thinking * tier.output / 1e6;
    t.usd = t.usdInput + t.usdCacheRead + t.usdCacheWrite1h + t.usdCacheWrite5m + t.usdCacheWriteUnknown + t.usdOutput;
  }
  // A miss is priced by its own request's rates: two models of one turn have different ones.
  const read = detailed ? details.rates.read : tier?.cache.read;
  const miss = details ? details.miss : receipt.miss;
  // What was not read was written, or taken as plain input where the provider tells of no writes.
  if (miss && Number.isFinite(read)) t.usdMiss = (t.usdCacheWrite1h + t.usdCacheWrite5m + t.usdCacheWriteUnknown || t.usdInput) - miss * read / 1e6;
  t.usd += details?.searchUSD ?? 0;
  // A positive source amount wins for the total. Never invent its breakdown.
  const different = Number.isFinite(receipt.cost) && receipt.cost > 0 && Math.abs(receipt.cost - t.usd) > 1e-8;
  if (different) t.usd = receipt.cost;
  const known = Boolean(tier || detailed);
  return { t, input, unreported, tier: detailed ? undefined : tier,
    totalUnknown: !known && !(receipt.cost > 0), articlesUnknown: !known || different };
}

function projectSession(info, messages, extra, { cutoff = 0, rates = {}, models = new Map(), details = {} } = {}) {
  const turns = [], owners = new Map(), seen = new Set(), unpriced = {}, cacheWindows = new Map(), reviews = new Map(), caches = new Map();
  let turn, idle = true;
  const filesOf = m => (m.files ?? []).map((f, index) => ({
    path: `opencode-attachment:${encodeURIComponent(info.id)}:${encodeURIComponent(m.id)}:${index}`, label: f.name ?? f.mime, media: f.mime,
  }));
  const open = m => {
    const text = m.text ?? m.description ?? '';
    const title = text.trim().split('\n').find(Boolean) || 'Служебный ход';
    const item = { uuid: m.id, at: iso(m.time.created), text: title, full: text, usd: 0, requests: 0,
      totals: totals(), tools: {}, files: filesOf(m), cacheTtlMs: null, table: 0 };
    turns.push(item);
    return item;
  };
  function apply(owner, receipt) {
    const key = `${receipt.sessionID}:${receipt.id}`;
    if (!receipt.tokens || seen.has(key) || receipt.at < cutoff || !owner) return;
    seen.add(key);
    const u = receipt.tokens;
    if (u.input + u.output + u.reasoning + u.cache.read + u.cache.write === 0) return;
    const name = modelKey(receipt.model);
    const model = models.get(name);
    // A miss is counted against the provider's previous request of the same session. Claude Code's log counts it request by request;
    // without the log OpenCode's counters do, and a sign-in that reports no cache writes wrote what it did not read.
    const cache = `${receipt.sessionID}:${receipt.model.providerID}`, before = caches.get(cache), table = u.input + u.cache.read + u.cache.write;
    if (!receipt.claude) receipt.miss = missCheck(before?.table, { cache_read_input_tokens: u.cache.read, cache_creation_input_tokens: u.cache.write || u.input });
    // After a compaction the next request carries a new, short history: nothing of the old one could be read.
    if (receipt.compaction) caches.delete(cache);
    else caches.set(cache, { table, at: receipt.at, model: receipt.model });
    const priced = price(receipt, model, rates);
    let actor = owner;
    if (receipt.role === 'reviewer') {
      actor = owner.children ??= { totals: totals(), usd: 0, requests: 0, tools: {} };
      owner.partialEntry = true;
      // Every review is a new session: its first request reads the instructions and the thread anew.
      const first = reviews.get(receipt.sessionID);
      if (!first || receipt.at < first.at) reviews.set(receipt.sessionID, { at: receipt.at, tokens: priced.input, known: !priced.totalUnknown,
        usd: priced.t.usdInput + priced.t.usdCacheRead + priced.t.usdCacheWrite1h + priced.t.usdCacheWrite5m + priced.t.usdCacheWriteUnknown });
    }
    for (const dest of new Set([owner, actor])) {
      add(dest.totals, priced.t);
      dest.usd += priced.t.usd;
      dest.requests++;
      dest.unknownPrice ||= priced.totalUnknown;
      dest.totals.unknownArticles ||= priced.articlesUnknown;
      for (const tool of receipt.tools ?? []) dest.tools[tool] = (dest.tools[tool] ?? 0) + 1;
    }
    if (!actor.lastAt || iso(receipt.at) >= actor.lastAt) {
      const size = receipt.inputLimit ?? model?.limit?.input ?? model?.limit?.context ?? null;
      Object.assign(actor, { lastAt: iso(receipt.at), model: labelOf(receipt, model), effort: receipt.model.variant ?? '', table: priced.input,
        compactAt: size ? compactAt(size) : null, contextSize: size });
      if (actor === owner) {
        // A step of several calls entered the cache as its last call did.
        const key = `${receipt.sessionID}:${name}`, d = receipt.claude?.calls?.at(-1) ?? receipt.claude;
        if (u.cache.write) {
          const ttl = d?.one === u.cache.write ? 3600000 : d?.five === u.cache.write ? 300000 : null;
          cacheWindows.set(key, ttl);
        }
        actor.cacheTtlMs = cacheWindows.get(key) ?? providers[receipt.model.providerID]?.cacheLife ?? null;
        if (actor.cacheTtlMs && d?.rates && !rates[name]) {
          actor.entryLive = priced.input * d.rates.read / 1e6;
          actor.entryCold = priced.input * (actor.cacheTtlMs === 3600000 ? d.rates.w1h : d.rates.w5m) / 1e6;
        } else if (actor.cacheTtlMs && priced.tier && (!priced.tier.cache.write || priced.unreported)) {
          // A cold entry writes the table anew; without a cache write rate it pays the input rate.
          actor.entryLive = priced.input * priced.tier.cache.read / 1e6;
          actor.entryCold = priced.input * (priced.unreported ? priced.tier.cache.write : priced.tier.input) / 1e6;
        } else { delete actor.entryLive; delete actor.entryCold; }
      }
    }
    const missed = (receipt.claude?.calls ?? [receipt.claude ?? receipt]).reduce((n, d) => n + (d.miss || 0), 0);
    if (missed) for (const dest of new Set([owner, actor])) {
      dest.missTokens = (dest.missTokens ?? 0) + missed;
      const slot = (dest.missCauses ??= {})[missCause(before, receipt, table)] ??= { count: 0, tokens: 0, usd: 0 };
      slot.count++; slot.tokens += missed; slot.usd += priced.t.usdMiss;
    }
    if (priced.totalUnknown) unpriced[name] = (unpriced[name] ?? 0) + 1;
  }
  for (const m of messages) {
    // A line the judge left where a message went on to a new thread opens no turn: the message and its cost are there.
    if (m.metadata?.judgeSeed || m.metadata?.judgeMovedTo) continue;
    if (m.type === 'idle') { idle = true; continue; }
    if (m.type === 'user' || (m.type === 'synthetic' && m.metadata?.judgeAutomatic)) {
      if (idle || !turn) turn = open(m);
      else (turn.followups ??= []).push({ at: iso(m.time.created), full: m.text, files: filesOf(m) });
      owners.set(m.id, turn);
      idle = false;
      continue;
    }
    if (!['assistant', 'compaction'].includes(m.type) || !m.tokens || !m.model) continue;
    const at = m.time.completed ?? m.time.created;
    if (!turn && at >= cutoff) turn = open({ id: m.id, text: 'Служебный запрос OpenCode', time: m.time });
    apply(turn, { id: m.id, sessionID: info.id, model: m.model, at, started: m.time.created, compaction: m.type === 'compaction', tokens: m.tokens, cost: m.cost,
      serviceTier: m.native?.serviceTier ?? m.native?.openai?.serviceTier, claude: details[m.id], tools: (m.content ?? []).filter(p => p.type === 'tool').map(p => p.name) });
  }
  for (const receipt of [...extra].sort((a, b) => a.at - b.at)) apply(owners.get(receipt.publicTurn), receipt);
  const visible = turns.filter(t => t.requests || Date.parse(t.at) >= cutoff);
  if (!visible.length) return null;
  const newest = visible.at(-1), total = totals();
  for (const t of visible) add(total, t.totals);
  const dir = info.location.directory;
  // The next review costs about what the last one's first request did: the thread grows only by the new turn.
  const review = [...reviews.values()].sort((a, b) => b.at - a.at)[0];
  const childEntry = review?.known ? { prefix: 0, history: review.tokens, until: null, warm: review.usd, cold: review.usd, fresh: true } : undefined;
  return { thread: { source: 'opencode', id: info.id, dir, project: pathKey(dir), projectLabel: projectName(dir), title: info.title,
    firstAt: visible[0].at, lastAt: newest.lastAt ?? newest.at, table: newest.table, compactAt: newest.compactAt,
    turns: visible, totals: total, usd: total.usd, requests: total.requests, ...(childEntry ? { childEntry } : {}) }, unpriced };
}

// What the thread's next request pays to enter it, as the table's cache column shows it: the table read from the cache while the
// cache lives, written anew once it has expired; an old thread whose turns had a reviewer adds the next review's first request,
// and without the reviewer's price the sum is partial.
function entryOf(thread, now) {
  const turn = thread.turns.findLast(t => t.requests > 0);
  const until = !turn || turn.cacheTtlMs === null ? NaN : Date.parse(turn.lastAt || turn.at) + (turn.cacheTtlMs ?? 3600e3);
  if (!Number.isFinite(until)) return;
  const live = until > now, own = live ? turn.entryLive : turn.entryCold;
  if (own == null) return;
  const kid = thread.childEntry;
  return { usd: own + (kid ? (Date.parse(kid.until) > now ? kid.warm : kid.cold) : 0), live, until, partial: !!turn.partialEntry && !kid };
}

// What the table needs from a message of a deleted thread: its place in the turns, its text, its counters and the names of its tools.
const slim = m => ({ type: m.type, id: m.id, time: m.time, text: m.text, description: m.description,
  metadata: { judgeSeed: m.metadata?.judgeSeed, judgeAutomatic: m.metadata?.judgeAutomatic, judgeMovedTo: m.metadata?.judgeMovedTo },
  ...(m.files?.length ? { files: m.files.map(f => ({ name: f.name, mime: f.mime })) } : {}),
  ...(['assistant', 'compaction'].includes(m.type) ? { model: m.model, tokens: m.tokens, cost: m.cost,
    native: { serviceTier: m.native?.serviceTier ?? m.native?.openai?.serviceTier },
    content: (m.content ?? []).filter(p => p.type === 'tool').map(p => ({ type: 'tool', name: p.name })) } : {}) });
// The answers a Claude Code log has a line for, and the lines that detail their counters.
const claudeRequests = messages => messages.filter(m => providers[m.model?.providerID]?.journal && m.tokens).map(m => ({ id: m.id, tokens: m.tokens,
  refs: (m.content ?? []).map(p => p.native).filter(v => v?.messageID && v?.sessionID).map(({ messageID, sessionID }) => ({ messageID, sessionID })) }))
  .filter(r => r.refs.length);

module.exports = { projectSession, entryOf, modelKey, pathKey, projectName, slim, claudeRequests, providers };
