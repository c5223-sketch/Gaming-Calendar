// Cross-device sync of progress through a secret GitHub Gist.
//
// The synced part of the state is flattened into entries keyed like
// "done:<eventId>" -> { v: value | null, t: lastChangedMs }. v === null is a
// deletion (tombstone), so un-checking on one device propagates instead of
// being revived by the other. Merging picks the newer t per key, which makes
// it order-independent: devices converge no matter who syncs first.
(function () {
  const DAY = 864e5;
  const FILE = 'gaming-calendar-sync.json';
  const API = 'https://api.github.com';
  const FLAGS = ['done', 'hiddenEv', 'hiddenGames'];

  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const str = (v, max) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

  function cleanGame(g) {
    if (!isObj(g) || !str(g.id, 40) || !str(g.name, 60) || !/^#[0-9a-f]{6}$/i.test(g.color || '')) return null;
    return { id: g.id, name: g.name, color: g.color };
  }

  function cleanManual(m) {
    if (!isObj(m) || !str(m.id, 40) || !str(m.title, 200) || !str(m.game, 40)) return null;
    const start = Date.parse(m.start);
    const end = Date.parse(m.end);
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return null;
    return {
      id: m.id, game: m.game, title: m.title, cat: str(m.cat, 20) || 'event', reward: !!m.reward,
      start: new Date(start).toISOString(), end: new Date(end).toISOString(),
    };
  }

  // state -> { key: value } for everything that is synced.
  function flatten(state) {
    const out = {};
    for (const f of FLAGS) for (const id of Object.keys(state[f] || {})) if (state[f][id]) out[`${f}:${id}`] = 1;
    for (const m of state.manual || []) out[`manual:${m.id}`] = m;
    for (const g of state.customGames || []) out[`game:${g.id}`] = g;
    return out;
  }

  // Records local changes since the last call into entries (mutates entries).
  // isPruned(key) says a missing key was only dropped as housekeeping (its
  // event is unknown here), which must not erase it on other devices.
  function stamp(entries, state, now, isPruned) {
    const cur = flatten(state);
    for (const [k, v] of Object.entries(cur)) {
      const e = entries[k];
      if (!e || e.v === null || JSON.stringify(e.v) !== JSON.stringify(v)) entries[k] = { v, t: now };
    }
    for (const [k, e] of Object.entries(entries)) {
      if (e.v !== null && !(k in cur) && !isPruned(k)) entries[k] = { v: null, t: now };
    }
  }

  // Newer wins per key; also drops entries old enough that no device needs them.
  // isPruned(key) limits that for live flags to events that no longer exist.
  function merge(a, b, now, isPruned) {
    const out = {};
    for (const src of [a, b]) {
      for (const [k, e] of Object.entries(src || {})) {
        if (!isObj(e) || typeof e.t !== 'number' || !Number.isFinite(e.t)) continue;
        if (!out[k] || e.t > out[k].t) out[k] = { v: e.v === undefined ? null : e.v, t: e.t };
      }
    }
    for (const [k, e] of Object.entries(out)) {
      const age = now - e.t;
      const eventFlag = k.startsWith('done:') || k.startsWith('hiddenEv:');
      if ((e.v === null && age > 60 * DAY) || (eventFlag && age > 30 * DAY && isPruned(k))) delete out[k];
    }
    return out;
  }

  // Writes the live entries back into state, validating every value since the
  // gist could have been edited by hand.
  function apply(entries, state) {
    for (const f of FLAGS) state[f] = {};
    state.manual = [];
    state.customGames = [];
    for (const [k, e] of Object.entries(entries)) {
      if (e.v === null) continue;
      const i = k.indexOf(':');
      const kind = k.slice(0, i);
      const id = k.slice(i + 1);
      if (!id || id.length > 100) continue;
      if (FLAGS.includes(kind)) state[kind][id] = 1;
      else if (kind === 'manual') { const m = cleanManual(e.v); if (m && m.id === id) state.manual.push(m); }
      else if (kind === 'game') { const g = cleanGame(e.v); if (g && g.id === id) state.customGames.push(g); }
    }
    state.manual.sort((x, y) => Date.parse(x.start) - Date.parse(y.start));
  }

  // ---------- GitHub Gist API ----------
  async function api(token, path, opts = {}) {
    const res = await fetch(API + path, {
      ...opts,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (res.status === 401) throw new Error('トークンが無効です（期限切れ・削除の可能性があります）。');
    if (res.status === 403 || res.status === 404) throw new Error('Gistにアクセスできません。トークンに「gist」権限があるか確認してください。');
    if (!res.ok) throw new Error(`GitHubとの通信に失敗しました（HTTP ${res.status}）。`);
    return res.json();
  }

  const body = (entries) => JSON.stringify({ app: 'gaming-calendar', version: 1, entries }, null, 1);

  // Finds this app's gist among the user's gists, creating it if there is none,
  // so a second device only needs the token.
  async function findOrCreate(token) {
    for (let page = 1; page <= 10; page++) {
      const list = await api(token, `/gists?per_page=100&page=${page}`);
      const hit = list.find((g) => g.files && g.files[FILE]);
      if (hit) return hit.id;
      if (list.length < 100) break;
    }
    const created = await api(token, '/gists', {
      method: 'POST',
      body: JSON.stringify({ description: 'ゲーミングカレンダー 同期データ', public: false, files: { [FILE]: { content: body({}) } } }),
    });
    return created.id;
  }

  async function pull(token, gistId) {
    const gist = await api(token, `/gists/${encodeURIComponent(gistId)}`);
    const file = gist.files && gist.files[FILE];
    if (!file) return {};
    let text = file.content;
    if (file.truncated) text = await (await fetch(file.raw_url, { cache: 'no-store' })).text();
    try {
      const json = JSON.parse(text || '{}');
      return json.app === 'gaming-calendar' && isObj(json.entries) ? json.entries : {};
    } catch {
      return {};
    }
  }

  async function push(token, gistId, entries) {
    await api(token, `/gists/${encodeURIComponent(gistId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ files: { [FILE]: { content: body(entries) } } }),
    });
  }

  self.GCSync = { flatten, stamp, merge, apply, findOrCreate, pull, push };
})();
