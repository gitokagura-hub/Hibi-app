/**
 * Daily Brains / Sukima / Timeless Analogue 共通のクラウド同期ユーティリティ。
 *
 * 仕組み:
 * - 各storeはこれまで通りlocalStorageに即座に保存する（オフラインでも動く・体感速度も速い）
 * - それに加えて、変更のたびに裏でこのAPI（D1）にも保存する
 * - 起動時、クラウドに既にデータがあればそれを優先して読み込む（他端末の更新を反映）
 * - クラウドがまだ空（初回）なら、端末内の既存データをそのままアップロードする（移行）
 *
 * これにより、Safariで書いたこともホーム画面アプリで書いたことも、同じデータとして見える。
 */

const API_BASE = "https://hibiapp.gito-kagura.workers.dev";
const API_TOKEN = "Le9PsVoMj-aiupu8QeMZU0I9i7V9EVtw";

export async function fetchCloud(app) {
  const res = await fetch(`${API_BASE}/api/data/${app}`, {
    headers: { Authorization: `Bearer ${API_TOKEN}` },
  });
  if (!res.ok) throw new Error(`cloud fetch failed: ${res.status}`);
  return res.json(); // { found: boolean, data: any }
}

export async function saveCloud(app, data) {
  const res = await fetch(`${API_BASE}/api/data/${app}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error(`cloud save failed: ${res.status}`);
  return res.json();
}

/**
 * 版(rev)つきの読み書き。いまは台帳だけが使う。
 * 送るとき手元の版を添え、クラウドがそれより新しければサーバーは受け取らず409を返す。
 */
export function versionedRemote(app) {
  const url = `${API_BASE}/api/data/${app}`;
  const auth = { Authorization: `Bearer ${API_TOKEN}` };
  async function call(u, init, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms); // 返事が無いまま待ち続けない
    try {
      const res = await fetch(u, { ...init, signal: ctl.signal });
      if (!res.ok && res.status !== 409) throw new Error(`cloud: ${res.status}`);
      return { status: res.status, body: await res.json() };
    } finally {
      clearTimeout(t);
    }
  }
  return {
    async get() {
      const { body } = await call(url, { headers: auth }, 60000);
      return { found: body.found, data: body.data, rev: body.updated_at || 0 };
    },
    async rev() {
      const { body } = await call(`${url}?meta=1`, { headers: auth }, 15000);
      return body.updated_at || 0;
    },
    async put(data, rev) {
      const { status, body } = await call(url, {
        method: "PUT",
        headers: { ...auth, "Content-Type": "application/json", "X-Base-Rev": String(rev || 0) },
        body: JSON.stringify(data),
      }, 90000);
      return status === 409 ? { conflict: true } : { ok: true, rev: body.updated_at };
    },
  };
}

/**
 * 起動時に1回呼ぶ。クラウドにデータがあればそれを、無ければローカルの既存データを
 * アップロードした上でローカルデータを返す。どちらもエラー時はローカルデータのまま進む
 * （オフラインでも壊れないように）。
 */
export async function reconcileOnStartup(app, localData, isEmpty) {
  try {
    const cloud = await fetchCloud(app);
    const cloudEmpty = !cloud.found || !cloud.data || (isEmpty ? isEmpty(cloud.data) : false);
    const localEmpty = isEmpty ? isEmpty(localData) : false;
    if (!cloudEmpty) {
      return cloud.data;
    }
    if (!localEmpty) {
      // データ保護ガード: クラウドが空でローカルに中身がある場合、
      // 空のクラウドでローカルを潰すのではなく、ローカルをクラウドへ
      // アップロードして守る（2026-08-05のSukima消失インシデント対策）。
      await saveCloud(app, localData);
    }
    return localData;
  } catch {
    // オフライン等。ローカルデータのまま続行し、次の保存時に再度同期を試みる
    return localData;
  }
}
