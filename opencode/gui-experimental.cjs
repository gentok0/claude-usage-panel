var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);

// contract.cjs
var require_contract = __commonJS((exports2, module2) => {
  var empty = { type: "object", additionalProperties: false };
  module2.exports = {
    id: "usage-panel.history",
    methods: {
      claude: { input: {
        type: "object",
        properties: { requests: { type: "array", items: { type: "object" } } },
        required: ["requests"],
        additionalProperties: false
      }, output: { type: "object" } },
      legacy: {
        input: { type: "object", properties: { archive: { type: "boolean" } }, required: ["archive"], additionalProperties: false },
        output: { type: "object" }
      },
      receipts: { input: {
        type: "object",
        properties: { sessionID: { type: "string" }, directory: { type: "string" } },
        required: ["sessionID", "directory"],
        additionalProperties: false
      }, output: { type: "object" } },
      attachment: {
        input: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
        output: { type: "object", properties: { name: { type: "string" }, mime: { type: "string" }, data: { type: "string" } }, required: ["name", "mime", "data"] }
      },
      limits: { input: empty, output: { type: "object" } },
      kept: {
        input: { type: "object", properties: { except: { type: "array", items: { type: "string" } } }, required: ["except"], additionalProperties: false },
        output: { type: "object" }
      },
      keep: {
        input: { type: "object", properties: {
          info: { type: "object" },
          messages: { type: "array", items: { type: "object" } },
          requests: { type: "array", items: { type: "object" } }
        }, required: ["info", "messages", "requests"], additionalProperties: false },
        output: { type: "object" }
      }
    },
    events: { updated: { schema: { type: "object", properties: { kept: { type: "integer" } }, additionalProperties: false } } }
  };
});

// ../scripts/miss.cjs
var require_miss = __commonJS((exports2, module2) => {
  var MISS_SHARE = 0.05;
  var MISS_MIN_TOKENS = 2000;
  function missCheck(prevTable, usage) {
    const couldRead = prevTable;
    if (!couldRead)
      return 0;
    const written = usage.cache_creation_input_tokens ?? 0;
    const again = Math.min(couldRead - (usage.cache_read_input_tokens ?? 0), written);
    return again < MISS_MIN_TOKENS || again < couldRead * MISS_SHARE ? 0 : written;
  }
  function tableSize(usage) {
    return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  }
  module2.exports = { missCheck, tableSize };
});

// data.cjs
var require_data = __commonJS((exports2, module2) => {
  var { missCheck } = require_miss();
  var iso = (n) => new Date(n).toISOString();
  var modelKey = (ref) => ref && `${ref.providerID}/${ref.id}`;
  var projectName = (dir) => dir.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || dir;
  var pathKey = (dir) => dir.replaceAll("\\", "/").normalize("NFC");
  var articles = [
    "input",
    "cacheRead",
    "cacheWrite1h",
    "cacheWrite5m",
    "cacheWriteUnknown",
    "output",
    "thinking",
    "usdInput",
    "usdCacheRead",
    "usdCacheWrite1h",
    "usdCacheWrite5m",
    "usdCacheWriteUnknown",
    "usdOutput",
    "usdThinking",
    "usdMiss",
    "usd",
    "requests"
  ];
  var totals = () => Object.fromEntries(articles.map((k) => [k, 0]));
  var add = (a, b) => {
    for (const k of articles)
      a[k] += b[k] ?? 0;
  };
  var astra = [
    { input: 8, output: 40, cache: { read: 0.4, write: 10 } },
    { tier: { type: "context", size: 272000 }, input: 16, output: 60, cache: { read: 0.8, write: 20 } }
  ];
  var sol = [
    { input: 2, output: 10, cache: { read: 0.1, write: 2.5 } },
    { tier: { type: "context", size: 272000 }, input: 4, output: 15, cache: { read: 0.2, write: 5 } }
  ];
  var providers = {
    "claude-agent": { plan: "Claude", cacheLife: 60 * 60000, journal: true },
    openai: { plan: "ChatGPT", cacheLife: 30 * 60000, rates: { "gpt-6.2-astra": astra, "gpt-6.3-astra": astra, "gpt-6.2-sol": sol } },
    anthropic: { plan: null, cacheLife: 60 * 60000 }
  };
  var ratesOf = (ref) => providers[ref?.providerID]?.rates?.[ref.id];
  var compactAt = (limit) => limit >= 1e6 ? 967000 : limit;
  var claudeName = (id) => id?.replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2").replace(/-(\d+)$/, " $1");
  var labelOf = (receipt, model) => receipt.name ?? claudeName(receipt.claude?.model) ?? (/\d/.test(receipt.model.id) ? receipt.model.id : model?.name?.toLowerCase().replace(/^claude /, "") ?? receipt.model.id);
  function missCause(before, receipt, input) {
    const life = providers[receipt.model.providerID]?.cacheLife, server = receipt.claude?.reason;
    if (server === "model_changed" || before && modelKey(before.model) !== modelKey(receipt.model))
      return "model";
    if (["system_changed", "tools_changed"].includes(server))
      return "setup";
    if (life && before && receipt.started - before.at > life)
      return life >= 3600000 ? "pause-1h" : "pause-30m";
    if (["messages_changed", "previous_message_not_found"].includes(server) || before && input < before.table)
      return "history";
    return "unknown";
  }
  function price(receipt, model, overrides) {
    const calls = receipt.claude?.calls;
    if (calls) {
      const parts = calls.map((call) => price({ ...receipt, tokens: call.tokens, cost: undefined, claude: call }, model, overrides));
      const t2 = totals();
      for (const p of parts)
        add(t2, p.t);
      t2.requests = 1;
      const u2 = receipt.tokens;
      return {
        t: t2,
        input: u2.input + u2.cache.read + u2.cache.write,
        unreported: false,
        totalUnknown: parts.some((p) => p.totalUnknown),
        articlesUnknown: parts.some((p) => p.articlesUnknown)
      };
    }
    const u = receipt.tokens;
    const input = u.input + u.cache.read + u.cache.write;
    const key = modelKey(receipt.model);
    const standard = !receipt.serviceTier || ["default", "standard"].includes(receipt.serviceTier);
    const equivalent = !u.cache.write && standard ? ratesOf(receipt.model) ?? [] : [];
    const catalog = receipt.rates?.length ? receipt.rates : model?.cost;
    const published = standard && catalog?.some((r) => r.input > 0 || r.output > 0 || r.cache?.read > 0 || r.cache?.write > 0);
    const configured = overrides[key] ?? (published ? catalog : equivalent);
    const rates = Array.isArray(configured) ? configured.filter((r) => r && [r.input, r.output, r.cache?.read, r.cache?.write].every((n) => Number.isFinite(n) && n >= 0)) : [];
    const tier = rates.filter((r) => r.tier?.type === "context" && input > r.tier.size).sort((a, b) => b.tier.size - a.tier.size)[0] ?? rates.find((r) => !r.tier);
    const unreported = configured === equivalent && equivalent.length > 0 && input >= 1024;
    const t = totals();
    Object.assign(t, {
      input: unreported ? 0 : u.input,
      cacheRead: u.cache.read,
      cacheWriteUnknown: unreported ? u.input : u.cache.write,
      thinking: u.reasoning,
      output: u.output + u.reasoning,
      requests: 1
    });
    const details = receipt.claude;
    const split = details && details.one + details.five === u.cache.write;
    if (split)
      Object.assign(t, { cacheWriteUnknown: 0, cacheWrite1h: details.one, cacheWrite5m: details.five });
    const detailed = split && !overrides[key] && details.rates;
    if (detailed) {
      Object.assign(t, {
        usdInput: u.input * details.rates.in / 1e6,
        usdCacheRead: u.cache.read * details.rates.read / 1e6,
        usdCacheWrite1h: details.one * details.rates.w1h / 1e6,
        usdCacheWrite5m: details.five * details.rates.w5m / 1e6,
        usdOutput: t.output * details.rates.out / 1e6,
        usdThinking: t.thinking * details.rates.out / 1e6
      });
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
    const read = detailed ? details.rates.read : tier?.cache.read;
    const miss = details ? details.miss : receipt.miss;
    if (miss && Number.isFinite(read))
      t.usdMiss = (t.usdCacheWrite1h + t.usdCacheWrite5m + t.usdCacheWriteUnknown || t.usdInput) - miss * read / 1e6;
    t.usd += details?.searchUSD ?? 0;
    const different = Number.isFinite(receipt.cost) && receipt.cost > 0 && Math.abs(receipt.cost - t.usd) > 0.00000001;
    if (different)
      t.usd = receipt.cost;
    const known = Boolean(tier || detailed);
    return {
      t,
      input,
      unreported,
      tier: detailed ? undefined : tier,
      totalUnknown: !known && !(receipt.cost > 0),
      articlesUnknown: !known || different
    };
  }
  function projectSession(info, messages, extra, { cutoff = 0, rates = {}, models = new Map, details = {} } = {}) {
    const turns = [], owners = new Map, seen = new Set, unpriced = {}, cacheWindows = new Map, reviews = new Map, caches = new Map;
    let turn, idle = true;
    const filesOf = (m) => (m.files ?? []).map((f, index) => ({
      path: `opencode-attachment:${encodeURIComponent(info.id)}:${encodeURIComponent(m.id)}:${index}`,
      label: f.name ?? f.mime,
      media: f.mime
    }));
    const open = (m) => {
      const text = m.text ?? m.description ?? "";
      const title = text.trim().split(`
`).find(Boolean) || "Служебный ход";
      const item = {
        uuid: m.id,
        at: iso(m.time.created),
        text: title,
        full: text,
        usd: 0,
        requests: 0,
        totals: totals(),
        tools: {},
        files: filesOf(m),
        cacheTtlMs: null,
        table: 0
      };
      turns.push(item);
      return item;
    };
    function apply(owner, receipt) {
      const key = `${receipt.sessionID}:${receipt.id}`;
      if (!receipt.tokens || seen.has(key) || receipt.at < cutoff || !owner)
        return;
      seen.add(key);
      const u = receipt.tokens;
      if (u.input + u.output + u.reasoning + u.cache.read + u.cache.write === 0)
        return;
      const name = modelKey(receipt.model);
      const model = models.get(name);
      const cache = `${receipt.sessionID}:${receipt.model.providerID}`, before = caches.get(cache), table = u.input + u.cache.read + u.cache.write;
      if (!receipt.claude)
        receipt.miss = missCheck(before?.table, { cache_read_input_tokens: u.cache.read, cache_creation_input_tokens: u.cache.write || u.input });
      if (receipt.compaction)
        caches.delete(cache);
      else
        caches.set(cache, { table, at: receipt.at, model: receipt.model });
      const priced = price(receipt, model, rates);
      let actor = owner;
      if (receipt.role === "reviewer") {
        actor = owner.children ??= { totals: totals(), usd: 0, requests: 0, tools: {} };
        owner.partialEntry = true;
        const first = reviews.get(receipt.sessionID);
        if (!first || receipt.at < first.at)
          reviews.set(receipt.sessionID, {
            at: receipt.at,
            tokens: priced.input,
            known: !priced.totalUnknown,
            usd: priced.t.usdInput + priced.t.usdCacheRead + priced.t.usdCacheWrite1h + priced.t.usdCacheWrite5m + priced.t.usdCacheWriteUnknown
          });
      }
      for (const dest of new Set([owner, actor])) {
        add(dest.totals, priced.t);
        dest.usd += priced.t.usd;
        dest.requests++;
        dest.unknownPrice ||= priced.totalUnknown;
        dest.totals.unknownArticles ||= priced.articlesUnknown;
        for (const tool of receipt.tools ?? [])
          dest.tools[tool] = (dest.tools[tool] ?? 0) + 1;
      }
      if (!actor.lastAt || iso(receipt.at) >= actor.lastAt) {
        const size = receipt.inputLimit ?? model?.limit?.input ?? model?.limit?.context ?? null;
        Object.assign(actor, {
          lastAt: iso(receipt.at),
          model: labelOf(receipt, model),
          effort: receipt.model.variant ?? "",
          table: priced.input,
          compactAt: size ? compactAt(size) : null,
          contextSize: size
        });
        if (actor === owner) {
          const key2 = `${receipt.sessionID}:${name}`, d = receipt.claude?.calls?.at(-1) ?? receipt.claude;
          if (u.cache.write) {
            const ttl = d?.one === u.cache.write ? 3600000 : d?.five === u.cache.write ? 300000 : null;
            cacheWindows.set(key2, ttl);
          }
          actor.cacheTtlMs = cacheWindows.get(key2) ?? providers[receipt.model.providerID]?.cacheLife ?? null;
          if (actor.cacheTtlMs && d?.rates && !rates[name]) {
            actor.entryLive = priced.input * d.rates.read / 1e6;
            actor.entryCold = priced.input * (actor.cacheTtlMs === 3600000 ? d.rates.w1h : d.rates.w5m) / 1e6;
          } else if (actor.cacheTtlMs && priced.tier && (!priced.tier.cache.write || priced.unreported)) {
            actor.entryLive = priced.input * priced.tier.cache.read / 1e6;
            actor.entryCold = priced.input * (priced.unreported ? priced.tier.cache.write : priced.tier.input) / 1e6;
          } else {
            delete actor.entryLive;
            delete actor.entryCold;
          }
        }
      }
      const missed = (receipt.claude?.calls ?? [receipt.claude ?? receipt]).reduce((n, d) => n + (d.miss || 0), 0);
      if (missed)
        for (const dest of new Set([owner, actor])) {
          dest.missTokens = (dest.missTokens ?? 0) + missed;
          const slot = (dest.missCauses ??= {})[missCause(before, receipt, table)] ??= { count: 0, tokens: 0, usd: 0 };
          slot.count++;
          slot.tokens += missed;
          slot.usd += priced.t.usdMiss;
        }
      if (priced.totalUnknown)
        unpriced[name] = (unpriced[name] ?? 0) + 1;
    }
    for (const m of messages) {
      if (m.metadata?.judgeSeed || m.metadata?.judgeMovedTo)
        continue;
      if (m.type === "idle") {
        idle = true;
        continue;
      }
      if (m.type === "user" || m.type === "synthetic" && m.metadata?.judgeAutomatic) {
        if (idle || !turn)
          turn = open(m);
        else
          (turn.followups ??= []).push({ at: iso(m.time.created), full: m.text, files: filesOf(m) });
        owners.set(m.id, turn);
        idle = false;
        continue;
      }
      if (!["assistant", "compaction"].includes(m.type) || !m.tokens || !m.model)
        continue;
      const at = m.time.completed ?? m.time.created;
      if (!turn && at >= cutoff)
        turn = open({ id: m.id, text: "Служебный запрос OpenCode", time: m.time });
      apply(turn, {
        id: m.id,
        sessionID: info.id,
        model: m.model,
        at,
        started: m.time.created,
        compaction: m.type === "compaction",
        tokens: m.tokens,
        cost: m.cost,
        serviceTier: m.native?.serviceTier ?? m.native?.openai?.serviceTier,
        claude: details[m.id],
        tools: (m.content ?? []).filter((p) => p.type === "tool").map((p) => p.name)
      });
    }
    for (const receipt of [...extra].sort((a, b) => a.at - b.at))
      apply(owners.get(receipt.publicTurn), receipt);
    const visible = turns.filter((t) => t.requests || Date.parse(t.at) >= cutoff);
    if (!visible.length)
      return null;
    const newest = visible.at(-1), total = totals();
    for (const t of visible)
      add(total, t.totals);
    const dir = info.location.directory;
    const review = [...reviews.values()].sort((a, b) => b.at - a.at)[0];
    const childEntry = review?.known ? { prefix: 0, history: review.tokens, until: null, warm: review.usd, cold: review.usd, fresh: true } : undefined;
    return { thread: {
      source: "opencode",
      id: info.id,
      dir,
      project: pathKey(dir),
      projectLabel: projectName(dir),
      title: info.title,
      firstAt: visible[0].at,
      lastAt: newest.lastAt ?? newest.at,
      table: newest.table,
      compactAt: newest.compactAt,
      turns: visible,
      totals: total,
      usd: total.usd,
      requests: total.requests,
      ...childEntry ? { childEntry } : {}
    }, unpriced };
  }
  function entryOf(thread, now) {
    const turn = thread.turns.findLast((t) => t.requests > 0);
    const until = !turn || turn.cacheTtlMs === null ? NaN : Date.parse(turn.lastAt || turn.at) + (turn.cacheTtlMs ?? 3600000);
    if (!Number.isFinite(until))
      return;
    const live = until > now, own = live ? turn.entryLive : turn.entryCold;
    if (own == null)
      return;
    const kid = thread.childEntry;
    return { usd: own + (kid ? Date.parse(kid.until) > now ? kid.warm : kid.cold : 0), live, until, partial: !!turn.partialEntry && !kid };
  }
  var slim = (m) => ({
    type: m.type,
    id: m.id,
    time: m.time,
    text: m.text,
    description: m.description,
    metadata: { judgeSeed: m.metadata?.judgeSeed, judgeAutomatic: m.metadata?.judgeAutomatic, judgeMovedTo: m.metadata?.judgeMovedTo },
    ...m.files?.length ? { files: m.files.map((f) => ({ name: f.name, mime: f.mime })) } : {},
    ...["assistant", "compaction"].includes(m.type) ? {
      model: m.model,
      tokens: m.tokens,
      cost: m.cost,
      native: { serviceTier: m.native?.serviceTier ?? m.native?.openai?.serviceTier },
      content: (m.content ?? []).filter((p) => p.type === "tool").map((p) => ({ type: "tool", name: p.name }))
    } : {}
  });
  var claudeRequests = (messages) => messages.filter((m) => providers[m.model?.providerID]?.journal && m.tokens).map((m) => ({
    id: m.id,
    tokens: m.tokens,
    refs: (m.content ?? []).map((p) => p.native).filter((v) => v?.messageID && v?.sessionID).map(({ messageID, sessionID }) => ({ messageID, sessionID }))
  })).filter((r) => r.refs.length);
  module2.exports = { projectSession, entryOf, modelKey, pathKey, projectName, slim, claudeRequests, providers };
});

// sources.cjs
var require_sources = __commonJS((exports2, module2) => {
  var contract = require_contract();
  var { entryOf, modelKey, pathKey, projectName, projectSession, slim, claudeRequests, providers } = require_data();
  function sources(client, caseSensitive = true) {
    const connect = typeof client === "function" ? client : () => client;
    const rpc = () => connect().rpc(contract);
    const cache = new Map;
    const normalize = (d) => caseSensitive ? pathKey(d) : pathKey(d).toLowerCase();
    let baseline, archive, gone = { key: undefined, threads: [] }, renamedAt = 0, failing;
    const sent = new Set;
    let backlog = Promise.resolve();
    async function start() {
      if (baseline?.cutoff)
        return;
      const current = await rpc().legacy({ archive: false });
      if (current.cutoff !== baseline?.cutoff) {
        archive = undefined;
        cache.clear();
      }
      baseline = current;
    }
    const projectsOf = () => new Map(baseline.projects.map((p) => [normalize(p.dir), p]));
    async function catalog() {
      const models = new Map((await connect().model.list()).data.map((m) => [modelKey(m), m]));
      return { models, prices: JSON.stringify([...models].map(([key, m]) => [key, m.cost])) };
    }
    async function row(info, active, { models, prices }) {
      const stamp = JSON.stringify([info.time.updated, info.title, info.location.directory, info.cost, info.tokens, prices]);
      const known = cache.get(info.id);
      if (known?.stamp === stamp && !Object.hasOwn(active, info.id))
        return known.value;
      const dir = info.location.directory;
      const input = { sessionID: info.id };
      const [transcript, extra] = await Promise.all([connect().experimental.session.export(input), rpc().receipts({ ...input, directory: dir })]);
      const requests = claudeRequests(transcript.messages.filter((m) => (m.time.completed ?? m.time.created) >= baseline.cutoff));
      const details = requests.length ? (await rpc().claude({ requests })).details : {};
      const value = projectSession(info, transcript.messages, extra.items, { cutoff: baseline.cutoff, rates: baseline.rates, models, details });
      const legacyProject = projectsOf().get(normalize(dir));
      if (value && legacyProject) {
        value.thread.project = legacyProject.key;
        value.thread.projectLabel = legacyProject.label;
      }
      cache.set(info.id, { stamp, value });
      return value;
    }
    async function snapshot(directory) {
      await start();
      const projectFor = projectsOf();
      const active = await connect().session.active();
      const found = new Map, listed = new Set;
      const known = await catalog(), { models, prices } = known;
      let cursor;
      do {
        const page = await connect().session.list(cursor ? { limit: 100, cursor } : { limit: 100, order: "desc" });
        for (const info of page.data) {
          listed.add(info.id);
          if (info.metadata?.judgeOwner || info.time.updated < baseline.cutoff)
            continue;
          found.set(info.id, info);
          await row(info, active, known);
        }
        cursor = page.cursor?.next;
      } while (cursor);
      for (const id of cache.keys())
        if (!found.has(id))
          cache.delete(id);
      const key = JSON.stringify([[...listed].sort(), prices, baseline.cutoff, renamedAt]);
      const since = failing?.since ?? Date.now();
      failing = undefined;
      const kept = gone.key !== key && await Promise.resolve().then(() => rpc().kept({ except: [...listed] })).catch((e) => {
        failing = { since, text: `удалённые треды не прочитаны: ${e?.message ?? e}` };
      });
      if (kept) {
        gone = { key, threads: (kept.threads ?? []).map((record) => {
          const value = projectSession(record.info, record.messages, record.receipts, { cutoff: baseline.cutoff, rates: baseline.rates, models, details: record.details ?? {} });
          const legacyProject = projectFor.get(normalize(record.info.location.directory));
          if (value)
            value.thread.title = `${record.info.title || value.thread.turns[0].text} · удалён`;
          if (value && legacyProject)
            Object.assign(value.thread, { project: legacyProject.key, projectLabel: legacyProject.label });
          return value;
        }).filter(Boolean) };
        const saved = Array.isArray(kept.saved) && new Set(kept.saved);
        const titles = kept.titles ?? {};
        for (const [id, info] of saved ? found : [])
          if ((!saved.has(id) || Object.hasOwn(titles, id) && titles[id] !== (info.title ?? "")) && !sent.has(id)) {
            sent.add(id);
            backlog = backlog.then(async () => {
              const { messages } = await connect().experimental.session.export({ sessionID: id });
              await rpc().keep({
                info: { id, title: info.title, time: info.time, location: { directory: info.location.directory } },
                messages: messages.map(slim),
                requests: claudeRequests(messages)
              });
            }).catch(() => sent.delete(id));
          }
      }
      const threads = [...baseline.dashboard.threads];
      const unpriced = { ...baseline.dashboard.unpriced };
      for (const value of [...[...cache.values()].map((entry) => entry.value), ...gone.threads])
        if (value) {
          threads.push(value.thread);
          for (const [k, n] of Object.entries(value.unpriced))
            unpriced[k] = (unpriced[k] ?? 0) + n;
        }
      const told = (await Promise.resolve().then(() => rpc().limits({})).catch(() => ({}))).limits;
      const limits = told && Object.fromEntries([...new Set([...Object.keys(providers), ...Object.keys(told)])].filter((id) => told[id]).map((id) => [id, { ...told[id], name: providers[id]?.plan ?? id }]));
      threads.sort((a, b) => a.lastAt < b.lastAt ? 1 : -1);
      const current = directory && projectFor.get(normalize(directory));
      return {
        data: {
          ...baseline.dashboard,
          source: "opencode",
          threads,
          unpriced,
          account: null,
          ...limits ? { limits } : {},
          current: current?.key ?? (directory ? pathKey(directory) : ""),
          currentLabel: current?.label ?? (directory ? projectName(directory) : "")
        },
        ids: Object.keys(active),
        ...failing ? { failing } : {}
      };
    }
    return {
      snapshot,
      async entry(id, now = Date.now()) {
        await start();
        const info = await connect().session.get({ sessionID: id });
        if (!info || info.metadata?.judgeOwner)
          return;
        const value = await row(info, await connect().session.active(), await catalog());
        return value ? entryOf(value.thread, now) : undefined;
      },
      archived: async () => archive ??= (await rpc().legacy({ archive: true })).threads,
      async attachment(file) {
        if (!file.startsWith("opencode-attachment:"))
          return rpc().attachment({ path: file });
        const match = /^opencode-attachment:([^:]+):([^:]+):(\d+)$/.exec(file);
        if (!match)
          throw new Error("Неизвестная ссылка на вложение");
        const msg = await connect().session.message.get({ sessionID: decodeURIComponent(match[1]), messageID: decodeURIComponent(match[2]) });
        const found = msg.type === "user" && msg.files?.[Number(match[3])];
        if (!found)
          throw new Error("В источнике OpenCode нет этого вложения");
        return { name: found.name ?? found.mime, mime: found.mime, data: found.data };
      },
      onUpdate: (fn) => rpc().events.on("updated", (data) => {
        if (Number.isInteger(data?.kept))
          renamedAt = data.kept;
        return fn(data);
      })
    };
  }
  module2.exports = { sources };
});

// renderer.cjs
var require_renderer = __commonJS((exports2) => {
  exports2.markup = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<style>
  :root {
    color-scheme: light dark;
    /* Every data column is as wide as its own widest value: nothing is squeezed,
       and what does not fit the window leaves through the horizontal scroll. Only
       the two text columns have a set width, because only they may be shortened. */
    --w-name: 30ch;
    --money-w: 9ch;
    --fg: var(--vscode-foreground, #333);
    --line-col: color-mix(in srgb, var(--fg) 22%, transparent);
    --line-row: color-mix(in srgb, var(--fg) 34%, transparent);
    --line-thread: color-mix(in srgb, var(--fg) 52%, transparent);
    --bg: var(--vscode-panel-background, var(--vscode-editor-background, #fff));
    --accent: var(--vscode-charts-blue, #1a85ff);
    --miss: #C25E00;
  }
  body.vscode-dark, body.vscode-high-contrast { --miss: #FFA657; }
  html, body { height: 100%; }
  body {
    margin: 0; display: flex; flex-direction: column; overflow: hidden;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--fg);
    background: var(--bg);
  }
  header { flex: none; display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; padding: 8px 10px 6px; }
  /* The subscriptions' limits above the filters, as the user picked them: one line, a bar per window. Only OpenCode's judge brings them. */
  #limits { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 28px; padding: 8px 10px 0;
    font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif; }
  #limits:empty { display: none; }
  #limits b { font-weight: 600; margin-right: 8px; }
  #limits .win { margin-right: 10px; }
  #limits .bar { display: inline-block; width: 110px; height: 8px; margin: 0 6px; border-radius: 4px; vertical-align: middle; overflow: hidden;
    background: color-mix(in srgb, var(--fg) 14%, transparent); }
  #limits .bar i { display: block; height: 100%; background: #3f8f5f; }
  .muted { color: var(--vscode-descriptionForeground); }
  label.f { display: flex; align-items: center; gap: 4px; }
  label.f span { color: var(--vscode-descriptionForeground); }
  select, input {
    font: inherit; color: var(--fg);
    background: var(--vscode-dropdown-background, transparent);
    border: 1px solid var(--vscode-dropdown-border, var(--line-col)); border-radius: 4px; padding: 1px 4px;
  }
  input { min-width: 11em; }
  #alert { margin-left: auto; color: var(--vscode-charts-red, #e51400); font-weight: 700; }
  #alert:empty { display: none; }

  /* No padding on the right: the pinned column sticks to the very edge of the
     scrollport, and any padding there becomes a slit with the scrolling columns
     showing through it. The gap is given back inside the pinned cell. */
  .scroll { flex: 1; overflow: auto; padding: 0 0 10px 10px; }
  .rows {
    display: grid; width: max-content; min-width: 100%;
    grid-template-columns:
      max-content var(--w-name) repeat(9, max-content) max-content;
  }
  .rows.with-input { grid-template-columns: max-content var(--w-name) repeat(10, max-content) max-content; }
  /* OpenCode gives the panel the whole bottom of its window: the table spans it, and the spare room
     goes to the thread name, the one column that may be cut. */
  body.fill-width .rows { width: 100%; min-width: min-content;
    grid-template-columns: max-content minmax(var(--w-name), 1fr) repeat(9, max-content) max-content; }
  body.fill-width .rows.with-input { grid-template-columns: max-content minmax(var(--w-name), 1fr) repeat(10, max-content) max-content; }

  /* Cells sit inside the rows, and a row with display:contents passes on nothing
     but inherited properties — so padding and borders belong to the cells. Cells
     stretch to the full row height, otherwise per-cell borders start at different
     heights and the rules walk down the table like a staircase. */
  .rows > *, .tr > *, .qr > *, .hr > * { padding: 3px .9ch; white-space: nowrap; }
  .tr > * + *, .qr > * + *, .hr > * + * { border-left: 1px dashed var(--line-col); }

  /* No bottom border here: the row below already draws one, and two borders meeting
     in a grid do not collapse — they add up into a rule twice as thick. */
  .hr > * {
    position: sticky; top: 0; z-index: 2; background: var(--bg);
    font-weight: 700; color: var(--vscode-descriptionForeground); padding-bottom: 4px;
  }
  .tr, .qr, .hr { display: contents; }
  .tr { cursor: pointer; }
  .tr > * { border-top: 2px solid var(--line-thread); padding-top: 5px; padding-bottom: 5px; }
  .qr > * { border-top: 1px solid var(--line-row); padding-top: 6px; padding-bottom: 6px; }
  /* The first request repeats the thread's own rule, so the block has a visible edge. */
  .qr.first > * { border-top: 2px solid var(--line-thread); }

  /* The caption is the only place text may be cut, and it is cut at exactly two
     lines: the box is two lines tall and the clamp puts the ellipsis on the second. */
  .name { overflow: hidden; text-overflow: ellipsis; }
  .tr .name { font-weight: 700; }
  .qr .name { font-style: italic; white-space: normal; line-height: 1.4em; height: 2.8em; }
  /* The clamp has to sit on a plain element: a grid item does not honour it. */
  .qr .name .clip {
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden; line-height: 1.4em;
  }
  /* The caption opens by a click on itself, and the whole message unfolds across
     the table width — inside a thirty-character column a long message is unreadable.
     Selecting text must keep working, so the click only toggles when nothing was
     selected, and the unfolded text is not a click target at all. */
  .qr .name { cursor: pointer; }
  .qr .name:hover { background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, .12)); }
  .qr .name.open { font-weight: 700; }
  .qt { grid-column: 2 / -1; white-space: pre-wrap; font-style: italic;
    padding: 2px .9ch 10px; line-height: 1.45; max-width: 110ch;
    border-left: 1px dashed var(--line-col); }
  .qt .qf { font-style: normal; opacity: .7; }
  /* A path is data and is never cut: a long one wraps at any character. */
  .qt .qa { font-style: normal; overflow-wrap: anywhere; }
  .qt .qa a { color: var(--vscode-textLink-foreground); text-decoration: underline; cursor: pointer; }

  /* The table column stays against the right edge while everything else scrolls
     sideways under it — it is the one number that must never leave the screen. */
  .col-table { position: sticky; right: 0; background: var(--bg); border-left: 1px solid var(--line-row); padding-right: 10px; }
  .hr .col-table { z-index: 3; }

  /* Итоговые строки: те же колонки, что у тредов, чтобы цифры сравнивались по
     вертикали. Черта сверху отделяет итог от выборки, вес растёт с уровнем. */
  .tot { display: contents; }
  .tot > * { border-top: 2px solid var(--line-thread); padding: 6px .9ch 8px; font-weight: 700; }
  .tot > * + * { border-left: 1px dashed var(--line-col); }
  .tot .num b { font-weight: 700; }
  .tot.grand > * { border-top: 3px double var(--line-thread); font-size: 1.1em; padding-top: 8px; }
  .tot .lbl { white-space: nowrap; }

  /* Заголовок проекта — не строка таблицы, а её титул: во всю ширину, у левого
     края, без вертикальных разделителей, которые иначе торчали бы выше шапки. */
  .gr { grid-column: 1 / -1; padding: 18px 0 7px; font-weight: 700; font-size: 1.2em; }
  .rows > .gr:first-child { padding-top: 4px; }
  .gr .acct { font-weight: 400; font-size: .75em; color: var(--vscode-descriptionForeground); }
  /* Тот же воздух, что между проектами, — чтобы общий итог не читался как часть
     последней группы. */
  .gap { grid-column: 1 / -1; height: 14px; }

  /* Деньги растут вместе с уровнем: запрос < тред < проект < вся выборка. */
  .sum { text-align: right; font-weight: 700; }
  .tr .sum { font-size: 1.15em; }
  .qr .sum { font-size: 1em; }
  .tot .sum { font-size: 1.3em; }
  .tot.grand .sum { font-size: 1.5em; }
  .num { color: var(--vscode-descriptionForeground); }
  .num b { font-weight: 400; color: var(--fg); }
  .top b { color: var(--accent); font-weight: 700; }
  .miss { color: var(--miss); font-weight: 700; }
  .warn { color: var(--vscode-charts-red, #e51400); }
  /* Индикатор заполнения с процентом внутри, как шкала заряда: так процент не
     занимает отдельного места в строке. Заливка полупрозрачная, текст поверх своим
     цветом — иначе цифры тонут то на заполненной части, то на пустой. */
  .gauge {
    position: relative; display: inline-block; width: 7ch; height: 1.3em;
    vertical-align: -0.3em; border-radius: 3px; overflow: hidden;
    background: color-mix(in srgb, var(--fg) 12%, transparent);
  }
  .gauge::before {
    content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: var(--f);
    background: color-mix(in srgb, currentColor 55%, transparent);
  }
  .gauge i {
    position: relative; display: block; text-align: center; font-style: normal;
    font-weight: 700; color: var(--fg); font-size: .9em; line-height: 1.45em;
  }
  .more { grid-column: 2 / -1; padding: 5px .9ch 9px; }
  .more button { font: inherit; color: var(--vscode-textLink-foreground); background: none; border: none; cursor: pointer; padding: 0; text-decoration: underline; }
  .empty { padding: 12px 0; color: var(--vscode-descriptionForeground); }
  /* Идущий ход: кольцо перед названием, а в колонке даты — сколько ход уже идёт. */
  .spin {
    display: inline-block; box-sizing: border-box; width: .8em; height: .8em; margin-right: .7ch; vertical-align: -.08em;
    border: 2px solid color-mix(in srgb, var(--accent) 22%, transparent); border-top-color: var(--accent);
    border-radius: 50%; animation: spin 1s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .going { color: var(--accent); font-weight: 700; }
</style>
</head>
<body>
<div id="limits"></div>
<header>
  <label class="f"><span>область</span><select id="scope"><option value="0">текущий проект</option><option value="1">все проекты</option></select></label>
  <label class="f"><span>период</span><select id="period"></select></label>
  <label class="f"><span>поиск</span><input id="search" type="search" placeholder="тред или текст"></label>
  <span id="alert"></span>
</header>
<div class="scroll"><div class="rows" id="list"></div></div>


</body>
</html>
`;
  exports2.mount = function(window2, document2, acquireVsCodeApi, setTimeout, clearTimeout) {
    const vscode = acquireVsCodeApi();
    const PERIODS = [["сегодня", 1], ["вчера и сегодня", 2], ["7 дней", 7], ["30 дней", 30], ["всё время", 0]];
    function windowStart(days) {
      if (!days)
        return 0;
      const d = new Date;
      d.setHours(0, 0, 0, 0);
      return d.getTime() - (days - 1) * 86400000;
    }
    const ARTICLES = [
      ["чтение", "cacheRead", "usdCacheRead"],
      ["запись", "write", "usdWrite"],
      ["генерация", "answer", "usdAnswer"],
      ["размышления", "thinking", "usdThinking"],
      ["свежий вход", "input", "usdInput"]
    ];
    const HEAD = ["", "название треда", "траты", "дата", "кеш до/вход", "модель", "чтение", "запись", "генерация", "размышления", "свежий вход", "оплата", "стол"];
    const INPUT_MIN = 1000;
    const DASH = '<span class="num">—</span>';
    let state = { threads: [] };
    let archive = null;
    let archiveAsked = false;
    let merged = null;
    let flipTimer = 0;
    let period = 2;
    const openText = new Set;
    let allProjects = false;
    let query = "";
    let showInput = false;
    const open = new Set;
    const expanded = new Set;
    let busy = new Set;
    let tickTimer = 0;
    const usd = (n) => "$" + (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
    const amount = (n, unknown) => unknown ? n ? `${usd(n)} + ?` : "н/д" : usd(n);
    const tok = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(n >= 1e5 ? 0 : 1) + "K" : String(n);
    const p2 = (x) => String(x).padStart(2, "0");
    const when = (iso) => {
      const d = new Date(iso);
      return `${p2(d.getDate())}.${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    };
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    const requestsWord = (n) => {
      const d = n % 10, h = n % 100;
      return d === 1 && h !== 11 ? "запрос" : d >= 2 && d <= 4 && (h < 12 || h > 14) ? "запроса" : "запросов";
    };
    const runningAt = (t) => busy.has(t.id) && t.turns.reduce((a, x) => x.at > a ? x.at : a, "") || null;
    const SPIN = '<span class="spin" title="идёт ход"></span>';
    function going(at) {
      const m = Math.max(0, Math.floor((Date.now() - new Date(at).getTime()) / 60000));
      const text = m < 60 ? `${m} мин` : `${Math.floor(m / 60)} ч ${p2(m % 60)} мин`;
      return `<span class="going" title="ход идёт с ${when(at)}">${text}</span>`;
    }
    function renderAlert(unpriced) {
      const list = Object.entries(unpriced || {});
      const el = document2.getElementById("alert");
      el.textContent = list.length ? "⚠ траты идут по 0$, вызовите /usage-panel:check для исправления" : "";
      el.title = list.length ? `Нет в таблице цен: ${list.map(([m, n]) => `${m.replace("claude-", "")} — ${n} ${requestsWord(n)}`).join("; ")}. Команда найдёт ставки на странице цен и после вашего «да» запишет их.` : "";
      if (state.source === "opencode" && list.length) {
        el.textContent = "⚠ Для части запросов цена неизвестна";
        el.title = list.map(([name, count]) => `${name}: ${count} ${requestsWord(count)}`).join("; ");
      }
    }
    function renderLimits(limits) {
      const clock = (ms, withDate) => {
        const d = new Date(ms), time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
        if (d.toDateString() === new Date().toDateString())
          return time;
        return `${withDate ? d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }) : d.toLocaleDateString("ru-RU", { weekday: "short" })} ${time}`;
      };
      const left = (ms) => {
        const m = Math.max(1, Math.round(ms / 60000)), d = Math.floor(m / 1440), h = Math.floor(m / 60) % 24;
        return d ? `${d}д ${h}ч` : h ? `${h}ч ${m % 60}м` : `${m}м`;
      };
      const windowOf = (name, w) => {
        if (!w || w.absent)
          return "";
        const pct = Math.round(Number(w.pct) || 0), reset = Number(w.resetsAt) * 1000;
        if (reset <= Date.now())
          return `<span class="win">${name} <span class="muted">сброшено в ${clock(reset)}</span></span>`;
        return `<span class="win">${name}<span class="bar"><i style="width:${Math.max(pct, 1.5)}%"></i></span>${pct}% <span class="muted">сброс через ${left(reset - Date.now())}</span></span>`;
      };
      document2.getElementById("limits").innerHTML = Object.entries(limits || {}).filter(([, l]) => l && Number.isFinite(l.at)).map(([, l]) => `<span><b>${esc(l.name)}</b>${windowOf("5 ч", l.window)}${windowOf("неделя", l.week)}<span class="muted">· обновлено ${clock(l.at, true)}</span></span>`).join("");
    }
    setInterval(() => {
      if (state)
        renderLimits(state.limits);
    }, 60000);
    const freshTurn = (turns) => turns.slice().reverse().find((x) => x.requests > 0);
    const cacheEnd = (turn) => turn.cacheTtlMs === null ? NaN : new Date(turn.lastAt || turn.at).getTime() + (turn.cacheTtlMs ?? 3600000);
    function cacheCell(turn, current, kid) {
      if (!turn)
        return DASH;
      const end = cacheEnd(turn);
      if (!Number.isFinite(end))
        return DASH;
      const d = new Date(end);
      const time = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
      const live = end > Date.now();
      const own = current ? live ? turn.entryLive : turn.entryCold : null;
      const tip = [`${live ? `кэш жив до ${time}, вход — чтение стола` : `кэш истёк в ${time}, вход — перезапись стола`}${own == null ? "" : ` ${usd(own)}`}`];
      let entry = own;
      if (own != null && kid) {
        const warm = new Date(kid.until).getTime() > Date.now();
        const part = warm ? kid.warm : kid.cold;
        entry += part;
        tip.push(kid.fresh ? `+ приёмщик ≈${usd(part)}: столько стоил вход прошлого приёмщика этого треда, ${tok(kid.history)}, — каждый приёмщик начинает новую сессию` : `+ приёмщик ${usd(part)}: инструкции ${tok(kid.prefix)} — ${warm ? "из кэша" : "запись"}, разговор треда ${tok(kid.history)} — запись`);
      }
      const partial = own != null && turn.partialEntry && !kid;
      if (partial)
        tip.push("Цена следующего запроса приёмщика неизвестна");
      return `<span class="muted" title="${esc(tip.join(`
`))}">${time}${entry == null ? "" : "/" + usd(entry)}${partial ? " + ?" : ""}</span>`;
    }
    function shape(t, missTokens) {
      const think = thinkingUsd(t);
      return {
        cacheRead: t.cacheRead,
        usdCacheRead: t.usdCacheRead,
        write: t.cacheWrite1h + t.cacheWrite5m + (t.cacheWriteUnknown || 0),
        usdWrite: t.usdCacheWrite1h + t.usdCacheWrite5m + (t.usdCacheWriteUnknown || 0),
        unknownArticles: t.unknownArticles ? 1 : 0,
        answer: t.output - t.thinking,
        usdAnswer: t.usdOutput - think,
        thinking: t.thinking,
        usdThinking: think,
        input: t.input,
        usdInput: t.usdInput,
        missTokens: missTokens || 0,
        missUsd: typeof t.usdMiss === "number" ? t.usdMiss : missUsdOf(t, missTokens)
      };
    }
    const thinkingUsd = (t) => typeof t.usdThinking === "number" ? t.usdThinking : t.output ? t.usdOutput * t.thinking / t.output : 0;
    function missUsdOf(t, missTokens) {
      const written = t.cacheWrite1h + t.cacheWrite5m;
      if (!missTokens || !written)
        return 0;
      const write = (t.usdCacheWrite1h + t.usdCacheWrite5m) / written;
      const read = t.cacheRead ? t.usdCacheRead / t.cacheRead : 0;
      return missTokens * (write - read);
    }
    const MISS_CAUSES = {
      media: "клиент вырезал старые картинки",
      history: "клиент изменил старую переписку",
      "pause-5m": "пауза дольше 5 минут — кэш истёк",
      "pause-30m": "пауза дольше 30 минут — кэш истёк",
      "pause-1h": "пауза дольше часа — кэш истёк",
      model: "сменилась модель",
      setup: "изменился системный промпт или инструменты",
      unknown: "причина не определена"
    };
    const MISS_REASONS = {
      previous_message_not_found: "в кэше не найдено предыдущее сообщение",
      model_changed: "сменилась модель",
      messages_changed: "изменилась история разговора",
      system_changed: "изменился системный промпт",
      tools_changed: "изменились инструменты",
      unavailable: "причина недоступна"
    };
    function missTip(turn) {
      if (turn.missCauses) {
        const lines2 = Object.entries(turn.missCauses).sort((a, b) => b[1].tokens - a[1].tokens).map(([k, c]) => `${c.count} × ${MISS_CAUSES[k] || k} — ${usd(c.usd ?? missUsdOf(turn.totals, c.tokens))}`);
        return ["промахи кэша в этом запросе:", ...lines2].join(`
`);
      }
      const reasons = turn.missReasons;
      if (!reasons || !reasons.length)
        return "";
      const lines = reasons.map((r) => (MISS_REASONS[r.type] || r.type) + (r.cache_missed_input_tokens ? ` — ${tok(r.cache_missed_input_tokens)} токенов` : ""));
      return ["причина по данным сервера:", ...lines].join(`
`);
    }
    function articleCells(s, tip = "") {
      const max = Math.max(...ARTICLES.map(([, , m]) => s[m]));
      const missIn = s.write > 0 ? "write" : "input";
      return ARTICLES.map(([, k, m]) => {
        if (k === "input" && !showInput)
          return "";
        if (s[k] === 0 || k === "input" && s[k] <= INPUT_MIN)
          return DASH;
        const missNote = k === missIn && s.missUsd > 0 ? ` <span class="miss"${tip ? ` title="${esc(tip)}"` : ""}>пром ${usd(s.missUsd)}</span>` : "";
        return `<span class="num ${s[m] === max && !s.unknownArticles ? "top" : ""}"><b>${tok(s[k])}/${s.unknownArticles ? "н/д" : usd(s[m])}</b>${missNote}</span>`;
      }).join("");
    }
    const gauge = (pct) => `<span class="gauge" style="--f:${Math.max(0, Math.min(100, pct))}%"><i>${pct}%</i></span>`;
    const fill = (table, limit) => {
      if (!limit)
        return `${tok(table)}/—`;
      const pct = Math.round(table / limit * 100);
      return `<span class="${pct >= 80 ? "warn" : ""}">${gauge(pct)} ${tok(table)}/${tok(limit)}</span>`;
    };
    function tableCell(table, limitTokens, kid) {
      if (!table)
        return '<span class="col-table num">—</span>';
      if (!kid || kid.table == null)
        return `<span class="col-table muted">И ${fill(table, limitTokens)}</span>`;
      return `<span class="col-table muted">И ${fill(table, limitTokens)}<br>П ${fill(kid.table, kid.compactAt || limitTokens)}</span>`;
    }
    const flat = (s) => String(s).replace(/\s+/g, " ").toLowerCase();
    const said = (x) => [x.full || x.text || "", ...(x.followups || []).map((f) => f.full)].join(" ");
    function selection(thread, since, q) {
      const inPeriod = thread.turns.filter((x) => !since || new Date(x.at).getTime() >= since);
      const titleHit = !!q && flat(thread.title || "").includes(q);
      const turns = !q || titleHit ? inPeriod : inPeriod.filter((x) => flat(said(x)).includes(q));
      const sum = shape({ cacheRead: 0, usdCacheRead: 0, cacheWrite1h: 0, cacheWrite5m: 0, usdCacheWrite1h: 0, usdCacheWrite5m: 0, output: 0, thinking: 0, usdOutput: 0, input: 0, usdInput: 0 }, 0);
      let usdTotal = 0;
      let missTokens = 0;
      for (const x of turns) {
        const s = shape(x.totals, x.missTokens);
        for (const k of Object.keys(sum))
          sum[k] += s[k] || 0;
        usdTotal += x.usd;
        missTokens += x.missTokens || 0;
      }
      sum.missTokens = missTokens;
      return { sum, usd: usdTotal, unknownPrice: turns.some((x) => x.unknownPrice), turns, matched: !q || titleHit || turns.length > 0 };
    }
    const threadName = (t) => t.title || t.turns[0] && t.turns[0].text || t.id.slice(0, 8);
    const kindOf = (media) => String(media).startsWith("image/") ? "картинка" : media === "application/pdf" ? "PDF" : "файл";
    function mergeThreads(list) {
      const byId = new Map;
      for (const t of list) {
        const prev = byId.get(t.id);
        if (!prev) {
          byId.set(t.id, { ...t, turns: [...t.turns] });
          continue;
        }
        const turns = new Map(prev.turns.map((x) => [x.at, x]));
        for (const x of t.turns)
          turns.set(x.at, x);
        const newer = (t.lastAt || "") >= (prev.lastAt || "") ? t : prev;
        byId.set(t.id, { ...prev, ...newer, turns: [...turns.values()].sort((a, b) => a.at < b.at ? -1 : 1) });
      }
      return [...byId.values()].sort((a, b) => a.lastAt < b.lastAt ? 1 : -1);
    }
    function sourceThreads() {
      if (period !== 0)
        return state.threads;
      if (!archive) {
        if (!archiveAsked) {
          archiveAsked = true;
          vscode.postMessage("archive");
        }
        return state.threads;
      }
      if (!merged)
        merged = mergeThreads([...archive, ...state.threads]);
      return merged;
    }
    function sumOf(list) {
      const acc = shape({
        cacheRead: 0,
        usdCacheRead: 0,
        cacheWrite1h: 0,
        cacheWrite5m: 0,
        usdCacheWrite1h: 0,
        usdCacheWrite5m: 0,
        output: 0,
        thinking: 0,
        usdOutput: 0,
        input: 0,
        usdInput: 0
      }, 0);
      let usd2 = 0;
      for (const t of list) {
        for (const k of Object.keys(acc))
          acc[k] += t.window.sum[k] || 0;
        usd2 += t.window.usd;
      }
      return { sum: acc, usd: usd2, unknownPrice: list.some((t) => t.window.unknownPrice) };
    }
    function totalsRow(total, label, grand) {
      const { sum } = total;
      return `<div class="tot${grand ? " grand" : ""}">
    <span></span>
    <span class="lbl">${esc(label)}</span>
    <span class="sum">${amount(total.usd, total.unknownPrice)}</span>
    ${DASH}${DASH}${DASH}
    ${articleCells(sum)}
    ${DASH}
    <span class="col-table num">—</span>
  </div>`;
    }
    const cols = () => HEAD.length - (showInput ? 0 : 1);
    function groupRow(name, account) {
      return `<div class="gr"><span>${esc(name)}</span>${account ? `<span class="acct"> · ${esc(account.line)}</span>` : ""}</div>`;
    }
    const who = (x) => `${esc((x.model || "").replace("claude-", ""))} ${esc(x.effort || "")}`.trim();
    const payCell = (turns) => {
      const ways = [...new Set(turns.map((x) => x.account && x.account.short).filter(Boolean))];
      return ways.length ? `<span class="muted">${esc(ways.join(", "))}</span>` : DASH;
    };
    function headerRow() {
      return `<div class="hr">${HEAD.map((h, i) => {
        if (i === 10 && !showInput)
          return "";
        const cls = i === 12 ? ' class="col-table"' : i === 2 ? ' class="sum"' : "";
        return `<span${cls}>${h}</span>`;
      }).join("")}</div>`;
    }
    function render() {
      const since = windowStart(period);
      const threads = sourceThreads().map((t) => ({ ...t, window: selection(t, since, flat(query)) })).filter((t) => t.window.matched).filter((t) => t.window.usd > 0 || t.source === "opencode" && t.window.turns.length > 0).filter((t) => allProjects || t.project === state.current);
      showInput = threads.some((t) => t.window.sum.input > INPUT_MIN || t.window.turns.some((x) => (x.totals.input || 0) > INPUT_MIN));
      const grandTotal = sumOf(threads);
      renderAlert(state.unpriced);
      renderLimits(state.limits);
      document2.getElementById("period").innerHTML = PERIODS.map(([label, days]) => `<option value="${days}" ${days === period ? "selected" : ""}>${label}</option>`).join("");
      document2.getElementById("scope").value = allProjects ? "1" : "0";
      const groups = new Map;
      for (const t of threads) {
        const key = allProjects ? t.projectLabel : "";
        if (!groups.has(key))
          groups.set(key, []);
        groups.get(key).push(t);
      }
      const withHeads = true;
      const html = [...groups.entries()].map(([name, list2], g) => {
        const title = name || state.currentLabel || "проект";
        const head = (withHeads ? groupRow(title, g === 0 ? state.account : null) : "") + headerRow();
        return head + list2.map(threadRows).join("") + totalsRow(sumOf(list2), `Итого · ${title}`);
      }).join("");
      const grandRow = groups.size > 1 ? `<div class="gap"></div>${totalsRow(grandTotal, "ИТОГО по выборке", true)}` : "";
      const list = document2.getElementById("list");
      list.classList.toggle("with-input", showInput);
      list.innerHTML = threads.length ? html + grandRow : '<div class="empty">За выбранный период ничего нет.</div>';
      const now = Date.now();
      const ends = [
        ...threads.map((t) => freshTurn(t.window.turns)).filter(Boolean).map(cacheEnd),
        ...threads.filter((t) => t.childEntry).map((t) => new Date(t.childEntry.until).getTime())
      ].filter((e) => e > now);
      clearTimeout(flipTimer);
      if (ends.length)
        flipTimer = setTimeout(refresh, Math.min(...ends) - now + 1000);
      clearTimeout(tickTimer);
      if (busy.size)
        tickTimer = setTimeout(refresh, 30000);
      if (revealing)
        reveal();
    }
    let revealing = null;
    function reveal() {
      const id = revealing.id;
      const row = () => [...document2.querySelectorAll("#list .tr[data-id]")].find((r) => r.dataset.id === id);
      if (row()) {
        revealing = null;
        if (!open.has(id)) {
          open.add(id);
          render();
        }
        const cell = row().firstElementChild, area = document2.querySelector(".scroll");
        const head = document2.querySelector("#list .hr > *");
        area.scrollTop += cell.getBoundingClientRect().top - area.getBoundingClientRect().top - (head ? head.getBoundingClientRect().height : 0);
        return;
      }
      if (!(state.threads || []).some((t) => t.id === id)) {
        if (Date.now() > revealing.until)
          revealing = null;
        return;
      }
      const search = document2.getElementById("search");
      const scope = document2.getElementById("scope");
      const wider = PERIODS[PERIODS.findIndex(([, days]) => days === period) + 1];
      const control = search.value ? search : !allProjects ? scope : wider && document2.getElementById("period");
      if (!control) {
        revealing = null;
        return;
      }
      control.value = control === search ? "" : control === scope ? "1" : String(wider[1]);
      control.dispatchEvent(new Event(control === search ? "input" : "change", { bubbles: true }));
    }
    const HOLD = 1e4;
    let hovered = null;
    let hoverSince = 0;
    let pending = false;
    let holdTimer = 0;
    function refresh() {
      if (!hovered) {
        render();
        return;
      }
      pending = true;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(release, Math.max(0, hoverSince + HOLD - Date.now()));
    }
    function release() {
      clearTimeout(holdTimer);
      if (pending) {
        pending = false;
        render();
      }
    }
    function hover(el) {
      if (el === hovered)
        return;
      hovered = el;
      hoverSince = Date.now();
      if (!el)
        release();
    }
    document2.addEventListener("mouseover", (e) => hover(e.target.closest && e.target.closest("[title]") || null));
    document2.documentElement.addEventListener("mouseleave", () => hover(null));
    function threadRows(t) {
      const isOpen = open.has(t.id);
      const turns = t.window.turns.slice().reverse();
      const limit = expanded.has(t.id) ? turns.length : 10;
      const top = turns.find((x) => x.requests > 0) || turns[0];
      const at = top ? top.at : t.lastAt;
      const limitTokens = t.source === "opencode" ? top?.compactAt : top && top.compactAt || t.compactAt || t.contextSize;
      const tableNow = top ? top.table : t.table;
      const current = Boolean(top) && top.at === (freshTurn(t.turns) || {}).at;
      const lastKid = (t.turns.slice().reverse().find((x) => x.children && x.children.table) || {}).children;
      const kidTop = top && top.children && top.children.table ? top.children : current && lastKid ? { table: 0, compactAt: lastKid.compactAt } : null;
      const run = runningAt(t);
      const head = `<div class="tr" data-id="${esc(t.id)}">
    <span class="caret muted">${isOpen ? "▾" : "▸"}</span>
    <span class="name" title="${esc(threadName(t))}">${run ? SPIN : ""}${esc(threadName(t))}</span>
    <span class="sum">${amount(t.window.usd, t.window.unknownPrice)}</span>
    ${run ? going(run) : `<span class="muted">${when(at)}</span>`}
    ${cacheCell(top, current, t.childEntry)}
    ${DASH}
    ${articleCells(t.window.sum)}
    ${payCell(t.window.turns)}
    ${tableCell(tableNow, limitTokens, kidTop)}
  </div>`;
      if (!isOpen)
        return head;
      const rows = turns.slice(0, limit).map((x, i) => {
        const key = `${t.id}|${x.at}`;
        const shown = openText.has(key);
        const later = (x.followups || []).map((f) => ({ mark: `посреди хода, ${when(f.at).slice(-5)}`, text: f.full, files: f.files || [] }));
        const tip = shown ? "" : ` title="${esc([x.full || x.text, ...later.map((f) => `— ${f.mark} —
${f.text}`)].join(`

`))}"`;
        const files = [...(x.files || []).map((f) => ({ ...f, mark: "" })), ...later.flatMap((f) => f.files.map((a) => ({ ...a, mark: f.mark })))];
        const attached = files.length ? `<span class="qa">${files.map((f) => `<a data-open="${esc(f.path)}">${kindOf(f.media)} · ${esc(f.label || f.path)}</a>${f.mark ? ` <span class="qf">${esc(f.mark)}</span>` : ""}`).join(`
`)}</span>

` : "";
        const body = attached + esc(x.full || x.text) + later.map((f) => `

<span class="qf">${esc(f.mark)}</span>
${esc(f.text)}`).join("");
        return `<div class="qr ${i === 0 ? "first" : ""}">
    <span></span>
    <span class="name${shown ? " open" : ""}" data-turn="${esc(key)}"${tip}><span class="clip">${x.at === run ? SPIN : ""}${esc(x.text)}</span></span>
    <span class="sum">${amount(x.usd, x.unknownPrice)}</span>
    ${x.at === run ? going(run) : `<span class="muted">${when(x.at)}</span>`}
    ${DASH}
    <span class="muted">И: ${who(x)}${x.children ? `<br>П: ${who(x.children)}` : ""}</span>
    ${articleCells(shape(x.totals, x.missTokens), missTip(x))}
    ${payCell([x])}
     ${tableCell(x.table, t.source === "opencode" ? x.compactAt : x.compactAt || limitTokens, x.children)}
  </div>` + (shown ? `<div class="qt">${body}</div>` : "");
      }).join("");
      const more = turns.length > limit ? `<div class="more"><button data-expand="${esc(t.id)}">показать все запросы (${turns.length})</button></div>` : "";
      return head + rows + more;
    }
    document2.addEventListener("change", (e) => {
      if (e.target.id === "scope") {
        allProjects = e.target.value === "1";
        render();
      }
      if (e.target.id === "period") {
        period = Number(e.target.value);
        render();
      }
    });
    document2.getElementById("search").addEventListener("input", (e) => {
      query = e.target.value.trim();
      render();
    });
    document2.addEventListener("click", (e) => {
      const file = e.target.closest("a[data-open]");
      if (file) {
        vscode.postMessage({ kind: "open", path: file.dataset.open });
        return;
      }
      const exp = e.target.closest("button[data-expand]");
      if (exp) {
        expanded.add(exp.dataset.expand);
        render();
        return;
      }
      const cap = e.target.closest(".name[data-turn]");
      if (cap) {
        if (!String(window2.getSelection())) {
          const key = cap.dataset.turn;
          if (openText.has(key))
            openText.delete(key);
          else
            openText.add(key);
          render();
        }
        return;
      }
      const row = e.target.closest(".tr");
      if (row) {
        const id = row.dataset.id;
        if (open.has(id))
          open.delete(id);
        else
          open.add(id);
        render();
      }
    });
    window2.addEventListener("message", (e) => {
      const m = e.data;
      if (m && m.kind === "source") {
        archive = null;
        archiveAsked = false;
        merged = null;
        busy = new Set;
        return;
      }
      if (m && m.kind === "busy") {
        busy = new Set(m.ids || []);
        refresh();
        return;
      }
      if (m && m.kind === "reveal") {
        revealing = { id: m.id, until: Date.now() + 1e4 };
        render();
        return;
      }
      if (m && m.kind === "archive")
        archive = m.threads || [];
      else
        state = (m && m.kind === "live" ? m.data : m) || { threads: [] };
      merged = null;
      refresh();
    });
    vscode.postMessage("ready");
    render();
  };
});

// gui.cjs
var { Command, Plugin, Slot } = require("@opencode/plugin/gui");
var { createSignal, createEffect, onCleanup } = require("solid-js");
var { sources } = require_sources();
var { markup, mount } = require_renderer();
var THEMES = {
  light: {
    foreground: "#3B3B3B",
    descriptionForeground: "#717171",
    "panel-background": "#F8F8F8",
    "editor-background": "#FFFFFF",
    "dropdown-background": "#FFFFFF",
    "dropdown-border": "#CECECE",
    "textLink-foreground": "#005FB8",
    "list-hoverBackground": "#F2F2F2",
    "charts-blue": "#1a85ff",
    "charts-orange": "#BF8803",
    "charts-red": "#E51400"
  },
  dark: {
    foreground: "#CCCCCC",
    descriptionForeground: "#9D9D9D",
    "panel-background": "#181818",
    "editor-background": "#1F1F1F",
    "dropdown-background": "#313131",
    "dropdown-border": "#3C3C3C",
    "textLink-foreground": "#4daafc",
    "list-hoverBackground": "#2A2D2E",
    "charts-blue": "#3794FF",
    "charts-orange": "#D18616",
    "charts-red": "#F14C4C"
  }
};
var FONTS = {
  macos: "Menlo, Monaco, 'Courier New', monospace",
  windows: "Consolas, 'Courier New', monospace",
  linux: "'Droid Sans Mono', 'monospace', monospace"
};
function remembered(name, fallback) {
  try {
    const value = sessionStorage.getItem(`claude-usage-panel.${name}`);
    return value === null ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
}
function remember(name, value) {
  try {
    sessionStorage.setItem(`claude-usage-panel.${name}`, JSON.stringify(value));
  } catch {}
}
function stored(name) {
  try {
    return localStorage.getItem(`claude-usage-panel.${name}`);
  } catch {
    return null;
  }
}
function store(name, value) {
  try {
    localStorage.setItem(`claude-usage-panel.${name}`, value);
  } catch {}
}
function wholePath(shown) {
  const selection = window.getSelection();
  const kept = selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  const clipboard = new DataTransfer;
  selection.selectAllChildren(shown);
  shown.dispatchEvent(new ClipboardEvent("copy", { clipboardData: clipboard, bubbles: true, cancelable: true }));
  selection.removeAllRanges();
  if (kept)
    selection.addRange(kept);
  return clipboard.getData("text/plain") || undefined;
}
module.exports = Plugin.define({
  setup(ctx) {
    const [opened, setOpened] = createSignal(remembered("opened", false));
    const toggle = () => setOpened((value) => {
      remember("opened", !value);
      return !value;
    });
    ctx.add(Command, () => ({
      id: "toggle",
      title: "Показать / скрыть расход",
      group: "Расход",
      section: "general",
      bind: "mod+alt+u",
      run: toggle
    }));
    ctx.add(Slot, { at: "window.bottom", render() {
      const container = document.createElement("section");
      const button = document.createElement("button");
      const error = document.createElement("div");
      error.setAttribute("role", "status");
      const frame = document.createElement("iframe");
      const preview = document.createElement("div");
      preview.hidden = true;
      button.type = "button";
      button.onclick = toggle;
      frame.title = "Расход по проектам и тредам";
      frame.setAttribute("sandbox", "allow-same-origin");
      const grip = document.createElement("div");
      grip.title = "Потяните, чтобы изменить высоту расхода";
      const fit = (h) => Math.round(Math.min(Math.max(h, 120), window.innerHeight - 160));
      const saved = Number(stored("height")) || 0;
      frame.style.cssText = `display:block;border:0;width:100%;height:${saved ? `${fit(saved)}px` : "34vh"};min-height:120px`;
      grip.onpointerdown = (down) => {
        down.preventDefault();
        grip.setPointerCapture(down.pointerId);
        const top = down.clientY, start = frame.offsetHeight;
        frame.style.pointerEvents = "none";
        grip.onpointermove = (move) => {
          frame.style.height = `${fit(start + top - move.clientY)}px`;
        };
        grip.onpointerup = grip.onpointercancel = () => {
          grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
          frame.style.pointerEvents = "";
          store("height", String(frame.offsetHeight));
        };
      };
      container.append(grip, button, error, preview, frame);
      let disposed = false, drawing = false, dirty = false, ready = false, drawn = false;
      let data, currentKey, currentClient, unsubscribe, timer, objectURL;
      const { tables: kept } = ctx.storage.memory("tables", { initial: { tables: new Map } })[0];
      function closePreview() {
        preview.replaceChildren();
        preview.hidden = true;
        if (objectURL)
          URL.revokeObjectURL(objectURL);
        objectURL = undefined;
      }
      function openPreview(file) {
        closePreview();
        if (disposed)
          return;
        const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
        const close = document.createElement("button");
        close.type = "button";
        close.textContent = `Закрыть вложение · ${file.name}`;
        close.onclick = closePreview;
        preview.append(close);
        let content;
        const previewable = ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"].includes(file.mime);
        objectURL = URL.createObjectURL(new Blob([bytes], { type: previewable ? file.mime : "application/octet-stream" }));
        const download = document.createElement("a");
        download.href = objectURL;
        download.download = file.name;
        download.textContent = "Сохранить файл";
        preview.append(" · ", download);
        if (previewable) {
          content = document.createElement(file.mime === "application/pdf" ? "iframe" : "img");
          if (file.mime === "application/pdf")
            content.setAttribute("sandbox", "");
          content.src = objectURL;
        } else {
          content = document.createElement("pre");
          content.textContent = new TextDecoder().decode(bytes);
        }
        content.style.cssText = "display:block;max-height:30vh;max-width:100%;overflow:auto";
        preview.append(content);
        preview.hidden = false;
      }
      const post = (message) => {
        if (ready && !disposed)
          frame.contentWindow.dispatchEvent(new MessageEvent("message", { data: message }));
      };
      const status = (e) => {
        if (!disposed)
          error.textContent = e ? `⚠ ${e.message}` : "";
      };
      const selected = () => {
        const server = ctx.sessions.current()?.server ?? ctx.servers?.list().map((id) => ctx.servers.get(id)).find((item) => item?.builtin);
        return { key: server?.id ?? "own", client: () => server?.client ?? ctx.client };
      };
      const [draft, setDraft] = createSignal();
      let copied = {};
      const poll = setInterval(() => {
        const shown = ctx.sessions.current() ? null : document.querySelector('[data-slot="new-session-location-path"]');
        let folder = shown?.textContent.trim() || undefined;
        if (folder?.includes("…")) {
          if (copied.row !== shown || copied.cut !== folder)
            copied = { row: shown, cut: folder, path: wholePath(shown) };
          folder = copied.path;
        }
        if (folder !== draft())
          setDraft(() => folder);
      }, 1000);
      let seen;
      const place = () => {
        const folder = ctx.sessions.current()?.directory ?? draft() ?? seen;
        if (folder)
          seen = folder;
        return folder;
      };
      const font = FONTS[ctx.desktop?.os] ?? FONTS.macos;
      const theme = () => {
        const dark = ctx.appearance.mode() === "dark";
        const colors = THEMES[dark ? "dark" : "light"];
        container.style.cssText = `background:${colors["panel-background"]}`;
        grip.style.cssText = `height:6px;cursor:ns-resize;touch-action:none;border-top:1px solid ${colors["dropdown-border"]}`;
        button.style.cssText = `display:block;padding:8px 10px 2px;border:0;background:none;cursor:pointer;color:${colors.foreground};font:700 13px ${font}`;
        error.style.cssText = `padding:0 10px;color:${colors["charts-red"]};font:700 13px ${font}`;
        const style = frame.contentDocument?.documentElement?.style;
        if (!style)
          return;
        for (const [key, value] of Object.entries({ ...colors, "editor-font-family": font, "editor-font-size": "13px" })) {
          style.setProperty("--vscode-" + key, value);
        }
        style.colorScheme = dark ? "dark" : "light";
        frame.contentDocument.body?.classList.toggle("vscode-dark", dark);
        frame.contentDocument.body?.classList.add("fill-width");
      };
      const showKept = () => {
        if (drawn || !ready || disposed || !opened())
          return;
        const { key } = selected(), folder = place(), own = `${key}
${folder ?? ""}`;
        const shelf = kept.has(own) ? own : [...kept.keys()].findLast((name) => name.startsWith(`${key}
`));
        if (shelf === undefined)
          return;
        const table = kept.get(shelf);
        if (!folder)
          seen = shelf.slice(key.length + 1) || undefined;
        post({ kind: "live", data: table.data });
        post({ kind: "busy", ids: table.ids });
        drawn = true;
      };
      const refresh = async () => {
        if (!ready || disposed || !opened())
          return;
        showKept();
        if (drawing) {
          dirty = true;
          return;
        }
        drawing = true;
        try {
          do {
            dirty = false;
            const pick = selected();
            if (pick.key !== currentKey) {
              unsubscribe?.();
              data = sources(pick.client, ctx.desktop?.os === "linux");
              currentKey = pick.key;
              currentClient = pick.client();
              unsubscribe = data.onUpdate(refresh);
              closePreview();
              post({ kind: "source" });
            } else if (pick.client() !== currentClient) {
              unsubscribe?.();
              currentClient = pick.client();
              unsubscribe = data.onUpdate(refresh);
            }
            const current = ctx.sessions.current();
            const directory = place();
            const shelf = `${currentKey}
${directory ?? ""}`;
            const value = await data.snapshot(directory);
            if (disposed || !opened())
              return;
            if (pick.key !== selected().key || current?.key !== ctx.sessions.current()?.key || directory !== place()) {
              dirty = true;
              continue;
            }
            post({ kind: "live", data: value.data });
            post({ kind: "busy", ids: value.ids });
            drawn = true;
            kept.delete(shelf);
            kept.set(shelf, { data: value.data, ids: value.ids });
            for (const old of [...kept.keys()].slice(0, Math.max(0, kept.size - 4)))
              kept.delete(old);
            if (reveal) {
              post({ kind: "reveal", id: reveal });
              reveal = undefined;
            }
            status(value.failing && Date.now() - value.failing.since > 5000 && { message: value.failing.text });
          } while (dirty);
        } catch (e) {
          status(e);
        } finally {
          drawing = false;
        }
      };
      frame.onload = () => {
        if (disposed)
          return;
        const win = frame.contentWindow;
        ready = true;
        theme();
        mount(win, win.document, () => ({ postMessage: async (message) => {
          try {
            if (message === "ready") {
              await refresh();
              return;
            }
            const source = data;
            const current = () => source === data && currentKey === selected().key && opened() && !disposed;
            if (message === "archive" && source) {
              const threads = await source.archived();
              if (current())
                post({ kind: "archive", threads });
            }
            if (message?.kind === "open" && source) {
              const file = await source.attachment(message.path);
              if (current())
                openPreview(file);
            }
          } catch (e) {
            status(e);
          }
        } }), win.setTimeout.bind(win), win.clearTimeout.bind(win));
        const controls = ["scope", "period", "search"].map((id) => win.document.getElementById(id)).filter(Boolean);
        const filters = remembered("filters", {});
        for (const control of controls) {
          const event = control.id === "search" ? "input" : "change";
          if (typeof filters[control.id] === "string" && filters[control.id] !== control.value) {
            control.value = filters[control.id];
            control.dispatchEvent(new win.Event(event, { bubbles: true }));
          }
          control.addEventListener(event, () => remember("filters", Object.fromEntries(controls.map((c) => [c.id, c.value]))));
        }
      };
      let reveal;
      const showThread = (event) => {
        if (typeof event.detail?.id !== "string")
          return;
        reveal = event.detail.id;
        if (opened())
          refresh();
        else
          toggle();
      };
      window.addEventListener("claude-usage-panel:show", showThread);
      let quiet;
      const entryAsked = (event) => {
        const { id, reply } = event.detail ?? {};
        if (typeof id !== "string" || typeof reply !== "function")
          return;
        const pick = selected();
        if (quiet?.key !== pick.key)
          quiet = { key: pick.key, source: sources(pick.client, ctx.desktop?.os === "linux") };
        (pick.key === currentKey && data ? data : quiet.source).entry(id).then(reply, status);
      };
      window.addEventListener("claude-usage-panel:entry", entryAsked);
      frame.srcdoc = markup;
      createEffect(() => {
        const shown = opened();
        place();
        selected();
        theme();
        button.textContent = shown ? "Расход ▾" : "Расход ▴";
        button.setAttribute("aria-expanded", String(shown));
        frame.style.display = shown ? "block" : "none";
        error.hidden = !shown;
        grip.hidden = !shown;
        clearInterval(timer);
        if (shown) {
          refresh();
          timer = setInterval(refresh, 3000);
        } else {
          closePreview();
          unsubscribe?.();
          unsubscribe = undefined;
          currentClient = undefined;
          drawn = false;
        }
      });
      onCleanup(() => {
        disposed = true;
        clearInterval(timer);
        clearInterval(poll);
        closePreview();
        unsubscribe?.();
        window.removeEventListener("claude-usage-panel:show", showThread);
        window.removeEventListener("claude-usage-panel:entry", entryAsked);
      });
      return container;
    } });
  }
});
