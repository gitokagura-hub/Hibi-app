/**
 * Ledger のクラウド同期。
 *
 * 以前は「開くたびにクラウドの内容で置き換え、変更のたびに丸ごと上書き、
 * 失敗しても黙って捨てる」作りだった。そのため、
 *   - 送り終わる前に閉じる・電波が切れると、次に開いたとき古い内容に戻る
 *   - 読み込みが終わる前に触った変更が消える
 *   - 読み込みに失敗すると、端末に残った古い写しをクラウドへ送り返す
 *   - 別の端末の古い画面が、新しい内容を丸ごと上書きする
 * ということが起きていた。
 *
 * 今は「最後にクラウドと一致していた内容(base)」を端末に一緒に持っておき、
 * base から変えた所だけを、その時点のクラウドの内容に重ねてから送る。
 * クラウドの版(rev)が手元と違えばサーバーが受け取らないので、取り直して重ね直す。
 *
 * 端末側は IndexedDB に置く。写真込みで約3MBあり、iPhoneの localStorage の
 * 上限(5MB・日本語混じりは1文字2バイト)を超えて保存できないことがあるため。
 */

const LISTS = ["products", "purchases", "sales", "costs", "saleCosts"];

export function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && same(a[k], b[k]));
}

// base から見て手元で変えた値は手元を、変えていない値はクラウドを取る。
function pick(b, l, c) {
  return same(l, b) ? c : l;
}

function mergeFields(b, l, c) {
  const out = {};
  new Set([...Object.keys(c || {}), ...Object.keys(l || {})]).forEach((k) => {
    const v = pick(b?.[k], l?.[k], c?.[k]);
    if (v !== undefined) out[k] = v;
  });
  return out;
}

function mergeList(b = [], l = [], c = []) {
  const byId = (xs) => new Map(xs.map((x) => [x.id, x]));
  const B = byId(b), L = byId(l), C = byId(c);
  const out = new Map();
  new Set([...C.keys(), ...L.keys()]).forEach((id) => {
    const bx = B.get(id), lx = L.get(id), cx = C.get(id);
    if (same(lx, bx)) { if (cx) out.set(id, cx); return; }   // 手元は触っていない
    if (same(cx, bx) || !cx) { if (lx) out.set(id, lx); return; } // 触ったのは手元だけ／向こうで消えたが手元で直した
    if (!lx) { out.set(id, cx); return; }                     // 手元で消したが向こうで直した → 残す
    out.set(id, mergeFields(bx, lx, cx));
  });
  // 並び順。手元で並べ替えていれば手元の順、そうでなければクラウドの順。
  const kept = (xs, other) => xs.map((x) => x.id).filter((id) => B.has(id) && other.has(id));
  const localMoved = !same(kept(l, B), b.map((x) => x.id).filter((id) => L.has(id)));
  const order = localMoved ? [...L.keys(), ...C.keys()] : [...C.keys(), ...L.keys()];
  return [...new Set(order)].filter((id) => out.has(id)).map((id) => out.get(id));
}

export function mergeLedger(base, local, cloud) {
  const b = base || {}, l = local || {}, c = cloud || {};
  if (same(l, b)) return cloud;
  const out = mergeFields(b, l, c);
  LISTS.forEach((k) => {
    if (b[k] || l[k] || c[k]) out[k] = mergeList(b[k], l[k], c[k]);
  });
  out.stockCounts = mergeFields(b.stockCounts, l.stockCounts, c.stockCounts);

  // 二台で同時に商品を足すと同じ番号になる。先にクラウドにあった方の番号を残し、
  // 手元で足した方に次の番号を付ける。
  let next = Math.max(Number(l.nextProductNo) || 1, Number(c.nextProductNo) || 1);
  const cloudIds = new Set((c.products || []).map((p) => p.id));
  const used = new Set((c.products || []).map((p) => Number(p.no)));
  out.products = (out.products || []).map((p) => {
    if (cloudIds.has(p.id) || !used.has(Number(p.no))) return p;
    return { ...p, no: next++ };
  });
  out.nextProductNo = next;

  // 片方で商品を消し、もう片方でその商品の仕入・販売を足していた場合、記録だけが
  // 残って見えなくなる。帳簿なので、商品の方を戻す。
  const ids = new Set(out.products.map((p) => p.id));
  [...(out.purchases || []), ...(out.sales || [])].forEach((e) => {
    if (ids.has(e.productId)) return;
    const p = [...(c.products || []), ...(l.products || []), ...(b.products || [])].find((x) => x.id === e.productId);
    if (p) { out.products.push(p); ids.add(p.id); }
  });
  return out;
}

const RETRY_MS = [3000, 10000, 30000, 60000];
const isEmpty = (d) => !d || !Array.isArray(d.products) || d.products.length === 0;

/**
 * remote:  { get() -> {found, data, rev}, rev() -> number, put(data, rev) -> {ok, rev} | {conflict: true} }
 * storage: { load(), save(state) }
 */
export function createLedgerSync({ remote, storage, normalize = (d) => d, onChange = () => {} }) {
  let data = null, base = null, rev = null;
  let failed = false, ready = false;
  let starting = null, running = null, again = false, retry = 0, timer = null;
  const listeners = new Set();
  let snap = { data: null, ready: false, unsaved: false };

  const dirty = () => ready && !same(data, base);

  function publish() {
    snap = { data, ready, unsaved: failed && dirty() };
    listeners.forEach((f) => f());
  }

  // 端末への書き込みは順番に一つずつ。
  let writing = Promise.resolve();
  function persist() {
    const state = { data, base, rev };
    writing = writing.then(() => storage.save(state)).catch(() => {});
    return writing;
  }

  async function pull() {
    const got = await remote.get();
    const cloud = got.found ? got.data : null;
    if (isEmpty(cloud)) {
      // クラウドが空で手元に中身があるときは、手元を守って送り直す。
      base = cloud;
      rev = got.rev || 0;
      return;
    }
    const merged = normalize(mergeLedger(base, data, cloud));
    base = cloud;
    rev = got.rev;
    if (!same(merged, data)) { data = merged; onChange(data); }
  }

  async function round() {
    if (!synced) {
      const current = rev == null ? null : await remote.rev();
      if (current == null || current !== rev) await pull();
      synced = true;
      persist();
      publish();
    }
    for (let i = 0; dirty() && !(isEmpty(data) && isEmpty(base)) && i < 6; i++) {
      const sending = data;
      const res = await remote.put(sending, rev);
      if (res.conflict) await pull();
      else { base = sending; rev = res.rev; }
      persist();
      publish();
    }
  }
  let synced = false; // この起動(または復帰)でクラウドの版を確かめたか

  function sync() {
    if (running) { again = true; return running; }
    clearTimeout(timer);
    running = (async () => {
      try {
        do { again = false; await round(); } while (again);
        failed = false;
        retry = 0;
      } catch {
        failed = true;
        synced = false;
        timer = setTimeout(sync, RETRY_MS[Math.min(retry++, RETRY_MS.length - 1)]);
      } finally {
        running = null;
        publish();
      }
    })();
    return running;
  }

  return {
    subscribe(f) { listeners.add(f); return () => listeners.delete(f); },
    getSnapshot: () => snap,

    // 台帳を開いたとき。二度目以降は、クラウドに新しい版が無いかだけ確かめる。
    start(initial) {
      if (!starting) {
        starting = (async () => {
          let saved = null;
          try { saved = await storage.load(); } catch { /* 読めなければ initial から */ }
          data = normalize(saved?.data || initial);
          base = saved ? saved.base : data;
          rev = saved?.rev ?? null;
          ready = true;
          publish();
        })();
      } else {
        synced = false;
      }
      return starting.then(sync);
    },

    // 画面が前に戻ったとき・電波が戻ったとき。
    refresh() {
      if (!ready) return Promise.resolve();
      synced = false;
      return sync();
    },

    update(fn) {
      if (!ready) return;
      const nextData = normalize(fn(data));
      if (nextData === data) return;
      data = nextData;
      persist();
      publish();
      onChange(data);
      sync();
    },
  };
}

// ---- 実際につなぐ相手 ----

const DB = "hibi-ledger", STORE = "state", KEY = "ledger";

function openDb() {
  return new Promise((resolve, reject) => {
    // iPhoneの IndexedDB は起動直後に返事をしないことがある。待ち続けない。
    const t = setTimeout(() => reject(new Error("idb timeout")), 3000);
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => { clearTimeout(t); resolve(req.result); };
    req.onerror = () => { clearTimeout(t); reject(req.error); };
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const idbStorage = {
  load: () => withStore("readonly", (s) => s.get(KEY)),
  save: (state) => withStore("readwrite", (s) => s.put(state, KEY)),
  clear: () => withStore("readwrite", (s) => s.delete(KEY)),
};
