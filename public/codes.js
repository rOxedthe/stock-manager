import { $, el, api, toast } from '/common.js';

async function loadCodes() {
  let list;
  try { list = await api('/api/discounts'); } catch { return; } // no permission: the section is hidden anyway
  $('#codeList').replaceChildren(...(list.length ? list.map((d) => {
    const what = d.kind === 'percent' ? `${d.value}% off` : `Rs ${d.value} off`;
    const rules = [d.min_total ? `orders of Rs ${d.min_total}+` : '', d.max_uses ? `used ${d.uses} of ${d.max_uses}` : `used ${d.uses} time${d.uses === 1 ? '' : 's'}`,
      d.ends_at ? `until ${new Date(d.ends_at).toLocaleDateString()}` : ''].filter(Boolean).join(' · ');
    const btn = el('button', { type: 'button', className: 'btn', textContent: d.active ? 'Turn off' : 'Turn on' });
    btn.addEventListener('click', async () => {
      try { await api(`/api/discounts/${d.id}`, { method: 'PATCH', body: { active: !d.active } }); loadCodes(); } catch (e) { toast(e.message); }
    });
    return el('li', { className: 'code-item' + (d.active ? '' : ' off') },
      el('div', {}, el('strong', { textContent: d.code }), ` ${what}`, el('div', { className: 'muted', textContent: (d.active ? '' : 'Off · ') + rules })), btn);
  }) : [el('li', { className: 'muted', textContent: 'No codes yet.' })]));
}

$('#codeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#codeError').hidden = true;
  try {
    await api('/api/discounts', { method: 'POST', body: {
      code: $('#cCode').value.trim(), kind: $('#cKind').value, value: Number($('#cValue').value),
      min_total: $('#cMin').value ? Number($('#cMin').value) : 0, max_uses: $('#cMax').value, ends_on: $('#cEnds').value,
    } });
    e.target.reset();
    toast('Code added');
    loadCodes();
  } catch (err) { $('#codeError').textContent = err.message; $('#codeError').hidden = false; }
});
window.addEventListener('live-change', loadCodes);
loadCodes();
