// JPEG画像をそのまま埋め込む軽量PDFライター（ライブラリ不要・省メモリ）
// 各ページ画像のPDF内の位置(index)も返すので、アプリ内リーダーはPDFから直接画像を切り出して表示できる。

export async function jpegInfo(blob) {
  const b = new Uint8Array(await blob.slice(0, Math.min(blob.size, 262144)).arrayBuffer());
  if (b[0] !== 0xFF || b[1] !== 0xD8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xFF) { i++; continue; }
    const m = b[i + 1];
    if (m === 0xFF) { i++; continue; }
    if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8], c: b[i + 9] };
    }
    i += 2 + len;
  }
  return null;
}

const hex4 = n => n.toString(16).toUpperCase().padStart(4, '0');
function pdfText(s) { // UTF-16BE の16進文字列（日本語タイトル用）
  let h = 'FEFF';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp > 0xFFFF) { const v = cp - 0x10000; h += hex4(0xD800 + (v >> 10)) + hex4(0xDC00 + (v & 0x3FF)); }
    else h += hex4(cp);
  }
  return `<${h}>`;
}

// pages: [{ blob(JPEG), w, h, c(色成分数) }]
export function buildPdf(pages, title) {
  const parts = []; const xref = []; let off = 0;
  const add = x => { parts.push(x); off += typeof x === 'string' ? x.length : (x.size ?? x.byteLength); };
  const obj = (n, body) => { xref[n] = off; add(`${n} 0 obj\n${body}\nendobj\n`); };

  add('%PDF-1.4\n');
  add(new Uint8Array([37, 226, 227, 207, 211, 10]));
  const n = pages.length;
  obj(1, '<</Type/Catalog/Pages 2 0 R>>');
  obj(2, `<</Type/Pages/Kids[${pages.map((_, i) => `${4 + 3 * i} 0 R`).join(' ')}]/Count ${n}>>`);
  obj(3, `<</Title ${pdfText(title)}/Creator ${pdfText('わたしの書架')}/Producer (shoka)>>`);

  const index = [];
  pages.forEach((p, i) => {
    const H = 842, W = Math.round(842 * p.w / p.h * 100) / 100;
    const pg = 4 + 3 * i, ct = pg + 1, im = pg + 2;
    obj(pg, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${W} ${H}]/Resources<</XObject<</Im0 ${im} 0 R>>>>/Contents ${ct} 0 R>>`);
    const cs = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
    obj(ct, `<</Length ${cs.length}>>\nstream\n${cs}\nendstream`);
    const space = p.c === 1 ? '/DeviceGray' : p.c === 4 ? '/DeviceCMYK' : '/DeviceRGB';
    xref[im] = off;
    add(`${im} 0 obj\n<</Type/XObject/Subtype/Image/Width ${p.w}/Height ${p.h}/ColorSpace${space}/BitsPerComponent 8/Filter/DCTDecode/Length ${p.blob.size}>>\nstream\n`);
    index.push({ o: off, l: p.blob.size, w: p.w, h: p.h });
    add(p.blob);
    add('\nendstream\nendobj\n');
  });

  const size = 4 + 3 * n, xo = off;
  let x = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let k = 1; k < size; k++) x += String(xref[k]).padStart(10, '0') + ' 00000 n \n';
  add(x + `trailer\n<</Size ${size}/Root 1 0 R/Info 3 0 R>>\nstartxref\n${xo}\n%%EOF\n`);
  return { blob: new Blob(parts, { type: 'application/pdf' }), index };
}
