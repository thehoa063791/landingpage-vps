const express = require('express');
const path = require('path');
const fs = require('fs-extra');
const { parseCookies, extractClientIp } = require('../utils');
const { getZoomEventService, PAGE_ID: ZOOM_PAGE_ID } = require('../zoomEvent');
const { render: renderZoomPage } = require('../zoomEventPage');
const { withSiteUrl } = require('../site');
const customCode = require('../customCode');
const { getSiteSwitches, sendPaused } = require('../siteSwitches');
const router = express.Router();

// Funnel pages carry the admin's header/body code (src/customCode.js).
router.use((req, res, next) => { customCode.ready().then(() => next(), () => next()); });
// On/off switches (src/siteSwitches.js): fresh state before any page is chosen.
router.use((req, res, next) => { getSiteSwitches().ready().then(() => next(), () => next()); });

// Redirects and links that belong to a funnel stop with it.
const PATH_FUNNELS = [
  [/^\/w\/dong-tien(?:\/|$)/, 'webinar-dong-tien'],
  [/^\/zoom\/join\//, 'zoom-event'],
  [/^\/p\/dong-tien(?:\/|$)/, 'dong-tien'],
  [/^\/(?:p\/trading|(?:p\/)?(?:free|dongtien))(?:\/|$)/, 'trading'],
];
router.use((req, res, next) => {
  const hit = PATH_FUNNELS.find(([re]) => re.test(req.path));
  if (hit && getSiteSwitches().funnelOff(hit[1])) return sendPaused(req, res);
  next();
});

const ROOT = path.join(__dirname, '..', '..');

function sendFunnelPage(res, slug, filename, { step: stepOverride, transform, pixel = true } = {}) {
  // A switched-off funnel (or the website) shows the paused page on every address.
  if (getSiteSwitches().funnelOff(slug)) return sendPaused(res.req, res);
  const file = path.join(ROOT, 'pages', slug, filename);
  if (!fs.existsSync(file)) return res.status(404).send('Page not found');
  // og:/canonical addresses follow SITE_URL (src/site.js).
  let html = withSiteUrl(fs.readFileSync(file, 'utf8'));
  if (transform) html = transform(html);
  // This React landing previously loaded tracking after its vendor scripts,
  // allowing the shared fallback to send a second PageView first.
  if (slug === 'hoc-trading' && !/<script\b[^>]*src=["'][^"']*\/tracking\.js["']/i.test(html)) {
    html = html.replace(/<\/head>/i, '<script src="/p/hoc-trading/tracking.js" defer></script>\n</head>');
  }
  // All HTML landing pages share the browser Pixel rules, including new pages.
  if (pixel && !/<script\b[^>]*\bsrc\s*=\s*["']\/js\/meta-pixel\.js(?:\?[^"']*)?["']/i.test(html)) {
    const pixelTag = '<script src="/js/meta-pixel.js" defer></script>';
    html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${pixelTag}\n</head>`) : `${pixelTag}\n${html}`;
  }
  const step = stepOverride || (/thank|success|sucess/i.test(filename) ? 'thank-you' : 'home');
  // Thank-you pages are only for people who just registered: never in search results.
  // A robots tag that allows indexing (kept from WordPress) is replaced; a missing one added.
  if (step === 'thank-you') {
    const robots = /<meta\s+name=["']robots["'][^>]*>/i;
    if (!robots.test(html)) html = html.replace(/<head([^>]*)>/i, '<head$1>\n<meta name="robots" content="noindex, follow">');
    else if (!/noindex/i.test(robots.exec(html)[0])) html = html.replace(robots, '<meta name="robots" content="noindex, follow">');
  }
  const tag = `<script src="/js/funnel-tracker.js" data-funnel="${slug}" data-step="${step}" defer></script>`;
  html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${tag}\n</head>`) : `${tag}\n${html}`;
  html = customCode.inject(html, slug);
  res.type('html').send(html);
}

// /trading and /dong-tien are served by the Next.js learning app (deploy/nginx.conf).
const redirectWithQuery = (destination, permanent = false) => (req, res) => {
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(permanent ? 301 : 302, destination + query);
};

// phamthanhbien.com: the pages kept from the WordPress site (pages/website, copied with
// scripts/mirror-wp-pages.cjs). They keep their own tracking (GTM), so no shared Pixel is added.
const WEBSITE_HOSTS = (process.env.WEBSITE_HOSTS || 'phamthanhbien.com,www.phamthanhbien.com').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
const WEBSITE_PAGES = ['ve-toi', 'chinh-sach-quy-dinh', 'cashching', 'cashchingclub', 'playlist-2', 'loinhuan', 'vong-quay-von',
  'tai-san-va-dong-tien', 'phan-bo-danh-muc-dau-tu', 'quan-tri-cam-xuc', 'phuong-phap-hoi-tu-ky-thuat', 'thank-you-webinar'];
const websitePage = slug => (req, res) => sendFunnelPage(res, 'website', `${slug}.html`, { pixel: false });

// The website home on phamthanhbien.com (and at /home anywhere); other hosts keep /trading.
router.get('/', (req, res, next) => WEBSITE_HOSTS.includes(String(req.hostname || '').toLowerCase()) ? websitePage('home')(req, res) : next(), redirectWithQuery('/trading'));
router.get('/home', websitePage('home'));
for (const slug of WEBSITE_PAGES) router.get(`/${slug}`, websitePage(slug));

router.get('/30s', (req, res) => sendFunnelPage(res, '30s', 'index.html'));

router.get('/thank-you-30s', (req, res) => sendFunnelPage(res, '30s', 'thank-you.html'));

router.get(['/hoc-trading', '/p/hoc-trading'], (req, res) => sendFunnelPage(res, 'hoc-trading', 'home.html'));

router.get(['/thank-you-hoc-trading', '/hoc-trading/thank-you'], (req, res) => sendFunnelPage(res, 'hoc-trading', 'register-sucess.html'));

// /richlife: Richlife 12/12 "Kế hoạch tài chính thịnh vượng", Tết edition. A/B test on the same URL,
// 50/50: the full page (pages/richlife-plan) and a shorter one (pages/richlife-plan-short: hero, topics,
// testimonials, form). A cookie keeps each visitor on one version, thank-you page included, so admin
// Funnels counts each by its page_id. ?v=plan / ?v=plan-short force a version (and set the cookie).
// The old short/medium versions stay viewable with ?v=short / ?v=medium, outside the test.
// Rename the cookie when the tested pair changes, so earlier visitors are drawn again.
const RICHLIFE_AB_COOKIE = 'ab_richlife3';
const RICHLIFE_TEST = { plan: 'richlife-plan', 'plan-short': 'richlife-plan-short' };
const RICHLIFE_OLD = { short: 'richlife-short', medium: 'richlife-medium' };

function richlifeVariant(req, res, assign) {
  // Never let a CDN or the browser cache one version for every visitor.
  res.set({ 'Cache-Control': 'private, no-store', Vary: 'Cookie' });
  const v = String(req.query.v || '').toLowerCase();
  if (RICHLIFE_OLD[v]) return RICHLIFE_OLD[v];
  const tested = Object.values(RICHLIFE_TEST);
  let saved = '';
  try { saved = parseCookies(req)[RICHLIFE_AB_COOKIE] || ''; } catch { /* broken cookie: draw again */ }
  const current = tested.includes(saved) ? saved : '';
  // A version switched off in admin is left out of the draw (and returning visitors move on).
  const live = tested.filter(slug => !getSiteSwitches().funnelOff(slug));
  let slug = RICHLIFE_TEST[v] || current || (assign ? (live.length ? live[Math.floor(Math.random() * live.length)] : tested[0]) : RICHLIFE_TEST.plan);
  if (!RICHLIFE_TEST[v] && live.length && !live.includes(slug)) slug = live[0];
  if (slug !== saved && (RICHLIFE_TEST[v] || assign)) {
    res.cookie(RICHLIFE_AB_COOKIE, slug, { maxAge: 60 * 24 * 60 * 60 * 1000, sameSite: 'lax', path: '/' });
  }
  return slug;
}

router.get('/richlife', (req, res) => sendFunnelPage(res, richlifeVariant(req, res, true), 'index.html'));

router.get(['/richlife/thank-you', '/thank-you-richlife'], (req, res) =>
  sendFunnelPage(res, richlifeVariant(req, res, false), 'thank-you.html'));

router.get('/richlife-bni', (req, res) => sendFunnelPage(res, 'richlife-bni', 'index.html'));

router.get(['/richlife-bni/thank-you', '/thank-you-richlife-bni'], (req, res) => sendFunnelPage(res, 'richlife-bni', 'thank-you.html'));

router.get('/richlife-live', (req, res) => sendFunnelPage(res, 'richlife-live', 'index.html'));

router.get(['/richlife-live/thank-you', '/thank-you-richlife-live'], (req, res) => sendFunnelPage(res, 'richlife-live', 'thank-you.html'));

// Breakout Trading: paid by bank transfer (src/bankTransfer.js), one thank-you page per region.
router.get('/breakout', (req, res) => sendFunnelPage(res, 'breakout', 'index.html'));
router.get('/breakout/thanh-toan', (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendFunnelPage(res, 'breakout', 'payment.html', { step: 'payment' });
});
router.get('/breakout/thank-you-hn', (req, res) => sendFunnelPage(res, 'breakout', 'thank-you-hn.html'));
router.get('/breakout/thank-you-hcm', (req, res) => sendFunnelPage(res, 'breakout', 'thank-you-hcm.html'));

// Fakeout Trading: same paid flow; only Hà Nội is open so far.
router.get('/fakeout', (req, res) => sendFunnelPage(res, 'fakeout', 'index.html'));
router.get('/fakeout/thanh-toan', (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendFunnelPage(res, 'fakeout', 'payment.html', { step: 'payment' });
});
router.get('/fakeout/thank-you-hn', (req, res) => sendFunnelPage(res, 'fakeout', 'thank-you-hn.html'));

// Weekly webinar (src/webinarProgram.js): landing, thank-you, and the study link like /zoom:
// /w/dong-tien goes on to the link of the week (/w/dong-tien/20h-16-11-26), measured per link.
router.get('/webinar-dong-tien', (req, res) => sendFunnelPage(res, 'webinar-dong-tien', 'index.html'));
router.get('/webinar-dong-tien/thank-you', (req, res) => sendFunnelPage(res, 'webinar-dong-tien', 'thank-you.html'));
router.get('/w/dong-tien', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  try {
    const { getWebinarProgramService } = require('../webinarProgram');
    res.redirect(302, `${await getWebinarProgramService().currentLink()}${query}`);
  } catch (error) {
    console.error('[webinar-program] week link failed:', error.message);
    res.status(503).type('text').send('Hệ thống đang bận. Vui lòng thử lại, hoặc gọi 086 242 1919.');
  }
});
// A link of a past or later week goes to the current one.
router.get(/^\/w\/dong-tien\/(\d{1,2}h\d{0,2}-\d{1,2}-\d{1,2}-\d{2})$/, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { getWebinarProgramService } = require('../webinarProgram');
  const open = await getWebinarProgramService().linkOpen(req.params[0]).catch(() => false);
  if (!open) return res.redirect(302, '/w/dong-tien');
  sendFunnelPage(res, 'webinar-dong-tien', 'phong-hoc.html');
});
router.get('/w/dong-tien/vao/:key', (req, res) => {
  res.set('Cache-Control', 'no-store');
  sendFunnelPage(res, 'webinar-dong-tien', 'phong-hoc.html');
});
router.get('/w/dong-tien/go/:key', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const back = `/w/dong-tien/vao/${encodeURIComponent(req.params.key)}`;
  try {
    const { getWebinarProgramService } = require('../webinarProgram');
    res.redirect(302, await getWebinarProgramService().go(req.params.key, { ip: extractClientIp(req), via: String(req.query.via || '') }) || back);
  } catch (error) {
    if (!error.status) console.error('[webinar-program] join failed:', error.message);
    res.status(error.status || 503).type('text').send(error.status ? error.message : 'Hệ thống đang bận. Vui lòng thử lại, hoặc gọi 086 242 1919.');
  }
});
router.get('/w/dong-tien/zalo/:key', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const back = `/w/dong-tien/vao/${encodeURIComponent(req.params.key)}`;
  try {
    const { getWebinarProgramService } = require('../webinarProgram');
    res.redirect(302, await getWebinarProgramService().zalo(req.params.key) || back);
  } catch (error) {
    console.error('[webinar-program] zalo link failed:', error.message);
    res.redirect(302, back);
  }
});

router.get(/^\/p\/trading(?:\/.*)?$/, redirectWithQuery('/trading', true));

router.get(/^\/p\/dong-tien(?:\/(.*))?\/?$/, (req, res) => {
  const suffix = String(req.params[0] || '').replace(/^index\.html$/, '');
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(301, `/dong-tien${suffix ? `/${suffix}` : ''}${query}`);
});
router.get(/^\/(?:p\/)?(?:free|dongtien)(?:\/(.*))?\/?$/, (req, res) => {
  const suffix = String(req.params[0] || '');
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const destination = /^(thank-you(?:\.html)?)\/?$/.test(suffix) ? '/trading/learn' : '/trading';
  res.redirect(301, destination + query);
});

// /zoom: email check against the CRM, info completion for new people, personal Zoom
// link page (src/zoomEvent.js). Templates are filled with the admin settings.
const zoomPage = (filename, step) => async (req, res, next) => {
  try {
    const settings = await getZoomEventService().settings();
    res.set('Cache-Control', 'no-store');
    sendFunnelPage(res, ZOOM_PAGE_ID, filename, { step, transform: html => renderZoomPage(html, settings) });
  } catch (error) { next(error); }
};
router.get('/zoom', zoomPage('index.html', 'home'));
router.get('/zoom/hoan-tat', zoomPage('complete.html', 'complete'));
router.get('/zoom/vao-hoc/:key', zoomPage('join.html', 'join'));
// "Vào học ngay": counts the click, then opens the person's own Zoom link.
router.get('/zoom/join/:key', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.redirect(302, await getZoomEventService().join(req.params.key, { ip: extractClientIp(req), user_agent: req.headers['user-agent'] || '', url: `/zoom/vao-hoc/${req.params.key}` }));
  } catch (error) {
    if (!error.status) console.error('[zoom-event] join failed:', error.message);
    const back = error.code === 'not_found' ? '/zoom' : `/zoom/vao-hoc/${encodeURIComponent(req.params.key)}?error=${encodeURIComponent(error.code || 'unavailable')}`;
    res.redirect(302, back);
  }
});
router.get(/^\/p\/zoom-event(?:\/(?:index\.html)?)?$/, redirectWithQuery('/zoom'));
router.get(/^\/p\/zoom-event\/[^/]+\.html$/, (req, res) => res.redirect(302, '/zoom'));

router.get('/p/:slug', (req, res) => {
  const index = path.join(ROOT, 'pages', req.params.slug, 'index.html');
  const home = path.join(ROOT, 'pages', req.params.slug, 'home.html');
  if (fs.existsSync(index)) return sendFunnelPage(res, req.params.slug, 'index.html');
  if (fs.existsSync(home)) return sendFunnelPage(res, req.params.slug, 'home.html');
  return res.status(404).send('Page not found');
});

router.get('/p/:slug/:filename', (req, res) => {
  if (!/^[a-z0-9._-]+\.html$/i.test(req.params.filename)) return res.status(404).send('Page not found');
  return sendFunnelPage(res, req.params.slug, req.params.filename);
});

// The blog (/blog...) lives in src/routes/blog.js; it lists these pages in the sitemap.
router.WEBSITE_PAGES = WEBSITE_PAGES;

module.exports = router;
