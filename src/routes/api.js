const express = require('express');
const router = express.Router();
const crypto = require('crypto');

// Đọc cookie từ request header – fallback khi client không gửi qua body
function reqCookie(req, name) {
  const header = req.headers.cookie || '';
  const m = header.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : '';
}

function normalizePhoneKey(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('0084')) digits = digits.slice(2);
  if (digits.startsWith('84') && digits.length >= 11) digits = `0${digits.slice(2)}`;
  return digits;
}

function compactLineParts(parts = []) {
  return parts.map(v => String(v || '').trim()).filter(Boolean).join(' | ');
}

const {
  supabase,
  countRegistrationsByPage,
  insertRegistration,
  insertEvent,
  insertSurvey,
  tagLeadByPage,
  addLeadNote,
  getRegistrations,
  getRegistrationById,
  findRegistrationInPage,
  findRegistrationsByEmail,
  appendRegistrationForm,
  updateRegistration,
} = require('../storage');
const { paidFunnel, regionOpen, getBankTransferService } = require('../bankTransfer');
const { wrap, parseUA, lookupGeo, extractClientIp } = require('../utils');
const { rejection } = require('../emailValidation');
const { funnelOfPage, personOf, personFields } = require('../contacts/registration');
const { fireWebhooks, buildWebhookPayload, hubcrmTracking } = require('../webhooks');
const { touchesFor, fbIdsFor } = require('../attribution');
const { sendTrackEvent, sendRegistrationEvents } = require('../metaCapi');
const { registerEverWebinar } = require('../webinarService');
const { isWebinarProgram, getWebinarProgramService, WEBHOOK_PAGE_ID } = require('../webinarProgram');

// Weekly webinar funnel: the person's cohort, for the thank-you page. A failure here must not
// lose the registration, so the page then just says the schedule will be sent.
// quiet: a new lead, whose new_registration webhook already carries the cohort.
async function cohortOfRegistration(pageId, registration, week, quiet = false) {
  if (!isWebinarProgram(pageId)) return undefined;
  try { return await getWebinarProgramService().enroll(registration, { week, quiet }); }
  catch (error) { console.error('[register] webinar cohort failed:', error.message); return undefined; }
}

const CMS_MEDIA_BUCKET = 'cms-media';
const WORKSHOP_FEEDBACK_FOLDER = 'feedback-capture';
const PUBLIC_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const recentPageviews = new Map();

function safeTrim(value) {
  return String(value ?? '').trim();
}

function validIsoOrNow(value) {
  const d = new Date(value || '');
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function isPublicImageFile(item) {
  if (!item || item.id === null || item.name === '.emptyFolderPlaceholder') return false;
  const mime = item.metadata?.mimetype || '';
  if (PUBLIC_IMAGE_TYPES.has(mime)) return true;
  return /\.(jpe?g|png|webp|gif)$/i.test(item.name || '');
}

function publicMediaUrl(path) {
  const { data } = supabase.storage.from(CMS_MEDIA_BUCKET).getPublicUrl(path);
  return data.publicUrl;
}

function verifyLeadApiKey(req, res, next) {
  const expected = safeTrim(process.env.LEAD_API_KEY);
  if (!expected) return next();

  const auth = safeTrim(req.headers.authorization);
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const provided = bearer || safeTrim(req.headers['x-api-key']);

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  return res.status(401).json({ success: false, message: 'Unauthorized' });
}

function unwrapLeadPayload(item) {
  if (item?.body && typeof item.body === 'object') return item.body;
  return item || {};
}

function mapExternalLeadPayload(item, req) {
  const body = unwrapLeadPayload(item);
  const contact = body.contact || {};
  const utm = body.utm || {};
  const clickIds = body.click_ids || {};
  const pixel = body.pixel || {};
  const server = body.server || {};

  const phone = safeTrim(contact.phone || body.phone);
  const email = safeTrim(contact.email || body.email).toLowerCase();
  const name = safeTrim(contact.name || body.name || phone || email);
  const registeredAt = validIsoOrNow(body.timestamp || body.registered_at);
  const userAgent = safeTrim(server.user_agent || body.user_agent || req.headers['user-agent']);
  const ip = safeTrim(server.ip || body.ip || extractClientIp(req));

  return {
    id: crypto.randomUUID(),
    name,
    phone,
    email,
    region: safeTrim(contact.region || body.region),
    interest: safeTrim(contact.interest || body.interest),
    attendance: safeTrim(contact.attendance || body.attendance),
    utm_source: safeTrim(utm.source || body.utm_source),
    utm_medium: safeTrim(utm.medium || body.utm_medium),
    utm_campaign: safeTrim(utm.campaign || body.utm_campaign),
    utm_content: safeTrim(utm.content || body.utm_content),
    utm_term: safeTrim(utm.term || body.utm_term),
    referrer: safeTrim(utm.referrer || body.referrer),
    fbclid: safeTrim(clickIds.fbclid || body.fbclid),
    gclid: safeTrim(clickIds.gclid || body.gclid),
    ttclid: safeTrim(clickIds.ttclid || body.ttclid),
    msclkid: safeTrim(clickIds.msclkid || body.msclkid),
    twclid: safeTrim(clickIds.twclid || body.twclid),
    fbc: safeTrim(pixel.fbc || body.fbc),
    fbp: safeTrim(pixel.fbp || body.fbp),
    ga: safeTrim(pixel.ga || body.ga),
    page_id: safeTrim(body.event_source || body.page_id || req.query.page_id) || 'external',
    session_id: safeTrim(body.event_id || body.session_id),
    ip,
    user_agent: userAgent,
    event_source_url: safeTrim(body.event_source_url || item?.webhookUrl || body.webhookUrl),
    device: parseUA(userAgent),
    geo: null,
    registered_at: registeredAt,
    external_event: safeTrim(body.event || 'new_lead'),
    external_event_id: safeTrim(body.event_id),
    external_source: safeTrim(body.event_source),
    utm_channel: safeTrim(utm.channel),
    raw_payload: item,
  };
}

function validateExternalLead(record) {
  if (!record.phone && !record.email) {
    return 'Lead can co phone hoac email.';
  }
  const phoneClean = record.phone.replace(/\D/g, '');
  if (record.phone && (phoneClean.length < 9 || phoneClean.length > 15)) {
    return 'So dien thoai khong hop le.';
  }
  if (record.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(record.email)) {
    return 'Email khong hop le.';
  }
  return '';
}

async function upsertExternalLead(record) {
  const now = new Date().toISOString();
  await insertRegistration(record);
  await tagLeadByPage(record).catch(err => console.warn('[api/leads] page tag sync failed:', err.message));
  await insertEvent({
    event: record.external_event || 'external_lead',
    event_id: record.external_event_id || record.id,
    session_id: record.session_id || '',
    ip: record.ip,
    timestamp: record.registered_at || now,
    data: { page_id: record.page_id, source: 'external_api' }
  }).catch(() => {});
  return { id: record.id, duplicate: false };
}

// GET /api/meta-config
router.get('/meta-config', wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(require('../trackingConfig').browserTrackingConfig());
}));

// GET /api/workshop-feedback
router.get('/workshop-feedback', wrap(async (req, res) => {
  const { data, error } = await supabase.storage
    .from(CMS_MEDIA_BUCKET)
    .list(WORKSHOP_FEEDBACK_FOLDER, {
      limit: 500,
      sortBy: { column: 'created_at', order: 'desc' },
    });

  if (error) return res.status(500).json({ success: false, message: error.message, images: [] });

  const images = (data || [])
    .filter(isPublicImageFile)
    .map(item => {
      const path = `${WORKSHOP_FEEDBACK_FOLDER}/${item.name}`;
      return {
        name: item.name,
        path,
        url: publicMediaUrl(path),
        created_at: item.created_at || '',
      };
    });

  res.json({ success: true, images });
}));

// POST /api/leads
router.post('/leads', verifyLeadApiKey, wrap(async (req, res) => {
  const items = Array.isArray(req.body) ? req.body : [req.body];
  if (!items.length) return res.status(400).json({ success: false, message: 'Payload rong.' });

  const results = [];
  for (const item of items) {
    const record = mapExternalLeadPayload(item, req);
    const error = validateExternalLead(record);
    if (error) {
      results.push({ success: false, message: error, event_id: record.external_event_id || '' });
      continue;
    }
    const saved = await upsertExternalLead(record);
    results.push({
      success: true,
      event_id: saved.id,
      duplicate: saved.duplicate,
      external_event_id: record.external_event_id || '',
    });
  }

  const failed = results.filter(r => !r.success);
  const status = failed.length === 0 ? 200 : failed.length === results.length ? 400 : 207;
  res.status(status).json({
    success: failed.length === 0,
    created: results.filter(r => r.success && !r.duplicate).length,
    updated: results.filter(r => r.success && r.duplicate).length,
    failed: failed.length,
    results,
  });
}));

// POST /api/register
router.post('/register', wrap(async (req, res) => {
  const {
    name, phone, email, region, interest, attendance,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term,
    referrer, session_id, page_id,
    fbclid, gclid, ttclid, msclkid, twclid,
    fbc, fbp, ga, event_source_url, value, currency,
    webinar_provider
  } = req.body;

  // A funnel switched off in admin (src/siteSwitches.js) takes no sign-ups, also from a page left open.
  if (page_id) {
    const switches = require('../siteSwitches').getSiteSwitches();
    await switches.ready();
    const { discoverFunnels, findFunnel } = require('../funnels');
    const funnel = findFunnel(discoverFunnels(), String(page_id), '');
    if (funnel && switches.funnelOff(funnel.slug))
      return res.status(503).json({ success: false, code: 'paused', message: 'Chương trình đã tạm dừng, chưa nhận đăng ký.' });
  }

  const quizPage = (page_id || '').startsWith('tt14n-quiz');
  const webinarSignup = String(webinar_provider || '').toLowerCase() === 'everwebinar';
  if (!name || (!phone && !quizPage && !webinarSignup))
    return res.status(400).json({ success: false, message: 'Vui lòng điền họ tên và số điện thoại.' });

  const phoneClean = (phone || '').replace(/\D/g, '');
  if (!quizPage && !webinarSignup && (phoneClean.length < 9 || phoneClean.length > 11))
    return res.status(400).json({ success: false, message: 'Số điện thoại không hợp lệ.' });

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
    return res.status(400).json({ success: false, message: 'Vui lòng nhập email hợp lệ.' });

  // Phễu thu phí: khu vực bắt buộc và còn mở; cùng email đăng ký lại thì trả lại đơn cũ, không tạo lead mới.
  const paid = paidFunnel(page_id);
  const bankTransfer = paid && getBankTransferService();
  if (paid) {
    if (!paid.regions[region]) return res.status(400).json({ success: false, message: 'Vui lòng chọn khu vực tham dự.' });
    if (!regionOpen(paid, region)) return res.status(400).json({ success: false, code: 'region_closed', message: `Đã đóng đăng ký khu vực ${region}.` });
    const existing = await bankTransfer.findActiveOrder(page_id, email);
    if (existing) {
      // No webhook for a repeat (as for every funnel): sales see the region/payment notes.
      const { order, region_locked } = await bankTransfer.reregister(existing, region, paid);
      return res.json({ success: true, duplicate: true, region_locked, event_id: existing.lead.id, payment: await bankTransfer.describe(order) });
    }
  }

  // Cùng email gửi lại form ở cùng phễu: không tạo lead mới, không chia lại sale, không gửi
  // CAPI hay webhook (n8n/HubCRM nhận người này một lần). Lần gửi được thêm vào lịch sử form
  // của lead cũ. EverWebinar vẫn đăng ký lại để trả link vào học.
  if (!paid && !webinarSignup && page_id) {
    const repeat = await findRegistrationInPage(page_id, email);
    if (repeat) {
      await appendRegistrationForm(repeat.id, {
        name: name.trim(), phone: (phone || '').trim(), email: email.trim(), region: region || '', interest: interest || '', attendance: attendance || '',
        page_id, registered_at: new Date().toISOString(), session_id: session_id || '', event_source_url: event_source_url || '',
        utm_source: utm_source || '', utm_medium: utm_medium || '', utm_campaign: utm_campaign || '', utm_content: utm_content || '', utm_term: utm_term || '',
        referrer: referrer || '', fbclid: fbclid || '', gclid: gclid || '', ttclid: ttclid || '', msclkid: msclkid || '',
        ...fbIdsFor(req, req.body),
      }, { source: 'repeat_submission', update_latest: false });
      return res.json({ success: true, duplicate: true, event_id: repeat.id, cohort: await cohortOfRegistration(page_id, repeat, req.body.webinar_week), message: 'Đăng ký thành công! Chúng tôi sẽ gửi link Zoom cho bạn sớm nhất.' });
    }
  }

  // Roadmap 3.4: the person behind the form (email, or phone with a matching name). Someone who
  // already registered in this funnel with another email is a repeat too: no new lead, no CAPI,
  // no webhook, the form goes into that registration's history.
  const person = await personOf({ name, email, phone });
  if (!paid && !webinarSignup && page_id && person) {
    const funnel = funnelOfPage(page_id);
    const earlier = person.registrations.find(r => funnelOfPage(r.page_id) === funnel);
    if (earlier) {
      await appendRegistrationForm(earlier.id, {
        name: name.trim(), phone: (phone || '').trim(), email: email.trim(), region: region || '', interest: interest || '', attendance: attendance || '',
        page_id, registered_at: new Date().toISOString(), session_id: session_id || '', event_source_url: event_source_url || '',
        utm_source: utm_source || '', utm_medium: utm_medium || '', utm_campaign: utm_campaign || '', utm_content: utm_content || '', utm_term: utm_term || '',
        referrer: referrer || '', fbclid: fbclid || '', gclid: gclid || '', ttclid: ttclid || '', msclkid: msclkid || '',
        ...fbIdsFor(req, req.body),
      }, { source: 'repeat_other_email', update_latest: false });
      return res.json({ success: true, duplicate: true, event_id: earlier.id, cohort: await cohortOfRegistration(page_id, earlier, req.body.webinar_week), message: 'Đăng ký thành công! Chúng tôi sẽ gửi link Zoom cho bạn sớm nhất.' });
    }
  }

  // Email thật (Debounce) cho email chưa có trong CRM; Debounce lỗi thì vẫn nhận đăng ký.
  const emailProblem = await rejection(email, { registrations: await findRegistrationsByEmail(email) });
  if (emailProblem) return res.status(400).json({ success: false, code: 'email_invalid', message: emailProblem.message, suggestion: emailProblem.suggestion });

  const ip = extractClientIp(req);

  // Geo lookup trước để CAPI có state và zip đầy đủ
  const geo = await lookupGeo(ip).catch(() => null);
  const now = new Date().toISOString();

  const record = {
    id:           crypto.randomUUID(),
    name:         name.trim(),
    phone:        (phone || '').trim(),
    email:        email ? email.trim() : '',
    region:       region     || '',
    interest:     interest   || '',
    attendance:   attendance || '',
    utm_source:   utm_source   || '',
    utm_medium:   utm_medium   || '',
    utm_campaign: utm_campaign || '',
    utm_content:  utm_content  || '',
    utm_term:     utm_term     || '',
    referrer:     referrer     || '',
    fbclid:  fbclid  || '',
    gclid:   gclid   || '',
    ttclid:  ttclid  || '',
    msclkid: msclkid || '',
    twclid:  twclid  || '',
    fbc: fbc || reqCookie(req, '_fbc') || '',
    fbp: fbp || reqCookie(req, '_fbp') || '',
    ga:  ga  || '',
    page_id:      page_id    || 'default',
    session_id:   session_id || '',
    ip,
    user_agent:   req.headers['user-agent'] || '',
    event_source_url: event_source_url || '',
    value:        value ?? undefined,
    currency:     currency || '',
    device:       parseUA(req.headers['user-agent'] || ''),
    geo,
    city:         geo?.city   || '',
    state:        geo?.region || '',
    zip:          geo?.zip    || '',
    registered_at: now,
    // First/last touch from the attribution cookies (src/attribution.js).
    ...touchesFor(req, req.body),
    // Messenger page and person of the customer-care bot link (?fb_page_id=&fb_id=).
    ...fbIdsFor(req, req.body),
  };

  const shouldCreateWebinarLink = webinarSignup;
  let webinar = null;
  if (shouldCreateWebinarLink) {
    try {
      webinar = await registerEverWebinar(record, { force: true });
      record.webinar = webinar;
    } catch (err) {
      console.error('[register everwebinar]', err.message, err.payload ? JSON.stringify(err.payload) : '');
      return res.status(502).json({
        success: false,
        message: err.code === 'EVERWEBINAR_NOT_CONFIGURED'
          ? 'Chua cau hinh EverWebinar trong Admin Settings.'
          : 'Khong tao duoc link vao hoc EverWebinar. Vui long thu lai hoac lien he ho tro.',
        detail: err.message,
      });
    }
  }

  await insertRegistration(record, { person });
  const order = paid ? await bankTransfer.createOrder(record, paid) : null;
  const cohort = await cohortOfRegistration(record.page_id, record, req.body.webinar_week, true);
  // Weekly webinar: its own name for n8n / HubCRM, and the cohort's dates and links.
  const cohortFields = isWebinarProgram(record.page_id) ? { page_id: WEBHOOK_PAGE_ID, event_source: WEBHOOK_PAGE_ID, ...(cohort ? await getWebinarProgramService().webhookFields(cohort).catch(() => ({})) : {}) } : {};
  if (paid) await bankTransfer.notePhoneMatches(record).catch(() => {});
  await tagLeadByPage(record).catch(err => console.warn('[register] page tag sync failed:', err.message));
  await insertEvent({
    event: 'conversion', event_id: record.id,
    session_id: session_id || '', timestamp: new Date().toISOString()
  }).catch(() => {});

  // Không chờ CAPI/webhook (n8n) — endpoint chậm sẽ giữ người dùng ở form tới vài chục giây
  Promise.allSettled([
    sendRegistrationEvents(req, record),
    personFields(record.id).then(fields => fireWebhooks({ ...buildWebhookPayload(record, { hubcrm: hubcrmTracking(req) }), ...fields, ...(order ? { is_repeat: false, payment_ref: order.payment_ref, payment_amount: order.amount, payment_status: order.status } : {}), ...cohortFields })),
  ]).catch(() => {});

  res.json({
    success: true,
    event_id: record.id,
    payment: order ? await bankTransfer.describe(order) : undefined,
    cohort,
    webinar,
    join_url: webinar?.join_url || '',
    message: webinar?.join_url
      ? 'Dang ky thanh cong! Link vao hoc cua ban da duoc tao.'
      : 'Đăng ký thành công! Chúng tôi sẽ gửi link Zoom cho bạn sớm nhất.'
  });
}));

// POST /api/track
router.post('/track', wrap(async (req, res) => {
  const { event, session_id, data } = req.body;
  if (!event) return res.status(400).json({ success: false });
  if (event === 'pageview') {
    const navigationId = String(data?.navigation_id || '');
    if (navigationId) {
      const now = Date.now();
      const seenAt = recentPageviews.get(navigationId);
      if (seenAt && now - seenAt < 10 * 60 * 1000) return res.json({ success: true, duplicate: true });
      recentPageviews.set(navigationId, now);
      if (recentPageviews.size > 5000) {
        for (const [key, timestamp] of recentPageviews) {
          if (now - timestamp > 10 * 60 * 1000) recentPageviews.delete(key);
        }
      }
    }
  }
  const trackingData = {
    ...(data || {}),
    device: data?.device || parseUA(req.headers['user-agent'] || ''),
  };
  await insertEvent({
    event,
    event_id:   data?.event_id || '',
    session_id: session_id || '',
    data:       trackingData,
    ip:         extractClientIp(req),
    timestamp:  new Date().toISOString()
  });
  if (event !== 'conversion') {
    await sendTrackEvent(req, event, trackingData).catch(() => {});
  }
  res.json({ success: true });
}));

// GET /api/validate-email?email=...
router.get('/validate-email', wrap(async (req, res) => {
  const email = (req.query.email || '').trim().toLowerCase();
  if (!email) return res.json({ valid: false, reason: 'missing' });

  const emailRegex = /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/;
  if (!emailRegex.test(email)) return res.json({ valid: false, reason: 'format' });

  return res.json({ valid: true });
}));

// GET /api/seats
router.get('/seats', wrap(async (req, res) => {
  const pageId        = req.query.page || 'default';
  const taken = await countRegistrationsByPage(pageId);
  res.json({ total: null, taken, remaining: null, isFull: false });
}));

// POST /api/survey
router.post('/survey', wrap(async (req, res) => {
  const { registration_id, page_id, q1, q2, q3, q4, q5, q6, q7, q8, q9 } = req.body;
  if (!q1 && !q2 && !q8) return res.status(400).json({ success: false, message: 'Thiếu dữ liệu khảo sát.' });
  // The lead ID comes from the browser: an unknown one keeps the answers without the link.
  const lead = registration_id ? await getRegistrationById(String(registration_id)).catch(() => null) : null;
  await insertSurvey({ registration_id: lead ? lead.id : null, page_id: page_id || '30s-trading', q1, q2, q3, q4, q5, q6, q7, q8, q9 });
  res.json({ success: true });
}));

// ── Paid funnels: bank transfer (src/bankTransfer.js) ──────────────────────────
// SePay calls this for every transaction on the linked account ("Authorization: Apikey <key>").
// Declared before /checkout/:ref so the path is not read as a payment code.
router.post('/checkout/sepay-webhook', wrap(async (req, res) => {
  const key = process.env.SEPAY_WEBHOOK_KEY || '';
  const given = String(req.headers.authorization || '').replace(/^Apikey\s+/i, '');
  if (!key) return res.status(404).json({ success: false });
  const a = Buffer.from(given), b = Buffer.from(key);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ success: false });
  const result = await getBankTransferService().recordBankTransfer(req.body || {});
  if (result.matched) console.log(`[sepay] ${result.ref} ${result.applied ? 'paid' : result.reason || 'already paid'}`);
  res.json({ success: true, ...result });
}));

router.get('/checkout/:ref', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const service = getBankTransferService();
  const order = await service.byRef(req.params.ref);
  if (!order) return res.status(404).json({ success: false, message: 'Không tìm thấy mã đăng ký.' });
  res.json({ success: true, payment: await service.describe(order) });
}));

router.post('/checkout/:ref/confirm', wrap(async (req, res) => {
  const payment = await getBankTransferService().confirmByCustomer(req.params.ref);
  if (!payment) return res.status(404).json({ success: false, message: 'Không tìm thấy mã đăng ký.' });
  res.json({ success: true, payment });
}));

module.exports = router;
