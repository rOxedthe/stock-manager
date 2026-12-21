// Small stand-in for iconv-lite (its Node stream hooks do not load on Cloudflare), using the built-in TextDecoder.
const ok = (enc) => { try { new TextDecoder(enc); return true; } catch { return false; } };
module.exports = {
  encodingExists: ok,
  decode: (buf, enc) => new TextDecoder(enc).decode(buf),
  getDecoder(enc) {
    if (!ok(enc)) throw new Error('Encoding not recognized: ' + enc);
    const d = new TextDecoder(enc);
    return { write: (b) => d.decode(b, { stream: true }), end: () => d.decode() };
  },
};
