const { Command, Plugin, Slot } = require('@opencode/plugin/gui');
const { createSignal, createEffect, onCleanup } = require('solid-js');
const { sources } = require('./sources.cjs');
const { markup, mount } = require('./renderer.cjs'); // generated from the existing panel.html at build time

// The table looks as it does in VS Code: Light Modern and Dark Modern colours and
// VS Code's default editor font for the system, 13px.
const THEMES = {
  light: { foreground: '#3B3B3B', descriptionForeground: '#717171', 'panel-background': '#F8F8F8', 'editor-background': '#FFFFFF',
    'dropdown-background': '#FFFFFF', 'dropdown-border': '#CECECE', 'textLink-foreground': '#005FB8', 'list-hoverBackground': '#F2F2F2',
    'charts-blue': '#1a85ff', 'charts-orange': '#BF8803', 'charts-red': '#E51400' },
  dark: { foreground: '#CCCCCC', descriptionForeground: '#9D9D9D', 'panel-background': '#181818', 'editor-background': '#1F1F1F',
    'dropdown-background': '#313131', 'dropdown-border': '#3C3C3C', 'textLink-foreground': '#4daafc', 'list-hoverBackground': '#2A2D2E',
    'charts-blue': '#3794FF', 'charts-orange': '#D18616', 'charts-red': '#F14C4C' },
};
const FONTS = { macos: "Menlo, Monaco, 'Courier New', monospace", windows: "Consolas, 'Courier New', monospace",
  linux: "'Droid Sans Mono', 'monospace', monospace" };

// OpenCode starts this part afresh on each new revision of the plugin, as when a thread of another
// project opens: whether the table is open and its filters live in the window's session storage.
function remembered(name, fallback) {
  try { const value = sessionStorage.getItem(`claude-usage-panel.${name}`); return value === null ? fallback : JSON.parse(value); }
  catch { return fallback; }
}
function remember(name, value) {
  try { sessionStorage.setItem(`claude-usage-panel.${name}`, JSON.stringify(value)); } catch {}
}
// The height is the person's layout, so unlike the filters it outlives the window.
function stored(name) {
  try { return localStorage.getItem(`claude-usage-panel.${name}`); } catch { return null; }
}
function store(name, value) {
  try { localStorage.setItem(`claude-usage-panel.${name}`, value); } catch {}
}

// OpenCode's own copy handler of the cut path under the composer puts the whole path on the clipboard. The panel selects the
// path, copies it into a clipboard object of its own — the system clipboard stays as it was — and puts the selection back.
function wholePath(shown) {
  const selection = window.getSelection();
  const kept = selection.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  const clipboard = new DataTransfer();
  selection.selectAllChildren(shown);
  shown.dispatchEvent(new ClipboardEvent('copy', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  selection.removeAllRanges();
  if (kept) selection.addRange(kept);
  return clipboard.getData('text/plain') || undefined;
}

module.exports = Plugin.define({
  setup(ctx) {
    const [opened, setOpened] = createSignal(remembered('opened', false));
    const toggle = () => setOpened(value => { remember('opened', !value); return !value; });
    ctx.add(Command, () => ({ id: 'toggle', title: 'Показать / скрыть расход', group: 'Расход',
      section: 'general', bind: 'mod+alt+u', run: toggle }));
    ctx.add(Slot, { at: 'window.bottom', render() {
      const container = document.createElement('section');
      const button = document.createElement('button');
      const error = document.createElement('div');
      error.setAttribute('role', 'status');
      const frame = document.createElement('iframe');
      const preview = document.createElement('div');
      preview.hidden = true;
      button.type = 'button';
      button.onclick = toggle;
      frame.title = 'Расход по проектам и тредам';
      frame.setAttribute('sandbox', 'allow-same-origin');
      // The strip grows upward from its top edge.
      const grip = document.createElement('div');
      grip.title = 'Потяните, чтобы изменить высоту расхода';
      const fit = h => Math.round(Math.min(Math.max(h, 120), window.innerHeight - 160));
      const saved = Number(stored('height')) || 0;
      frame.style.cssText = `display:block;border:0;width:100%;height:${saved ? `${fit(saved)}px` : '34vh'};min-height:120px`;
      grip.onpointerdown = down => {
        down.preventDefault();
        grip.setPointerCapture(down.pointerId);
        const top = down.clientY, start = frame.offsetHeight;
        frame.style.pointerEvents = 'none';
        grip.onpointermove = move => { frame.style.height = `${fit(start + top - move.clientY)}px`; };
        grip.onpointerup = grip.onpointercancel = () => {
          grip.onpointermove = grip.onpointerup = grip.onpointercancel = null;
          frame.style.pointerEvents = '';
          store('height', String(frame.offsetHeight));
        };
      };
      container.append(grip, button, error, preview, frame);
      let disposed = false, drawing = false, dirty = false, ready = false, drawn = false;
      let data, currentKey, currentClient, unsubscribe, timer, objectURL;
      // The last tables outlive this part of the plugin, which OpenCode starts afresh on a new revision and after the service has
      // unloaded and loaded its folders: a new frame shows one at once, until fresh data replaces it. The app keeps them for the
      // plugin until the window reloads.
      const { tables: kept } = ctx.storage.memory('tables', { initial: { tables: new Map() } })[0];
      function closePreview() {
        preview.replaceChildren();
        preview.hidden = true;
        if (objectURL) URL.revokeObjectURL(objectURL);
        objectURL = undefined;
      }
      function openPreview(file) {
        closePreview();
        if (disposed) return;
        const bytes = Uint8Array.from(atob(file.data), c => c.charCodeAt(0));
        const close = document.createElement('button');
        close.type = 'button'; close.textContent = `Закрыть вложение · ${file.name}`; close.onclick = closePreview;
        preview.append(close);
        let content;
        const previewable = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'].includes(file.mime);
        objectURL = URL.createObjectURL(new Blob([bytes], { type: previewable ? file.mime : 'application/octet-stream' }));
        const download = document.createElement('a');
        download.href = objectURL; download.download = file.name; download.textContent = 'Сохранить файл';
        preview.append(' · ', download);
        if (previewable) {
          content = document.createElement(file.mime === 'application/pdf' ? 'iframe' : 'img');
          if (file.mime === 'application/pdf') content.setAttribute('sandbox', '');
          content.src = objectURL;
        } else {
          content = document.createElement('pre');
          content.textContent = new TextDecoder().decode(bytes);
        }
        content.style.cssText = 'display:block;max-height:30vh;max-width:100%;overflow:auto';
        preview.append(content); preview.hidden = false;
      }
      const post = message => {
        if (ready && !disposed) frame.contentWindow.dispatchEvent(new MessageEvent('message', { data: message }));
      };
      const status = e => { if (!disposed) error.textContent = e ? `⚠ ${e.message}` : ''; };
      // The server of the thread on screen, the app's own on a new thread's page. Its client is new after the server restarts,
      // so the panel keeps its data while the server stays the same and reads the client at each call.
      const selected = () => {
        const server = ctx.sessions.current()?.server ?? ctx.servers?.list().map(id => ctx.servers.get(id)).find(item => item?.builtin);
        return { key: server?.id ?? 'own', client: () => server?.client ?? ctx.client };
      };
      // A new thread's page has no session, and Desktop 2.5 names no folder for it: the folder is the path the page shows under the
      // composer, and without that path the folder of the thread seen last. A narrow window cuts that path with "…". OpenCode builds that row anew for each folder, so the whole path is
      // copied once per row and cut.
      const [draft, setDraft] = createSignal();
      let copied = {};
      const poll = setInterval(() => {
        const shown = ctx.sessions.current() ? null : document.querySelector('[data-slot="new-session-location-path"]');
        let folder = shown?.textContent.trim() || undefined;
        if (folder?.includes('…')) {
          if (copied.row !== shown || copied.cut !== folder) copied = { row: shown, cut: folder, path: wholePath(shown) };
          folder = copied.path;
        }
        if (folder !== draft()) setDraft(() => folder);
      }, 1000);
      let seen;
      const place = () => { const folder = ctx.sessions.current()?.directory ?? draft() ?? seen; if (folder) seen = folder; return folder; };
      const font = FONTS[ctx.desktop?.os] ?? FONTS.macos;
      const theme = () => {
        const dark = ctx.appearance.mode() === 'dark';
        const colors = THEMES[dark ? 'dark' : 'light'];
        // The title sits above the table, with the table's own left edge, font and colours.
        container.style.cssText = `background:${colors['panel-background']}`;
        grip.style.cssText = `height:6px;cursor:ns-resize;touch-action:none;border-top:1px solid ${colors['dropdown-border']}`;
        button.style.cssText = `display:block;padding:8px 10px 2px;border:0;background:none;cursor:pointer;color:${colors.foreground};font:700 13px ${font}`;
        error.style.cssText = `padding:0 10px;color:${colors['charts-red']};font:700 13px ${font}`;
        const style = frame.contentDocument?.documentElement?.style;
        if (!style) return;
        for (const [key, value] of Object.entries({ ...colors, 'editor-font-family': font, 'editor-font-size': '13px' })) {
          style.setProperty('--vscode-' + key, value);
        }
        style.colorScheme = dark ? 'dark' : 'light';
        frame.contentDocument.body?.classList.toggle('vscode-dark', dark);
        frame.contentDocument.body?.classList.add('fill-width');
      };
      // A new frame first shows the table of this folder; while the app does not name the folder yet, or for a folder not opened
      // before, the latest one of the same server.
      const showKept = () => {
        if (drawn || !ready || disposed || !opened()) return;
        const { key } = selected(), folder = place(), own = `${key}\n${folder ?? ''}`;
        const shelf = kept.has(own) ? own : [...kept.keys()].findLast(name => name.startsWith(`${key}\n`));
        if (shelf === undefined) return;
        const table = kept.get(shelf);
        // This table's folder is the one seen last: fresh data for no folder would leave the table empty until the app names one.
        if (!folder) seen = shelf.slice(key.length + 1) || undefined;
        post({ kind: 'live', data: table.data });
        post({ kind: 'busy', ids: table.ids });
        drawn = true;
      };
      const refresh = async () => {
        if (!ready || disposed || !opened()) return;
        showKept();
        if (drawing) { dirty = true; return; }
        drawing = true;
        try {
          do {
            dirty = false;
            const pick = selected();
            if (pick.key !== currentKey) {
              unsubscribe?.();
              data = sources(pick.client, ctx.desktop?.os === 'linux');
              currentKey = pick.key;
              currentClient = pick.client();
              unsubscribe = data.onUpdate(refresh);
              closePreview();
              post({ kind: 'source' });
            } else if (pick.client() !== currentClient) {
              // The same server, restarted: its events come on its new client.
              unsubscribe?.();
              currentClient = pick.client();
              unsubscribe = data.onUpdate(refresh);
            }
            const current = ctx.sessions.current();
            const directory = place();
            const shelf = `${currentKey}\n${directory ?? ''}`;
            const value = await data.snapshot(directory);
            if (disposed || !opened()) return;
            if (pick.key !== selected().key || current?.key !== ctx.sessions.current()?.key || directory !== place()) { dirty = true; continue; }
            post({ kind: 'live', data: value.data });
            post({ kind: 'busy', ids: value.ids });
            drawn = true;
            kept.delete(shelf);
            kept.set(shelf, { data: value.data, ids: value.ids });
            for (const old of [...kept.keys()].slice(0, Math.max(0, kept.size - 4))) kept.delete(old);
            if (reveal) { post({ kind: 'reveal', id: reveal }); reveal = undefined; }
            // The few seconds the panel's server takes to be replaced are not worth a line.
            status(value.failing && Date.now() - value.failing.since > 5000 && { message: value.failing.text });
          } while (dirty);
        } catch (e) { status(e); }
        finally { drawing = false; }
      };
      frame.onload = () => {
        if (disposed) return;
        const win = frame.contentWindow;
        ready = true;
        theme();
        mount(win, win.document, () => ({ postMessage: async message => {
          try {
            if (message === 'ready') { await refresh(); return; }
            const source = data;
            const current = () => source === data && currentKey === selected().key && opened() && !disposed;
            if (message === 'archive' && source) {
              const threads = await source.archived();
              if (current()) post({ kind: 'archive', threads });
            }
            if (message?.kind === 'open' && source) {
              const file = await source.attachment(message.path);
              if (current()) openPreview(file);
            }
          } catch (e) { status(e); }
        } }), win.setTimeout.bind(win), win.clearTimeout.bind(win));
        const controls = ['scope', 'period', 'search'].map(id => win.document.getElementById(id)).filter(Boolean);
        const filters = remembered('filters', {});
        for (const control of controls) {
          const event = control.id === 'search' ? 'input' : 'change';
          if (typeof filters[control.id] === 'string' && filters[control.id] !== control.value) {
            control.value = filters[control.id];
            control.dispatchEvent(new win.Event(event, { bubbles: true }));
          }
          control.addEventListener(event, () => remember('filters', Object.fromEntries(controls.map(c => [c.id, c.value]))));
        }
      };
      // The judge's executor pill asks to see its thread: the panel opens, unfolds it and scrolls to it.
      let reveal;
      const showThread = event => {
        if (typeof event.detail?.id !== 'string') return;
        reveal = event.detail.id;
        if (opened()) void refresh(); else toggle();
      };
      window.addEventListener('claude-usage-panel:show', showThread);
      // The judge's executor pill asks what entering its thread costs. With the table open the answer is the table's own row,
      // with it closed — a source of the pill's own, kept while the server stays the same.
      let quiet;
      const entryAsked = event => {
        const { id, reply } = event.detail ?? {};
        if (typeof id !== 'string' || typeof reply !== 'function') return;
        const pick = selected();
        if (quiet?.key !== pick.key) quiet = { key: pick.key, source: sources(pick.client, ctx.desktop?.os === 'linux') };
        (pick.key === currentKey && data ? data : quiet.source).entry(id).then(reply, status);
      };
      window.addEventListener('claude-usage-panel:entry', entryAsked);
      // The frame itself runs no scripts. Its trusted, bundled renderer gets
      // the frame's document; no conversation data is embedded in HTML.
      frame.srcdoc = markup;
      createEffect(() => {
        const shown = opened();
        place();
        selected();
        theme();
        button.textContent = shown ? 'Расход ▾' : 'Расход ▴';
        button.setAttribute('aria-expanded', String(shown));
        frame.style.display = shown ? 'block' : 'none';
        error.hidden = !shown;
        grip.hidden = !shown;
        clearInterval(timer);
        if (shown) {
          void refresh();
          timer = setInterval(refresh, 3000); // recover missed events and service restarts
        } else { closePreview(); unsubscribe?.(); unsubscribe = undefined; currentClient = undefined; drawn = false; }
      });
      onCleanup(() => { disposed = true; clearInterval(timer); clearInterval(poll); closePreview(); unsubscribe?.(); window.removeEventListener('claude-usage-panel:show', showThread);
        window.removeEventListener('claude-usage-panel:entry', entryAsked); });
      return container;
    } });
  },
});
