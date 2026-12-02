// On/off switches (src/siteSwitches.js): the switch logic with in-memory settings and redirects,
// then the real pages router, the API guards and the redirect middleware. No database, no outside
// services, nothing written to data/ (redirects use a temporary folder).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

// In-memory settings in place of storage (crm_settings).
const settings = new Map();
const storageStub = { supabase: null, getCrmSetting: async (key, d = null) => settings.has(key) ? structuredClone(settings.get(key)) : d, setCrmSetting: async (key, v) => { settings.set(key, structuredClone(v)); } };
require.cache[require.resolve('../src/storage')] = { exports: storageStub };

// Redirects in a temporary folder (the store falls back to a JSON file when PostgreSQL is offline).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-switches-'));
const offlineDb = { query: async () => { throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' }); } };
const redirectsModule = require('../src/redirects');
const redirectStore = redirectsModule.createRedirectStore({ database: offlineDb, directory: tmp, fallback: true, isSystemPath: () => false, flushMs: 3600000 });
redirectsModule.getRedirectStore = () => redirectStore;

const { createSiteSwitches, getSiteSwitches, KEY } = require('../src/siteSwitches');

(async () => {
  try {
    // ── 1. Switch logic ───────────────────────────────────────────────────────
    const mem = new Map();
    const rules = [{ id: 1, enabled: true, group_name: 'A' }, { id: 2, enabled: false, group_name: 'A' }, { id: 3, enabled: true, group_name: 'B' }];
    const fakeRedirects = { list: async () => rules.map(r => ({ ...r })), update: async (id, patch) => Object.assign(rules.find(r => r.id === id), patch) };
    const s = createSiteSwitches({
      settings: () => ({ getCrmSetting: async (k, d) => mem.has(k) ? structuredClone(mem.get(k)) : d, setCrmSetting: async (k, v) => mem.set(k, structuredClone(v)) }),
      redirects: () => fakeRedirects,
      funnels: () => [{ slug: 'richlife-bni', name: 'BNI', url: '/richlife-bni' }, { slug: 'breakout', name: 'Breakout', url: '/breakout' }, { slug: 'dong-tien', name: 'Dòng Tiền', url: '/dong-tien', learning: true }, { slug: 'website', name: 'Website', url: '/' }],
      now: () => new Date('2026-12-02T03:00:00Z'),
    });
    let sum = await s.summary();
    assert.deepEqual(sum.units.map(u => [u.id, u.kind, u.enabled]), [['funnel:richlife-bni', 'funnel', true], ['funnel:breakout', 'funnel', true], ['funnel:dong-tien', 'learning', true], ['funnel:website', 'website', true], ['blog', 'website', true]]);
    assert.equal(sum.redirects.enabled, 2);
    await s.setUnit('funnel:breakout', false);
    assert.equal(s.funnelOff('breakout'), true);
    await assert.rejects(s.setUnit('funnel:nope', false), /Không tìm thấy/);

    // Pause everything: every part and every enabled redirect off, the earlier state remembered.
    await s.pauseAll('admin@test');
    sum = await s.summary();
    assert.equal(sum.units.every(u => !u.enabled), true);
    assert.deepEqual(rules.map(r => r.enabled), [false, false, false]);
    assert.deepEqual(mem.get(KEY).paused.off_before, ['funnel:breakout']);
    assert.deepEqual(mem.get(KEY).paused.redirect_ids, [1, 3]);
    assert.equal(sum.paused.by, 'admin@test');
    // A part switched on by hand during the pause stays on afterwards.
    await s.setUnit('funnel:breakout', true);
    await s.pauseAll(); // a second pause changes nothing
    // Resume: what was on comes back; redirect 2 (off before) stays off.
    await s.resumeAll('admin@test');
    sum = await s.summary();
    assert.equal(sum.paused, null);
    assert.equal(sum.units.every(u => u.enabled), true, 'breakout was switched on during the pause');
    assert.deepEqual(rules.map(r => r.enabled), [true, false, true]);
    // A part off before the pause stays off after it.
    await s.setUnit('funnel:richlife-bni', false);
    await s.pauseAll(); await s.resumeAll();
    assert.equal(s.funnelOff('richlife-bni'), true);
    assert.equal(s.funnelOff('breakout'), false);
    // Redirects by group.
    await s.setRedirects(false, { group: 'B' });
    assert.deepEqual(rules.map(r => r.enabled), [true, false, false]);
    await s.setRedirects(true);
    assert.deepEqual(rules.map(r => r.enabled), [true, true, true]);
    console.log('ok: switch logic');

    // ── 2. Real routes ────────────────────────────────────────────────────────
    const app = express();
    app.use(express.json());
    const switches = getSiteSwitches();
    const funnelGuard = slug => switches.guard(typeof slug === 'function' ? req => `funnel:${slug(req)}` : `funnel:${slug}`);
    app.get('/api/site-status', (req, res) => switches.ready().then(state => res.json({ off: state.off })));
    app.use('/api/learning/:course', funnelGuard(req => req.params.course), (req, res) => res.json({ ok: true }));
    app.use('/blog', switches.guard('blog'), (req, res) => res.send('blog'));
    app.use('/api', require('../src/routes/api'));
    app.use(require('../src/routes/pages'));
    app.use(redirectStore.middleware());
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (p, headers = {}) => fetch(base + p, { redirect: 'manual', headers });
    const isPaused = async (p, headers) => { const r = await get(p, headers); return r.status === 503 && /Chương trình đã tạm dừng/.test(await r.text()); };
    const set = async (unit, enabled) => { await switches.setUnit(unit, enabled); };

    try {
      assert.equal((await get('/richlife-bni')).status, 200);
      await set('funnel:richlife-bni', false);
      for (const p of ['/richlife-bni', '/richlife-bni/thank-you', '/p/richlife-bni', '/p/richlife-bni/index.html']) assert.ok(await isPaused(p), `${p} paused`);
      const head = await fetch(base + '/richlife-bni', { method: 'HEAD' });
      assert.equal(head.status, 503);
      assert.equal((await get('/richlife-live')).status, 200, 'other funnels stay on');
      assert.deepEqual((await (await get('/api/site-status')).json()).off, ['funnel:richlife-bni']);
      // Sign-ups to a switched-off funnel are refused before anything is saved.
      const reg = await fetch(base + '/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test', phone: '0901234567', email: 'test@example.invalid', page_id: 'richlife-bni' }) });
      assert.equal(reg.status, 503);
      assert.equal((await reg.json()).code, 'paused');
      await set('funnel:richlife-bni', true);
      assert.equal((await get('/richlife-bni')).status, 200);

      // A/B on /richlife: a switched-off version is left out; both off shows the paused page.
      await set('funnel:richlife-plan-short', false);
      for (let i = 0; i < 12; i++) assert.match(await (await get('/richlife')).text(), /\/p\/richlife-plan\/app\.js/);
      assert.match(await (await get('/richlife', { cookie: 'ab_richlife3=richlife-plan-short' })).text(), /\/p\/richlife-plan\/app\.js/, 'returning visitor moves to the live version');
      await set('funnel:richlife-plan', false);
      assert.ok(await isPaused('/richlife'));
      assert.ok(await isPaused('/richlife/thank-you'));
      await set('funnel:richlife-plan', true); await set('funnel:richlife-plan-short', true);

      // Links that belong to a funnel stop with it.
      await set('funnel:webinar-dong-tien', false);
      assert.ok(await isPaused('/w/dong-tien'));
      assert.ok(await isPaused('/webinar-dong-tien'));
      await set('funnel:webinar-dong-tien', true);
      assert.equal((await get('/p/trading/x')).status, 301);
      await set('funnel:trading', false);
      assert.ok(await isPaused('/p/trading/x'));
      assert.ok(await isPaused('/free'));
      const learning = await get('/api/learning/trading/progress', { accept: 'application/json' });
      assert.equal(learning.status, 503);
      assert.equal((await learning.json()).code, 'paused');
      assert.equal((await get('/api/learning/dong-tien/progress')).status, 200, 'the other course stays open');
      await set('funnel:trading', true);
      await set('funnel:dong-tien', false);
      assert.ok(await isPaused('/p/dong-tien/learn'));
      await set('funnel:dong-tien', true);

      // Website pages and the blog.
      assert.equal((await get('/ve-toi')).status, 200);
      await set('funnel:website', false);
      assert.ok(await isPaused('/ve-toi'));
      await set('funnel:website', true);
      await set('blog', false);
      assert.ok(await isPaused('/blog/bai-viet'));
      await set('blog', true);
      assert.equal((await get('/blog')).status, 200);

      // Redirects: on → redirect; switched off → paused page; unknown path → 404.
      const rule = await redirectStore.create(redirectsModule.validateInput({ source: '/workshop', target: '/hoc-trading', query_mode: 'ignore', group_name: 'Hệ thống cũ' }));
      assert.equal((await get('/workshop')).headers.get('location'), '/hoc-trading');
      await redirectStore.update(rule.id, { enabled: false });
      assert.ok(await isPaused('/workshop'));
      assert.equal((await get('/khong-co-trang-nay')).status, 404);

      // Pause everything through the shared instance: pages, redirects and APIs; resume restores.
      await switches.pauseAll('admin@test');
      for (const p of ['/richlife', '/richlife-live', '/30s', '/zoom', '/breakout', '/ve-toi', '/blog', '/workshop']) assert.ok(await isPaused(p), `${p} paused during the pause`);
      await switches.resumeAll('admin@test');
      assert.equal((await get('/richlife-live')).status, 200);
      assert.ok(await isPaused('/workshop'), 'a redirect off before the pause stays off');
      await redirectStore.update(rule.id, { enabled: true });
      await switches.pauseAll(); await switches.resumeAll();
      assert.equal((await get('/workshop')).status, 301, 'a redirect on before the pause is back on');
      console.log('ok: routes, A/B, links, learning API, website, blog, redirects, pause and resume');
    } finally { server.close(); }
    console.log('PASS: site switches');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  } catch (error) {
    console.error(error);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
  }
})();
