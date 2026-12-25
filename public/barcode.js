// Draws a barcode as SVG: EAN-13 for 13-digit codes, otherwise Code 128.
const NS = 'http://www.w3.org/2000/svg';
const L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const R = L.map((c) => [...c].map((b) => (b === '1' ? '0' : '1')).join(''));
const G = R.map((c) => [...c].reverse().join(''));
const PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
function validEan(code) {
  if (!/^\d{13}$/.test(code)) return false;
  const sum = [...code.slice(0, 12)].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(code[12]);
}
function eanBits(code) {
  const p = PARITY[code[0]];
  let s = '101';
  for (let i = 1; i <= 6; i++) s += (p[i - 1] === 'L' ? L : G)[code[i]];
  s += '01010';
  for (let i = 7; i <= 12; i++) s += R[code[i]];
  return s + '101';
}
// Code 128 B patterns (bar/space widths), values 0..106
const C128 = '212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112'.split(' ');
function code128Bits(text) {
  const vals = [104, ...[...text].map((c) => c.charCodeAt(0) - 32)];
  const check = vals.reduce((n, v, i) => n + v * (i || 1), 0) % 103;
  let bits = '';
  for (const v of [...vals, check, 106]) [...C128[v]].forEach((w, i) => { bits += (i % 2 ? '0' : '1').repeat(Number(w)); });
  return bits;
}
export function barcodeSvg(code, { height = 40 } = {}) {
  code = String(code);
  const ean = validEan(code);
  const bits = ean ? eanBits(code) : code128Bits(code.replace(/[^\x20-\x7e]/g, ''));
  const quiet = 10, w = bits.length + quiet * 2;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${height + 11}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'bc');
  let d = '';
  for (let i = 0; i < bits.length; i++) if (bits[i] === '1') d += `M${i + quiet} 0h1v${height}h-1z`;
  const path = document.createElementNS(NS, 'path'); path.setAttribute('d', d); path.setAttribute('fill', '#000');
  const t = document.createElementNS(NS, 'text');
  t.setAttribute('x', w / 2); t.setAttribute('y', height + 10); t.setAttribute('text-anchor', 'middle');
  t.setAttribute('font-size', '10'); t.setAttribute('font-family', 'monospace'); t.textContent = code;
  svg.append(path, t);
  return svg;
}
