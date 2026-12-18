// 国立国会図書館のAPI
//  検索: NDLラボ「次世代デジタルライブラリー」 https://lab.ndl.go.jp/dl/api/book/search
//        keyword を複数渡すとAND検索（本文の全文検索）。f-title でタイトル検索。
//  画像: 国立国会図書館デジタルコレクション IIIF https://dl.ndl.go.jp/api/iiif/{pid}/manifest.json
const LAB = 'https://lab.ndl.go.jp/dl/api';
const IIIF = 'https://dl.ndl.go.jp/api/iiif';

export const ndlLink = id => `https://dl.ndl.go.jp/pid/${encodeURIComponent(id)}`;
const rid = p => 'R' + String(p).padStart(7, '0');
export const pageImage = (id, p, size = 1200) => `${IIIF}/${encodeURIComponent(id)}/${rid(p)}/full/${size},/0/default.jpg`;
// 1コマ目は撮影用の「始」の札であることが多いので、2コマ目を表紙代わりにする
export const coverImage = (id, size = 240, p = 2) => `${IIIF}/${encodeURIComponent(id)}/${rid(p)}/full/,${size}/0/default.jpg`;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, signal) {
  let last;
  for (let i = 0; i < 3; i++) {
    let r;
    try { r = await fetch(url, { signal }); }
    catch (e) { if (e.name === 'AbortError') throw e; last = e; await sleep(700 * (i + 1)); continue; }
    if (r.ok) return r.json();
    if (r.status === 429 || r.status >= 500) { last = new Error('HTTP ' + r.status); await sleep(900 * (i + 1)); continue; }
    throw new Error(r.status === 404 ? '見つかりませんでした' : '通信エラー（HTTP ' + r.status + '）');
  }
  throw new Error(navigator.onLine === false ? 'オフラインです' : '国会図書館のサーバーが混み合っています。少し待ってからもう一度お試しください。');
}

// "<em>将棋</em>の術語 &#x2F; (0013.jp2)" → { html: "<em>将棋</em>の術語", page: 13 }
function parseRef(s) {
  // 例: "第三 <em>江戸</em>趣味 &#x2F; 59 (0034.jp2)" … 59 は印刷されたページ番号、0034 がコマ番号
  //     "長壽<em>料理</em>百種&#x2F;20  (0015.jp2)" / "<em>江戶</em>實情 目錄  (0115.jp2)"（区切りなし）もある
  const m = String(s).match(/^([\s\S]*?)(?:\s*(?:\/|&#x2F;|&#47;)[^()\/<>]*?)?\s*\((\d+)\.jp2\)\s*$/);
  return m ? { html: m[1].trim(), page: +m[2] } : { html: String(s), page: 0 };
}

function norm(b) {
  return {
    id: String(b.id),
    title: b.title || '（無題）',
    volume: b.volume || '',
    author: b.responsibility || '',
    publisher: b.publisher || '',
    year: +b.publishyear || 0,
    published: b.published || '',
    ndc: b.ndc || '',
    pages: +b.page || 0,
    classic: !!b.isClassic,
    hits: (b.highlights || []).map(parseRef),
    toc: (b.index || []).map(parseRef).filter(x => x.html),
  };
}

export async function search({ keywords = [], title = '', from = 0, size = 20, sort = '', classic = '' }, signal) {
  const p = new URLSearchParams();
  keywords.filter(Boolean).forEach(k => p.append('keyword', k));
  if (title) p.set('f-title', title);
  if (sort) p.set('sort', sort);
  if (classic) p.set('f-isClassic', classic);
  p.set('size', size); p.set('from', from);
  const j = await getJSON(`${LAB}/book/search?${p}`, signal);
  const c = j.facets?.[0]?.counts;
  const total = c ? Object.values(c).reduce((a, b) => a + (+b || 0), 0) : (+j.hit || 0);
  return { total, hit: +j.hit || 0, list: (j.list || []).map(norm) };
}

export async function book(id, signal) {
  return norm(await getJSON(`${LAB}/book/${encodeURIComponent(id)}`, signal));
}

// IIIFマニフェスト → ページごとの画像サービスと元サイズ
export async function manifest(id, signal) {
  const j = await getJSON(`${IIIF}/${encodeURIComponent(id)}/manifest.json`, signal);
  const canv = j.sequences?.[0]?.canvases || [];
  const meta = Object.fromEntries((j.metadata || []).map(m => [m.label, m.value]));
  return {
    access: meta['Access Restrictions'] || '',
    pages: canv.map(c => {
      const r = c.images?.[0]?.resource || {};
      const base = r.service?.['@id'] || String(r['@id'] || '').replace(/\/full\/full\/0\/default\.jpg$/, '');
      return { base, w: +c.width || +r.width || 1000, h: +c.height || +r.height || 1400 };
    }),
  };
}

// 長辺 L px で取得するURL（このIIIFは "w," か ",h" 指定に対応）
export function sizedUrl(pg, L) {
  if (Math.max(pg.w, pg.h) <= L) return `${pg.base}/full/full/0/default.jpg`;
  return pg.w >= pg.h ? `${pg.base}/full/${L},/0/default.jpg` : `${pg.base}/full/,${L}/0/default.jpg`;
}

export async function fetchBlob(url, signal) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { signal });
      if (r.ok) return await r.blob();
      last = new Error('HTTP ' + r.status);
      if (r.status === 403 || r.status === 404) break;
    } catch (e) { if (e.name === 'AbortError') throw e; last = e; }
    await sleep(800 * (i + 1));
  }
  throw last || new Error('画像を取得できませんでした');
}
