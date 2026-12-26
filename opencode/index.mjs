import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import contract from './contract.cjs';
import projection from './data.cjs';
import { readLegacySnapshot } from '../scripts/legacy-snapshot.mjs';
import { claudeDetails, estimatedDetails } from './claude-details.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const absent = error => { if (error.code !== 'ENOENT') throw error; };
const turnEnds = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']);
const byKey = (older = [], newer = [], key = item => item.id) => {
  const items = new Map(older.map(item => [key(item), item]));
  for (const item of newer) items.set(key(item), item);
  return [...items.values()];
};
const { slim, claudeRequests } = projection;

export default {
  id: 'usage-panel',
  async setup(ctx) {
    const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
    const snapshot = ctx.options.legacySnapshot || path.join(data, 'opencode', 'usage-panel', 'legacy');
    const keptDir = path.join(data, 'opencode', 'usage-panel', 'kept');
    let legacy, cutoff, allowed, projects;
    async function history() {
      if (legacy) return legacy;
      const marker = await fs.readFile(path.join(snapshot, 'snapshot.json'), 'utf8').catch(absent);
      if (marker === undefined) {
        if (ctx.options.legacySnapshot) throw new Error('Не найден настроенный снимок старой панели');
        return { dashboard: { threads: [] }, archived: [] };
      }
      const record = JSON.parse(marker);
      const data = readLegacySnapshot(snapshot);
      cutoff = Date.parse(record.capturedAt);
      allowed = new Set(Object.keys(record.files).filter(f => f.startsWith('archive/files/')).map(f => path.resolve(snapshot, f)));
      const byDir = new Map([...data.archived, ...data.dashboard.threads].filter(t => t.dir)
        .map(t => [t.dir, { dir: t.dir, key: t.project, label: t.projectLabel }]));
      projects = [...byDir.values()];
      legacy = data;
      return legacy;
    }
    // The private executor publishes native counters keyed by public turn and
    // message ID. Only counters leave this method; drafts and reviews stay private.
    async function receiptsOf(sessionID, directory) {
      const real = await fs.realpath(directory).catch(absent) ?? directory;
      const folder = path.join(state, 'claude-judge', 'reviews', hash(real), hash(sessionID));
      const names = await fs.readdir(folder).catch(absent) ?? [];
      const items = [];
      for (const n of names.filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
        const row = JSON.parse(await fs.readFile(path.join(folder, n), 'utf8'));
        if (row.publicID === sessionID) for (const r of row.receipts ?? []) {
          const claude = r.claude ?? (projection.providers[r.model?.providerID]?.journal ? estimatedDetails(r.name, r.tokens) : undefined);
          items.push({ ...r, ...(claude ? { claude } : {}), publicTurn: row.turn });
        }
      }
      return items;
    }
    // A thread deleted in OpenCode keeps its spend: the panel saves what the table needs for the thread and adds it to what it
    // saved before, so the turns a compaction took from OpenCode's context stay too.
    const saving = new Map();
    // The last name each thread got while this server runs: a save that read the thread before its rename keeps the new name.
    const names = new Map();
    function save(info, messages, requests) {
      const next = (saving.get(info.id) ?? Promise.resolve()).then(async () => {
        const file = path.join(keptDir, hash(info.id) + '.json');
        const old = JSON.parse(await fs.readFile(file, 'utf8').catch(absent) ?? 'null');
        const record = { info: { id: info.id, title: names.get(info.id) ?? info.title, time: info.time, location: { directory: info.location.directory } },
          messages: byKey(old?.messages, messages.map(slim), m => m.id ?? `${m.type}:${m.time?.created}`),
          receipts: byKey(old?.receipts, await receiptsOf(info.id, info.location.directory), r => `${r.sessionID}:${r.id}`),
          details: { ...old?.details, ...(requests.length ? await claudeDetails(requests) : {}) } };
        await fs.mkdir(keptDir, { recursive: true, mode: 0o700 });
        const tmp = `${file}.${randomUUID()}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
        await fs.rename(tmp, file);
      }).catch(() => {});
      saving.set(info.id, next);
      return next;
    }
    // A new name goes into the saved copy at once and from the event itself: by the time the thread could be read it may be gone.
    // Only the thread's own project writes the copy, as with a turn's end: two servers rewriting one file could lose the turns
    // one of them saved. Null when there is no saved copy yet, false when the copy is another project's.
    function retitle(sessionID, title) {
      names.set(sessionID, title);
      const next = (saving.get(sessionID) ?? Promise.resolve()).then(async () => {
        const file = path.join(keptDir, hash(sessionID) + '.json');
        const record = JSON.parse(await fs.readFile(file, 'utf8').catch(absent) ?? 'null');
        if (!record) return null;
        const dir = record.info.location.directory;
        if (await fs.realpath(dir).catch(() => dir) !== await here) return false;
        record.info.title = title;
        const tmp = `${file}.${randomUUID()}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
        await fs.rename(tmp, file);
        return true;
      });
      saving.set(sessionID, next.catch(() => {}));
      return next;
    }
    // A turn's end comes without a directory and reaches the server of every open project: the thread's own project saves it.
    const here = fs.realpath(ctx.location.directory).catch(() => ctx.location.directory);
    async function keep(sessionID) {
      const info = await ctx.session.get({ sessionID });
      const own = await fs.realpath(info.location.directory).catch(() => info.location.directory);
      if (info.metadata?.judgeOwner || own !== await here) return;
      const listed = await ctx.session.context({ sessionID });
      const messages = Array.isArray(listed) ? listed : listed.data;
      await save(info, messages, claudeRequests(messages));
    }
    const rpc = await ctx.rpc.register(contract, {
      claude: async ({ requests }) => ({ details: await claudeDetails(requests) }),
      legacy: async ({ archive }) => {
        const data = await history();
        return archive ? { threads: data.archived } : { dashboard: data.dashboard, cutoff: cutoff ?? 0, projects: projects ?? [], rates: ctx.options.rates ?? {} };
      },
      receipts: async ({ sessionID, directory }) => ({ items: await receiptsOf(sessionID, directory) }),
      // The subscriptions' percentages the judge saw last: Claude's with its answers, ChatGPT's by its report. Without the judge, none.
      limits: async () => ({ limits: JSON.parse(await fs.readFile(path.join(state, 'claude-judge', 'limits.json'), 'utf8').catch(absent) ?? '{}') }),
      // The saved threads OpenCode no longer has, and which of the ones it still has are saved and under which name: the window
      // names those it lists.
      kept: async ({ except }) => {
        const listed = new Set(except);
        const threads = [], saved = [], titles = {};
        for (const name of (await fs.readdir(keptDir).catch(absent) ?? []).filter(n => n.endsWith('.json'))) {
          const record = JSON.parse(await fs.readFile(path.join(keptDir, name), 'utf8'));
          if (listed.has(record.info.id)) {
            saved.push(record.info.id);
            // A thread saved before it got a name has none, and OpenCode fails the whole answer over one undefined field.
            titles[record.info.id] = record.info.title ?? '';
          } else threads.push(record);
        }
        return { threads, saved, titles };
      },
      // A thread with no turn end since the panel began saving threads: the window sends it from its full history.
      keep: async ({ info, messages, requests }) => {
        await save(info, messages, requests);
        return {};
      },
      attachment: async ({ path: file }) => {
        await history();
        const target = path.resolve(file);
        if (!allowed?.has(target)) throw new Error('Вложения нет в проверенном снимке');
        const base = await fs.realpath(path.join(snapshot, 'archive/files'));
        const real = await fs.realpath(target);
        const relative = path.relative(base, real);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await fs.stat(real)).isFile()) {
          throw new Error('Вложение вне архива');
        }
        const ext = path.extname(real).toLowerCase();
        const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
          '.webp': 'image/webp', '.pdf': 'application/pdf' })[ext] ?? 'text/plain';
        return { name: path.basename(real), mime, data: (await fs.readFile(real)).toString('base64') };
      },
    });
    const controller = new AbortController();
    const events = ctx.event.subscribe({ types: ['session.step.ended', 'session.usage.updated', 'session.execution.started',
      'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.inbox.delivered', 'session.renamed'],
      signal: controller.signal });
    const listen = (async () => {
      for await (const event of events) {
        if (turnEnds.has(event.type) && event.data?.sessionID) void keep(event.data.sessionID).catch(() => {});
        // A thread deleted after a rename shows the new name: the window rereads the saved copies when told one of them changed.
        if (event.type === 'session.renamed' && event.data?.sessionID && typeof event.data.title === 'string') {
          const written = await retitle(event.data.sessionID, event.data.title).catch(() => false);
          if (written) await rpc.events.emit('updated', { kept: Date.now() });
          else if (written === null) void keep(event.data.sessionID).catch(() => {});
        }
        if (event.location?.directory === ctx.location.directory) await rpc.events.emit('updated', {});
      }
    })();
    return async () => { controller.abort(); await listen.catch(() => {}); await Promise.allSettled(saving.values()); };
  },
};
