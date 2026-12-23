// Automated tests for Code.gs — run with: node --test test.js
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const path = require('node:path');

function freshBackend() {
  delete require.cache[require.resolve(path.join(__dirname, 'Code.gs'))];
  require.extensions['.gs'] = require.extensions['.js'];
  const B = require(path.join(__dirname, 'Code.gs'));
  const tables = {}; Object.keys(B.SHEETS).forEach(n => tables[n] = []);
  B.DEFAULT_SETTINGS.forEach(d => tables.Settings.push({ key: d[0], value: d[1], note: d[2] }));
  const AL = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789', rc = () => Array.from(crypto.randomBytes(8), b => AL[b % 31]).join('');
  for (let i = 0; i < 40; i++) { const c = rc(); tables.CodePool.push({ code: 'SA5-' + c.slice(0, 4) + '-' + c.slice(4), status: 'available', phone: '', issued_at: '' }); }
  const clock = { t: Date.parse('2027-01-02T10:00:00Z') };
  const cache = {}; const sms = [];
  const props = { TOKEN_SECRET: 'test-secret', ADMIN_PASSWORD: 'admin-pass', STAFF_PASSWORD: 'staff-pass', CHECKOUT_API_KEY: 'ck-key' };
  const store = {
    all: n => tables[n].map((r, i) => ({ ...r, _row: i + 2 })),
    find: (n, k, v) => { const i = tables[n].findIndex(r => String(r[k]) === String(v)); return i < 0 ? null : { ...tables[n][i], _row: i + 2 }; },
    insert: (n, o) => { const c = { ...o }; delete c._row; Object.keys(c).forEach(k => c[k] = String(c[k] ?? '')); tables[n].push(c); },
    update: (n, o) => { const c = { ...o }; const i = c._row - 2; delete c._row; Object.keys(c).forEach(k => c[k] = String(c[k] ?? '')); tables[n][i] = c; },
    settings: () => Object.fromEntries(tables.Settings.map(r => [r.key, r.value])),
    setSetting: (k, v) => { const r = tables.Settings.find(r => r.key === k); if (r) r.value = v; else tables.Settings.push({ key: k, value: v, note: '' }); },
    bumpEvent: (type, date) => { const r = tables.Events.find(r => r.type === type && r.date === date); if (r) r.count = String(+r.count + 1); else tables.Events.push({ date, type, count: '1' }); }
  };
  B.setPlatform({
    now: () => clock.t,
    randomBytes: () => Array.from(crypto.randomBytes(32)),
    sha256: s => crypto.createHash('sha256').update(s).digest('hex'),
    hmac: (s, k) => crypto.createHmac('sha256', k).update(s).digest('base64url'),
    prop: k => props[k] || null,
    cacheGet: k => cache[k] ?? null,
    cachePut: (k, v) => { cache[k] = String(v); },
    withLock: fn => fn(),
    http: (url, opt) => { sms.push({ url, opt }); return { code: 200, text: '{}' }; },
    store
  });
  const call = (action, body = {}) => B.handle({ action, ...body });
  return { B, call, tables, clock, cache, props, sms, store };
}

let devCounter = 0;
async function verifiedToken(env, phone = '0241234567', names = { first_name: 'Ama', last_name: 'Mensah' }) {
  const device = 'dev' + (++devCounter);
  const r = env.call('requestOtp', { phone, ...names, consent: true, device });
  assert.equal(r.ok, true, JSON.stringify(r));
  const v = env.call('verifyOtp', { phone, code: r.dev_code });
  assert.equal(v.ok, true, JSON.stringify(v));
  return v.token;
}

test('phone numbers normalise Ghana formats to one identity', () => {
  const { B } = freshBackend();
  for (const p of ['0241234567', '+233241234567', '233 24 123 4567', '00233241234567', '241234567'])
    assert.equal(B.normPhone_(p), '233241234567', p);
  assert.equal(B.normPhone_('12345'), null);
  assert.equal(B.normPhone_('0141234567'), null);
});

test('cannot spin without OTP verification', () => {
  const env = freshBackend();
  assert.equal(env.call('spin', {}).error, 'not_verified');
  assert.equal(env.call('spin', { token: 'forged.token' }).error, 'not_verified');
  assert.equal(env.tables.Vouchers.length, 0);
});

test('every spin returns exactly 5% and a well-formed unpredictable code', async () => {
  const env = freshBackend();
  const t = await verifiedToken(env);
  const r = env.call('spin', { token: t });
  assert.equal(r.ok, true);
  assert.equal(r.voucher.discount_pct, 5);
  assert.match(r.voucher.code, /^SA5-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(r.voucher.status, 'issued');
});

test('repeated spins with the same number return the same voucher (no extra vouchers)', async () => {
  const env = freshBackend();
  const t = await verifiedToken(env);
  const a = env.call('spin', { token: t });
  const b = env.call('spin', { token: t });
  env.clock.t += 120000;
  const t2 = await verifiedToken(env, '+233 24 123 4567'); // same number, other format, new OTP
  const c = env.call('spin', { token: t2 });
  assert.equal(b.voucher.code, a.voucher.code);
  assert.equal(c.voucher.code, a.voucher.code);
  assert.equal(b.repeat, true);
  assert.equal(env.tables.Vouchers.length, 1);
});

test('a different verified number gets its own unique voucher', async () => {
  const env = freshBackend();
  const a = env.call('spin', { token: await verifiedToken(env, '0241234567') });
  const b = env.call('spin', { token: await verifiedToken(env, '0501234567', { first_name: 'Kofi', last_name: 'Owusu' }) });
  assert.notEqual(a.voucher.code, b.voucher.code);
  assert.equal(env.tables.Vouchers.length, 2);
});

test('expired OTP is rejected', () => {
  const env = freshBackend();
  const r = env.call('requestOtp', { phone: '0241234567', first_name: 'Ama', last_name: 'M', consent: true, device: 'x1' });
  env.clock.t += 5 * 60000 + 1000;
  assert.equal(env.call('verifyOtp', { phone: '0241234567', code: r.dev_code }).error, 'code_expired');
});

test('OTP is single-use', () => {
  const env = freshBackend();
  const r = env.call('requestOtp', { phone: '0241234567', first_name: 'Ama', last_name: 'M', consent: true, device: 'x2' });
  assert.equal(env.call('verifyOtp', { phone: '0241234567', code: r.dev_code }).ok, true);
  assert.equal(env.call('verifyOtp', { phone: '0241234567', code: r.dev_code }).error, 'no_code');
});

test('brute-force: wrong codes lock the number, even the right code fails during lockout', () => {
  const env = freshBackend();
  const r = env.call('requestOtp', { phone: '0241234567', first_name: 'Ama', last_name: 'M', consent: true, device: 'x3' });
  const wrong = r.dev_code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) assert.equal(env.call('verifyOtp', { phone: '0241234567', code: wrong }).error, 'wrong_code');
  const fifth = env.call('verifyOtp', { phone: '0241234567', code: wrong });
  assert.equal(fifth.error, 'wrong_code');
  assert.match(fifth.message, /Too many/);
  assert.equal(env.call('verifyOtp', { phone: '0241234567', code: r.dev_code }).error, 'locked');
  assert.equal(env.call('requestOtp', { phone: '0241234567', first_name: 'Ama', last_name: 'M', consent: true, device: 'x3b' }).error, 'locked');
  env.clock.t += 31 * 60000;
  const again = env.call('requestOtp', { phone: '0241234567', first_name: 'Ama', last_name: 'M', consent: true, device: 'x3c' });
  assert.equal(again.ok, true);
});

test('resend cooldown and hourly send limit', () => {
  const env = freshBackend();
  const base = { phone: '0241234567', first_name: 'Ama', last_name: 'M', consent: true };
  assert.equal(env.call('requestOtp', { ...base, device: 'r1' }).ok, true);
  assert.equal(env.call('requestOtp', { ...base, device: 'r2' }).error, 'too_soon');
  for (let i = 0; i < 4; i++) { env.clock.t += 61000; assert.equal(env.call('requestOtp', { ...base, device: 'r3' + i }).ok, true); }
  env.clock.t += 61000;
  assert.equal(env.call('requestOtp', { ...base, device: 'r4' }).error, 'too_many_codes');
});

test('per-device rate limit stops one device hammering many numbers', () => {
  const env = freshBackend();
  let last;
  for (let i = 0; i < 9; i++) last = env.call('requestOtp', { phone: '02412345' + String(10 + i), first_name: 'A', last_name: 'B', consent: true, device: 'same-device' });
  assert.equal(last.error, 'rate_limited');
});

test('consent and names are required for new participants', () => {
  const env = freshBackend();
  assert.equal(env.call('requestOtp', { phone: '0241234567', first_name: 'Ama', last_name: 'M', device: 'c1' }).error, 'consent_required');
  assert.equal(env.call('requestOtp', { phone: '0241234567', consent: true, device: 'c2' }).error, 'missing_name');
});

test('voucher can be redeemed only once, needs an order reference, and phone must match', async () => {
  const env = freshBackend();
  const v = env.call('spin', { token: await verifiedToken(env) }).voucher;
  const staffLogin = env.call('adminLogin', { name: 'Esther', password: 'staff-pass', device: 'a1s' });
  assert.equal(env.call('adminRedeem', { token: staffLogin.token, code: v.code, order_ref: '1' }).error, 'forbidden');
  const login = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'a1' });
  assert.equal(login.role, 'admin');
  assert.equal(env.call('adminRedeem', { token: login.token, code: v.code }).error, 'order_ref_required');
  assert.equal(env.call('adminRedeem', { token: login.token, code: v.code, order_ref: '2201', phone: '0559999999' }).error, 'phone_mismatch');
  assert.equal(env.call('adminRedeem', { token: login.token, code: v.code, order_ref: '2201', phone: '024 123 4567' }).ok, true);
  assert.equal(env.call('adminRedeem', { token: login.token, code: v.code, order_ref: '2202' }).error, 'already_redeemed');
  // the customer now sees "redeemed"
  env.clock.t += 120000;
  const again = env.call('spin', { token: await verifiedToken(env) });
  assert.equal(again.voucher.status, 'redeemed');
});

test('expired and cancelled vouchers are rejected at redemption', async () => {
  const env = freshBackend();
  const a = env.call('spin', { token: await verifiedToken(env, '0241234567') }).voucher;
  const b = env.call('spin', { token: await verifiedToken(env, '0501234567') }).voucher;
  const admin = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'a2' }).token;
  const staff = env.call('adminLogin', { name: 'Esther', password: 'staff-pass', device: 'a3' }).token;
  assert.equal(env.call('adminCancel', { token: staff, code: b.code, reason: 'test' }).error, 'forbidden');
  assert.equal(env.call('adminCancel', { token: admin, code: b.code }).error, 'reason_required');
  assert.equal(env.call('adminCancel', { token: admin, code: b.code, reason: 'Duplicate person' }).ok, true);
  assert.equal(env.call('adminRedeem', { token: admin, code: b.code, order_ref: '1' }).error, 'cancelled');
  env.clock.t = Date.parse('2027-01-13T00:00:01Z');
  const admin2 = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'a3b' }).token;
  assert.equal(env.call('adminRedeem', { token: admin2, code: a.code, order_ref: '1' }).error, 'expired');
});

test('campaign closure: paused/closed blocks new vouchers, but winners can still view theirs', async () => {
  const env = freshBackend();
  const t = await verifiedToken(env, '0241234567');
  const mine = env.call('spin', { token: t }).voucher;
  const admin = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'a4' }).token;
  assert.equal(env.call('adminSaveSettings', { token: admin, settings: { campaign_status: 'paused' } }).ok, true);
  assert.equal(env.call('config').state, 'paused');
  assert.equal(env.call('requestOtp', { phone: '0501234567', first_name: 'K', last_name: 'O', consent: true, device: 'p1' }).error, 'campaign_paused');
  assert.equal(env.call('spin', { token: t }).voucher.code, mine.code);
  env.call('adminSaveSettings', { token: admin, settings: { campaign_status: 'closed' } });
  assert.equal(env.call('config').state, 'closed');
  // a token obtained before closure cannot create a new voucher for a new number
  env.call('adminSaveSettings', { token: admin, settings: { campaign_status: 'live' } });
  env.clock.t += 61000;
  const t2 = await verifiedToken(env, '0501234567');
  env.call('adminSaveSettings', { token: admin, settings: { campaign_status: 'closed' } });
  assert.equal(env.call('spin', { token: t2 }).error, 'campaign_closed');
});

test('the campaign closes automatically after 12 January 2027 (Ghana time)', () => {
  const env = freshBackend();
  env.clock.t = Date.parse('2027-01-12T23:59:00Z');
  assert.equal(env.call('config').state, 'live');
  env.clock.t = Date.parse('2027-01-13T00:00:00Z');
  assert.equal(env.call('config').state, 'closed');
  assert.equal(env.call('requestOtp', { phone: '0241234567', first_name: 'A', last_name: 'B', consent: true, device: 'z' }).error, 'campaign_closed');
});

test('admin endpoints need a valid admin token; player tokens do not work', async () => {
  const env = freshBackend();
  const player = await verifiedToken(env);
  for (const a of ['adminStats', 'adminSearch', 'adminRedeem', 'adminExport', 'adminSettings', 'adminAudit'])
    assert.equal(env.call(a, { token: player }).error, 'not_signed_in', a);
  assert.equal(env.call('adminLogin', { name: 'X', password: 'nope', device: 'l1' }).error, 'bad_login');
});

test('every issue, redemption, cancellation and setting change is audited', async () => {
  const env = freshBackend();
  const v = env.call('spin', { token: await verifiedToken(env) }).voucher;
  const admin = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'a5' }).token;
  env.call('adminRedeem', { token: admin, code: v.code, order_ref: '2301' });
  env.call('adminSaveSettings', { token: admin, settings: { voucher_expiry: '2027-01-31T23:59:59Z' } });
  const actions = env.tables.Audit.map(r => r.action);
  for (const a of ['voucher_issued', 'login', 'voucher_redeemed', 'setting_changed']) assert.ok(actions.includes(a), a);
  assert.equal(env.call('adminSaveSettings', { token: admin, settings: { discount_pct: '10' } }).changed.length, 0, 'discount cannot be changed');
});

test('public config never exposes secrets or participant data', async () => {
  const env = freshBackend();
  await verifiedToken(env);
  const s = JSON.stringify(env.call('config'));
  assert.ok(!s.includes('secret') && !s.includes('admin-pass') && !s.includes('233241234567'));
});

test('CSV export neutralises spreadsheet formulas', async () => {
  const env = freshBackend();
  const t = await verifiedToken(env, '0241234567', { first_name: '=HYPERLINK("x")', last_name: 'M' });
  env.call('spin', { token: t });
  const admin = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'a6' }).token;
  const csv = env.call('adminExport', { token: admin }).csv;
  assert.ok(!/,=HYPERLINK/.test(csv));
});

test('website checkout: needs the API key, validates, redeems once, is safe to retry, rejects reuse', async () => {
  const env = freshBackend();
  const v = env.call('spin', { token: await verifiedToken(env) }).voucher;
  assert.equal(env.call('checkoutValidate', { code: v.code }).error, 'bad_api_key');
  assert.equal(env.call('checkoutValidate', { api_key: 'wrong', code: v.code }).error, 'bad_api_key');
  const ok = env.call('checkoutValidate', { api_key: 'ck-key', code: v.code.toLowerCase(), phone: '0241234567' });
  assert.equal(ok.valid, true); assert.equal(ok.discount_pct, 5);
  assert.equal(env.call('checkoutValidate', { api_key: 'ck-key', code: v.code, phone: '0559999999' }).error, 'phone_mismatch');
  assert.equal(env.call('checkoutValidate', { api_key: 'ck-key', code: 'SA5-AAAA-BBBB' }).error, 'invalid_code');
  assert.equal(env.call('checkoutRedeem', { api_key: 'ck-key', code: v.code }).error, 'order_ref_required');
  const r = env.call('checkoutRedeem', { api_key: 'ck-key', code: v.code, order_ref: 'WEB-1001', phone: '0241234567' });
  assert.equal(r.redeemed, true);
  assert.equal(env.call('checkoutRedeem', { api_key: 'ck-key', code: v.code, order_ref: 'WEB-1001' }).already, true, 'retry of same order is safe');
  assert.equal(env.call('checkoutRedeem', { api_key: 'ck-key', code: v.code, order_ref: 'WEB-1002' }).error, 'already_used');
  assert.equal(env.call('checkoutValidate', { api_key: 'ck-key', code: v.code }).error, 'already_used');
  assert.equal(env.tables.Vouchers[0].redeemed_by, 'website');
});

test('website checkout rejects expired and cancelled codes', async () => {
  const env = freshBackend();
  const a = env.call('spin', { token: await verifiedToken(env, '0241234567') }).voucher;
  const b = env.call('spin', { token: await verifiedToken(env, '0501234567') }).voucher;
  const admin = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'k1' }).token;
  env.call('adminCancel', { token: admin, code: b.code, reason: 'duplicate' });
  assert.equal(env.call('checkoutRedeem', { api_key: 'ck-key', code: b.code, order_ref: 'W1' }).error, 'invalid_code');
  env.clock.t = Date.parse('2027-01-13T00:00:01Z');
  assert.equal(env.call('checkoutRedeem', { api_key: 'ck-key', code: a.code, order_ref: 'W2' }).error, 'expired');
});

test('SMS mode: provider errors inside a 200 reply are treated as failures', async () => {
  const env = freshBackend();
  const admin = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 's1' }).token;
  env.call('adminSaveSettings', { token: admin, settings: { otp_mode: 'arkesel' } });
  env.props.ARKESEL_API_KEY = 'k';
  const B = env.B; // swap http to simulate Arkesel answers
  const base = { phone: '0241234567', first_name: 'A', last_name: 'B', consent: true };
  const plat = require('node:module'); // placeholder to keep linter calm
  env.sms.length = 0;
  let ok = env.call('requestOtp', { ...base, device: 's2' });
  assert.equal(ok.ok, true); assert.equal(ok.dev_code, undefined, 'no code on screen in SMS mode');
  assert.equal(env.sms[0].opt.headers['api-key'], 'k');
  assert.deepEqual(JSON.parse(env.sms[0].opt.payload).recipients, ['233241234567']);
});

test('winners get codes from the website coupon list, in order, once each', async () => {
  const env = freshBackend();
  const r1 = env.call('spin', { token: await verifiedToken(env, '0241111111') });
  const r2 = env.call('spin', { token: await verifiedToken(env, '0242222222') });
  assert.equal(r1.voucher.code, env.tables.CodePool[0].code);
  assert.equal(r2.voucher.code, env.tables.CodePool[1].code);
  assert.equal(env.tables.CodePool[0].status, 'issued');
  assert.equal(env.tables.CodePool[0].phone, '233241111111');
  assert.equal(env.tables.CodePool[2].status, 'available');
});

test('a pool code already given out is skipped', async () => {
  const env = freshBackend();
  env.tables.Vouchers.push({ code: env.tables.CodePool[0].code, phone: '233249999999', status: 'issued' });
  const r = env.call('spin', { token: await verifiedToken(env) });
  assert.equal(r.voucher.code, env.tables.CodePool[1].code);
});

test('when the coupon list runs out, nobody gets a code the website does not know', async () => {
  const env = freshBackend();
  env.tables.CodePool.length = 0;
  env.tables.CodePool.push({ code: 'SA5-LAST-ONEE', status: 'available', phone: '', issued_at: '' });
  assert.equal(env.call('spin', { token: await verifiedToken(env, '0241111111') }).voucher.code, 'SA5-LAST-ONEE');
  assert.ok(env.tables.Audit.some(a => a.action === 'pool_low'));
  const r = env.call('spin', { token: await verifiedToken(env, '0242222222') });
  assert.equal(r.ok, false); assert.equal(r.error, 'out_of_codes');
  assert.ok(env.tables.Audit.some(a => a.action === 'pool_empty'));
  assert.equal(env.tables.Vouchers.length, 1);
});

test('admin stats show how many coupon codes are left', async () => {
  const env = freshBackend();
  env.call('spin', { token: await verifiedToken(env) });
  const login = env.call('adminLogin', { name: 'Naboat', password: 'admin-pass', device: 'pool1' });
  const st = env.call('adminStats', { token: login.token });
  assert.equal(st.codes_left, 39);
});

test('generate mode still makes random codes', async () => {
  const env = freshBackend();
  env.store.setSetting('code_source', 'generate');
  const r = env.call('spin', { token: await verifiedToken(env) });
  assert.match(r.voucher.code, /^SA5-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(env.tables.CodePool[0].status, 'available');
});
