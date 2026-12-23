// Project native OpenCode receipts onto the existing table's contract. The old
// table expects output INCLUDING thinking. OpenCode reports the two separately.
const iso = n => new Date(n).toISOString();
const modelKey = ref => ref && `${ref.providerID}/${ref.id}`;
const projectName = dir => dir.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || dir;
const pathKey = dir => dir.replaceAll('\\', '/').normalize('NFC');
const articles = ['input', 'cacheRead', 'cacheWrite1h', 'cacheWrite5m', 'cacheWriteUnknown', 'output', 'thinking',
  'usdInput', 'usdCacheRead', 'usdCacheWrite1h', 'usdCacheWrite5m', 'usdCacheWriteUnknown', 'usdOutput', 'usdThinking', 'usd', 'requests'];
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
const apiRates = { 'openai/gpt-6.2-astra': astra, 'openai/gpt-6.3-astra': astra, 'openai/gpt-6.2-sol': sol };
// How long a provider keeps the prompt cached when its receipt does not say: the user's figure for every calculation.
const cacheLife = { openai: 30 * 60e3, 'claude-agent': 60 * 60e3, anthropic: 60 * 60e3 };

function price(receipt, model, overrides) {
  const u = receipt.tokens;
  const input = u.input + u.cache.read + u.cache.write;
  const key = modelKey(receipt.model);
  const standard = !receipt.serviceTier || ['default', 'standard'].includes(receipt.serviceTier);
  const equivalent = apiRates[key] && !u.cache.write && standard ? apiRates[key] : [];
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
  t.usd += details?.searchUSD ?? 0;
  // A positive source amount wins for the total. Never invent its breakdown.
  const different = Number.isFinite(receipt.cost) && receipt.cost > 0 && Math.abs(receipt.cost - t.usd) > 1e-8;
  if (different) t.usd = receipt.cost;
  const known = Boolean(tier || detailed);
  return { t, input, unreported, tier: detailed ? undefined : tier, estimate: known && !(receipt.cost > 0) && t.usd > 0,
    totalUnknown: !known && !(receipt.cost > 0), articlesUnknown: !known || different };
}

function projectSession(info, messages, extra, { cutoff = 0, rates = {}, models = new Map(), window, measuredMessage, details = {} } = {}) {
  const turns = [], owners = new Map(), seen = new Set(), unpriced = {}, cacheWindows = new Map(), reviews = new Map();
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
      dest.estimatedPrice ||= priced.estimate;
      dest.totals.unknownArticles ||= priced.articlesUnknown;
      for (const tool of receipt.tools ?? []) dest.tools[tool] = (dest.tools[tool] ?? 0) + 1;
    }
    if (!actor.lastAt || iso(receipt.at) >= actor.lastAt) {
      Object.assign(actor, { lastAt: iso(receipt.at), model: receipt.name ?? receipt.model.id, effort: receipt.model.variant ?? '', table: priced.input,
        compactAt: receipt.compactAt ?? null, contextSize: receipt.inputLimit ?? model?.limit?.input ?? model?.limit?.context ?? null });
      if (actor === owner) {
        const key = `${receipt.sessionID}:${name}`, d = receipt.claude;
        if (u.cache.write) {
          const ttl = d?.one === u.cache.write ? 3600000 : d?.five === u.cache.write ? 300000 : null;
          cacheWindows.set(key, ttl);
        }
        actor.cacheTtlMs = cacheWindows.get(key) ?? cacheLife[receipt.model.providerID] ?? null;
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
    if (receipt.claude?.miss) for (const dest of new Set([owner, actor])) {
      dest.missTokens = (dest.missTokens ?? 0) + receipt.claude.miss;
      if (receipt.claude.reason) (dest.missReasons ??= []).push({ type: receipt.claude.reason, cache_missed_input_tokens: receipt.claude.miss });
    }
    if (priced.totalUnknown) unpriced[name] = (unpriced[name] ?? 0) + 1;
  }
  for (const m of messages) {
    if (m.metadata?.judgeSeed) continue;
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
    const currentWindow = m.id === measuredMessage && modelKey(window?.model) === modelKey(m.model) ? window : null;
    apply(turn, { id: m.id, sessionID: info.id, model: m.model, at, tokens: m.tokens, cost: m.cost, inputLimit: currentWindow?.limit,
      serviceTier: m.native?.serviceTier ?? m.native?.openai?.serviceTier, claude: details[m.id], compactAt: currentWindow?.compactionTrigger, tools: (m.content ?? []).filter(p => p.type === 'tool').map(p => p.name) });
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

// What the table needs from a message of a deleted thread: its place in the turns, its text, its counters and the names of its tools.
const slim = m => ({ type: m.type, id: m.id, time: m.time, text: m.text, description: m.description,
  metadata: { judgeSeed: m.metadata?.judgeSeed, judgeAutomatic: m.metadata?.judgeAutomatic },
  ...(m.files?.length ? { files: m.files.map(f => ({ name: f.name, mime: f.mime })) } : {}),
  ...(['assistant', 'compaction'].includes(m.type) ? { model: m.model, tokens: m.tokens, cost: m.cost,
    native: { serviceTier: m.native?.serviceTier ?? m.native?.openai?.serviceTier },
    content: (m.content ?? []).filter(p => p.type === 'tool').map(p => ({ type: 'tool', name: p.name })) } : {}) });
// Claude's answers and the messages of the Claude Code journal that detail their counters.
const claudeRequests = messages => messages.filter(m => m.model?.providerID === 'claude-agent' && m.tokens).map(m => ({ id: m.id, tokens: m.tokens,
  refs: (m.content ?? []).map(p => p.native).filter(v => v?.messageID && v?.sessionID).map(({ messageID, sessionID }) => ({ messageID, sessionID })) }))
  .filter(r => r.refs.length);

module.exports = { projectSession, modelKey, pathKey, projectName, slim, claudeRequests };
