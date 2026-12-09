// Staff sign-in page.

import { api, refreshIcons, setFieldError, setBusy } from './common.js';

const form = document.getElementById('login-form');
const username = document.getElementById('login-username');
const password = document.getElementById('login-password');
const submit = document.getElementById('login-submit');
const alertBox = document.getElementById('login-alert');
let busy = false;

refreshIcons();

// Already signed in? Go straight to the dashboard.
api('/api/admin/session')
  .then(() => window.location.replace('/admin'))
  .catch(() => username.focus());

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  alertBox.hidden = true;
  setFieldError(username, '');
  setFieldError(password, '');

  if (!username.value.trim()) {
    setFieldError(username, 'Enter your username or email.');
    username.focus();
    return;
  }
  if (!password.value) {
    setFieldError(password, 'Enter your password.');
    password.focus();
    return;
  }

  busy = true;
  setBusy(submit, true);
  try {
    await api('/api/admin/login', {
      method: 'POST',
      body: { username: username.value.trim(), password: password.value },
    });
    window.location.replace('/admin');
  } catch (error) {
    alertBox.textContent = error.message;
    alertBox.hidden = false;
    password.value = '';
    password.focus();
  } finally {
    busy = false;
    setBusy(submit, false);
  }
});
