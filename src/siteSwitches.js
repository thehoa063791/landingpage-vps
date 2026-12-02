// On/off switches for the public site: every funnel (one per folder in /pages, the learning courses
// included), the website pages and the blog. A switched-off part answers with the "Chương trình đã
// tạm dừng" page (503) instead of its pages, redirects and public APIs; nothing is deleted, and
// switching it back on restores it as it was.
//
// "Tạm dừng toàn bộ" switches every part and every enabled redirect off at once and remembers what
// was on; "Bật lại toàn bộ" turns back on exactly those, so parts that were already off stay off.
//
// State lives in crm_settings (key site_switches), cached for a few seconds:
//   { off: ['funnel:breakout', 'blog', ...], paused: null | { at, by, off_before: [...], redirect_ids: [...] } }
const KEY = 'site_switches';
const CACHE_MS = 5000;
const BLOG = 'blog';

const funnelUnit = slug => `funnel:${slug}`;

function normalize(value) {
  const off = Array.isArray(value?.off) ? [...new Set(value.off.map(String).filter(Boolean))] : [];
  const p = value?.paused;
  const paused = p && typeof p === 'object' ? {
    at: p.at || null, by: p.by || null,
    off_before: Array.isArray(p.off_before) ? p.off_before.map(String) : [],
    redirect_ids: Array.isArray(p.redirect_ids) ? p.redirect_ids.map(Number).filter(Number.isFinite) : [],
  } : null;
  return { off, paused };
}

function createSiteSwitches({
  settings = () => require('./storage'),
  redirects = () => require('./redirects').getRedirectStore(),
  funnels = () => require('./funnels').discoverFunnels(),
  now = () => new Date(),
} = {}) {
  let state = { off: [], paused: null };
  let loadedAt = 0;
  let loading = null;

  async function load() {
    const store = settings();
    // Tests and tools that stub storage have no settings: everything stays on.
    if (!store || typeof store.getCrmSetting !== 'function') return normalize(null);
    return normalize(await store.getCrmSetting(KEY, null));
  }
  async function save(next) {
    const store = settings();
    if (!store || typeof store.setCrmSetting !== 'function') throw new Error('Settings storage unavailable');
    state = normalize(next);
    loadedAt = Date.now();
    await store.setCrmSetting(KEY, state);
    return state;
  }

  // Fresh state at most CACHE_MS old; a failed read keeps the last known state (fail open at boot).
  async function ready() {
    if (Date.now() - loadedAt < CACHE_MS) return state;
    if (!loading) loading = load().then(value => { state = value; loadedAt = Date.now(); return state; })
      .catch(error => { console.warn('[site-switches] state unavailable:', error.message); loadedAt = Date.now(); return state; })
      .finally(() => { loading = null; });
    return loading;
  }
  function invalidate() { loadedAt = 0; }

  // Synchronous checks against the cached state (call ready() first, e.g. in a middleware).
  const isOff = unit => state.off.includes(unit);
  const funnelOff = slug => isOff(funnelUnit(slug));

  // Every part that can be switched, with its current state.
  function units() {
    const list = [];
    for (const f of funnels()) {
      const kind = f.learning ? 'learning' : f.slug === 'website' ? 'website' : 'funnel';
      const website = kind === 'website';
      list.push({ id: funnelUnit(f.slug), slug: f.slug, name: website ? 'Website phamthanhbien.com' : f.name, url: website ? 'https://phamthanhbien.com/' : f.url, kind });
    }
    list.push({ id: BLOG, slug: BLOG, name: 'Blog', url: '/blog', kind: 'website' });
    return list.map(u => ({ ...u, enabled: !isOff(u.id) }));
  }

  async function setUnit(id, enabled) {
    await ready();
    if (!units().some(u => u.id === id)) throw Object.assign(new Error('Không tìm thấy phần này'), { status: 404 });
    const off = new Set(state.off);
    if (enabled) off.delete(id); else off.add(id);
    // A part switched by hand during a pause keeps that choice when everything is turned back on.
    const paused = state.paused ? { ...state.paused, off_before: enabled ? state.paused.off_before.filter(x => x !== id) : [...new Set([...state.paused.off_before, id])] } : null;
    return save({ off: [...off], paused });
  }

  async function pauseAll(by = null) {
    await ready();
    if (state.paused) return state;
    const store = redirects();
    const on = (await store.list()).filter(r => r.enabled);
    for (const rule of on) await store.update(rule.id, { enabled: false }, { by });
    return save({
      off: units().map(u => u.id),
      paused: { at: now().toISOString(), by, off_before: [...state.off], redirect_ids: on.map(r => r.id) },
    });
  }

  async function resumeAll(by = null) {
    await ready();
    if (!state.paused) return state;
    const store = redirects();
    const wanted = new Set(state.paused.redirect_ids);
    for (const rule of await store.list()) {
      if (!wanted.has(rule.id) || rule.enabled) continue;
      // Another enabled rule may have taken the same path meanwhile: that one wins, this stays off.
      try { await store.update(rule.id, { enabled: true }, { by }); }
      catch (error) { console.warn(`[site-switches] redirect ${rule.id} left off:`, error.message); }
    }
    return save({ off: state.paused.off_before, paused: null });
  }

  async function setRedirects(enabled, { group = null, by = null } = {}) {
    const store = redirects();
    let changed = 0, skipped = 0;
    for (const rule of await store.list()) {
      if (rule.enabled === enabled || (group !== null && (rule.group_name || '') !== group)) continue;
      try { await store.update(rule.id, { enabled }, { by }); changed++; }
      catch { skipped++; }
    }
    return { changed, skipped };
  }

  async function summary() {
    await ready();
    let redirectList = [];
    try { redirectList = await redirects().list(); } catch { /* table missing locally */ }
    const groups = {};
    for (const r of redirectList) {
      const g = groups[r.group_name || ''] ||= { group: r.group_name || '', total: 0, enabled: 0 };
      g.total++; if (r.enabled) g.enabled++;
    }
    return {
      paused: state.paused ? { at: state.paused.at, by: state.paused.by, redirects: state.paused.redirect_ids.length } : null,
      units: units(),
      redirects: { total: redirectList.length, enabled: redirectList.filter(r => r.enabled).length, groups: Object.values(groups) },
    };
  }

  // Express middleware: answer with the paused page while `unit` (or a function of req) is off.
  function guard(unit) {
    return (req, res, next) => {
      ready().then(() => {
        const id = typeof unit === 'function' ? unit(req) : unit;
        if (id && isOff(id)) return sendPaused(req, res);
        next();
      }, next);
    };
  }

  return { ready, invalidate, isOff, funnelOff, units, setUnit, pauseAll, resumeAll, setRedirects, summary, guard, get state() { return state; } };
}

// ── The paused page ──────────────────────────────────────────────────────────
const PAUSED_HTML = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Chương trình đã tạm dừng</title>
<style>
  :root { color-scheme: light; --ink: #2b211b; --soft: #6b5a4c; --line: #e4d8c4; --paper: #fbf7ef; --accent: #a3171c; }
  * { box-sizing: border-box; margin: 0; }
  body { min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--paper); color: var(--ink);
    font: 400 17px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width: min(100%, 520px); padding: 40px 32px; background: #fff; border: 1px solid var(--line); border-radius: 14px; text-align: center; }
  .mark { width: 52px; height: 52px; margin: 0 auto 20px; display: grid; place-items: center; border-radius: 50%; background: #f6e9e2; color: var(--accent); font-size: 22px; font-weight: 700; }
  h1 { font-size: 26px; line-height: 1.25; }
  p { margin-top: 12px; color: var(--soft); }
  .contact { margin-top: 24px; padding-top: 20px; border-top: 1px solid var(--line); font-size: 16px; }
  a { color: var(--accent); font-weight: 600; text-decoration: none; }
  a:hover { text-decoration: underline; }
</style>
</head>
<body>
<main>
  <div class="mark" aria-hidden="true">II</div>
  <h1>Chương trình đã tạm dừng</h1>
  <p>Chương trình này hiện đang tạm dừng. Cảm ơn bạn đã quan tâm, chúng tôi sẽ thông báo khi chương trình mở lại.</p>
  <p class="contact">Cần hỗ trợ? Hotline/Zalo <a href="tel:0862421919">086 242 1919</a><br>Email <a href="mailto:support@vinmoc.com">support@vinmoc.com</a></p>
</main>
</body>
</html>`;

function sendPaused(req, res) {
  res.status(503).set({ 'Cache-Control': 'no-store', 'Retry-After': '86400' });
  const wantsJson = req.path.startsWith('/api/') || req.baseUrl?.startsWith('/api') || /application\/json/.test(req.headers.accept || '') && !/text\/html/.test(req.headers.accept || '');
  if (wantsJson) return res.json({ success: false, code: 'paused', message: 'Chương trình đã tạm dừng.' });
  if (req.method === 'HEAD') return res.end();
  res.type('html').send(PAUSED_HTML);
}

let instance;
function getSiteSwitches() { return instance ||= createSiteSwitches(); }

module.exports = { createSiteSwitches, getSiteSwitches, sendPaused, PAUSED_HTML, funnelUnit, BLOG, KEY };
