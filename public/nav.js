// App shell for every staff page: sidebar on desktop, bottom tab bar on phones.
// Loaded before each page's own script so the page can still bind its buttons.
const ICONS = {
  stock: '<path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 7v10l9 4 9-4V7"/><path d="M12 11v10"/>',
  orders: '<path d="M6 2h12v20l-3-2-3 2-3-2-3 2z"/><path d="M9 7h6M9 11h6M9 15h4"/>',
  sell: '<path d="M3 4h2l2.4 11.2a1 1 0 0 0 1 .8h8.7a1 1 0 0 0 1-.8L20 8H6.2"/><circle cx="9" cy="20" r="1.3"/><circle cx="17" cy="20" r="1.3"/>',
  reports: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  team: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14.5c2.6 0 4.6 1.7 5.3 4.5"/>',
  shop: '<path d="M4 7h16l-1.5 12.5a2 2 0 0 1-2 1.5h-9a2 2 0 0 1-2-1.5z"/><path d="M8.5 7a3.5 3.5 0 0 1 7 0"/>',
  out: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4"/><path d="M10 16l-4-4 4-4M6 12h10"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

const LINKS = [
  ['stock', '/', 'Stock', ''],
  ['sell', '/sell.html', 'Sell', 'sell'],
  ['orders', '/orders.html', 'Orders', 'orders'],
  ['reports', '/reports.html', 'Dashboard', 'reports'],
  ['team', '/team.html', 'Team', ''],
];

const here = location.pathname === '/index.html' ? '/' : location.pathname;
const header = document.querySelector('.topbar');

const side = document.createElement('aside');
side.className = 'sidebar';
side.innerHTML = `
  <a class="brand" href="/"><span class="brand-mark">R</span><span><strong>Ronin</strong><small>Stock Manager</small></span></a>
  <nav class="side-nav" aria-label="Main">
    ${LINKS.map(([k, href, label, need]) => `<a href="${href}" ${need ? `data-needs="${need}"` : ''} ${href === here ? 'aria-current="page"' : ''}>${svg(k)}<span>${label}</span></a>`).join('')}
    <a href="/shop/" target="_blank" rel="noopener">${svg('shop')}<span>Open shop</span></a>
  </nav>
  <div class="side-foot"><div class="me" id="navMe"></div></div>`;

const tabs = document.createElement('nav');
tabs.className = 'tabbar';
tabs.setAttribute('aria-label', 'Main');
tabs.innerHTML = LINKS.map(([k, href, label, need]) => `<a href="${href}" ${need ? `data-needs="${need}"` : ''} ${href === here ? 'aria-current="page"' : ''}>${svg(k)}<span>${label}</span></a>`).join('');

document.body.prepend(side);
document.body.append(tabs);
document.body.classList.add('has-shell');

// Move the page's sign-out button into the sidebar (its click handler is bound by the page script).
if (header) {
  header.querySelector('.nav')?.querySelectorAll('a').forEach((a) => a.remove());
  const signOut = header.querySelector('#signOut, #signOutBtn');
  if (signOut) {
    signOut.className = 'side-out';
    signOut.innerHTML = `${svg('out')}<span>Sign out</span>`;
    side.querySelector('.side-foot').append(signOut);
    // Phones have no sidebar: a small sign-out in the top bar forwards to the real button.
    const m = document.createElement('button');
    m.type = 'button'; m.className = 'btn ghost mobile-out'; m.textContent = 'Sign out';
    m.addEventListener('click', () => signOut.click());
    (header.querySelector('.nav') || header).append(m);
  }
}

fetch('/api/auth/me').then((r) => r.json()).then(({ user }) => {
  if (!user) return;
  document.body.dataset.role = user.role; // shows admin-only parts
  // Hide what this person may not do (the server refuses it anyway).
  for (const [k, ok] of Object.entries(user.perms ?? {})) document.body.classList.toggle(`no-${k}`, !ok);
  const me = document.getElementById('navMe');
  const name = user.name || user.username || user.email;
  me.innerHTML = '';
  const av = document.createElement('span');
  av.className = 'me-av';
  av.textContent = name.slice(0, 1).toUpperCase();
  const t = document.createElement('span');
  t.innerHTML = '<strong></strong><small></small>';
  t.querySelector('strong').textContent = name;
  t.querySelector('small').textContent = user.role === 'admin' ? 'Admin' : 'Staff';
  me.append(av, t);
}).catch(() => {});

// The shop's backup PC saves a copy once a day (switched on in Team > Backup).
if (localStorage.getItem('backup-pc') === '1') import('/backup.js');

// ---- Live: every page refreshes when anyone saves something, and when the phone wakes up ----
// Pages listen for the "live-change" event; "live-status" says whether the connection is up.
{
  let t;
  const fire = () => { clearTimeout(t); t = setTimeout(() => window.dispatchEvent(new Event('live-change')), 400); };
  const status = (on) => window.dispatchEvent(new CustomEvent('live-status', { detail: on }));
  try {
    const es = new EventSource('/api/events'); // reconnects by itself if the line drops
    es.onopen = () => status(true);
    es.onerror = () => status(false);
    es.addEventListener('change', fire);
  } catch { /* very old browser: wake-up refresh below still works */ }
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (Date.now() - hiddenAt > 3000) fire(); // changes made while the screen was off
  });
  window.addEventListener('online', fire);
}

// Shop-wide display choices (date style, loyalty), kept for every page.
fetch('/api/store/display').then((r) => (r.ok ? r.json() : null)).then((d) => { if (d) localStorage.setItem('display', JSON.stringify(d)); }).catch(() => {});
