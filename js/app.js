import * as DB from './db.js';
import * as NDL from './ndl.js';
import { jpegInfo, buildPdf } from './pdf.js';
import { parseQuestion, planQueries, EXAMPLES } from './nlq.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(k, d) { try { const v = localStorage.getItem('shoka.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('shoka.' + k, JSON.stringify(v)); } catch { /* 保存できなくても動く */ } },
};
const MB = n => (n / 1048576 >= 100 ? Math.round(n / 1048576) : (n / 1048576).toFixed(1)) + 'MB';
const GB = n => (n / 1073741824).toFixed(1) + 'GB';
const PER_PAGE = { low: 0.3, std: 0.6, high: 1.0 };
const LONG_EDGE = { low: 1400, std: 2000, high: 2800 };
const QLABEL = { low: '軽量', std: '標準', high: '高画質' };

// 検索結果のハイライト（<em>）だけを安全に残す
function hlHTML(raw) {
  const body = new DOMParser().parseFromString(`<body>${raw}</body>`, 'text/html').body;
  let out = '';
  for (const n of body.childNodes) out += n.nodeName === 'EM' ? `<mark>${esc(n.textContent)}</mark>` : esc(n.textContent);
  return out;
}
const plain = raw => new DOMParser().parseFromString(`<body>${raw}</body>`, 'text/html').body.textContent;
const metaLine = b => [b.author, b.publisher, b.year ? b.year + '年' : b.published, b.pages ? b.pages + 'コマ' : ''].filter(Boolean).join(' / ');

const S = {
  view: 'search', mode: LS.get('mode', 'ask'), results: [], from: 0, hit: 0, ctrl: null, terms: null,
  books: [], shelfIds: new Set(), downloads: new Map(), sheetId: null, sheetBook: null, shareFile: null,
  shelfView: LS.get('shelfView', 'grid'), shelfSort: LS.get('shelfSort', 'manual'), ndc: '', tag: '', filter: '',
  edit: false, sel: new Set(), covers: new Map(),
};

/* ---------------- 共通UI ---------------- */
function lockScroll() { document.body.classList.toggle('lock', !$('sheetWrap').hidden || !$('reader').hidden); }
let toastTimer;
function toast(msg, act, fn) {
  const t = $('toast');
  t.innerHTML = `<span>${esc(msg)}</span>${act ? `<button type="button">${esc(act)}</button>` : ''}`;
  if (act) t.querySelector('button').onclick = () => { t.hidden = true; fn(); };
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, act ? 7000 : 3500);
}
function ask(msg, { ok = 'OK', cancel = 'キャンセル', danger = false, input = null } = {}) {
  return new Promise(res => {
    const d = $('dlg');
    $('dlgMsg').textContent = msg;
    $('dlgExtra').innerHTML = input ? `<input id="dlgIn" type="${input.type || 'text'}" value="${esc(input.value ?? '')}" placeholder="${esc(input.placeholder || '')}" ${input.type === 'number' ? 'inputmode="numeric"' : ''}>` : '';
    $('dlgOk').textContent = ok;
    $('dlgOk').className = 'btn ' + (danger ? 'danger fill' : 'primary');
    $('dlgCancel').textContent = cancel;
    d.returnValue = '';
    d.onclose = () => { const yes = d.returnValue === 'ok'; res(input ? (yes ? $('dlgIn').value : null) : yes); };
    d.showModal();
    if (input) setTimeout(() => $('dlgIn')?.focus(), 60);
  });
}
function openSheet(html) {
  $('sheetBody').innerHTML = html;
  $('sheetWrap').hidden = false;
  $('sheetWrap').querySelector('.sheet').scrollTop = 0;
  lockScroll();
}
function closeSheet() {
  $('sheetWrap').hidden = true;
  S.sheetId = null; S.sheetBook = null; S.shareFile = null;
  lockScroll();
}
$('sheetWrap').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeSheet(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!$('reader').hidden) Reader.close(); else if (!$('sheetWrap').hidden) closeSheet();
});
document.addEventListener('error', e => {
  if (e.target.tagName === 'IMG' && e.target.classList.contains('thumb')) e.target.style.visibility = 'hidden';
}, true);

/* ---------------- タブ ---------------- */
const SUB = { search: '国立国会図書館デジタルコレクション・約35万冊から', settings: '画質・保存容量・使い方' };
function show(view) {
  S.view = view;
  document.body.dataset.view = view;
  for (const v of ['search', 'shelf', 'settings']) $('v-' + v).hidden = v !== view;
  document.querySelectorAll('#tabs button').forEach(b => {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  $('viewTitle').textContent = { search: 'さがす', shelf: '本棚', settings: '設定' }[view];
  if (view !== 'shelf') setEdit(false);
  if (view === 'shelf') renderShelf();
  if (view === 'settings') renderSettings();
  updateSub();
  window.scrollTo(0, 0);
}
function updateSub() {
  if (S.view === 'shelf') {
    const sum = S.books.reduce((a, b) => a + (b.size || 0), 0);
    $('viewSub').textContent = S.books.length ? `${S.books.length}冊・${MB(sum)}` : 'まだ本がありません';
  } else $('viewSub').textContent = SUB[S.view];
}
$('tabs').addEventListener('click', e => { const b = e.target.closest('button[data-view]'); if (b) show(b.dataset.view); });

/* ---------------- 検索 ---------------- */
const PH = {
  ask: '例：江戸の料理について書いてある本はない？',
  kw: '本文に出てくる言葉（空白で区切るとすべて含む）',
  title: '書名の一部（例：虎之巻）',
};
function setMode(m) {
  S.mode = m; LS.set('mode', m);
  document.querySelectorAll('#modeSeg button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
  $('q').placeholder = PH[m];
}
$('modeSeg').addEventListener('click', e => { const b = e.target.closest('button[data-mode]'); if (b) setMode(b.dataset.mode); });
$('sf').addEventListener('submit', e => { e.preventDefault(); $('q').blur(); runSearch(); });
$('more').addEventListener('click', () => runSearch(true));
$('examples').innerHTML = EXAMPLES.map(x => `<button type="button" class="chip">${esc(x)}</button>`).join('');
$('examples').addEventListener('click', e => {
  const b = e.target.closest('.chip'); if (!b) return;
  setMode('ask'); $('q').value = b.textContent; runSearch();
});
const setStatus = t => { $('status').textContent = t; };

async function runSearch(more = false, terms = null) {
  const q = $('q').value.trim();
  if (!q && !terms) return;
  S.ctrl?.abort();
  const ctrl = S.ctrl = new AbortController();
  if (!more) { S.from = 0; S.results = []; $('results').innerHTML = ''; }
  $('intro').hidden = true; $('more').hidden = true;
  setStatus('検索中…');
  const sort = $('sortSel').value, classic = $('classicSel').value;
  try {
    if (S.mode === 'ask') return await runAsk(q, sort, classic, ctrl.signal, terms);
    $('interp').hidden = true;
    const words = q.normalize('NFKC').split(/\s+/).filter(Boolean);
    const params = S.mode === 'kw' ? { keywords: words } : { title: q.normalize('NFKC') };
    const r = await NDL.search({ ...params, from: S.from, size: 20, sort, classic }, ctrl.signal);
    S.hit = r.hit; S.from += r.list.length;
    S.results.push(...r.list);
    renderResults(more ? r.list : S.results, more);
    if (S.results.length) {
      setStatus(`${r.total.toLocaleString()}件見つかりました` + (r.total > 10000 ? '（表示できるのは先頭の1万件まで）' : ''));
    } else {
      setStatus(S.mode === 'title' ? '見つかりませんでした。「本文キーワード」でも試してみてください。' : '見つかりませんでした。言葉を減らすか、昔の言い方（例：テニス→庭球）でも試してみてください。');
    }
    $('more').hidden = !r.list.length || S.from >= Math.min(r.hit, 10000);
  } catch (e) {
    if (e.name !== 'AbortError') setStatus(e.message || 'エラーが発生しました');
  }
}

async function runAsk(q, sort, classic, signal, given) {
  const terms = given || parseQuestion(q);
  S.terms = terms;
  renderInterp(terms);
  if (!terms.length) { setStatus('探したい内容を入力してください'); return; }
  const plan = planQueries(terms);
  const pool = new Map();
  let next = 0, done = 0;
  const worker = async () => {
    while (next < plan.length) {
      const p = plan[next++];
      try {
        const r = await NDL.search({ keywords: p.kws, size: 20, sort, classic }, signal);
        r.list.forEach((b, i) => {
          let e = pool.get(b.id);
          if (!e) { e = { b, s: 0, m: new Set(), all: false }; pool.set(b.id, e); }
          else {
            const seen = new Set(e.b.hits.map(h => h.page + h.html));
            e.b.hits = e.b.hits.concat(b.hits.filter(h => !seen.has(h.page + h.html))).slice(0, 6);
          }
          e.s += p.w * (1 + (20 - i) / 20) + Math.min(b.hits.length, 3) * 0.3;
          if (p.label === 'all') e.all = true;
          p.kws.forEach(k => e.m.add(k));
        });
      } catch (err) { if (err.name === 'AbortError') throw err; }
      done++;
      setStatus(`本文を検索中…（${done}/${plan.length}）`);
    }
  };
  await Promise.all([worker(), worker()]);
  let list = [...pool.values()].sort((a, b) => (b.all - a.all) || (b.s - a.s)).slice(0, 40);
  if (sort) {
    const dir = sort.endsWith('desc') ? -1 : 1;
    list.sort((a, b) => ((a.b.year || 9999) - (b.b.year || 9999)) * dir);
  }
  S.results = list.map(e => ({ ...e.b, matched: [...e.m], all: e.all }));
  renderResults(S.results);
  const allN = list.filter(e => e.all).length;
  setStatus(list.length
    ? (terms.length > 1 && !allN ? 'すべての語を含む本はありませんでした。一部の語を含む本を表示しています。' : `${list.length}冊の候補。黄色は本文中で語句が出てくる箇所です。`)
    : '候補が見つかりませんでした。下の語を外すか、言い方を変えてみてください。');
}

function renderInterp(terms) {
  const el = $('interp');
  el.hidden = false;
  el.innerHTML = `こう読み取って本文を探しました（タップで外せます）<div class="chips">${terms.map((t, i) =>
    `<button type="button" class="chip" data-i="${i}">${esc(t.word)}${t.variants.length > 1 ? ` <small>${esc(t.variants.join('・'))}</small>` : ''} <span class="x" aria-label="外す">×</span></button>`).join('')}</div>`;
}
$('interp').addEventListener('click', e => {
  const b = e.target.closest('.chip[data-i]'); if (!b || !S.terms) return;
  const terms = S.terms.filter((_, i) => i !== +b.dataset.i);
  if (terms.length) runSearch(false, terms);
});

function cardActions(b) {
  const st = S.downloads.get(b.id);
  if (st) return `<span class="have">保存中… ${st.done}/${st.total || '?'}</span><button class="btn" data-act="detail">進み具合</button>`;
  if (S.shelfIds.has(b.id)) return `<span class="have">本棚にあります</span><button class="btn" data-act="read">読む</button><button class="btn" data-act="detail">詳しく・目次</button>`;
  return `<button class="btn primary" data-act="detail">PDFで本棚へ</button><button class="btn" data-act="page" data-p="1">中を見る</button>`;
}
function resultCard(b) {
  const hits = b.hits.slice(0, 3).map(h =>
    `<li><button type="button" data-act="page" data-p="${h.page || 1}">${hlHTML(h.html)}${h.page ? `<span class="pg">${h.page}コマ目</span>` : ''}</button></li>`).join('');
  return `<li class="rcard" data-id="${esc(b.id)}">
    <img class="thumb" loading="lazy" alt="" src="${esc(NDL.coverImage(b.id, 240))}">
    <div>
      <h3 data-act="detail">${esc(b.title)}${b.volume ? ` <small>${esc(b.volume)}</small>` : ''}</h3>
      <div class="meta">${esc(metaLine(b))}${b.classic ? ' / 古典籍' : ''}</div>
      ${b.matched ? `<div class="matched">${b.matched.map(m => `<span>${esc(m)}</span>`).join('')}</div>` : ''}
      ${hits ? `<ul class="hits">${hits}</ul>` : ''}
      <div class="ractions">${cardActions(b)}</div>
    </div></li>`;
}
function renderResults(list, append = false) {
  const html = list.map(resultCard).join('');
  if (append) $('results').insertAdjacentHTML('beforeend', html); else $('results').innerHTML = html;
}
function refreshCard(id) {
  const card = document.querySelector(`.rcard[data-id="${CSS.escape(id)}"] .ractions`);
  const b = S.results.find(x => x.id === id);
  if (card && b) card.innerHTML = cardActions(b);
}
$('results').addEventListener('click', e => {
  const a = e.target.closest('[data-act]'); if (!a) return;
  const b = S.results.find(x => x.id === a.closest('.rcard')?.dataset.id); if (!b) return;
  if (a.dataset.act === 'detail') openDetail(b);
  else if (a.dataset.act === 'page') previewBook(b, +a.dataset.p || 1);
  else if (a.dataset.act === 'read') readBook(b.id);
});

/* ---------------- 本の詳細とダウンロード ---------------- */
function dlBox(b) {
  const st = S.downloads.get(b.id);
  if (st) {
    const pct = st.total ? Math.round(st.done / st.total * 100) : 0;
    return `<div class="dlbox"><strong>${esc(st.phase)}</strong>
      <div class="pbar"><span id="dlBar" style="width:${pct}%"></span></div>
      <div class="note" id="dlText">${st.done} / ${st.total || '?'}コマ・${MB(st.bytes)}</div>
      <p class="note">保存が終わるまで、この画面を開いたままにしてください（ほかのアプリに切り替えると止まることがあります）。</p>
      <button class="btn" data-a="cancel">中止する</button></div>`;
  }
  const have = S.books.find(x => x.id === b.id);
  const n = b.pages || 0;
  const q = LS.get('quality', 'std');
  return `${have ? `<div class="dlbox"><strong>本棚にあります</strong><div class="row"><button class="btn primary" data-a="read">読む</button></div><p class="note">別の範囲や画質で保存し直す場合は下から。</p></div><div style="height:10px"></div>` : ''}
    <div class="dlbox">
      <strong>${have ? '保存し直す' : 'PDFにして本棚に入れる'}</strong>
      <div class="radio"><label><input type="radio" name="rng" value="all" checked> 全部${n ? `（${n}コマ）` : ''}</label><label><input type="radio" name="rng" value="part"> 範囲を指定</label></div>
      <div class="row" id="rngRow" hidden><input type="number" id="rFrom" inputmode="numeric" min="1" ${n ? `max="${n}"` : ''} value="1"> 〜 <input type="number" id="rTo" inputmode="numeric" min="1" ${n ? `max="${n}"` : ''} value="${n || ''}"> コマ</div>
      <label class="line">画質
        <select id="dQ">${Object.entries(QLABEL).map(([k, v]) => `<option value="${k}" ${k === q ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <div class="note" id="est"></div>
      <button class="btn primary" data-a="dl">${have ? '保存し直す' : 'ダウンロードして本棚へ'}</button>
    </div>`;
}
function updateEstimate(b) {
  const est = $('est'); if (!est) return;
  const part = document.querySelector('input[name=rng][value=part]')?.checked;
  $('rngRow').hidden = !part;
  const n = part ? Math.max(0, (+$('rTo').value || 0) - (+$('rFrom').value || 1) + 1) : (b.pages || 0);
  est.textContent = n ? `${n}コマ・推定 約${Math.max(1, Math.round(n * PER_PAGE[$('dQ').value]))}MB` : '';
}
function renderDl(b) {
  const sec = $('dlSec'); if (!sec || S.sheetId !== b.id) return;
  sec.innerHTML = dlBox(b);
  updateEstimate(b);
}
function refreshDl(id) {
  refreshCard(id);
  if (S.sheetId !== id) return;
  const st = S.downloads.get(id);
  if (st && $('dlBar')) {
    $('dlBar').style.width = (st.total ? Math.round(st.done / st.total * 100) : 0) + '%';
    $('dlText').textContent = `${st.done} / ${st.total || '?'}コマ・${MB(st.bytes)}`;
    $('dlSec').querySelector('strong').textContent = st.phase;
  } else renderDl(S.sheetBook);
}

async function openDetail(b) {
  S.sheetId = b.id; S.sheetBook = b;
  const hits = (b.hits || []).map(h => `<li><button type="button" data-p="${h.page || 1}">${hlHTML(h.html)}${h.page ? `<span class="pg">${h.page}コマ目</span>` : ''}</button></li>`).join('');
  openSheet(`
    <div class="dhead">
      <img class="thumb" alt="" src="${esc(NDL.coverImage(b.id, 320))}">
      <div>
        <h2 id="sheetTitle">${esc(b.title)}</h2>
        ${b.volume ? `<div class="meta">${esc(b.volume)}</div>` : ''}
        <div class="meta">${esc(metaLine(b))}</div>
        ${b.ndc ? `<div class="meta">分類 ${esc(b.ndc)}</div>` : ''}
        <p class="note"><a href="${esc(NDL.ndlLink(b.id))}" target="_blank" rel="noopener">デジタルコレクションで見る</a></p>
        <button class="btn" data-p="1">中を見る</button>
      </div>
    </div>
    <div class="dsec" id="dlSec"></div>
    ${hits ? `<div class="dsec"><h3>本文に出てくる箇所</h3><ul class="hits">${hits}</ul></div>` : ''}
    <div class="dsec"><h3>目次</h3><div id="tocBox" class="note">読み込み中…</div></div>`);
  renderDl(b);
  try {
    const d = await NDL.book(b.id);
    if (S.sheetId !== b.id) return;
    if (!b.pages && d.pages) { b.pages = d.pages; if (!S.downloads.has(b.id)) renderDl(b); }
    $('tocBox').outerHTML = d.toc.length
      ? `<ul class="toc">${d.toc.map(t => `<li><button type="button" data-p="${t.page || 1}"><span>${hlHTML(t.html)}</span><span class="pg">${t.page ? t.page + 'コマ' : ''}</span></button></li>`).join('')}</ul>`
      : '<p class="note">目次の情報はありません。「中を見る」でページをめくれます。</p>';
  } catch { if ($('tocBox')) $('tocBox').textContent = '目次を取得できませんでした。'; }
}

$('sheetBody').addEventListener('change', e => { if (S.sheetBook && !S.sheetBook.local && e.target.closest('.dlbox')) updateEstimate(S.sheetBook); });
$('sheetBody').addEventListener('input', e => { if (S.sheetBook && !S.sheetBook.local && e.target.type === 'number') updateEstimate(S.sheetBook); });
$('sheetBody').addEventListener('click', async e => {
  const b = S.sheetBook; if (!b) return;
  const p = e.target.closest('[data-p]');
  if (p) { previewBook(b, +p.dataset.p || 1); return; }
  const a = e.target.closest('[data-a]'); if (!a) return;
  const act = a.dataset.a;
  if (act === 'dl') {
    const part = document.querySelector('input[name=rng][value=part]').checked;
    const quality = $('dQ').value; LS.set('quality', quality);
    startDownload(b, part ? { from: +$('rFrom').value || 1, to: +$('rTo').value || 0, quality } : { from: 1, to: 0, quality });
  } else if (act === 'cancel') S.downloads.get(b.id)?.ctrl.abort();
  else if (act === 'read') readBook(b.id);
  else if (act === 'share') sharePdf(b);
  else if (act === 'tags') tagEditor(b);
  else if (act === 'del') { closeSheet(); deleteBooks([b.id]); }
  else if (act === 'saveTags') saveTags(b);
});

function nextOrder() { return S.books.reduce((m, b) => Math.min(m, b.order ?? 0), 0) - 1; }

async function startDownload(b, { from, to, quality }) {
  if (S.downloads.has(b.id)) return;
  const ctrl = new AbortController();
  const st = { done: 0, total: 0, bytes: 0, ctrl, phase: '準備中…' };
  S.downloads.set(b.id, st);
  refreshDl(b.id); updateBadge();
  let lock = null;
  try { lock = await navigator.wakeLock?.request('screen'); } catch { /* 画面ロック防止は任意 */ }
  try {
    const m = await NDL.manifest(b.id, ctrl.signal);
    if (!m.pages.length) throw new Error('この資料は画像を取得できません');
    const N = m.pages.length;
    from = Math.max(1, Math.min(from || 1, N));
    to = Math.max(from, Math.min(to || N, N));
    const sel = m.pages.slice(from - 1, to);
    st.total = sel.length; st.phase = '画像を取得中';
    refreshDl(b.id);
    const L = LONG_EDGE[quality] || 2000;
    const out = new Array(sel.length);
    let next = 0;
    const worker = async () => {
      while (next < sel.length) {
        const k = next++;
        const blob = await NDL.fetchBlob(NDL.sizedUrl(sel[k], L), ctrl.signal);
        const info = await jpegInfo(blob);
        if (!info) throw new Error('画像の形式に対応していません');
        out[k] = { blob, ...info };
        st.done++; st.bytes += blob.size;
        refreshDl(b.id);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    st.phase = 'PDFを作成中'; refreshDl(b.id);
    let cover = null;
    try { cover = await NDL.fetchBlob(NDL.sizedUrl(m.pages[Math.min(1, N - 1)], 480), ctrl.signal); } catch { /* 表紙なしでも保存する */ }
    const title = b.title + (b.volume ? ' ' + b.volume : '');
    const { blob, index } = buildPdf(out, title);
    const old = S.books.find(x => x.id === b.id);
    const rec = {
      id: b.id, title: b.title, volume: b.volume, author: b.author, publisher: b.publisher, year: b.year, published: b.published,
      ndc: b.ndc, classic: b.classic, totalPages: N, range: [from, to], quality, size: blob.size, pages: index, cover,
      addedAt: old?.addedAt || Date.now(), order: old?.order ?? nextOrder(), tags: old?.tags || [], lastPage: 0,
    };
    await DB.saveBookWithFile(rec, blob);
    dropCover(b.id);
    navigator.storage?.persist?.().catch(() => {});
    await loadShelf();
    toast(`『${b.title}』を本棚に入れました（${MB(blob.size)}）`, '読む', () => readBook(b.id));
  } catch (e) {
    if (e.name === 'AbortError') toast('ダウンロードを中止しました');
    else toast('保存できませんでした：' + (e.message || e));
  } finally {
    S.downloads.delete(b.id);
    try { await lock?.release(); } catch { /* 無視 */ }
    refreshDl(b.id); updateBadge();
  }
}
function updateBadge() {
  const n = S.downloads.size, el = $('shelfBadge');
  el.hidden = !n; el.textContent = n;
}

/* ---------------- リーダー（IIIF プレビュー / 保存済みPDF） ---------------- */
const Reader = (() => {
  let io, io2, urls, release, cur = 0, total = 0, onPage, label;
  const box = $('rPages');
  function goto(i) { box.children[i]?.scrollIntoView({ block: 'start' }); }
  function open(o) {
    close(true);
    $('reader').hidden = false; lockScroll();
    $('reader').classList.remove('zoom'); $('rZoom').textContent = '拡大';
    $('rTitle').textContent = o.title;
    total = o.pages.length; release = o.release; onPage = o.onPage; label = o.label || (i => i + 1);
    $('rCover').hidden = !o.onCover;
    $('rCover').onclick = () => o.onCover?.(cur);
    urls = new Map();
    box.innerHTML = o.pages.map((p, i) => `<div class="rpage" data-i="${i}" style="aspect-ratio:${p.w}/${p.h}"><span class="no">${label(i)}</span></div>`).join('');
    $('rSlider').max = total; $('rSlider').value = (o.start || 0) + 1;
    $('rPage').textContent = `${(o.start || 0) + 1} / ${total}`;
    io = new IntersectionObserver(ents => {
      for (const e of ents) {
        const el = e.target, i = +el.dataset.i;
        if (e.isIntersecting && !urls.has(i)) {
          urls.set(i, null);
          Promise.resolve(o.src(i)).then(u => {
            if (!urls.has(i)) { release?.(u); return; }
            urls.set(i, u);
            const img = new Image(); img.alt = ''; img.decoding = 'async'; img.src = u;
            el.prepend(img);
          }).catch(() => { el.querySelector('.no').textContent = `${label(i)}（読み込めませんでした）`; });
        } else if (!e.isIntersecting && urls.has(i)) {
          const u = urls.get(i); urls.delete(i);
          el.querySelector('img')?.remove();
          if (u) release?.(u);
        }
      }
    }, { root: box, rootMargin: '1800px 0px' });
    io2 = new IntersectionObserver(ents => {
      for (const e of ents) if (e.isIntersecting) {
        cur = +e.target.dataset.i;
        $('rPage').textContent = `${cur + 1} / ${total}`;
        $('rSlider').value = cur + 1;
        onPage?.(cur);
      }
    }, { root: box, rootMargin: '-45% 0px -45% 0px' });
    box.querySelectorAll('.rpage').forEach(el => { io.observe(el); io2.observe(el); });
    requestAnimationFrame(() => goto(o.start || 0));
  }
  function close(quiet) {
    io?.disconnect(); io2?.disconnect();
    urls?.forEach(u => u && release?.(u)); urls?.clear();
    box.innerHTML = '';
    if (!quiet) { $('reader').hidden = true; lockScroll(); }
  }
  $('rClose').onclick = () => close();
  $('rZoom').onclick = () => {
    const z = $('reader').classList.toggle('zoom');
    $('rZoom').textContent = z ? '全体' : '拡大';
    requestAnimationFrame(() => goto(cur));
  };
  let slideRaf;
  $('rSlider').addEventListener('input', () => { cancelAnimationFrame(slideRaf); slideRaf = requestAnimationFrame(() => goto(+$('rSlider').value - 1)); });
  $('rPage').onclick = async () => {
    const v = await ask(`何ページ目へ移動しますか？（1〜${total}）`, { ok: '移動', input: { type: 'number', value: cur + 1 } });
    if (v) goto(Math.max(0, Math.min(total - 1, (+v || 1) - 1)));
  };
  return { open, close };
})();

async function previewBook(b, page) {
  toast('ページを読み込み中…');
  try {
    const m = await NDL.manifest(b.id);
    if (!m.pages.length) throw new Error('画像がありません');
    $('toast').hidden = true;
    Reader.open({
      title: b.title, pages: m.pages, start: Math.min(m.pages.length, Math.max(1, page)) - 1,
      src: i => NDL.sizedUrl(m.pages[i], 1600), label: i => `${i + 1}コマ`,
    });
  } catch (e) { toast('ページを表示できませんでした：' + (e.message || e)); }
}

async function readBook(id) {
  const b = S.books.find(x => x.id === id);
  const blob = b && await DB.getFile(id);
  if (!blob) { toast('PDFが見つかりませんでした'); return; }
  closeSheet();
  let t;
  Reader.open({
    title: b.title, pages: b.pages, start: Math.min(b.lastPage || 0, b.pages.length - 1),
    src: i => URL.createObjectURL(blob.slice(b.pages[i].o, b.pages[i].o + b.pages[i].l, 'image/jpeg')),
    release: u => URL.revokeObjectURL(u),
    label: i => `${b.range[0] + i}コマ`,
    onPage: i => { clearTimeout(t); t = setTimeout(() => { b.lastPage = i; DB.putBooks([b]).catch(() => {}); }, 800); },
    onCover: async i => {
      try {
        b.cover = await shrink(blob.slice(b.pages[i].o, b.pages[i].o + b.pages[i].l, 'image/jpeg'), 480);
        await DB.putBooks([b]);
        dropCover(b.id); renderShelf();
        toast(`${b.range[0] + i}コマ目を表紙にしました`);
      } catch { toast('表紙を変更できませんでした'); }
    },
  });
}
// 表紙用に縮小（長辺 L px）
async function shrink(blob, L) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(1, L / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  } finally { URL.revokeObjectURL(url); }
}

/* ---------------- 本棚 ---------------- */
async function loadShelf() {
  try { S.books = await DB.allBooks(); } catch { S.books = []; toast('本棚を読み込めませんでした（プライベートブラウズでは保存できません）'); }
  S.shelfIds = new Set(S.books.map(b => b.id));
  if (S.view === 'shelf') renderShelf();
  updateSub();
  S.results.forEach(r => refreshCard(r.id));
}
function coverURL(b) {
  if (!b.cover) return '';
  if (!S.covers.has(b.id)) S.covers.set(b.id, URL.createObjectURL(b.cover));
  return S.covers.get(b.id);
}
function dropCover(id) { const u = S.covers.get(id); if (u) URL.revokeObjectURL(u); S.covers.delete(id); }
const ndcOf = b => String(b.ndc || '').replace(/^\D+/, '');
const coll = new Intl.Collator('ja');

function shelfList() {
  let L = S.books.slice();
  const f = S.filter.trim().toLowerCase();
  if (f) L = L.filter(b => [b.title, b.volume, b.author, b.publisher, (b.tags || []).join(' ')].join(' ').toLowerCase().includes(f));
  if (S.tag) L = L.filter(b => (b.tags || []).includes(S.tag));
  if (S.ndc) L = L.filter(b => (S.ndc === '-' ? !/^\d/.test(ndcOf(b)) : ndcOf(b).startsWith(S.ndc)));
  const y = b => b.year || 9999;
  const sorts = {
    manual: (a, b) => (a.order ?? 0) - (b.order ?? 0),
    'added-desc': (a, b) => b.addedAt - a.addedAt,
    'added-asc': (a, b) => a.addedAt - b.addedAt,
    title: (a, b) => coll.compare(a.title, b.title),
    author: (a, b) => coll.compare(a.author || '～', b.author || '～'),
    'year-asc': (a, b) => y(a) - y(b),
    'year-desc': (a, b) => (b.year || 0) - (a.year || 0),
  };
  return L.sort(sorts[S.shelfSort] || sorts.manual);
}
const ICON_LIST = '<svg viewBox="0 0 24 24"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>';
const ICON_GRID = '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/></svg>';

function renderShelf() {
  $('ssort').value = S.shelfSort;
  $('vtoggle').innerHTML = S.shelfView === 'grid' ? ICON_LIST : ICON_GRID;
  $('vtoggle').setAttribute('aria-label', S.shelfView === 'grid' ? 'リスト表示にする' : '棚表示にする');
  const tags = [...new Set(S.books.flatMap(b => b.tags || []))].sort(coll.compare);
  if (S.tag && !tags.includes(S.tag)) S.tag = '';
  $('tagChips').hidden = !tags.length;
  $('tagChips').innerHTML = [['', 'すべて'], ...tags.map(t => [t, '#' + t])]
    .map(([v, l]) => `<button type="button" class="chip" data-tag="${esc(v)}" aria-pressed="${S.tag === v}">${esc(l)}</button>`).join('');

  const L = shelfList();
  const el = $('shelf');
  if (!S.books.length) {
    el.innerHTML = `<div class="empty"><h2>本棚はまだ空です</h2><p>「さがす」で本を見つけて「PDFで本棚へ」を押すと、ここに並びます。</p><button class="btn primary" id="goSearch">本をさがす</button></div>`;
    $('goSearch').onclick = () => show('search');
    return;
  }
  if (!L.length) { el.innerHTML = '<div class="empty"><p>条件に合う本がありません。</p></div>'; return; }
  const selMark = b => (S.edit ? `<span class="selmark">${S.sel.has(b.id) ? '✓' : ''}</span>` : '');
  if (S.shelfView === 'grid') {
    const w = el.clientWidth || 360;
    const cols = Math.max(3, Math.min(7, Math.floor((w - 24 + 14) / 124)));
    const rows = [];
    for (let i = 0; i < L.length; i += cols) rows.push(L.slice(i, i + cols));
    el.innerHTML = `<div class="shelf-wall">${rows.map(r => `<div class="shelf-row" style="--cols:${cols}">${r.map(b => {
      const u = coverURL(b);
      const read = b.lastPage && b.pages?.length ? Math.min(1, (b.lastPage + 1) / b.pages.length) : 0;
      return `<button type="button" class="book ${S.sel.has(b.id) ? 'sel' : ''}" data-id="${esc(b.id)}" aria-label="${esc(b.title)}">
        <div class="cover">${u ? `<img alt="" src="${u}">` : `<span class="ph">${esc(b.title)}</span>`}</div>
        ${read ? `<span class="prog" style="transform:scaleX(${read})"></span>` : ''}
        <span class="cap">${esc(b.title)}</span>${selMark(b)}</button>`;
    }).join('')}</div>`).join('')}</div>`;
  } else {
    const drag = S.shelfSort === 'manual' && !S.edit;
    el.innerHTML = `<ul class="list" id="slist">${L.map(b => {
      const u = coverURL(b);
      return `<li class="litem ${S.sel.has(b.id) ? 'sel' : ''}" data-id="${esc(b.id)}">
        ${S.edit ? '<span class="chk">✓</span>' : '<span></span>'}
        <div class="cover">${u ? `<img alt="" src="${u}">` : ''}</div>
        <div><div class="t">${esc(b.title)}${b.volume ? ` <small>${esc(b.volume)}</small>` : ''}</div>
          <div class="meta">${esc([b.author, b.year ? b.year + '年' : '', MB(b.size || 0)].filter(Boolean).join(' / '))}</div>
          ${(b.tags || []).length ? `<div class="tagline">${b.tags.map(t => `<span>#${esc(t)}</span>`).join('')}</div>` : ''}</div>
        ${drag ? `<button type="button" class="handle" aria-label="ドラッグして並べ替え"><svg viewBox="0 0 24 24"><path d="M5 8h14M5 12h14M5 16h14"/></svg></button>` : '<span></span>'}
      </li>`;
    }).join('')}</ul>${drag ? '<p class="note">右端の ≡ をドラッグすると並べ替えられます。</p>' : (S.shelfSort !== 'manual' ? '<p class="note">並び順を「手動の並び」にすると、ドラッグで並べ替えられます。</p>' : '')}`;
  }
}
$('ssort').addEventListener('change', () => { S.shelfSort = $('ssort').value; LS.set('shelfSort', S.shelfSort); renderShelf(); });
$('sndc').addEventListener('change', () => { S.ndc = $('sndc').value; renderShelf(); });
$('sfilter').addEventListener('input', () => { S.filter = $('sfilter').value; renderShelf(); });
$('vtoggle').addEventListener('click', () => { S.shelfView = S.shelfView === 'grid' ? 'list' : 'grid'; LS.set('shelfView', S.shelfView); renderShelf(); });
$('tagChips').addEventListener('click', e => { const c = e.target.closest('[data-tag]'); if (c) { S.tag = c.dataset.tag; renderShelf(); } });
let shelfW = 0;
const shelfRO = new ResizeObserver(ents => {
  const w = Math.round(ents[0].contentRect.width);
  if (w === shelfW) return;
  shelfW = w;
  if (S.view === 'shelf' && S.shelfView === 'grid') renderShelf();
});
shelfRO.observe($('shelf'));

function setEdit(on) {
  S.edit = on; S.sel.clear();
  $('editBtn').textContent = on ? '完了' : '選択';
  $('editbar').hidden = !on;
  updateSel();
  if (S.view === 'shelf') renderShelf();
}
function updateSel() { $('selCount').textContent = `${S.sel.size}冊選択`; }
$('editBtn').addEventListener('click', () => setEdit(!S.edit));
$('selAll').addEventListener('click', () => {
  const ids = shelfList().map(b => b.id);
  const all = ids.every(id => S.sel.has(id));
  ids.forEach(id => (all ? S.sel.delete(id) : S.sel.add(id)));
  updateSel(); renderShelf();
});
$('selDel').addEventListener('click', () => { if (S.sel.size) deleteBooks([...S.sel]); });
$('selTag').addEventListener('click', async () => {
  if (!S.sel.size) return;
  const v = await ask(`選択した${S.sel.size}冊にタグを付けます。\n複数のときは「、」で区切ってください。`, { ok: '付ける', input: { placeholder: '例：料理、資料用' } });
  const tags = splitTags(v || '');
  if (!tags.length) return;
  const list = S.books.filter(b => S.sel.has(b.id));
  list.forEach(b => { b.tags = [...new Set([...(b.tags || []), ...tags])]; });
  await DB.putBooks(list);
  setEdit(false); renderShelf();
  toast(`${list.length}冊にタグを付けました`);
});

$('shelf').addEventListener('click', e => {
  if (e.target.closest('.handle')) return;
  const it = e.target.closest('[data-id]'); if (!it) return;
  const id = it.dataset.id;
  if (S.edit) {
    if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
    it.classList.toggle('sel', S.sel.has(id));
    const m = it.querySelector('.selmark'); if (m) m.textContent = S.sel.has(id) ? '✓' : '';
    updateSel();
  } else openBookSheet(id);
});

// ドラッグで並べ替え（リスト表示・手動の並び）
$('shelf').addEventListener('pointerdown', e => {
  const h = e.target.closest('.handle'); if (!h) return;
  e.preventDefault();
  const li = h.closest('.litem'), list = li.parentElement;
  h.setPointerCapture(e.pointerId);
  li.classList.add('dragging');
  let start = e.clientY + window.scrollY;
  const gap = 8;
  const move = ev => {
    const y = ev.clientY + window.scrollY;
    li.style.transform = `translateY(${y - start}px)`;
    const r = li.getBoundingClientRect(), mid = r.top + r.height / 2;
    const next = li.nextElementSibling, prev = li.previousElementSibling;
    if (next) {
      const nr = next.getBoundingClientRect();
      if (mid > nr.top + nr.height / 2) { list.insertBefore(next, li); start += nr.height + gap; li.style.transform = `translateY(${y - start}px)`; }
    }
    if (prev) {
      const pr = prev.getBoundingClientRect();
      if (mid < pr.top + pr.height / 2) { list.insertBefore(li, prev); start -= pr.height + gap; li.style.transform = `translateY(${y - start}px)`; }
    }
    if (ev.clientY < 90) window.scrollBy(0, -14);
    else if (ev.clientY > innerHeight - 140) window.scrollBy(0, 14);
  };
  const up = () => {
    li.classList.remove('dragging'); li.style.transform = '';
    h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up);
    const ids = [...list.children].map(x => x.dataset.id);
    const items = ids.map(id => S.books.find(b => b.id === id));
    const orders = items.map(b => b.order ?? 0).sort((a, b) => a - b);
    const changed = [];
    items.forEach((b, i) => { if (b.order !== orders[i]) { b.order = orders[i]; changed.push(b); } });
    if (changed.length) DB.putBooks(changed).catch(() => toast('並び順を保存できませんでした'));
  };
  h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
});

function openBookSheet(id) {
  const b = S.books.find(x => x.id === id); if (!b) return;
  S.sheetId = null; S.sheetBook = { ...b, local: true }; S.shareFile = null;
  const u = coverURL(b);
  const full = b.range[0] === 1 && b.range[1] === b.totalPages;
  openSheet(`
    <div class="dhead">
      ${u ? `<img class="thumb" alt="" src="${u}">` : '<div class="thumb"></div>'}
      <div>
        <h2 id="sheetTitle">${esc(b.title)}</h2>
        ${b.volume ? `<div class="meta">${esc(b.volume)}</div>` : ''}
        <div class="meta">${esc([b.author, b.publisher, b.year ? b.year + '年' : b.published].filter(Boolean).join(' / '))}</div>
        <div class="meta">${full ? `全${b.totalPages}コマ` : `${b.range[0]}〜${b.range[1]}コマ（全${b.totalPages}）`}・${MB(b.size)}・${QLABEL[b.quality] || ''}</div>
        <div class="meta">${new Date(b.addedAt).toLocaleDateString('ja-JP')} に追加</div>
        ${(b.tags || []).length ? `<div class="tagline">${b.tags.map(t => `<span>#${esc(t)}</span>`).join('')}</div>` : ''}
      </div>
    </div>
    <div class="actlist">
      <button class="btn primary" data-a="read">${b.lastPage ? `続きから読む（${b.lastPage + 1}ページ目）` : '読む'}</button>
      <button class="btn" data-a="share">PDFを「ファイル」に保存・共有</button>
      <button class="btn" data-a="tags">タグを編集</button>
      <div id="tagEditor"></div>
      <a class="btn" href="${esc(NDL.ndlLink(b.id))}" target="_blank" rel="noopener">デジタルコレクションで見る</a>
      <button class="btn danger" data-a="del">本棚から削除</button>
    </div>`);
  DB.getFile(id).then(blob => {
    if (blob && S.sheetBook?.id === id) S.shareFile = new File([blob], `${(b.title + (b.volume ? ' ' + b.volume : '')).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80)}.pdf`, { type: 'application/pdf' });
  });
}

async function sharePdf(b) {
  const f = S.shareFile;
  if (!f) { toast('準備中です。もう一度押してください'); return; }
  if (navigator.canShare?.({ files: [f] })) {
    try { await navigator.share({ files: [f], title: b.title }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(f);
  const a = document.createElement('a');
  a.href = url; a.download = f.name; a.target = '_blank'; a.rel = 'noopener';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const splitTags = s => [...new Set(String(s).split(/[、,，\s#＃]+/).map(t => t.trim()).filter(Boolean))].slice(0, 20);
function tagEditor(b) {
  const all = [...new Set(S.books.flatMap(x => x.tags || []))].sort(coll.compare);
  const cur = S.books.find(x => x.id === b.id)?.tags || [];
  $('tagEditor').innerHTML = `<div class="dlbox">
    ${all.length ? `<div class="chips">${all.map(t => `<button type="button" class="chip" data-t="${esc(t)}" aria-pressed="${cur.includes(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
    <div class="tagedit"><input id="tagIn" placeholder="新しいタグ（「、」で区切る）"><button class="btn primary" data-a="saveTags">保存</button></div></div>`;
  $('tagEditor').querySelectorAll('[data-t]').forEach(c => { c.onclick = () => c.setAttribute('aria-pressed', String(c.getAttribute('aria-pressed') !== 'true')); });
}
async function saveTags(b) {
  const rec = S.books.find(x => x.id === b.id); if (!rec) return;
  const picked = [...$('tagEditor').querySelectorAll('[data-t][aria-pressed=true]')].map(c => c.dataset.t);
  rec.tags = [...new Set([...picked, ...splitTags($('tagIn').value)])];
  await DB.putBooks([rec]);
  toast('タグを保存しました');
  openBookSheet(rec.id);
  renderShelf();
}

async function deleteBooks(ids) {
  const list = S.books.filter(b => ids.includes(b.id));
  if (!list.length) return;
  const msg = list.length === 1 ? `『${list[0].title}』を本棚から削除しますか？\nこの端末に保存したPDFも消えます。` : `${list.length}冊を本棚から削除しますか？\nこの端末に保存したPDFも消えます。`;
  if (!await ask(msg, { ok: '削除', danger: true })) return;
  const backup = await Promise.all(list.map(async b => ({ b, f: await DB.getFile(b.id).catch(() => null) })));
  await DB.deleteBooks(ids);
  ids.forEach(dropCover);
  setEdit(false);
  await loadShelf();
  toast(`${list.length}冊を削除しました`, '元に戻す', async () => {
    for (const { b, f } of backup) if (f) await DB.saveBookWithFile(b, f);
    await loadShelf();
  });
}

/* ---------------- 設定 ---------------- */
$('defQuality').addEventListener('change', () => LS.set('quality', $('defQuality').value));
$('persistBtn').addEventListener('click', async () => {
  const ok = await navigator.storage?.persist?.().catch(() => false);
  toast(ok ? '消えにくい設定にしました' : 'ブラウザに許可されませんでした。ホーム画面に追加してから試してください。');
  renderSettings();
});
$('wipeBtn').addEventListener('click', async () => {
  if (!S.books.length) return;
  if (!await ask(`本棚の${S.books.length}冊とPDFをすべて削除します。元に戻せません。`, { ok: 'すべて削除', danger: true })) return;
  await DB.clearAll();
  [...S.covers.keys()].forEach(dropCover);
  await loadShelf(); renderSettings();
  toast('本棚を空にしました');
});
async function renderSettings() {
  $('defQuality').value = LS.get('quality', 'std');
  const est = await navigator.storage?.estimate?.().catch(() => null);
  if (est && est.quota) {
    $('useBar').style.width = Math.min(100, est.usage / est.quota * 100) + '%';
    $('useText').textContent = `${MB(est.usage)} 使用中 ／ 使える目安 ${GB(est.quota)}`;
  } else $('useText').textContent = 'この端末では容量を確認できません。';
  const persisted = await navigator.storage?.persisted?.().catch(() => false);
  $('persistText').textContent = persisted ? '✓ 本棚のデータは消えにくい設定になっています。' : '端末の空き容量が少ないときなどに、ブラウザがデータを削除することがあります。';
  $('persistBtn').hidden = !!persisted || !navigator.storage?.persist;
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  $('installCard').hidden = standalone;
  const sum = S.books.reduce((a, b) => a + (b.size || 0), 0);
  $('shelfStat').textContent = `${S.books.length}冊・PDF合計 ${MB(sum)}`;
  $('wipeBtn').disabled = !S.books.length;
}

/* ---------------- 起動 ---------------- */
setMode(S.mode);
show('search');
loadShelf();
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
