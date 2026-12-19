import { createApp } from './src/app.js';

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
const app = createApp({ dataDir: process.env.DATA_DIR || undefined });

const server = app.listen(port, host, () => {
  console.log(`Stock Manager running on http://localhost:${port}`);
  console.log('Camera access on a phone needs HTTPS (or localhost) - see README.');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => { app.locals.close(); process.exit(0); }));
}
