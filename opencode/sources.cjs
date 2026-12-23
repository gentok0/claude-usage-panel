const contract = require('./contract.cjs');
const { modelKey, pathKey, projectName, projectSession, slim, claudeRequests } = require('./data.cjs');

// Keep only projections in memory, not copies of transcripts. Always follow
// the server's cursor; the first page and the current project are not all history.
function sources(client, caseSensitive = true) {
  const rpc = client.rpc(contract);
  const cache = new Map();
  const normalize = d => caseSensitive ? pathKey(d) : pathKey(d).toLowerCase();
  // Threads deleted in OpenCode, from what the panel's server saved: asked again when the list changes.
  let baseline, archive, gone = { key: undefined, threads: [] };
  // A listed thread the server has not saved goes to it once, from its full history; one thread at a time.
  const sent = new Set();
  let backlog = Promise.resolve();
  async function snapshot(directory) {
    if (!baseline?.cutoff) {
      const current = await rpc.legacy({ archive: false });
      if (current.cutoff !== baseline?.cutoff) { archive = undefined; cache.clear(); }
      baseline = current;
    }
    const projectFor = new Map(baseline.projects.map(p => [normalize(p.dir), p]));
    const active = await client.session.active();
    const found = new Map(), listed = new Set();
    const models = new Map((await client.model.list()).data.map(m => [modelKey(m), m]));
    const prices = JSON.stringify([...models].map(([key, m]) => [key, m.cost]));
    let cursor;
    do {
      const page = await client.session.list(cursor ? { limit: 100, cursor } : { limit: 100, order: 'desc' });
      for (const info of page.data) {
        listed.add(info.id);
        if (info.metadata?.judgeOwner || info.time.updated < baseline.cutoff) continue;
        found.set(info.id, info);
        const stamp = JSON.stringify([info.time.updated, info.title, info.location.directory, info.cost, info.tokens, prices]);
        if (cache.get(info.id)?.stamp === stamp && !Object.hasOwn(active, info.id)) continue;
        const dir = info.location.directory;
        // Reading the history must not open old project locations or start their MCPs.
        const input = { sessionID: info.id };
        const [transcript, extra, metrics] = await Promise.all([
          client.experimental.session.export(input),
          rpc.receipts({ ...input, directory: dir }),
          Object.hasOwn(active, info.id) ? client.experimental.session.contextUsage(input) : Promise.resolve({ steps: [] }),
        ]);
        const requests = transcript.messages.filter(m => m.model?.providerID === 'claude-agent' && m.tokens &&
          (m.time.completed ?? m.time.created) >= baseline.cutoff).map(m => ({
          id: m.id, tokens: m.tokens, refs: (m.content ?? []).map(p => p.native).filter(v => v?.messageID && v?.sessionID)
            .map(({ messageID, sessionID }) => ({ messageID, sessionID })),
        })).filter(r => r.refs.length);
        const details = requests.length ? (await rpc.claude({ requests })).details : {};
        const value = projectSession(info, transcript.messages, extra.items,
          { cutoff: baseline.cutoff, rates: baseline.rates, models, window: metrics.window,
            measuredMessage: metrics.steps.at(-1)?.messageID, details });
        const legacyProject = projectFor.get(normalize(dir));
        if (value && legacyProject) {
          value.thread.project = legacyProject.key;
          value.thread.projectLabel = legacyProject.label;
        }
        cache.set(info.id, { stamp, value });
      }
      cursor = page.cursor?.next;
    } while (cursor);
    for (const id of cache.keys()) if (!found.has(id)) cache.delete(id);
    const key = JSON.stringify([[...listed].sort(), prices, baseline.cutoff]);
    if (gone.key !== key) {
      const kept = await Promise.resolve().then(() => rpc.kept({ except: [...listed] })).catch(() => ({ threads: [] }));
      gone = { key, threads: (kept.threads ?? []).map(record => {
        const value = projectSession(record.info, record.messages, record.receipts,
          { cutoff: baseline.cutoff, rates: baseline.rates, models, details: record.details ?? {} });
        const legacyProject = projectFor.get(normalize(record.info.location.directory));
        if (value) value.thread.title = `${record.info.title} · удалён`;
        if (value && legacyProject) Object.assign(value.thread, { project: legacyProject.key, projectLabel: legacyProject.label });
        return value;
      }).filter(Boolean) };
      const saved = Array.isArray(kept.saved) && new Set(kept.saved);
      for (const [id, info] of saved ? found : []) if (!saved.has(id) && !sent.has(id)) {
        sent.add(id);
        backlog = backlog.then(async () => {
          const { messages } = await client.experimental.session.export({ sessionID: id });
          await rpc.keep({ info: { id, title: info.title, time: info.time, location: { directory: info.location.directory } },
            messages: messages.map(slim), requests: claudeRequests(messages) });
        }).catch(() => sent.delete(id));
      }
    }
    const threads = [...baseline.dashboard.threads];
    const unpriced = { ...baseline.dashboard.unpriced };
    for (const value of [...[...cache.values()].map(entry => entry.value), ...gone.threads]) if (value) {
      threads.push(value.thread);
      for (const [k, n] of Object.entries(value.unpriced)) unpriced[k] = (unpriced[k] ?? 0) + n;
    }
    const limits = (await Promise.resolve().then(() => rpc.limits({})).catch(() => ({}))).limits;
    // Freshest first, as the VS Code builder hands them over: the cache keeps a new thread at its end.
    threads.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
    const current = directory && projectFor.get(normalize(directory));
    // The snapshot's Claude Code billing does not describe OpenCode's own providers.
    return { data: { ...baseline.dashboard, source: 'opencode', threads, unpriced, account: null, ...(limits ? { limits } : {}),
      current: current?.key ?? (directory ? pathKey(directory) : ''), currentLabel: current?.label ?? (directory ? projectName(directory) : '') },
    ids: Object.keys(active) };
  }
  return {
    snapshot,
    archived: async () => (archive ??= (await rpc.legacy({ archive: true })).threads),
    async attachment(file) {
      if (!file.startsWith('opencode-attachment:')) return rpc.attachment({ path: file });
      const match = /^opencode-attachment:([^:]+):([^:]+):(\d+)$/.exec(file);
      if (!match) throw new Error('Неизвестная ссылка на вложение');
      const msg = await client.session.message.get({ sessionID: decodeURIComponent(match[1]), messageID: decodeURIComponent(match[2]) });
      const found = msg.type === 'user' && msg.files?.[Number(match[3])];
      if (!found) throw new Error('В источнике OpenCode нет этого вложения');
      return { name: found.name ?? found.mime, mime: found.mime, data: found.data };
    },
    onUpdate: fn => rpc.events.on('updated', fn),
  };
}
module.exports = { sources };
