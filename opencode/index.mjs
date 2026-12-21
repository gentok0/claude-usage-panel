import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import contract from './contract.cjs';
import { readLegacySnapshot } from '../scripts/legacy-snapshot.mjs';
import { claudeDetails, estimatedDetails } from './claude-details.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const absent = error => { if (error.code !== 'ENOENT') throw error; };

export default {
  id: 'usage-panel',
  async setup(ctx) {
    const snapshot = ctx.options.legacySnapshot || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'usage-panel', 'legacy');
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
    const rpc = await ctx.rpc.register(contract, {
      claude: async ({ requests }) => ({ details: await claudeDetails(requests) }),
      legacy: async ({ archive }) => {
        const data = await history();
        return archive ? { threads: data.archived } : { dashboard: data.dashboard, cutoff: cutoff ?? 0, projects: projects ?? [], rates: ctx.options.rates ?? {} };
      },
      receipts: async ({ sessionID, directory }) => {
        // The private executor publishes native counters keyed by public turn and
        // message ID. Only counters leave this method; drafts and reviews stay private.
        const real = await fs.realpath(directory).catch(absent) ?? directory;
        const folder = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
          'claude-judge', 'reviews', hash(real), hash(sessionID));
        const names = await fs.readdir(folder).catch(absent) ?? [];
        const items = [];
        for (const n of names.filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
          const row = JSON.parse(await fs.readFile(path.join(folder, n), 'utf8'));
          if (row.publicID === sessionID) for (const r of row.receipts ?? []) {
            const claude = r.claude ?? (r.model?.providerID === 'claude-agent' ? estimatedDetails(r.name, r.tokens) : undefined);
            items.push({ ...r, ...(claude ? { claude } : {}), publicTurn: row.turn });
          }
        }
        return { items };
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
      'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.inbox.delivered'], signal: controller.signal });
    const listen = (async () => {
      for await (const event of events) if (event.location?.directory === ctx.location.directory) await rpc.events.emit('updated', {});
    })();
    return async () => { controller.abort(); await listen.catch(() => {}); };
  },
};
