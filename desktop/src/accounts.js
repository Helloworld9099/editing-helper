'use strict';
// Account sessions stay in the Electron main process. Only the refresh token
// is persisted, with OS-protected encryption, and only for this exact project.
const credentials = require('./credentials');
const MAX_BODY = 256 * 1024;
const SIGN_IN = 'Sign in to Editing Helper in Settings.';
const UNAVAILABLE = 'Account service temporarily unavailable. Try again.';
function error(message, status = 0) {
  const e = new Error(message); e.status = status; return e;
}
function httpsOrigin(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' ||
      u.search || u.hash || (u.port && u.port !== '443')) throw error('Invalid account service configuration.');
  return u.origin;
}
function accountConfig(config) {
  if (config?.authentication !== 'user-accounts') throw error('Account mode is not configured.');
  const baseUrl = httpsOrigin(config.apiBaseUrl);
  const authOrigin = httpsOrigin(config.supabaseUrl);
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(authOrigin) ||
      !/^sb_publishable_[A-Za-z0-9_-]+$/.test(config.supabasePublishableKey || '')) {
    throw error('Invalid account service configuration.');
  }
  return { baseUrl, authOrigin, publishable: config.supabasePublishableKey };
}
function emailInput(email) {
  if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    throw error('Enter a valid email address.');
  }
  return email.trim();
}
const PASSWORD_REQUIREMENTS = 'Use at least 12 characters, including an uppercase letter, a lowercase letter, a number and a special character.';
const PASSWORD_SYMBOLS = "!@#$%^&*()_+-=[]{};'\\:\"|<>?,./`~";
function passwordInput(password, signup = false) {
  if (typeof password !== 'string' || password.length > 1024 || !password.length) {
    throw error(signup ? PASSWORD_REQUIREMENTS : 'Enter your password.');
  }
  if (signup && ([...password].length < 12 || !/[A-Z]/.test(password) ||
      !/[a-z]/.test(password) || !/[0-9]/.test(password) ||
      ![...password].some(c => PASSWORD_SYMBOLS.includes(c)))) throw error(PASSWORD_REQUIREMENTS);
  if (signup && Buffer.byteLength(password, 'utf8') > 72) throw error('Use a password of no more than 72 UTF-8 bytes.');
  return password;
}
const AUTH_ERRORS = Object.freeze({
  email_address_not_authorized: 'Supabase email delivery is restricted to project team addresses. Use a team email or configure custom SMTP.',
  over_email_send_rate_limit: 'Email sending limit reached. Wait before requesting another code.',
  over_request_rate_limit: 'Too many authentication requests. Try again later.',
  email_not_confirmed: 'Confirm your email before signing in. Use Create account again to request a confirmation code.',
  signup_disabled: 'Account creation is disabled in Supabase. Enable new user signups.',
  email_provider_disabled: 'Email authentication is disabled in Supabase.',
  weak_password: PASSWORD_REQUIREMENTS,
  otp_expired: 'The code is invalid or expired. Request a new confirmation email.',
  captcha_failed: 'Signup requires a security verification that is not available in this preview.',
  unexpected_failure: 'Supabase could not complete the request. Check Authentication logs.',
});
function authFailure(result, fallback) {
  return Object.hasOwn(AUTH_ERRORS, result.code) ? AUTH_ERRORS[result.code]
    : result.status === 429 ? 'Too many authentication attempts. Try again later.'
    : result.status >= 500 ? 'Supabase could not complete the request. Check Authentication logs and email settings.'
    : fallback;
}
async function requestJson(fetcher, target, options) {
  let response;
  try {
    response = await fetcher(target, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: { Accept: 'application/json', ...options.headers },
    });
    if (response.status === 204 || !response.body) return { status: response.status, data: null };
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY) { await reader.cancel(); throw error(UNAVAILABLE); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!response.ok) {
      // Map only known machine-readable error codes; never display raw provider errors.
      let code;
      try { const parsed = JSON.parse(raw); code = parsed.error_code ?? parsed.code; } catch { /* generic error */ }
      return { status: response.status, code: typeof code === 'string' && Object.hasOwn(AUTH_ERRORS, code) ? code : undefined, data: null };
    }
    return { status: response.status, data: raw ? JSON.parse(raw) : null };
  } catch { throw error(UNAVAILABLE); }
}
function validateSession(data) {
  if (!data || typeof data.access_token !== 'string' || data.access_token.length > 8192 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(data.access_token) ||
      typeof data.refresh_token !== 'string' || !/^[A-Za-z0-9_-]{1,4096}$/.test(data.refresh_token) ||
      !Number.isFinite(data.expires_in) || data.expires_in <= 0 || data.expires_in > 604800 ||
      !data.user?.email_confirmed_at || data.user?.is_anonymous) {
    throw error('Verify your email, then sign in.');
  }
  return {
    access: data.access_token, refresh: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
}
function validateStatus(data) {
  const date = (value) => typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value));
  if (!data || !['free', 'pro_trial', 'pro'].includes(data.plan) ||
      typeof data.trial_available !== 'boolean' || !date(data.period_ends_at) ||
      !(data.trial_ends_at === null || date(data.trial_ends_at)) ||
      !Number.isInteger(data.text_remaining) || data.text_remaining < 0 || data.text_remaining > 500 ||
      !Number.isInteger(data.video_remaining) || data.video_remaining < 0 || data.video_remaining > 50) {
    throw error(UNAVAILABLE);
  }
  const { plan, trial_available, period_ends_at, trial_ends_at, text_remaining, video_remaining } = data;
  return { plan, trial_available, period_ends_at, trial_ends_at, text_remaining, video_remaining };
}
class AccountSession {
  constructor(config, { file, safeStorage, fetcher = globalThis.fetch, storage = credentials } = {}) {
    this.config = accountConfig(config);
    this.file = file;
    this.safeStorage = safeStorage;
    this.fetcher = fetcher;
    this.storage = storage;
    this.session = null;
    this.queue = Promise.resolve();
    this.restored = false;
    this.persistent = false;
    this.pendingEmail = '';
  }
  serial(task) {
    const job = this.queue.then(task);
    this.queue = job.catch(() => {});
    return job;
  }
  async auth(path, body, access) {
    const headers = { apikey: this.config.publishable, 'Content-Type': 'application/json' };
    if (access) headers.Authorization = 'Bearer ' + access;
    return requestJson(this.fetcher, this.config.authOrigin + '/auth/v1/' + path, {
      method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async save(session) {
    this.session = session;
    this.pendingEmail = '';
    this.persistent = false;
    try {
      if (await this.storage.canStoreToken(this.safeStorage)) {
        await this.storage.saveToken(this.file, JSON.stringify({
          authOrigin: this.config.authOrigin, baseUrl: this.config.baseUrl, refresh: session.refresh,
        }), this.safeStorage);
        this.persistent = true;
      }
    } catch { /* session remains usable in memory, never write plaintext */ }
    if (!this.persistent) {
      try { this.storage.clearToken(this.file); } catch { /* report memory-only session */ }
    }
  }
  async forget() {
    this.session = null;
    this.pendingEmail = '';
    this.persistent = false;
    this.restored = true;
    try { this.storage.clearToken(this.file); }
    catch { throw error('Signed out in memory, but could not remove the saved session. Check local file permissions.'); }
  }
  async refresh(token) {
    const result = await this.auth('token?grant_type=refresh_token', { refresh_token: token });
    if ([400, 401, 403].includes(result.status)) { await this.forget(); throw error(SIGN_IN, 401); }
    if (result.status !== 200) throw error(UNAVAILABLE);
    await this.save(validateSession(result.data));
  }
  async ensureToken() {
    if (!this.restored) {
      // Try restoring lazily so startup and mascot behavior do not depend on network access.
      const raw = await this.storage.readToken(this.file, this.safeStorage);
      if (raw) {
        let saved;
        try { saved = JSON.parse(raw); } catch { /* invalid/corrupt storage */ }
        if (saved?.authOrigin === this.config.authOrigin && saved?.baseUrl === this.config.baseUrl &&
            typeof saved.refresh === 'string' && /^[A-Za-z0-9_-]{1,4096}$/.test(saved.refresh)) {
          await this.refresh(saved.refresh); // keep saved state if temporarily offline
        } else { await this.forget(); }
      }
      this.restored = true;
    }
    if (!this.session) throw error(SIGN_IN, 401);
    if (this.session.expiresAt <= Date.now() + 60000) await this.refresh(this.session.refresh);
    return this.session.access;
  }
  connection() {
    return this.serial(async () => ({ baseUrl: this.config.baseUrl, accessToken: await this.ensureToken() }));
  }
  async statusRequest(trial = false) {
    const token = await this.ensureToken();
    const result = await requestJson(this.fetcher, this.config.baseUrl + (trial ? '/v1/account/trial' : '/v1/account'), {
      method: trial ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token },
    });
    if (result.status === 401) { await this.forget(); throw error(SIGN_IN, 401); }
    if (result.status === 403) throw error('Account access is unavailable. Contact support.', 403);
    if (result.status === 429) throw error('Too many account requests. Try again in a minute.');
    if (result.status !== 200) throw error(UNAVAILABLE);
    return { signedIn: true, persistent: this.persistent, ...validateStatus(result.data) };
  }
  run(action, input = {}) {
    return this.serial(async () => {
      try {
        if (action === 'status') {
          try { return { ok: true, ...(await this.statusRequest()) }; }
          catch (e) {
            if (e.status === 401) return { ok: true, signedIn: false,
              confirmationRequired: Boolean(this.pendingEmail),
              confirmationEmail: this.pendingEmail };
            throw e;
          }
        }
        if (action === 'signup') {
          if (this.session) throw error('Sign out before creating another account.');
          this.pendingEmail = '';
          const email = emailInput(input.email);
          const result = await this.auth('signup', { email, password: passwordInput(input.password, true) });
          if (result.status >= 200 && result.status < 300) {
            // GoTrue returns a User directly, or a wrapped user. An empty
            // identities list can be an obfuscated duplicate signup; never
            // claim a confirmation was sent for that response.
            const data = result.data;
            const user = data?.user ?? data;
            if (data?.access_token || data?.session || user?.email_confirmed_at) {
              throw error('Email confirmation must be enabled in Supabase. Sign in only after verification.');
            }
            if (!user?.id || !Array.isArray(user.identities) || !user.identities.length ||
                !Number.isFinite(Date.parse(user.confirmation_sent_at))) {
              throw error('No new confirmation email was reported. Try signing in, or check the signup and email settings.');
            }
            this.pendingEmail = email;
            return { ok: true, signedIn: false, confirmationRequired: true, confirmationEmail: email,
              message: 'Confirmation email requested successfully. Check your inbox and spam folder.' };
          }
          throw error(authFailure(result, 'Could not create account. Check your email and password or try signing in.'));
        }
        if (action === 'verify' || action === 'login') {
          if (this.session) throw error('Sign out before switching accounts.');
          const email = emailInput(input.email);
          let result;
          if (action === 'verify') {
            if (email.toLowerCase() !== this.pendingEmail.toLowerCase()) throw error('Create your account and request a confirmation email first.');
            if (typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) throw error('Enter the six-digit email code.');
            result = await this.auth('verify', { email, token: input.code, type: 'email' });
          } else {
            result = await this.auth('token?grant_type=password', { email, password: passwordInput(input.password) });
          }
          if (result.status !== 200) throw error(authFailure(result, action === 'verify' ?
            'Invalid or expired code. Request another confirmation email.' : 'Could not sign in. Check your email, password and email confirmation.'));
          await this.save(validateSession(result.data));
          this.restored = true;
          return { ok: true, ...(await this.statusRequest()) };
        }
        if (action === 'trial') return { ok: true, ...(await this.statusRequest(true)) };
        if (action === 'logout') {
          let revoked = true;
          let token;
          try { token = await this.ensureToken(); } catch { revoked = false; }
          try {
            if (token) {
              const result = await this.auth('logout?scope=local', undefined, token);
              revoked = result.status >= 200 && result.status < 300 || [401, 403, 404].includes(result.status);
            }
          } catch { revoked = false; }
          await this.forget();
          return { ok: true, signedIn: false, message: revoked ? 'Signed out.' :
            'Signed out on this device. Server session revocation could not be confirmed.' };
        }
        throw error('Unknown account action.');
      } catch (e) {
        // Only application-owned messages; do not expose raw provider or token data.
        return { ok: false, signedIn: Boolean(this.session),
          confirmationRequired: Boolean(this.pendingEmail), confirmationEmail: this.pendingEmail,
          message: e.status !== undefined ? e.message : UNAVAILABLE };
      }
    });
  }
}
module.exports = { AccountSession, accountConfig };
