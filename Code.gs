/**
 * Sash Afrique 5th Anniversary Spin & Win — backend (Google Apps Script)
 *
 * Bind this script to the campaign Google Sheet (Extensions > Apps Script),
 * set the Script Properties listed in SETUP.md, run setup() once, then
 * Deploy > New deployment > Web app (Execute as: Me, Access: Anyone).
 *
 * The backend owns everything that matters: OTP checks, eligibility,
 * voucher creation and redemption. The wheel in the browser is decoration.
 * Every valid participant gets exactly one 5% voucher per verified phone.
 */

var VERSION = '1.3.0';
var DISCOUNT_PCT = 5; // fixed by the approved campaign — not a setting

var SHEETS = {
  Vouchers: ['code', 'phone', 'first_name', 'last_name', 'status', 'issued_at', 'expires_at',
             'redeemed_at', 'order_ref', 'redeemed_by', 'cancelled_at', 'cancel_reason',
             'marketing_consent', 'discount_pct', 'campaign_id'],
  Otps: ['phone', 'hash', 'salt', 'expires_at', 'attempts', 'window_start', 'sends', 'last_sent_at',
         'locked_until', 'first_name', 'last_name', 'marketing_consent', 'verified_at'],
  Audit: ['ts', 'actor', 'action', 'phone', 'code', 'details'],
  Events: ['date', 'type', 'count'],
  // One-time coupon codes already created in the sashafrique.com coupon system.
  // Winners are given the next 'available' code, so their code works at checkout.
  CodePool: ['code', 'status', 'phone', 'issued_at'],
  Settings: ['key', 'value', 'note']
};

// Editable campaign settings. Blank policy values are hidden from the public page
// until Sash Afrique fills them in (the brief says not to invent policy).
var DEFAULT_SETTINGS = [
  ['campaign_id', 'SA5-ANNIV-2027', 'Internal campaign identifier'],
  ['campaign_status', 'live', 'live | paused | closed'],
  ['campaign_start', '', 'ISO date-time, Ghana time = UTC. Blank = open immediately'],
  ['campaign_end', '2027-01-12T23:59:59Z', 'Last moment a voucher can be won'],
  ['voucher_expiry', '2027-01-12T23:59:59Z', 'Last moment a voucher can be redeemed — CONFIRM'],
  ['code_source', 'pool', 'pool (codes from the CodePool sheet, already created on the website) | generate'],
  ['otp_mode', 'dev', 'dev (code shown on screen, testing only) | arkesel | hubtel | mnotify'],
  ['otp_minutes', '5', 'OTP validity in minutes'],
  ['otp_max_attempts', '5', 'Wrong codes allowed before a cooldown'],
  ['otp_lock_minutes', '30', 'Cooldown after too many wrong codes'],
  ['otp_resend_seconds', '60', 'Wait between code requests'],
  ['otp_max_sends_per_hour', '5', 'Code requests per phone per hour'],
  ['sms_sender_id', 'SashAfrique', 'Approved sender ID with your SMS provider (max 11 chars)'],
  ['order_url', 'https://sashafrique.com/order', 'Where the Order button goes'],
  ['whatsapp_number', '', 'Digits only, e.g. 233XXXXXXXXX'],
  ['terms_discount_calc', '5% is calculated on the eligible product subtotal before delivery charges.', 'CONFIRM (brief recommendation)'],
  ['terms_combination', 'Cannot be combined with other discounts or promotions.', 'CONFIRM (brief recommendation)'],
  ['terms_transfer', 'One voucher per verified phone number. Non-transferable and tied to the verified phone number.', 'CONFIRM (brief recommendation)'],
  ['terms_eligible', '', 'Which products/orders qualify — REQUIRED before launch'],
  ['terms_min_order', '', 'Minimum order value, or "No minimum order value."'],
  ['terms_channels', 'Valid only on orders placed at sashafrique.com. Enter your code at checkout. It works once and cannot be used on WhatsApp orders.', 'Website only (approved)'],
  ['terms_refunds', '', 'What happens if an order using the voucher is cancelled/refunded'],
  ['privacy_url', '', 'Link to the full privacy policy'],
  ['retention_days', '365', 'How long participant records are kept']
];

// ───────────────────────── platform (Apps Script) ─────────────────────────
// Tests replace this object; production uses Apps Script services.
var PLATFORM = null;

function plat_() {
  if (PLATFORM) return PLATFORM;
  var props = PropertiesService.getScriptProperties();
  var cache = CacheService.getScriptCache();
  PLATFORM = {
    now: function () { return Date.now(); },
    randomBytes: function () {
      var seed = Utilities.getUuid() + Utilities.getUuid() + Date.now() + Math.random();
      return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed).map(function (b) { return (b + 256) % 256; });
    },
    sha256: function (s) {
      return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
        .map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
    },
    hmac: function (s, key) {
      return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, key)).replace(/=+$/, '');
    },
    prop: function (k) { return props.getProperty(k); },
    cacheGet: function (k) { return cache.get(k); },
    cachePut: function (k, v, sec) { cache.put(k, String(v), sec); },
    withLock: function (fn) {
      var lock = LockService.getScriptLock();
      lock.waitLock(20000);
      try { return fn(); } finally { lock.releaseLock(); }
    },
    http: function (url, opt) {
      var r = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, opt || {}));
      return { code: r.getResponseCode(), text: r.getContentText() };
    },
    store: sheetStore_()
  };
  return PLATFORM;
}

// ───────────────────────── storage (Google Sheet) ─────────────────────────
function sheetStore_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  function sh(name) { return ss.getSheetByName(name); }
  function rows(name) {
    var s = sh(name), h = SHEETS[name];
    if (!s) return [];
    var n = s.getLastRow();
    if (n < 2) return [];
    return s.getRange(2, 1, n - 1, h.length).getValues().map(function (r, i) {
      var o = { _row: i + 2 }; h.forEach(function (k, j) { o[k] = r[j] instanceof Date ? r[j].toISOString() : String(r[j]); }); return o;
    });
  }
  function find(name, key, val) {
    var s = sh(name), col = SHEETS[name].indexOf(key) + 1;
    if (!s || s.getLastRow() < 2) return null;
    var hit = s.getRange(2, col, s.getLastRow() - 1, 1).createTextFinder(String(val)).matchEntireCell(true).findNext();
    if (!hit) return null;
    var r = s.getRange(hit.getRow(), 1, 1, SHEETS[name].length).getValues()[0], o = { _row: hit.getRow() };
    SHEETS[name].forEach(function (k, j) { o[k] = r[j] instanceof Date ? r[j].toISOString() : String(r[j]); });
    return o;
  }
  function write(name, obj) {
    var s = sh(name), vals = [SHEETS[name].map(function (k) { return obj[k] === undefined ? '' : obj[k]; })];
    if (obj._row) s.getRange(obj._row, 1, 1, vals[0].length).setValues(vals);
    else s.appendRow(vals[0]);
  }
  return {
    all: rows,
    find: find,
    insert: function (name, obj) { write(name, obj); },
    update: function (name, obj) { write(name, obj); },
    settings: function () {
      var o = {}; rows('Settings').forEach(function (r) { o[r.key] = r.value; }); return o;
    },
    setSetting: function (k, v) {
      var r = find('Settings', 'key', k);
      if (r) { r.value = v; write('Settings', r); } else write('Settings', { key: k, value: v, note: '' });
    },
    bumpEvent: function (type, date) {
      var all = rows('Events').filter(function (r) { return r.date === date && r.type === type; });
      if (all.length) { all[0].count = Number(all[0].count) + 1; write('Events', all[0]); }
      else write('Events', { date: date, type: type, count: 1 });
    }
  };
}

/** Run once from the Apps Script editor to create the sheets and default settings. */
function setup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SHEETS).forEach(function (name) {
    var s = ss.getSheetByName(name) || ss.insertSheet(name);
    s.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]).setFontWeight('bold');
    s.setFrozenRows(1);
    // keep codes/phones as text so Sheets never turns them into numbers
    s.getRange('A:Z').setNumberFormat('@');
  });
  var store = sheetStore_(), cur = store.settings();
  DEFAULT_SETTINGS.forEach(function (d) {
    if (cur[d[0]] === undefined) store.insert('Settings', { key: d[0], value: d[1], note: d[2] });
  });
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('TOKEN_SECRET')) p.setProperty('TOKEN_SECRET', Utilities.getUuid() + Utilities.getUuid());
  return 'Setup complete. Now set ADMIN_PASSWORD and STAFF_PASSWORD in Script Properties.';
}

/** Run once from the editor: creates a strong CHECKOUT_API_KEY, saves it in Script Properties and shows it in the log. */
function makeCheckoutKey() {
  var k = 'sa5_' + Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty('CHECKOUT_API_KEY', k);
  Logger.log('CHECKOUT_API_KEY saved. Give this to the website developer only: ' + k);
  return k;
}

// ───────────────────────── web entry points ─────────────────────────
function doPost(e) {
  var req = {};
  try { req = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { req = {}; }
  var res = handle(req);
  return ContentService.createTextOutput(JSON.stringify(res)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ ok: true, service: 'sash-afrique-spin', version: VERSION }))
    .setMimeType(ContentService.MimeType.JSON);
}

var ROUTES = {
  config: apiConfig_, track: apiTrack_, requestOtp: apiRequestOtp_, verifyOtp: apiVerifyOtp_, spin: apiSpin_,
  adminLogin: apiAdminLogin_, adminStats: apiAdminStats_, adminSearch: apiAdminSearch_,
  adminRedeem: apiAdminRedeem_, adminCancel: apiAdminCancel_, adminExport: apiAdminExport_,
  adminSettings: apiAdminSettings_, adminSaveSettings: apiAdminSaveSettings_, adminAudit: apiAdminAudit_,
  checkoutValidate: apiCheckoutValidate_, checkoutRedeem: apiCheckoutRedeem_
};

function handle(req) {
  try {
    var fn = ROUTES[req && req.action];
    if (!fn) return err_('unknown_action', 'Unknown request.');
    return fn(req || {});
  } catch (e) {
    if (e && e.apiError) return e.apiError;
    try { audit_('system', 'error', '', '', String(e && e.stack || e)); } catch (x) { }
    return err_('server_error', 'Something went wrong. Please try again in a moment.');
  }
}

// ───────────────────────── helpers ─────────────────────────
function ok_(o) { o = o || {}; o.ok = true; return o; }
function err_(code, message, extra) { var o = extra || {}; o.ok = false; o.error = code; o.message = message; return o; }
function fail_(code, message, extra) { var e = new Error(code); e.apiError = err_(code, message, extra); throw e; }
function iso_(ms) { return new Date(ms).toISOString(); }
function today_() { return iso_(plat_().now()).slice(0, 10); }
function S_() {
  var s = plat_().store.settings();
  DEFAULT_SETTINGS.forEach(function (d) { if (s[d[0]] === undefined) s[d[0]] = d[1]; });
  return s;
}
function num_(v, d) { var n = Number(v); return isFinite(n) && v !== '' ? n : d; }
function clean_(s, max) { return String(s == null ? '' : s).replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, max || 80); }

/** Ghana-first phone normalisation → digits with country code (e.g. 233241234567). */
function normPhone_(raw) {
  var d = String(raw || '').replace(/[^\d+]/g, '');
  if (d.indexOf('+') === 0) d = d.slice(1);
  d = d.replace(/\D/g, '');
  if (d.indexOf('00') === 0) d = d.slice(2);
  if (d.length === 10 && d[0] === '0') d = '233' + d.slice(1);
  if (d.length === 9 && /^[2-5]/.test(d)) d = '233' + d;
  if (d.indexOf('233') === 0) return d.length === 12 && /^233[2-5]\d{8}$/.test(d) ? d : null;
  return d.length >= 10 && d.length <= 15 ? d : null;
}
function maskPhone_(p) { return p ? p.slice(0, 3) + ' ' + p.slice(3, 5) + '*****' + p.slice(-2) : ''; }

var CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
function newCode_() {
  var b = plat_().randomBytes(), out = '';
  // rejection sampling keeps every character equally likely
  for (var i = 0; i < b.length && out.length < 8; i++) if (b[i] < 248) out += CODE_ALPHABET[b[i] % 31];
  if (out.length < 8) return newCode_();
  return 'SA5-' + out.slice(0, 4) + '-' + out.slice(4, 8);
}
function newOtp_() {
  var b = plat_().randomBytes(), n = ((b[0] << 16) | (b[1] << 8) | b[2]) % 1000000;
  return ('000000' + n).slice(-6);
}
function rand_hex_() { return plat_().randomBytes().slice(0, 12).map(function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }

function secret_() {
  var s = plat_().prop('TOKEN_SECRET');
  if (!s) fail_('not_configured', 'The campaign is not configured yet.');
  return s;
}
function signToken_(payload) {
  var body = Utilities_b64_(JSON.stringify(payload));
  return body + '.' + plat_().hmac(body, secret_());
}
function readToken_(tok) {
  if (!tok || String(tok).indexOf('.') < 0) return null;
  var parts = String(tok).split('.');
  if (plat_().hmac(parts[0], secret_()) !== parts[1]) return null;
  try { var p = JSON.parse(Utilities_unb64_(parts[0])); } catch (e) { return null; }
  if (!p.exp || p.exp < plat_().now()) return null;
  return p;
}
// base64 helpers that work both in Apps Script and in tests
function Utilities_b64_(s) {
  if (typeof Utilities !== 'undefined' && Utilities.base64EncodeWebSafe) return Utilities.base64EncodeWebSafe(s, Utilities.Charset.UTF_8).replace(/=+$/, '');
  return Buffer.from(s, 'utf8').toString('base64url');
}
function Utilities_unb64_(s) {
  if (typeof Utilities !== 'undefined' && Utilities.base64DecodeWebSafe) {
    while (s.length % 4) s += '=';
    return Utilities.newBlob(Utilities.base64DecodeWebSafe(s)).getDataAsString();
  }
  return Buffer.from(s, 'base64url').toString('utf8');
}

function rateLimit_(key, max, seconds) {
  var p = plat_(), k = 'rl:' + key + ':' + Math.floor(p.now() / 1000 / seconds);
  var n = Number(p.cacheGet(k) || 0) + 1;
  p.cachePut(k, n, seconds + 5);
  if (n > max) fail_('rate_limited', 'Too many requests. Please wait a little and try again.');
}

function audit_(actor, action, phone, code, details) {
  plat_().store.insert('Audit', { ts: iso_(plat_().now()), actor: actor, action: action, phone: phone || '', code: code || '', details: details || '' });
}
function event_(type) { try { plat_().store.bumpEvent(type, today_()); } catch (e) { } }

/** live | paused | closed | not_started — computed from settings and the clock. */
function campaignState_(s) {
  var now = plat_().now();
  if (s.campaign_status === 'closed') return 'closed';
  if (s.campaign_status === 'paused') return 'paused';
  if (s.campaign_end && now > Date.parse(s.campaign_end)) return 'closed';
  if (s.campaign_start && now < Date.parse(s.campaign_start)) return 'not_started';
  return 'live';
}

/** Voucher status as the customer and staff should see it right now. */
function voucherView_(v, s) {
  var status = v.status;
  if (status === 'issued' && v.expires_at && plat_().now() > Date.parse(v.expires_at)) status = 'expired';
  return { code: v.code, status: status, discount_pct: DISCOUNT_PCT, first_name: v.first_name, expires_at: v.expires_at, issued_at: v.issued_at, redeemed_at: v.redeemed_at || '' };
}

function publicTerms_(s) {
  var t = [];
  ['terms_eligible', 'terms_min_order', 'terms_discount_calc', 'terms_combination', 'terms_transfer', 'terms_channels', 'terms_refunds']
    .forEach(function (k) { if (s[k]) t.push(s[k]); });
  return t;
}

// ───────────────────────── participant API ─────────────────────────
function apiConfig_(req) {
  var s = S_();
  return ok_({
    state: campaignState_(s), start: s.campaign_start, end: s.campaign_end, voucher_expiry: s.voucher_expiry,
    discount_pct: DISCOUNT_PCT, terms: publicTerms_(s), order_url: s.order_url, whatsapp: s.whatsapp_number,
    privacy_url: s.privacy_url, dev_mode: s.otp_mode === 'dev', otp_minutes: num_(s.otp_minutes, 5)
  });
}

function apiTrack_(req) {
  var allowed = { visit: 1, form_start: 1, copy_code: 1, order_click: 1 };
  if (!allowed[req.type]) return err_('bad_event', 'Unknown event.');
  rateLimit_('track:' + clean_(req.device, 64), 30, 600);
  event_(req.type);
  return ok_();
}

function apiRequestOtp_(req) {
  var s = S_(), p = plat_(), now = p.now();
  var device = clean_(req.device, 64) || 'none';
  rateLimit_('otpdev:' + device, 8, 3600);
  rateLimit_('otpglobal', 400, 60);
  var phone = normPhone_(req.phone);
  if (!phone) fail_('bad_phone', 'Please enter a valid mobile number, e.g. 024 123 4567.');
  var first = clean_(req.first_name, 40), last = clean_(req.last_name, 40);
  var existing = p.store.find('Vouchers', 'phone', phone);
  var state = campaignState_(s);
  // Returning winners may still verify to see their code after the campaign closes.
  if (state !== 'live' && !existing) fail_('campaign_' + state, state === 'not_started' ? 'The campaign has not started yet.' : state === 'paused' ? 'The campaign is paused. Please check back soon.' : 'This campaign has ended. Thank you for celebrating with us.');
  if (!existing) {
    if (!first || !last) fail_('missing_name', 'Please enter your first and last name.');
    if (req.consent !== true) fail_('consent_required', 'Please accept the campaign terms and privacy notice to continue.');
  }
  var code = newOtp_();
  return p.withLock(function () {
    var o = p.store.find('Otps', 'phone', phone) || { phone: phone, attempts: 0, sends: 0, window_start: '' };
    if (o.locked_until && now < Date.parse(o.locked_until)) fail_('locked', 'Too many wrong codes. Please try again later.', { retry_at: o.locked_until });
    var resend = num_(s.otp_resend_seconds, 60) * 1000;
    if (o.last_sent_at && now - Date.parse(o.last_sent_at) < resend) fail_('too_soon', 'Please wait a moment before requesting another code.', { retry_in: Math.ceil((resend - (now - Date.parse(o.last_sent_at))) / 1000) });
    if (!o.window_start || now - Date.parse(o.window_start) > 3600000) { o.window_start = iso_(now); o.sends = 0; }
    if (Number(o.sends) >= num_(s.otp_max_sends_per_hour, 5)) fail_('too_many_codes', 'You have requested too many codes. Please try again in an hour.');
    var salt = rand_hex_();
    o.salt = salt; o.hash = p.sha256(salt + ':' + code);
    o.expires_at = iso_(now + num_(s.otp_minutes, 5) * 60000);
    o.attempts = 0; o.sends = Number(o.sends) + 1; o.last_sent_at = iso_(now); o.verified_at = '';
    if (!existing) { o.first_name = first; o.last_name = last; o.marketing_consent = req.marketing === true ? 'yes' : 'no'; }
    var msg = 'Your Sash Afrique anniversary code is ' + code + '. It expires in ' + num_(s.otp_minutes, 5) + ' minutes. Do not share it.';
    var sent = sendOtp_(s, phone, msg);
    if (!sent.ok) fail_('sms_failed', 'We could not send the code. Please check the number and try again.');
    if (o._row) p.store.update('Otps', o); else p.store.insert('Otps', o);
    event_('otp_sent');
    var out = { phone_masked: maskPhone_(phone), expires_in: num_(s.otp_minutes, 5) * 60, resend_in: num_(s.otp_resend_seconds, 60) };
    if (s.otp_mode === 'dev') out.dev_code = code; // clearly labelled on screen; never in production
    return ok_(out);
  });
}

/** Sends the OTP through the configured provider. Credentials live in Script Properties only. */
function sendOtp_(s, phone, msg) {
  var p = plat_(), mode = s.otp_mode, sender = clean_(s.sms_sender_id, 11);
  if (mode === 'dev') return { ok: true };
  var r;
  if (mode === 'arkesel') {
    r = p.http('https://sms.arkesel.com/api/v2/sms/send', {
      method: 'post', contentType: 'application/json', headers: { 'api-key': p.prop('ARKESEL_API_KEY') || '' },
      payload: JSON.stringify({ sender: sender, message: msg, recipients: [phone] })
    });
  } else if (mode === 'hubtel') {
    r = p.http('https://smsc.hubtel.com/v1/messages/send?clientid=' + encodeURIComponent(p.prop('HUBTEL_CLIENT_ID') || '') +
      '&clientsecret=' + encodeURIComponent(p.prop('HUBTEL_CLIENT_SECRET') || '') + '&from=' + encodeURIComponent(sender) +
      '&to=' + phone + '&content=' + encodeURIComponent(msg), { method: 'get' });
  } else if (mode === 'mnotify') {
    r = p.http('https://api.mnotify.com/api/sms/quick?key=' + encodeURIComponent(p.prop('MNOTIFY_API_KEY') || ''), {
      method: 'post', contentType: 'application/json',
      payload: JSON.stringify({ recipient: ['0' + phone.slice(3)], sender: sender, message: msg, is_schedule: false, schedule_date: '' })
    });
  } else {
    return { ok: false };
  }
  var good = r.code >= 200 && r.code < 300;
  if (good) { // providers can answer 200 with an error inside the body (e.g. no balance)
    try { var b = JSON.parse(r.text); var st = String(b.status || b.code || '').toLowerCase();
      if (st && ['success', 'ok', '1000', '0000'].indexOf(st) < 0) good = false; } catch (e) { }
  }
  if (!good) audit_('system', 'sms_failed', phone, '', mode + ' ' + r.code + ' ' + String(r.text).slice(0, 200));
  return { ok: good };
}

function apiVerifyOtp_(req) {
  var s = S_(), p = plat_(), now = p.now();
  var phone = normPhone_(req.phone), code = String(req.code || '').replace(/\D/g, '');
  if (!phone) fail_('bad_phone', 'Please enter a valid number.');
  rateLimit_('verify:' + phone, 20, 3600);
  return p.withLock(function () {
    var o = p.store.find('Otps', 'phone', phone);
    if (o && o.locked_until && now < Date.parse(o.locked_until)) fail_('locked', 'Too many wrong codes. Please try again later.', { retry_at: o.locked_until });
    if (!o || !o.hash) fail_('no_code', 'Please request a new code.');
    if (now > Date.parse(o.expires_at)) fail_('code_expired', 'That code has expired. Please request a new one.');
    if (p.sha256(o.salt + ':' + code) !== o.hash) {
      o.attempts = Number(o.attempts || 0) + 1;
      var max = num_(s.otp_max_attempts, 5);
      if (o.attempts >= max) {
        o.locked_until = iso_(now + num_(s.otp_lock_minutes, 30) * 60000); o.hash = '';
        audit_('system', 'otp_locked', phone, '', 'too many wrong codes');
      }
      p.store.update('Otps', o);
      fail_('wrong_code', o.locked_until && now < Date.parse(o.locked_until) ? 'Too many wrong codes. Please try again later.' : 'That code is not correct. Please check and try again.', { attempts_left: Math.max(0, max - o.attempts) });
    }
    o.hash = ''; o.verified_at = iso_(now); o.attempts = 0; // one-time use
    p.store.update('Otps', o);
    event_('verified');
    var v = p.store.find('Vouchers', 'phone', phone);
    var token = signToken_({ ph: phone, exp: now + 30 * 60000, k: 'player' });
    return ok_({ token: token, has_voucher: !!v, first_name: v ? v.first_name : o.first_name });
  });
}

function apiSpin_(req) {
  var s = S_(), p = plat_(), now = p.now();
  var t = readToken_(req.token);
  if (!t || t.k !== 'player') fail_('not_verified', 'Please verify your number first.');
  var phone = t.ph;
  rateLimit_('spin:' + phone, 30, 600);
  return p.withLock(function () {
    var v = p.store.find('Vouchers', 'phone', phone);
    if (v) { event_('repeat_view'); return ok_({ repeat: true, voucher: voucherView_(v, s) }); }
    var state = campaignState_(s);
    if (state !== 'live') fail_('campaign_' + state, state === 'closed' ? 'This campaign has ended. Thank you for celebrating with us.' : 'The campaign is not open right now.');
    var o = p.store.find('Otps', 'phone', phone) || {};
    var code, pooled = null;
    if ((s.code_source || 'pool') === 'generate') {
      var tries = 0;
      do { code = newCode_(); tries++; } while (p.store.find('Vouchers', 'code', code) && tries < 10);
      if (tries >= 10) fail_('server_error', 'Please try again.');
    } else {
      pooled = nextPoolCode_(p.store);
      if (!pooled) {
        audit_('system', 'pool_empty', phone, '', 'No available codes in CodePool');
        fail_('out_of_codes', 'Sorry, all available codes have been given out for now. Please check back soon.');
      }
      code = String(pooled.code).trim().toUpperCase();
    }
    v = {
      code: code, phone: phone, first_name: o.first_name || '', last_name: o.last_name || '', status: 'issued',
      issued_at: iso_(now), expires_at: s.voucher_expiry || s.campaign_end, redeemed_at: '', order_ref: '', redeemed_by: '',
      cancelled_at: '', cancel_reason: '', marketing_consent: o.marketing_consent || 'no', discount_pct: DISCOUNT_PCT, campaign_id: s.campaign_id
    };
    p.store.insert('Vouchers', v);
    if (pooled) {
      pooled.status = 'issued'; pooled.phone = phone; pooled.issued_at = iso_(now);
      p.store.update('CodePool', pooled);
      var left = poolLeft_(p.store);
      if (left <= 10) audit_('system', 'pool_low', '', '', left + ' codes left in CodePool');
    }
    audit_('system', 'voucher_issued', phone, code, DISCOUNT_PCT + '% off');
    event_('voucher_issued');
    return ok_({ repeat: false, voucher: voucherView_(v, s) });
  });
}

function poolAvailable_(r) { return String(r.status || '').trim().toLowerCase() === 'available' && String(r.code || '').trim() !== ''; }
function poolLeft_(store) { return store.all('CodePool').filter(poolAvailable_).length; }
/** Next unused pool code that has not already been given to someone. */
function nextPoolCode_(store) {
  var rows = store.all('CodePool');
  for (var i = 0; i < rows.length; i++) {
    if (!poolAvailable_(rows[i])) continue;
    if (store.find('Vouchers', 'code', String(rows[i].code).trim().toUpperCase())) {
      rows[i].status = 'issued'; store.update('CodePool', rows[i]); continue;
    }
    return rows[i];
  }
  return null;
}

// ───────────────────────── admin API ─────────────────────────
function apiAdminLogin_(req) {
  var p = plat_();
  rateLimit_('login:' + (clean_(req.device, 64) || 'none'), 6, 900);
  rateLimit_('loginglobal', 40, 900);
  var pw = String(req.password || ''), who = clean_(req.name, 40);
  var adminPw = p.prop('ADMIN_PASSWORD'), staffPw = p.prop('STAFF_PASSWORD');
  var role = adminPw && pw === adminPw ? 'admin' : staffPw && pw === staffPw ? 'staff' : null;
  if (!role || !who) { audit_(who || 'unknown', 'login_failed', '', '', ''); fail_('bad_login', 'Name or password is not correct.'); }
  audit_(who, 'login', '', '', role);
  return ok_({ token: signToken_({ k: 'admin', role: role, who: who, exp: p.now() + 8 * 3600000 }), role: role, name: who });
}

function admin_(req, needAdmin) {
  var t = readToken_(req.token);
  if (!t || t.k !== 'admin') fail_('not_signed_in', 'Please sign in again.');
  if (needAdmin && t.role !== 'admin') fail_('forbidden', 'Only an admin can do this.');
  return t;
}

function adminRow_(v, s) {
  var view = voucherView_(v, s);
  return {
    code: v.code, phone: v.phone, first_name: v.first_name, last_name: v.last_name, status: view.status,
    issued_at: v.issued_at, expires_at: v.expires_at, redeemed_at: v.redeemed_at, order_ref: v.order_ref,
    redeemed_by: v.redeemed_by, cancelled_at: v.cancelled_at, cancel_reason: v.cancel_reason, marketing_consent: v.marketing_consent
  };
}

function apiAdminStats_(req) {
  admin_(req);
  var s = S_(), st = plat_().store, vs = st.all('Vouchers').map(function (v) { return voucherView_(v, s).status; });
  var ev = {}; st.all('Events').forEach(function (e) { ev[e.type] = (ev[e.type] || 0) + Number(e.count); });
  var count = function (x) { return vs.filter(function (y) { return y === x; }).length; };
  var issued = vs.length, redeemed = count('redeemed');
  return ok_({
    state: campaignState_(s), visits: ev.visit || 0, otp_sent: ev.otp_sent || 0, verified: ev.verified || 0,
    vouchers_issued: issued, vouchers_active: count('issued'), vouchers_redeemed: redeemed, vouchers_expired: count('expired'),
    vouchers_cancelled: count('cancelled'), codes_left: (s.code_source || 'pool') === 'generate' ? '—' : poolLeft_(st), redemption_rate: issued ? Math.round(redeemed / issued * 1000) / 10 : 0
  });
}

function apiAdminSearch_(req) {
  admin_(req);
  var s = S_(), q = clean_(req.q, 60).toLowerCase(), qp = normPhone_(req.q);
  var all = plat_().store.all('Vouchers');
  var hits = all.filter(function (v) {
    if (!q) return true;
    return v.code.toLowerCase() === q || v.code.toLowerCase().indexOf(q) >= 0 || (qp && v.phone === qp) ||
      (v.first_name + ' ' + v.last_name).toLowerCase().indexOf(q) >= 0 || (v.order_ref && v.order_ref.toLowerCase() === q);
  }).reverse().slice(0, 100);
  return ok_({ results: hits.map(function (v) { return adminRow_(v, s); }), total: all.length });
}

function apiAdminRedeem_(req) {
  // Codes are redeemed by the website checkout. Manual redemption is an admin-only exception path.
  var t = admin_(req, true), s = S_(), p = plat_();
  var code = clean_(req.code, 20).toUpperCase(), ref = clean_(req.order_ref, 60);
  if (!ref) fail_('order_ref_required', 'Enter the order reference before marking a voucher redeemed.');
  var phoneCheck = req.phone ? normPhone_(req.phone) : null;
  return p.withLock(function () {
    var v = p.store.find('Vouchers', 'code', code);
    if (!v) fail_('not_found', 'No voucher with that code.');
    if (phoneCheck && phoneCheck !== v.phone) fail_('phone_mismatch', 'That phone number does not match this voucher.');
    var status = voucherView_(v, s).status;
    if (status === 'redeemed') fail_('already_redeemed', 'This voucher was already redeemed on ' + v.redeemed_at.slice(0, 10) + ' (order ' + v.order_ref + ').');
    if (status === 'cancelled') fail_('cancelled', 'This voucher was cancelled: ' + v.cancel_reason);
    if (status === 'expired') fail_('expired', 'This voucher expired on ' + v.expires_at.slice(0, 10) + '.');
    v.status = 'redeemed'; v.redeemed_at = iso_(p.now()); v.order_ref = ref; v.redeemed_by = t.who;
    p.store.update('Vouchers', v);
    audit_(t.who, 'voucher_redeemed', v.phone, code, 'order ' + ref + (req.note ? ' — ' + clean_(req.note, 200) : ''));
    return ok_({ voucher: adminRow_(v, s) });
  });
}

function apiAdminCancel_(req) {
  var t = admin_(req, true), s = S_(), p = plat_();
  var code = clean_(req.code, 20).toUpperCase(), reason = clean_(req.reason, 200);
  if (!reason) fail_('reason_required', 'A reason is required to cancel a voucher.');
  return p.withLock(function () {
    var v = p.store.find('Vouchers', 'code', code);
    if (!v) fail_('not_found', 'No voucher with that code.');
    if (v.status === 'redeemed') fail_('already_redeemed', 'A redeemed voucher cannot be cancelled.');
    if (v.status === 'cancelled') fail_('cancelled', 'This voucher is already cancelled.');
    v.status = 'cancelled'; v.cancelled_at = iso_(p.now()); v.cancel_reason = reason;
    p.store.update('Vouchers', v);
    audit_(t.who, 'voucher_cancelled', v.phone, code, reason);
    return ok_({ voucher: adminRow_(v, s) });
  });
}

function apiAdminExport_(req) {
  var t = admin_(req, true), s = S_();
  var cols = ['code', 'phone', 'first_name', 'last_name', 'status', 'issued_at', 'expires_at', 'redeemed_at', 'order_ref', 'redeemed_by', 'cancelled_at', 'cancel_reason', 'marketing_consent'];
  var esc = function (x) { x = String(x == null ? '' : x); if (/^[=+\-@]/.test(x)) x = "'" + x; return /[",\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; };
  var lines = [cols.join(',')].concat(plat_().store.all('Vouchers').map(function (v) { var r = adminRow_(v, s); return cols.map(function (c) { return esc(r[c]); }).join(','); }));
  audit_(t.who, 'export', '', '', lines.length - 1 + ' rows');
  return ok_({ csv: lines.join('\n'), filename: 'sash-afrique-spin-vouchers-' + today_() + '.csv' });
}

var EDITABLE = ['campaign_status', 'campaign_start', 'campaign_end', 'voucher_expiry', 'otp_mode', 'otp_minutes', 'otp_max_attempts',
  'otp_lock_minutes', 'otp_resend_seconds', 'otp_max_sends_per_hour', 'sms_sender_id', 'order_url', 'whatsapp_number',
  'terms_eligible', 'terms_min_order', 'terms_discount_calc', 'terms_combination', 'terms_transfer', 'terms_channels',
  'terms_refunds', 'privacy_url', 'retention_days'];

function apiAdminSettings_(req) {
  admin_(req);
  var s = S_(), notes = {}; DEFAULT_SETTINGS.forEach(function (d) { notes[d[0]] = d[2]; });
  return ok_({ settings: EDITABLE.map(function (k) { return { key: k, value: s[k] || '', note: notes[k] || '' }; }), state: campaignState_(s), discount_pct: DISCOUNT_PCT });
}

function apiAdminSaveSettings_(req) {
  var t = admin_(req, true), s = S_(), p = plat_(), changes = req.settings || {}, done = [];
  Object.keys(changes).forEach(function (k) {
    if (EDITABLE.indexOf(k) < 0) return;
    var v = clean_(changes[k], 500);
    if (k === 'campaign_status' && ['live', 'paused', 'closed'].indexOf(v) < 0) fail_('bad_value', 'Status must be live, paused or closed.');
    if (k === 'otp_mode' && ['dev', 'arkesel', 'hubtel', 'mnotify'].indexOf(v) < 0) fail_('bad_value', 'Unknown OTP mode.');
    if (/^(campaign_start|campaign_end|voucher_expiry)$/.test(k) && v && isNaN(Date.parse(v))) fail_('bad_value', k + ' must be a date-time like 2027-01-12T23:59:59Z.');
    if (String(s[k] || '') === v) return;
    p.store.setSetting(k, v);
    audit_(t.who, 'setting_changed', '', '', k + ': "' + String(s[k] || '').slice(0, 80) + '" → "' + v.slice(0, 80) + '"');
    done.push(k);
  });
  return ok_({ changed: done });
}

function apiAdminAudit_(req) {
  admin_(req);
  var rows = plat_().store.all('Audit').reverse().slice(0, Math.min(500, num_(req.limit, 200)));
  return ok_({ rows: rows.map(function (r) { return { ts: r.ts, actor: r.actor, action: r.action, phone: r.phone, code: r.code, details: r.details }; }) });
}


// ───────────────────────── website checkout API ─────────────────────────
// Called by the sashafrique.com checkout SERVER (never from the browser), with the
// CHECKOUT_API_KEY stored in Script Properties. Codes work once, on the website only.
function checkoutAuth_(req) {
  var key = plat_().prop('CHECKOUT_API_KEY');
  if (!key) fail_('not_configured', 'Checkout is not connected yet.');
  var given = String(req.api_key || '');
  var a = plat_().sha256(given), b = plat_().sha256(key);
  if (a !== b) { rateLimit_('ckbad', 30, 600); fail_('bad_api_key', 'Not authorised.'); }
}

function checkoutCheck_(v, s, phone) {
  if (!v) fail_('invalid_code', 'This code is not valid.');
  if (phone && phone !== v.phone) fail_('phone_mismatch', 'This code belongs to a different phone number. Use the phone number you verified.');
  var status = voucherView_(v, s).status;
  if (status === 'redeemed') fail_('already_used', 'This code has already been used.');
  if (status === 'cancelled') fail_('invalid_code', 'This code is no longer valid.');
  if (status === 'expired') fail_('expired', 'This code has expired.');
}

/** Check a code at checkout without using it. */
function apiCheckoutValidate_(req) {
  checkoutAuth_(req);
  var s = S_(), p = plat_(), code = clean_(req.code, 20).toUpperCase().replace(/\s/g, '');
  rateLimit_('ckval:' + code, 30, 600);
  var phone = req.phone ? normPhone_(req.phone) : null;
  if (req.phone && !phone) fail_('bad_phone', 'Please enter a valid phone number.');
  var v = p.store.find('Vouchers', 'code', code);
  checkoutCheck_(v, s, phone);
  return ok_({ valid: true, code: v.code, discount_pct: DISCOUNT_PCT, first_name: v.first_name, expires_at: v.expires_at });
}

/** Use the code on a confirmed website order. One time only; repeating with the same order is safe. */
function apiCheckoutRedeem_(req) {
  checkoutAuth_(req);
  var s = S_(), p = plat_(), code = clean_(req.code, 20).toUpperCase().replace(/\s/g, ''), ref = clean_(req.order_ref, 60);
  if (!ref) fail_('order_ref_required', 'order_ref is required.');
  var phone = req.phone ? normPhone_(req.phone) : null;
  return p.withLock(function () {
    var v = p.store.find('Vouchers', 'code', code);
    if (v && v.status === 'redeemed' && v.order_ref === ref && v.redeemed_by === 'website')
      return ok_({ redeemed: true, code: v.code, discount_pct: DISCOUNT_PCT, order_ref: ref, already: true });
    checkoutCheck_(v, s, phone);
    v.status = 'redeemed'; v.redeemed_at = iso_(p.now()); v.order_ref = ref; v.redeemed_by = 'website';
    p.store.update('Vouchers', v);
    audit_('website', 'voucher_redeemed', v.phone, code, 'order ' + ref + (req.subtotal ? ' · subtotal ' + clean_(req.subtotal, 20) : ''));
    return ok_({ redeemed: true, code: v.code, discount_pct: DISCOUNT_PCT, order_ref: ref });
  });
}

// For Node tests (ignored by Apps Script)
if (typeof module !== 'undefined') module.exports = { handle: handle, normPhone_: normPhone_, setPlatform: function (p) { PLATFORM = p; }, DEFAULT_SETTINGS: DEFAULT_SETTINGS, SHEETS: SHEETS };
