import { $, api, showError } from './common.js';

// Only follow same-site relative paths after login (prevents open redirects).
const next = new URLSearchParams(location.search).get('next');
const safeNext = next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#go');
  showError($('#error'), '');
  if (!$('#email').value.trim() || !$('#password').value) {
    showError($('#error'), 'Enter your email and password.');
    return;
  }
  btn.disabled = true;
  try {
    const user = await api('/api/auth/login', { method: 'POST', body: { email: $('#email').value, password: $('#password').value } });
    location.href = user.role === 'customer' ? '/shop/' : safeNext;
  } catch (err) {
    showError($('#error'), err.message);
    $('#password').select();
  } finally {
    btn.disabled = false;
  }
});
