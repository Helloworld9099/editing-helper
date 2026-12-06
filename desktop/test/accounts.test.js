'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AccountSession, accountConfig } = require('../src/accounts');
const cfg = { authentication: 'user-accounts', apiBaseUrl: 'https://coach.example.com',
  supabaseUrl: 'https://project.supabase.co', supabasePublishableKey: 'sb_publishable_test' };
const account = { plan: 'free', trial_available: true, trial_ends_at: null,
  period_ends_at: '2027-01-01T00:00:00Z', text_remaining: 30, video_remaining: 3 };
const session = { access_token: 'test.access.signature', refresh_token: 'refresh_original',
  expires_in: 3600, user: { email_confirmed_at: '2026-12-01T00:00:00Z', is_anonymous: false } };
const response = (data, status = 200) => new Response(status === 204 ? null : JSON.stringify(data), { status });
function harness({ initial = '', secure = true, expired = false, signupResult = null, signupStatus = 200 } = {}) {
  const calls = []; let stored = initial; let result = { ...account };
  const storage = {
    canStoreToken: async () => secure,
    readToken: async () => secure ? stored : '',
    saveToken: async (_file, value) => { assert.ok(secure); stored = value; },
    clearToken: () => { stored = ''; },
  };
  const fetcher = async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method: options.method, body, headers: options.headers });
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (url.startsWith(cfg.supabaseUrl)) {
      assert.equal(options.headers.apikey, cfg.supabasePublishableKey);
      if (url.endsWith('/signup')) return response(signupResult ?? {
        id: 'new-user', identities: [{ provider: 'email' }],
        confirmation_sent_at: '2026-12-05T00:00:00Z', email_confirmed_at: null,
      }, signupStatus);
      if (url.endsWith('/verify') || url.endsWith('grant_type=password')) return response(session);
      if (url.endsWith('grant_type=refresh_token')) return expired ? response({}, 400)
        : response({ ...session, refresh_token: 'refresh_rotated' });
      if (url.endsWith('logout?scope=local')) return response(null, 204);
      assert.fail('Unexpected auth route');
    }
    assert.ok(url.startsWith(cfg.apiBaseUrl + '/v1/account'));
    assert.equal(options.headers.Authorization, 'Bearer ' + session.access_token);
    assert.equal(options.headers.apikey, undefined);
    if (url.endsWith('/trial')) result = { ...account, plan: 'pro_trial', trial_available: false,
      trial_ends_at: '2026-12-12T00:00:00Z', period_ends_at: '2026-12-12T00:00:00Z', text_remaining: 50, video_remaining: 5 };
    return response({ ...result, unexpected_secret: 'must-not-leak' });
  };
  const make = () => new AccountSession(cfg, { file: 'test.enc', storage, fetcher });
  return { make, calls, saved: () => stored };
}
test('account configuration requires approved HTTPS project and no embedded secret key', () => {
  for (const bad of [
    { ...cfg, apiBaseUrl: 'http://coach.example.com' },
    { ...cfg, apiBaseUrl: 'https://coach.example.com/path' },
    { ...cfg, supabaseUrl: 'https://attacker.example.com' },
    { ...cfg, supabasePublishableKey: 'sb_secret_bad' },
    { ...cfg, authentication: 'guest-demo' },
  ]) assert.throws(() => accountConfig(bad));
  assert.equal(accountConfig(cfg).baseUrl, cfg.apiBaseUrl);
});
test('signup sends password only to Auth, not the backend; confirmation is explicit', async () => {
  const h = harness(); const a = h.make();
  const r = await a.run('signup', { email: 'test@example.com', password: 'Long-test-password1!' });
  assert.equal(r.ok, true); assert.equal(r.confirmationRequired, true);
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].url, cfg.supabaseUrl + '/auth/v1/signup');
  assert.equal(h.saved(), '');
  await assert.rejects(a.connection(), /Sign in/);
  const verify = await a.run('verify', { email: 'test@example.com', code: '123456' });
  assert.equal(verify.plan, 'free'); assert.equal(verify.text_remaining, 30);
  assert.equal(h.calls[1].body.type, 'email'); assert.equal(h.calls[1].body.token, '123456');
  assert.ok(!JSON.stringify(verify).includes(session.access_token));
  assert.ok(!JSON.stringify(verify).includes('must-not-leak'));
});
test('login, trial, credential-bound persistence, refresh rotation and sign-out', async () => {
  const h = harness(); const a = h.make();
  const login = await a.run('login', { email: 'test@example.com', password: 'password' });
  assert.equal(login.signedIn, true); assert.equal(login.persistent, true);
  assert.deepEqual(JSON.parse(h.saved()), {
    authOrigin: cfg.supabaseUrl, baseUrl: cfg.apiBaseUrl, refresh: session.refresh_token,
  });
  assert.ok(!h.saved().includes(session.access_token));
  assert.deepEqual(await a.connection(), { baseUrl: cfg.apiBaseUrl, accessToken: session.access_token });
  const trial = await a.run('trial');
  assert.equal(trial.plan, 'pro_trial'); assert.equal(trial.trial_available, false);
  assert.equal(trial.text_remaining, 50);
  const restarted = h.make();
  const results = await Promise.all([restarted.run('status'), restarted.connection()]);
  assert.equal(results[0].plan, 'pro_trial'); assert.equal(results[1].accessToken, session.access_token);
  assert.equal(h.calls.filter(c => c.url.endsWith('grant_type=refresh_token')).length, 1);
  assert.equal(JSON.parse(h.saved()).refresh, 'refresh_rotated');
  const logout = await restarted.run('logout');
  assert.equal(logout.signedIn, false); assert.equal(h.saved(), '');
  assert.ok(h.calls.some(c => c.url.endsWith('logout?scope=local')));
  await assert.rejects(restarted.connection(), /Sign in/);
});
test('no secure keyring means memory-only session; no plaintext persistence', async () => {
  const h = harness({ secure: false }); const a = h.make();
  const r = await a.run('login', { email: 'test@example.com', password: 'password' });
  assert.equal(r.ok, true); assert.equal(r.persistent, false); assert.equal(h.saved(), '');
  assert.equal((await h.make().run('status')).signedIn, false);
});
test('invalid or differently bound saved session cannot be sent upstream', async () => {
  const h = harness({ initial: JSON.stringify({ authOrigin: 'https://other.supabase.co',
    baseUrl: cfg.apiBaseUrl, refresh: 'old_refresh' }) });
  const result = await h.make().run('status');
  assert.equal(result.signedIn, false); assert.equal(h.calls.length, 0); assert.equal(h.saved(), '');
});
test('revoked refresh session is cleared and never falls back to guest', async () => {
  const h = harness({ expired: true, initial: JSON.stringify({
    authOrigin: cfg.supabaseUrl, baseUrl: cfg.apiBaseUrl, refresh: 'old_refresh',
  }) });
  const a = h.make();
  assert.equal((await a.run('status')).signedIn, false);
  assert.equal(h.saved(), '');
  assert.equal(h.calls.length, 1);
  await assert.rejects(a.connection(), /Sign in/);
});
test('auth errors do not reveal upstream response contents', async () => {
  const a = new AccountSession(cfg, { file: 'test.enc',
    storage: { readToken: async () => '', clearToken() {} },
    fetcher: async () => response({ detail: 'private upstream error' }, 401),
  });
  const r = await a.run('login', { email: 'test@example.com', password: 'password' });
  assert.equal(r.ok, false);
  assert.ok(!r.message.includes('private upstream error'));
});

test('weak signup passwords never reach Supabase; existing login still accepts old passwords', async () => {
  const h = harness(); const a = h.make();
  for (const password of ['Short1!', 'longpassword1!', 'LONGPASSWORD1!', 'LongPassword!!', 'LongPassword123']) {
    const result = await a.run('signup', { email: 'test@example.com', password });
    assert.equal(result.ok, false);
    assert.equal(result.confirmationRequired, false);
  }
  assert.equal(h.calls.length, 0);
  assert.equal((await a.run('login', { email: 'test@example.com', password: 'password' })).ok, true);
});
test('confirmation is hidden until an actual pending signup is reported', async () => {
  for (const signupResult of [
    { id: 'duplicate', identities: [], confirmation_sent_at: '2026-12-05T00:00:00Z' },
    { id: 'no-email', identities: [{ provider: 'email' }] },
    { ...session, user: { id: 'confirmed', email_confirmed_at: '2026-12-05T00:00:00Z' } },
  ]) {
    const h = harness({ signupResult }); const a = h.make();
    const r = await a.run('signup', { email: 'test@example.com', password: 'StrongPassword1!' });
    assert.equal(r.ok, false); assert.equal(r.confirmationRequired, false);
    const v = await a.run('verify', { email: 'test@example.com', code: '123456' });
    assert.equal(v.ok, false); assert.equal(h.calls.length, 1);
  }
});
test('signup reports safe specific errors and never displays provider details', async () => {
  const h = harness({ signupStatus: 422, signupResult: {
    error_code: 'email_address_not_authorized', msg: 'private raw response',
  } });
  const r = await h.make().run('signup', { email: 'test@example.com', password: 'StrongPassword1!' });
  assert.equal(r.ok, false); assert.equal(r.confirmationRequired, false);
  assert.match(r.message, /team addresses/);
  assert.ok(!r.message.includes('private raw response'));
});
test('pending verification survives reopening settings and is bound to the signup email', async () => {
  const h = harness(); const a = h.make();
  await a.run('signup', { email: 'test@example.com', password: 'StrongPassword1!' });
  const status = await a.run('status');
  assert.equal(status.confirmationRequired, true);
  assert.equal(status.confirmationEmail, 'test@example.com');
  assert.equal((await a.run('verify', { email: 'other@example.com', code: '123456' })).ok, false);
  assert.equal(h.calls.length, 1);
});
