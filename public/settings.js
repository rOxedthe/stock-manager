// Team page (admins): Telegram low-stock alert and the Supabase second backup.
import { $, el, api, toast } from '/common.js';

for (let h = 6; h <= 22; h++) $('#alertHour').append(el('option', { value: h, textContent: `${String(h).padStart(2, '0')}:00` }));
const when = (iso) => (iso ? new Date(iso).toLocaleString() : 'never');
function show(s) {
  showLoyalty(s);
  $('#tgToken').value = s.telegram_token === 'saved' ? '' : s.telegram_token;
  $('#tgToken').placeholder = s.telegram_token === 'saved' ? 'saved (type to replace)' : '123456:ABC...';
  $('#tgChat').value = s.telegram_chat; $('#alertHour').value = s.alert_hour || '9'; $('#alertsOn').checked = s.alerts_on === '1';
  $('#alertStatus').textContent = `Last sent: ${when(s.alert_last_sent)}${s.alert_last_error ? ` · last problem: ${s.alert_last_error}` : ''}`;
  $('#sbUrl').value = s.supabase_url; $('#sbBucket').value = s.supabase_bucket;
  $('#sbKey').value = ''; $('#sbKey').placeholder = s.supabase_key === 'saved' ? 'saved (type to replace)' : '';
  $('#sbOn').checked = s.supabase_on === '1';
  $('#sbStatus').textContent = `Last backup: ${when(s.supabase_last)}${s.supabase_last_name ? ` (${s.supabase_last_name})` : ''}${s.supabase_last_error ? ` · last problem: ${s.supabase_last_error}` : ''}`;
}
function showLoyalty(s) {
  $('#loyOn').checked = s.loyalty_on === '1';
  $('#loyPer').value = s.loyalty_per || 100;
  $('#loyValue').value = s.loyalty_value || 1;
  $('#dateStyle').value = s.date_style || 'ad';
  loyExample();
}
function loyExample() {
  const per = Number($('#loyPer').value) || 100, val = Number($('#loyValue').value) || 1;
  $('#loyExample').textContent = `Example: a Rs 5,000 sale earns ${Math.floor(5000 / per)} points, worth Rs ${Math.floor(5000 / per) * val} off next time (${Math.round((val / per) * 1000) / 10}% back).`;
}
['#loyPer', '#loyValue'].forEach((x) => $(x).addEventListener('input', loyExample));
$('#saveLoyalty').addEventListener('click', () => {
  localStorage.removeItem('display');
  save({ loyalty_on: $('#loyOn').checked ? '1' : '0', loyalty_per: $('#loyPer').value || '100', loyalty_value: $('#loyValue').value || '1', date_style: $('#dateStyle').value });
});

async function load() { try { show(await api('/api/settings')); } catch { /* staff: section hidden */ } }
const save = (body) => api('/api/settings', { method: 'PUT', body }).then((s) => { show(s); toast('Saved'); }).catch((e) => toast(e.message));
$('#saveAlerts').addEventListener('click', () => save({ telegram_token: $('#tgToken').value.trim(), telegram_chat: $('#tgChat').value.trim(), alert_hour: $('#alertHour').value, alerts_on: $('#alertsOn').checked ? '1' : '0' }));
$('#saveSb').addEventListener('click', () => save({ supabase_url: $('#sbUrl').value.trim(), supabase_key: $('#sbKey').value.trim(), supabase_bucket: $('#sbBucket').value.trim(), supabase_on: $('#sbOn').checked ? '1' : '0' }));
$('#testAlert').addEventListener('click', async () => {
  try { await save({ telegram_token: $('#tgToken').value.trim(), telegram_chat: $('#tgChat').value.trim() }); await api('/api/settings/test-alert', { method: 'POST', body: {} }); toast('Sent. Check Telegram.'); load(); }
  catch (e) { toast(e.message); }
});
$('#sbNow').addEventListener('click', async () => {
  $('#sbStatus').textContent = 'Backing up...';
  try { const r = await api('/api/settings/backup-now', { method: 'POST', body: {} }); toast(`Saved ${r.name} (${Math.round(r.bytes / 1024)} KB)`); load(); }
  catch (e) { toast(e.message); load(); }
});
load();
