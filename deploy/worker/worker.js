// Public front door: https://ronin-stock.oxclient.workers.dev -> the stock server (via Cloudflare Tunnel).
// ORIGIN (the tunnel URL) and PROXY_SECRET are set at deploy time by scripts/go-online.ps1.
export default {
  async fetch(request, env) {
    if (!env.ORIGIN) return new Response('Stock system is offline. Please try again shortly.', { status: 503 });
    const inUrl = new URL(request.url);
    const target = new URL(inUrl.pathname + inUrl.search, env.ORIGIN);
    const headers = new Headers(request.headers);
    headers.set('x-proxy-secret', env.PROXY_SECRET);
    headers.set('x-client-ip', request.headers.get('cf-connecting-ip') || '');
    headers.set('x-forwarded-host', inUrl.host);
    // Origin is passed through untouched: the server compares it with x-forwarded-host to block cross-site requests.
    let res;
    try {
      res = await fetch(target, {
        method: request.method, headers, redirect: 'manual',
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      });
    } catch {
      return new Response('Stock system is offline (the shop computer may be off). Please try again shortly.', { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (res.status === 530 || res.status === 1033) {
      return new Response('Stock system is offline (the shop computer may be off). Please try again shortly.', { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    // Keep redirects on the public address.
    const loc = res.headers.get('location');
    if (loc && loc.startsWith(env.ORIGIN)) {
      const h = new Headers(res.headers);
      h.set('location', loc.slice(env.ORIGIN.length) || '/');
      return new Response(res.body, { status: res.status, headers: h });
    }
    return res;
  },
};
