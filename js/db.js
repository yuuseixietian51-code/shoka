// 本棚データ（IndexedDB）
// books: 本の情報（表紙の小さな画像を含む） / files: PDF本体（一覧表示では読み込まない）
const NAME = 'shoka', VER = 1;
let dbp = null;

function open() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = t => new Promise((res, rej) => {
  t.oncomplete = () => res();
  t.onerror = t.onabort = () => rej(t.error || new Error('保存できませんでした（容量不足の可能性があります）'));
});

export async function allBooks() {
  const d = await open();
  return req(d.transaction('books').objectStore('books').getAll());
}
export async function getBook(id) {
  const d = await open();
  return req(d.transaction('books').objectStore('books').get(id));
}
export async function putBooks(list) {
  const d = await open();
  const t = d.transaction('books', 'readwrite');
  const s = t.objectStore('books');
  list.forEach(b => s.put(b));
  return done(t);
}
export async function saveBookWithFile(book, blob) {
  const d = await open();
  const t = d.transaction(['books', 'files'], 'readwrite');
  t.objectStore('books').put(book);
  t.objectStore('files').put({ id: book.id, blob });
  return done(t);
}
export async function getFile(id) {
  const d = await open();
  const r = await req(d.transaction('files').objectStore('files').get(id));
  return r ? r.blob : null;
}
export async function deleteBooks(ids) {
  const d = await open();
  const t = d.transaction(['books', 'files'], 'readwrite');
  ids.forEach(id => { t.objectStore('books').delete(id); t.objectStore('files').delete(id); });
  return done(t);
}
export async function clearAll() {
  const d = await open();
  const t = d.transaction(['books', 'files'], 'readwrite');
  t.objectStore('books').clear(); t.objectStore('files').clear();
  return done(t);
}
