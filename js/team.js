// Team scripts: load scripts a team wrote in another system (for example Drake EOS) and send back an
// approve / not approve decision on each one. The other system exposes a small endpoint; this device holds a
// connection code for it. Nothing about the team system is built into the app.
import { CONFIG } from './config.js';
import { store } from './store.js';

const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); };

// Turn a production script into teleprompter text.
//   === SHORT: ... === / === LONG VIDEO: ... ===   the part to read
//   === ON-SCREEN TEXT ===, === NOTES AND SOURCES ===, text before the first header   kept aside as reference
//   [CAM B, close-up]         becomes a small note that is never scrolled as spoken text
//   [SECTION 1: FIRMWARE, CAM A]   becomes a section you can jump to, plus the camera note
export function convertTeamScript(raw) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [{ header: null, lines: [] }];
  for (const line of lines) {
    const m = /^\s*={3,}\s*(.+?)\s*={3,}\s*$/.exec(line);
    if (m) blocks.push({ header: m[1], lines: [] });
    else blocks[blocks.length - 1].lines.push(line);
  }
  const spoken = (b) => b.header && /^(SHORT|LONG VIDEO|VIDEO|SCRIPT|MAIN|TELEPROMPTER)\b/i.test(b.header);
  const hasHeaders = blocks.length > 1;
  const readable = hasHeaders ? blocks.filter(spoken) : blocks;
  const aside = hasHeaders ? blocks.filter((b) => !spoken(b)) : [];

  const direction = (inner) => {
    const sec = /^((?:SECTION\b[^,]*)|COLD OPEN|INTRO|OUTRO)(?:\s*,\s*(.+))?$/i.exec(inner);
    if (sec) return [`# ${sec[1].trim()}`, ...(sec[2] ? [`[[${sec[2].trim()}]]`] : [])];
    return [`[[${inner}]]`];
  };
  const body = [];
  readable.forEach((b, n) => {
    if (n > 0) body.push('', '---', '[pause]', `# ${b.header}`); // a second cut: stop before it, and make it a jump target
    for (const line of b.lines) {
      const m = /^\s*\[([^\[\]]+)\]\s*$/.exec(line);
      if (m && !/^(pause|speed)\b/i.test(m[1])) body.push(...direction(m[1].trim()));
      else body.push(line.replace(/\s+$/, ''));
    }
  });
  const reference = aside
    .map((b) => (b.header ? `${b.header}\n` : '') + b.lines.join('\n').trim())
    .filter((t) => t.trim())
    .join('\n\n');
  return {
    body: body.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    reference: reference.slice(0, 20000),
  };
}

function parseCode(code) {
  const m = /^\s*tpc1\.([A-Za-z0-9_-]+)\s*$/.exec(String(code || ''));
  if (!m) throw new Error('That is not a Telepathic connection code. It starts with "tpc1."');
  let data;
  try { data = JSON.parse(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { throw new Error('That connection code is damaged. Copy the whole code and try again.'); }
  if (!data || typeof data.u !== 'string' || typeof data.k !== 'string' || !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)/.test(data.u)) throw new Error('That connection code is damaged. Copy the whole code and try again.');
  return { url: data.u, key: data.k };
}

export const team = {
  loading: null,
  lastAuto: 0,

  get conn() { return store.meta.team || null; },
  get connected() { return !!this.conn; },
  get name() { return (this.conn && this.conn.name) || 'Team'; },

  meta(script) { return (script && script.settings && script.settings.team) || null; },
  status(script) { const t = this.meta(script); return t ? t.status || 'pending' : null; },
  scripts() { return store.list().filter((s) => this.meta(s)); },
  pending() { return this.scripts().filter((s) => this.status(s) === 'pending'); },

  async call(body, conn = this.conn) {
    if (!conn) throw new Error('Not connected to a team system.');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let res;
    try {
      res = await fetch(conn.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telepathic-key': conn.key }, body: JSON.stringify(body), signal: ctl.signal });
    } catch (e) {
      const err = new Error('No connection to the team system.');
      err.offline = true;
      throw err;
    } finally { clearTimeout(timer); }
    let data = null;
    try { data = await res.json(); } catch (e) { /* no body */ }
    if (res.status === 401) { const err = new Error('The connection code is no longer accepted. Ask for a new one and connect again.'); err.code = 'bad_key'; throw err; }
    if (!res.ok) { const err = new Error((data && (data.error || data.result)) || `Team system error ${res.status}`); err.code = (data && (data.result || data.error)) || String(res.status); err.data = data; throw err; }
    return data || {};
  },

  // Paste a connection code, check it works, then load the scripts.
  async connect(code) {
    const conn = parseCode(code);
    const first = await this.call({ action: 'list' }, conn);
    await store.setMeta('team', { ...conn, name: first.name || 'Team', connectedAt: new Date().toISOString() });
    store.emit('team', {});
    return this.apply(first);
  },

  // Forget the connection on this device. Scripts already loaded stay in the library.
  async disconnect() {
    await store.setMeta('team', null);
    store.emit('team', {});
  },

  async load() {
    if (!this.connected) return null;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      await this.flush();
      return this.apply(await this.call({ action: 'list' }));
    })().finally(() => { this.loading = null; });
    return this.loading;
  },

  // Background refresh, at most every two minutes.
  auto() {
    if (!this.connected || CONFIG.preview || Date.now() - this.lastAuto < 120000) return;
    this.lastAuto = Date.now();
    this.load().catch(() => {});
  },

  // Merge the team's scripts into the local library.
  async apply(data) {
    const list = Array.isArray(data.scripts) ? data.scripts : [];
    const result = { total: list.length, added: 0, updated: 0, pending: 0 };
    const changedIds = [];
    for (const r of list) {
      if (!r || !/^[0-9a-f-]{36}$/i.test(r.id || '') || typeof r.script !== 'string') continue;
      const remoteStatus = (r.review && r.review.status) || 'pending';
      const local = store.get(r.id);
      const info = { source: data.name || this.name, md5: r.script_md5, stage: r.stage, format: r.format, channel: r.channel || '', agent: r.agent || '', org: r.organization || '', sourceTitle: r.title || '' };
      if (!local) {
        const conv = convertTeamScript(r.script);
        const s = store.create({
          title: r.title || 'Untitled', body: conv.body, folder: data.name || this.name,
          settings: { team: { ...info, importedHash: hash(conv.body), reference: conv.reference, status: remoteStatus, note: (r.review && r.review.note) || '', decidedAt: (r.review && r.review.decided_at) || null } },
        });
        s.id = r.id; // same id on every device, so account sync never duplicates a team script
        await store.save(s, { silent: true });
        result.added++; changedIds.push(s.id);
        continue;
      }
      if (local.deleted) continue; // you threw it away here; do not bring it back
      const before = JSON.stringify([local.title, local.body, local.settings]);
      const t = { ...(local.settings.team || {}) };
      const scriptChanged = t.md5 !== r.script_md5;
      if (scriptChanged) {
        const conv = convertTeamScript(r.script);
        if (!t.importedHash || hash(local.body) === t.importedHash) {
          if (local.body.trim()) await store.addVersion(local, { force: true });
          local.body = conv.body;
          t.importedHash = hash(conv.body);
          t.reference = conv.reference;
          t.updateAvailable = false;
        } else {
          t.updateAvailable = true; // you edited your copy; keep it and offer the team's new version
        }
      }
      if (!t.sourceTitle || local.title === t.sourceTitle) local.title = r.title || local.title;
      Object.assign(t, info);
      if (scriptChanged && t.updateAvailable) t.md5 = (local.settings.team || {}).md5; // still on the old text until the new one is taken
      if (!t.queued) { t.status = remoteStatus; t.note = (r.review && r.review.note) || ''; t.decidedAt = (r.review && r.review.decided_at) || null; }
      local.settings = { ...local.settings, team: t };
      if (JSON.stringify([local.title, local.body, local.settings]) !== before) {
        await store.save(local, { silent: true });
        result.updated++; changedIds.push(local.id);
      }
    }
    result.pending = this.pending().length;
    await store.setMeta('team', { ...this.conn, name: data.name || this.name, lastLoad: new Date().toISOString(), count: list.length });
    store.emit('team', result);
    if (changedIds.length) store.emit('scripts', { ids: changedIds, source: 'team' });
    return result;
  },

  // Replace your edited copy with the team's newest text.
  async takeTeamVersion(scriptId) {
    const s = store.get(scriptId);
    const t = this.meta(s);
    if (!s || !t) return;
    const data = await this.call({ action: 'list' });
    const r = (data.scripts || []).find((x) => x.id === scriptId);
    if (!r) throw new Error('The team no longer has this script.');
    const conv = convertTeamScript(r.script);
    await store.addVersion(s, { force: true });
    s.body = conv.body;
    s.settings = { ...s.settings, team: { ...t, md5: r.script_md5, importedHash: hash(conv.body), reference: conv.reference, updateAvailable: false, status: (r.review && r.review.status) || 'pending', note: (r.review && r.review.note) || '', queued: null } };
    await store.save(s, { silent: true });
    store.emit('scripts', { ids: [s.id], source: 'team' });
  },

  // decision: 'approve' | 'reject' | 'clear'. Saved on the device first, then sent to the team system.
  // Returns 'sent', 'queued' (offline, will send later) or throws if the team system refused it.
  async decide(scriptId, decision, note = '') {
    const s = store.get(scriptId);
    const t = this.meta(s);
    if (!s || !t) throw new Error('This is not a team script.');
    const previous = { status: t.status, note: t.note, decidedAt: t.decidedAt, queued: t.queued || null };
    const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'pending';
    s.settings = { ...s.settings, team: { ...t, status, note: decision === 'clear' ? '' : note, decidedAt: new Date().toISOString(), queued: { decision, note, md5: t.md5 } } };
    await store.save(s, { silent: true });
    store.emit('team', {});
    try {
      await this.send(s);
      return 'sent';
    } catch (e) {
      if (e.offline) return 'queued';
      const cur = store.get(scriptId);
      cur.settings = { ...cur.settings, team: { ...this.meta(cur), ...previous } };
      await store.save(cur, { silent: true });
      store.emit('team', {});
      if (e.code === 'changed') {
        this.load().catch(() => {});
        throw new Error('The team changed this script after you loaded it. The new version is loading now; review that one.');
      }
      if (e.code === 'not_found' || e.code === 'not_allowed') throw new Error('The team has archived or removed this script, so it can no longer be decided.');
      throw e;
    }
  },

  async send(script) {
    const t = this.meta(script);
    if (!t || !t.queued) return;
    const res = await this.call({ action: 'decide', id: script.id, decision: t.queued.decision, note: t.queued.note || null, md5: t.queued.md5 });
    const cur = store.get(script.id);
    if (!cur) return;
    cur.settings = { ...cur.settings, team: { ...this.meta(cur), queued: null, stage: res.stage || this.meta(cur).stage } };
    await store.save(cur, { silent: true });
    store.emit('team', {});
  },

  // Send any decisions made while offline.
  async flush() {
    for (const s of this.scripts()) {
      if (!this.meta(s).queued) continue;
      try { await this.send(s); } catch (e) {
        if (e.offline) return;
        const t = this.meta(s);
        s.settings = { ...s.settings, team: { ...t, queued: null, status: 'pending', note: '' } }; // the team system refused it; ask again
        await store.save(s, { silent: true });
      }
    }
  },
};
