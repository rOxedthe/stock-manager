import { createApp } from './src/app.js';
import { loadConfig } from './src/config.js';
import { createUser } from './src/auth.js';

const config = loadConfig();
const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
const app = createApp({ dataDir: process.env.DATA_DIR || undefined, config });
const { db, tracker } = app.locals.ctx;

// First run: create the owner account from the environment, so there is a way to sign in.
const { n: userCount } = db.prepare('SELECT COUNT(*) n FROM users').get();
if (userCount === 0) {
  if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    await createUser(db, { email: process.env.ADMIN_EMAIL, username: process.env.ADMIN_USERNAME, name: 'Owner', password: process.env.ADMIN_PASSWORD, role: 'admin' });
    console.log(`Created admin account ${process.env.ADMIN_EMAIL}`);
  } else {
    console.warn('No users yet. Set ADMIN_EMAIL and ADMIN_PASSWORD (min 8 chars) and restart, or run: npm run create-user');
  }
}

const enabled = Object.values(app.locals.ctx.providers).filter((p) => p.enabled && !p.staffOnly).map((p) => p.id);
console.log(`Payment methods enabled: ${enabled.join(', ') || 'none'}`);
if (config.secureCookies === false && process.env.NODE_ENV === 'production') {
  console.warn('PUBLIC_URL is not https: payment providers and browser cameras need HTTPS in production.');
}

// Release stock held by unpaid orders whose payment window has passed (after re-checking with the provider).
const sweeper = setInterval(() => {
  app.locals.sweep().catch((e) => tracker.issue({ kind: 'server_error', message: `Expiry sweep failed: ${e.message}`, detail: e.stack }));
}, 60_000);
sweeper.unref();

// Automatic database backups: one at start-up, then every 6 hours (newest 14 kept in DATA_DIR/backups).
const doBackup = () => { try { app.locals.backup('auto'); } catch (e) { tracker.issue({ kind: 'server_error', message: `Backup failed: ${e.message}`, detail: e.stack }); } };
doBackup();
setInterval(doBackup, 6 * 3600_000).unref();

const server = app.listen(port, host, () => {
  console.log(`Stock Manager running on ${config.publicUrl} (port ${port})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => { app.locals.close(); process.exit(0); }));
}
process.on('unhandledRejection', (e) => tracker.issue({ kind: 'server_error', message: `Unhandled rejection: ${e?.message ?? e}`, detail: e?.stack ?? '' }));
