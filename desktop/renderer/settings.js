(async () => {
  'use strict';
  const api = window.coach;
  const mode = new URLSearchParams(location.search).get('mode') === 'setup' ? 'setup' : 'settings';
  document.body.dataset.mode = mode;
  const $ = (id) => document.getElementById(id);
  const editor = $('editor'), version = $('version'), url = $('url');
  const onTop = $('onTop'), normalMode = $('normalMode');
  const accessToken = $('accessToken'), forgetToken = $('forgetToken'), tokenHint = $('tokenHint');
  const errorEl = $('error'), infoEl = $('info'), saveBtn = $('save');
  // Closing Settings must work even if configuration retrieval fails.
  $('cancel').addEventListener('click', () => window.close());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && mode === 'settings') window.close(); });

  if (mode === 'setup') {
    $('title').textContent = 'Welcome to Editing Coach';
    saveBtn.textContent = 'Start';
  } else {
    $('intro').hidden = true;
  }

  let cfg;
  try { cfg = await api.getConfig(); } catch { /* handled below */ }
  if (!cfg || !Array.isArray(cfg.supportedApps)) {
    errorEl.textContent = 'Could not load settings. Close this window and reopen it.';
    saveBtn.disabled = true;
    return;
  }
  const developerMode = cfg.developerMode === true;
  document.body.dataset.developer = String(developerMode);
  const supported = cfg.supportedApps;
  for (const name of supported) editor.add(new Option(name, name));
  const upcoming = document.createElement('optgroup');
  upcoming.label = 'Coming soon';
  upcoming.disabled = true;
  for (const name of (cfg.upcomingApps || [])) {
    const option = new Option(name, name);
    option.disabled = true;
    upcoming.appendChild(option);
  }
  if (upcoming.children.length) editor.appendChild(upcoming);
  editor.value = supported.includes(cfg.editor) ? cfg.editor : '';
  version.value = cfg.editorVersion;
  onTop.checked = cfg.keepOnTop;
  normalMode.checked = cfg.windowMode === 'normal';

  // The public Settings window has no editable backend URL or shared token.
  if (developerMode) {
    url.value = cfg.apiBaseUrl || '';

    if (cfg.accessTokenSaved) {
      tokenHint.textContent = 'An encrypted access token is saved on this computer. Leave the field blank to keep it.';
    } else if (cfg.canSaveAccessToken) {
      tokenHint.textContent = 'Enter the token once to store it with your operating system keyring.';
    } else {
      tokenHint.textContent = 'Secure keyring unavailable. Unlock GNOME Keyring/KWallet to save a token, or use the launch environment variables.';
      accessToken.disabled = true;
    }
    if (cfg.environmentTokenActive) {
      tokenHint.textContent += ' A launch environment token currently overrides the saved token.';
    }
    forgetToken.disabled = !cfg.accessTokenSaved;
    forgetToken.addEventListener('change', () => {
      accessToken.disabled = Boolean(forgetToken.checked) || !cfg.canSaveAccessToken;
      if (forgetToken.checked) accessToken.value = '';
    });

    function warnText(raw) {
      try {
        const u = new URL(raw.trim());
        const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        const loop = h === 'localhost' || h === '::1' || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(h);
        if (u.protocol === 'http:' && !loop) {
          return 'Plain http:// sends your questions unencrypted. Prefer https:// for a hosted server.';
        }
      } catch { /* not a URL yet */ }
      return '';
    }
    url.addEventListener('input', () => { $('urlWarn').textContent = warnText(url.value); });
    $('urlWarn').textContent = warnText(url.value);
  }

  if (cfg.accountMode === true && mode === 'settings') {
    const section = $('accountSection');
    section.hidden = false;
    let working = false;
    let confirmationEmail = '';
    const passwordField = $('accountPassword');
    const passwordHint = $('accountPasswordHint');
    const passwordHelp = passwordHint.textContent;
    const passwordError = 'Use at least 12 characters, including an uppercase letter, a lowercase letter, a number and a special character.';
    function setPasswordError(message = '') {
      passwordHint.textContent = message || passwordHelp;
      passwordHint.classList.toggle('invalid', Boolean(message));
      if (message) passwordField.setAttribute('aria-invalid', 'true');
      else passwordField.removeAttribute('aria-invalid');
    }
    passwordField.addEventListener('input', () => setPasswordError());
    const controls = [...section.querySelectorAll('input, button')];
    function syncConfirmation() {
      $('accountConfirmation').hidden = !confirmationEmail ||
        $('accountEmail').value.trim().toLowerCase() !== confirmationEmail.toLowerCase();
      if ($('accountConfirmation').hidden) $('accountCode').value = '';
    }
    $('accountEmail').addEventListener('input', syncConfirmation);
    function renderAccount(result) {
      const isPasswordError = result.ok === false &&
        (result.message === passwordError || result.message === 'Use a password of no more than 72 UTF-8 bytes.');
      $('accountMessage').textContent = isPasswordError ? '' : result.message || '';
      $('accountMessage').classList.toggle('invalid', !result.ok && !isPasswordError);
      if (isPasswordError) setPasswordError(result.message);
      const signedIn = result.signedIn === true;
      $('accountCredentials').hidden = signedIn;
      $('accountSummary').hidden = !signedIn;
      if (signedIn) confirmationEmail = '';
      else if (typeof result.confirmationRequired === 'boolean') {
        confirmationEmail = result.confirmationRequired && typeof result.confirmationEmail === 'string' ? result.confirmationEmail : '';
        if (confirmationEmail && !$('accountEmail').value.trim()) $('accountEmail').value = confirmationEmail;
      }
      syncConfirmation();
      if (signedIn) {
        const labels = { free: 'Free', pro_trial: 'Pro trial', pro: 'Pro' };
        $('accountPlan').textContent = labels[result.plan] || 'Signed in';
        $('accountUsage').textContent = Number.isInteger(result.text_remaining)
          ? result.text_remaining + ' text questions · ' + result.video_remaining + ' clip analyses remaining'
          : 'Allowance unavailable. Reopen Settings to try again.';
        $('accountPeriod').textContent = result.period_ends_at
          ? 'Current allowance ends ' + new Date(result.period_ends_at).toLocaleDateString() : '';
        $('accountPersistence').textContent = result.persistent === false
          ? 'Secure keyring unavailable: this session is only saved in memory.' : '';
        $('accountTrial').hidden = result.plan !== 'free' || result.trial_available !== true;
        $('accountTrialNote').hidden = $('accountTrial').hidden && result.plan !== 'pro_trial';
        $('accountUpgrade').hidden = result.plan === 'pro';
      }
    }
    async function accountAction(action) {
      if (working) return;
      if (action === 'verify' && $('accountConfirmation').hidden) return;
      if (action === 'signup') {
        confirmationEmail = '';
        syncConfirmation();
        setPasswordError();
        const password = passwordField.value;
        const symbols = "!@#$%^&*()_+-=[]{};'\\:\"|<>?,./`~";
        if ([...password].length < 12 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) ||
            !/[0-9]/.test(password) || ![...password].some(c => symbols.includes(c))) {
          $('accountMessage').textContent = '';
          setPasswordError(passwordError);
          passwordField.focus();
          return;
        }
      }
      if (action === 'trial' && !window.confirm('Start your one-time seven-day Pro trial now? No payment is required.')) return;
      working = true;
      setPasswordError();
      controls.forEach(control => { control.disabled = true; });
      $('accountMessage').classList.remove('invalid');
      $('accountMessage').textContent = 'Contacting account service…';
      let result;
      try {
        const input = {};
        if (['signup', 'verify', 'login'].includes(action)) input.email = $('accountEmail').value.trim();
        if (['signup', 'login'].includes(action)) input.password = $('accountPassword').value;
        if (action === 'verify') input.code = $('accountCode').value.trim();
        $('accountPassword').value = '';
        $('accountCode').value = '';
        result = await api.accountAction(action, input);
      } catch { result = { ok: false, message: 'Could not contact the account service.' }; }
      finally {
        working = false;
        controls.forEach(control => { control.disabled = false; });
        $('accountUpgrade').disabled = true;
      }
      if (!result || typeof result !== 'object') result = { ok: false, message: 'Account service unavailable.' };
      if (result.ok || typeof result.signedIn === 'boolean') renderAccount(result);
      else {
        $('accountMessage').textContent = result.message || 'Account service unavailable.';
        $('accountMessage').classList.add('invalid');
      }
      if (action === 'signup' && result.ok && !$('accountConfirmation').hidden) $('accountCode').focus();
    }
    for (const [id, action] of Object.entries({
      accountLogin: 'login', accountSignup: 'signup', accountVerify: 'verify',
      accountTrial: 'trial', accountLogout: 'logout',
    })) $(id).addEventListener('click', () => void accountAction(action));
    for (const [id, action] of [['accountPassword', 'login'], ['accountCode', 'verify']]) {
      $(id).addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); void accountAction(action); }
      });
    }
    void accountAction('status');
  }

  let saving = false;
  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    if (!supported.includes(editor.value)) {
      errorEl.textContent = 'Choose a supported video editor.';
      editor.focus();
      return;
    }
    saving = true;
    saveBtn.disabled = true;
    errorEl.textContent = '';
    const payload = { editor: editor.value.trim(), editorVersion: version.value, finishSetup: mode === 'setup' };
    if (mode === 'settings') {
      Object.assign(payload, {
        keepOnTop: onTop.checked,
        windowMode: normalMode.checked ? 'normal' : 'floating',
      });
      if (developerMode) {
        Object.assign(payload, {
          apiBaseUrl: url.value,
          accessToken: accessToken.value,
          forgetAccessToken: forgetToken.checked,
        });
      }
    }
    let res;
    try { res = await api.saveConfig(payload); }
    catch { res = { ok: false, errors: { form: 'Could not save settings. Try again.' } }; }
    finally { saving = false; saveBtn.disabled = false; }
    if (!res || !res.ok) {
      const errs = (res && res.errors) || {};
      errorEl.textContent = errs.editor || errs.apiBaseUrl || errs.accessToken || errs.form || 'Could not save settings.';
      return;
    }
    if (res.restartNeeded) {
      infoEl.textContent = 'Saved. The window mode change applies the next time you start Editing Coach.';
      saveBtn.textContent = 'Close';
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', () => window.close());
      return;
    }
    window.close();
  });

})();
