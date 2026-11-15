// Google Drive integration using Google Identity Services (GIS) token client.
// Uses the drive.file scope: the app can only see/manage files it creates itself.
// This is a "non-sensitive" scope, so it does not require Google app verification.

// ---- fill this in once you have your OAuth Client ID from Google Cloud Console ----
export const CLIENT_ID = '720962400807-7a9kq0ggvtmv803nlqoasm13cj16o2n3.apps.googleusercontent.com';
// -------------------------------------------------------------------------------------

const SCOPE = 'https://www.googleapis.com/auth/drive';
// Fixed root folder the person created by hand in their own Drive. Using a
// fixed ID instead of searching by name means uploads always land here,
// and it works even though the folder wasn't created by this app (which is
// why the scope above had to widen from drive.file to full drive access).
const ROOT_FOLDER_ID = '16e2sc1xBJgfCFBeYyvQXMvhtq0e05m77';
// Separate shared folder for Team-space projects, so Personal and Team
// files never mix. Whoever connects Drive needs at least "editor" access
// to this folder (shared to them by whoever created it).
const TEAM_ROOT_FOLDER_ID = '1tkFxzTYFKe1JyvBz0GDLI4fR1ddOEe3u';
const CONNECTED_FLAG = 'hibi-drive-connected';
const FOLDER_ID_KEY = 'hibi-drive-folder-id';
const TOKEN_KEY = 'hibi-drive-token';
const TOKEN_EXPIRY_KEY = 'hibi-drive-token-expiry';

let tokenClient = null;
// GISはポップアップが開けなかった時などに callback ではなく error_callback を呼ぶ。
// それを受けないと、待っている側が永遠に返ってこない(雲ボタンが無反応になる原因だった)。
let pendingErrorHandler = null;
// Restore from localStorage on load so a page reload / app relaunch doesn't
// lose the connection (the token still self-expires after ~1hr either way).
let accessToken = localStorage.getItem(TOKEN_KEY) || null;
let tokenExpiry = Number(localStorage.getItem(TOKEN_EXPIRY_KEY)) || 0;
const blobUrlCache = new Map();

function persistToken() {
  if (accessToken) {
    localStorage.setItem(TOKEN_KEY, accessToken);
    localStorage.setItem(TOKEN_EXPIRY_KEY, String(tokenExpiry));
  } else {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_EXPIRY_KEY);
  }
}

export function isDriveConfigured() {
  return typeof CLIENT_ID === 'string' && CLIENT_ID.length > 0 && !CLIENT_ID.startsWith('YOUR_');
}

export function isDriveConnected() {
  return !!accessToken && Date.now() < tokenExpiry - 5000;
}

export function wasDriveConnectedBefore() {
  return localStorage.getItem(CONNECTED_FLAG) === '1';
}

function getClient() {
  if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) return null;
  if (!tokenClient) {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPE,
      callback: () => {}, // overridden per-call below
      error_callback: (err) => {
        const h = pendingErrorHandler;
        pendingErrorHandler = null;
        if (h) h(err);
      },
    });
  }
  return tokenClient;
}

// Must be called from inside a direct user gesture (click handler).
// IMPORTANT: this must stay synchronous up to requestAccessToken() — any
// `await` before it breaks the "direct user gesture" chain Safari/Chrome
// require, and the consent popup gets silently blocked instead of shown.
export function connectDrive() {
  return new Promise((resolve, reject) => {
    const client = getClient();
    if (!client) { reject(new Error('GOOGLE_SCRIPT_NOT_LOADED')); return; }
    pendingErrorHandler = (err) => reject(err);
    client.callback = (resp) => {
      pendingErrorHandler = null;
      if (resp.error) { reject(resp); return; }
      accessToken = resp.access_token;
      tokenExpiry = Date.now() + (resp.expires_in || 3600) * 1000;
      localStorage.setItem(CONNECTED_FLAG, '1');
      persistToken();
      resolve(resp);
    };
    client.requestAccessToken({ prompt: 'consent' });
  });
}

export function disconnectDrive() {
  accessToken = null;
  tokenExpiry = 0;
  localStorage.removeItem(CONNECTED_FLAG);
  localStorage.removeItem(FOLDER_ID_KEY);
  persistToken();
  blobUrlCache.forEach(url => URL.revokeObjectURL(url));
  blobUrlCache.clear();
}

// トークンが切れていても、以前接続していれば「同意画面を出さずに」裏で再取得を試みる。
// Googleのセッションがまだ有効なら、ユーザーの操作なしで自動的に再接続できる。
// （prompt: '' が鍵。これがあると、既に許可済みのユーザーには何も表示せず即座にトークンが返る）
export function ensureDriveConnection() {
  return new Promise((resolve, reject) => {
    if (isDriveConnected()) { resolve(true); return; }
    if (!wasDriveConnectedBefore()) { reject(new Error('NOT_CONNECTED')); return; }
    const client = getClient();
    if (!client) { reject(new Error('GOOGLE_SCRIPT_NOT_LOADED')); return; }
    // iPhoneでは裏での取り直しに返事が来ないことがある。10秒で見切って失敗にする。
    let settled = false;
    const finish = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); pendingErrorHandler = null; fn(v); };
    const timer = setTimeout(() => finish(reject, new Error('REFRESH_TIMEOUT')), 10000);
    pendingErrorHandler = (err) => finish(reject, err);
    client.callback = (resp) => {
      if (resp.error) { finish(reject, resp); return; }
      accessToken = resp.access_token;
      tokenExpiry = Date.now() + (resp.expires_in || 3600) * 1000;
      persistToken();
      finish(resolve, true);
    };
    client.requestAccessToken({ prompt: '' });
  });
}

// Throws if not connected; UI should catch this and prompt a reconnect tap.
function requireToken() {
  if (!isDriveConnected()) throw new Error('NOT_CONNECTED');
  return accessToken;
}

// Googleのアクセストークンは約1時間で必ず切れる(Google側の仕様で、アプリからは
// 24時間などに延ばせない)。これまでは切れた瞬間から isDriveConnected() が false に
// なり、自動バックアップも写真アップロードも「静かに何もしない」状態に入っていた。
// ユーザーからは連携済みに見えるのに実際は保存されていない、という気づけない
// 事故につながるため、Drive操作の直前に必ず裏で取り直す。
//
// ensureDriveConnection() は prompt:'' で同意画面を出さずに再取得する。Googleの
// セッションが生きていれば操作なしで通るので、体感上は切れなくなる。
//
// 複数の処理が同時に走ったときに再取得が何本も飛ばないよう、進行中の1本を共有する。
let refreshInFlight = null;

export async function ensureDriveReady() {
  if (isDriveConnected()) return true;
  if (!wasDriveConnectedBefore()) return false;
  if (!refreshInFlight) {
    refreshInFlight = ensureDriveConnection()
      .then(() => true)
      .catch(() => false)
      .finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

// 各Drive APIはこれを通してトークンを取る。切れていれば黙って取り直してから返す。
async function ensureToken() {
  await ensureDriveReady();
  return requireToken();
}

async function getOrCreateFolder(rootFolderId) {
  return rootFolderId || ROOT_FOLDER_ID;
}

export async function getTeamRootFolderId() {
  return TEAM_ROOT_FOLDER_ID;
}

// アプリ名ごとのフォルダID（Sukima / Timeless Analogue / Daily Brains）をキャッシュ。
// これにより、メインのDriveフォルダ内が「Sukima」「Timeless Analogue」「Daily Brains」の
// 3つに整理され、各アプリのレコード用サブフォルダはその中に作られるようになる。
const APP_FOLDER_CACHE_PREFIX = 'hibi-drive-app-folder-';

export async function ensureAppFolder(appName) {
  const token = await ensureToken();
  const cacheKey = APP_FOLDER_CACHE_PREFIX + appName;
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    const check = await fetch(`https://www.googleapis.com/drive/v3/files/${cached}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (check.ok) {
      const checkData = await check.json();
      if (!checkData.trashed) return cached;
    }
  }

  const q = encodeURIComponent(
    `name='${appName}' and '${ROOT_FOLDER_ID}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const searchData = await searchRes.json();
  if (searchData.files && searchData.files.length > 0) {
    localStorage.setItem(cacheKey, searchData.files[0].id);
    return searchData.files[0].id;
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: appName, mimeType: 'application/vnd.google-apps.folder', parents: [ROOT_FOLDER_ID] }),
  });
  const createData = await createRes.json();
  localStorage.setItem(cacheKey, createData.id);
  return createData.id;
}

export async function uploadImage(file) {
  const token = await ensureToken();
  const folderId = await getOrCreateFolder();
  const metadata = { name: `${Date.now()}-${file.name}`, parents: [folderId] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', file);
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) throw new Error('UPLOAD_FAILED');
  const data = await res.json();
  return data.id;
}

// ---- 写真・ファイルの実体をDriveに置くための仕組み ----
//
// これまで写真とファイルはbase64のままアプリのデータ本体(1つのJSON)に埋め込まれており、
// D1の1行あたり2MB上限を超えた時点でクラウド保存が恒久的に失敗する作りだった
// (2026-08-15に実際に発生: データ量2.4MB / cloud save failed: 500)。
// 実体はDriveに1ファイルずつ置き、データ本体には参照(drive:ファイルID)だけを持たせる。

const MEDIA_FOLDER_CACHE_KEY = 'hibi-drive-media-folder-id';

// 「Daily Brains」フォルダの下に「Media」サブフォルダを用意して、そこに実体を置く。
// メインのフォルダが写真で埋まらないように分けている。
export async function ensureMediaFolder() {
  const token = await ensureToken();
  const cached = localStorage.getItem(MEDIA_FOLDER_CACHE_KEY);
  if (cached) {
    const check = await fetch(`https://www.googleapis.com/drive/v3/files/${cached}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (check.ok) {
      const checkData = await check.json();
      if (!checkData.trashed) return cached;
    }
  }

  const parentId = await ensureAppFolder('Daily Brains');
  const q = encodeURIComponent(
    `name='Media' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`
  );
  const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const searchData = await searchRes.json();
  if (searchData.files && searchData.files.length > 0) {
    localStorage.setItem(MEDIA_FOLDER_CACHE_KEY, searchData.files[0].id);
    return searchData.files[0].id;
  }

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Media', mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
  });
  const createData = await createRes.json();
  localStorage.setItem(MEDIA_FOLDER_CACHE_KEY, createData.id);
  return createData.id;
}

// BlobでもFileでも受け取れるようにしている(写真は圧縮後のBlobになるため、
// Fileと違ってnameを持たない)。戻り値はDriveのファイルID。
export async function uploadMedia(blob, name) {
  const token = await ensureToken();
  const folderId = await ensureMediaFolder();
  const metadata = { name: `${Date.now()}-${name}`, parents: [folderId] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', blob);
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) throw new Error('UPLOAD_FAILED');
  const data = await res.json();
  return data.id;
}

export async function getImageUrl(fileId) {
  if (blobUrlCache.has(fileId)) return blobUrlCache.get(fileId);
  const token = await ensureToken();
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error('FETCH_FAILED');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  blobUrlCache.set(fileId, url);
  return url;
}

const BACKUP_FILE_NAME = 'dayliybrains-backup.json';
const BACKUP_FILE_ID_KEY = 'hibi-drive-backup-file-id';

// Saves the full app data object as a single JSON file in the app's Drive folder.
// Overwrites the previous backup file if one already exists, so there's always
// just one "latest" backup rather than an ever-growing pile of files.
export async function backupDataToDrive(data) {
  const token = await ensureToken();
  const folderId = await getOrCreateFolder();
  const json = JSON.stringify(data);
  const blob = new Blob([json], { type: 'application/json' });

  let fileId = localStorage.getItem(BACKUP_FILE_ID_KEY);
  if (fileId) {
    const check = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!check.ok) fileId = null;
    else {
      const checkData = await check.json();
      if (checkData.trashed) fileId = null;
    }
  }
  if (!fileId) {
    const q = encodeURIComponent(`name='${BACKUP_FILE_NAME}' and '${folderId}' in parents and trashed=false`);
    const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) fileId = searchData.files[0].id;
  }

  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(
    fileId ? { name: BACKUP_FILE_NAME } : { name: BACKUP_FILE_NAME, parents: [folderId] }
  )], { type: 'application/json' }));
  form.append('file', blob);

  const url = fileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=multipart&fields=id,modifiedTime`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime`;
  const res = await fetch(url, {
    method: fileId ? 'PATCH' : 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) throw new Error('BACKUP_FAILED');
  const resData = await res.json();
  localStorage.setItem(BACKUP_FILE_ID_KEY, resData.id);
  return resData.modifiedTime;
}

// Fetches the latest backup JSON from Drive and returns the parsed data object.
// Throws NO_BACKUP if no backup file exists yet.
export async function restoreDataFromDrive() {
  const token = await ensureToken();
  const folderId = await getOrCreateFolder();
  const q = encodeURIComponent(`name='${BACKUP_FILE_NAME}' and '${folderId}' in parents and trashed=false`);
  const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const searchData = await searchRes.json();
  if (!searchData.files || searchData.files.length === 0) throw new Error('NO_BACKUP');
  const fileId = searchData.files[0].id;
  localStorage.setItem(BACKUP_FILE_ID_KEY, fileId);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error('RESTORE_FAILED');
  const data = await res.json();
  return { data, modifiedTime: searchData.files[0].modifiedTime };
}

// Generic version of the above two functions, parameterized by filename and
// the localStorage key used to cache the file's Drive ID. Used so each
// sub-app (Sukima, Timeless Analogue, English learning, ...) gets its own
// separate backup file instead of being silently left out of the main
// dayliybrains-backup.json — that gap is exactly what caused Sukima's data
// to go missing on 2026-08-05, since it was never included in any backup.
export async function backupNamedDataToDrive(fileName, fileIdCacheKey, data) {
  const token = await ensureToken();
  const folderId = await getOrCreateFolder();
  const json = JSON.stringify(data);
  const blob = new Blob([json], { type: 'application/json' });

  let fileId = localStorage.getItem(fileIdCacheKey);
  if (fileId) {
    const check = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!check.ok) fileId = null;
    else {
      const checkData = await check.json();
      if (checkData.trashed) fileId = null;
    }
  }
  if (!fileId) {
    const q = encodeURIComponent(`name='${fileName}' and '${folderId}' in parents and trashed=false`);
    const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) fileId = searchData.files[0].id;
  }

  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(
    fileId ? { name: fileName } : { name: fileName, parents: [folderId] }
  )], { type: 'application/json' }));
  form.append('file', blob);

  const url = fileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=multipart&fields=id,modifiedTime`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime`;
  const res = await fetch(url, {
    method: fileId ? 'PATCH' : 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) throw new Error('BACKUP_FAILED');
  const resData = await res.json();
  localStorage.setItem(fileIdCacheKey, resData.id);
  return resData.modifiedTime;
}

export async function restoreNamedDataFromDrive(fileName, fileIdCacheKey) {
  const token = await ensureToken();
  const folderId = await getOrCreateFolder();
  const q = encodeURIComponent(`name='${fileName}' and '${folderId}' in parents and trashed=false`);
  const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const searchData = await searchRes.json();
  if (!searchData.files || searchData.files.length === 0) throw new Error('NO_BACKUP');
  const fileId = searchData.files[0].id;
  localStorage.setItem(fileIdCacheKey, fileId);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error('RESTORE_FAILED');
  const data = await res.json();
  return { data, modifiedTime: searchData.files[0].modifiedTime };
}


// folderId is cached on the project object itself (driveFolderId) so repeated
// calls don't need to search every time — caller passes it in and stores
// whatever this returns back onto the project.
async function getOrCreateProjectFolder(projectId, projectName, cachedFolderId, rootFolderId) {
  const token = await ensureToken();
  if (cachedFolderId) {
    const check = await fetch(`https://www.googleapis.com/drive/v3/files/${cachedFolderId}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (check.ok) {
      const checkData = await check.json();
      if (!checkData.trashed) return cachedFolderId;
    }
  }
  const parentFolderId = await getOrCreateFolder(rootFolderId);
  const safeName = (projectName || 'プロジェクト').slice(0, 80);
  const q = encodeURIComponent(`name='${safeName}' and '${parentFolderId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const searchData = await searchRes.json();
  if (searchData.files && searchData.files.length > 0) return searchData.files[0].id;

  const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: safeName, mimeType: 'application/vnd.google-apps.folder', parents: [parentFolderId] }),
  });
  const createData = await createRes.json();
  return createData.id;
}

// Public wrapper: ensures a project has a Drive folder, returns its id.
// Pass the project's currently-known driveFolderId (or '' if none yet) so we
// reuse it instead of creating duplicates. Pass rootFolderId for Team
// projects (use getTeamRootFolderId()); omit it for Personal projects.
export async function ensureProjectFolder(projectId, projectName, cachedFolderId, rootFolderId) {
  return getOrCreateProjectFolder(projectId, projectName, cachedFolderId, rootFolderId);
}

// Uploads a single File into a project's Drive folder. Returns { fileId, name, mimeType, webViewLink }.
export async function uploadFileToProjectFolder(file, folderId) {
  const token = await ensureToken();
  const metadata = { name: file.name, parents: [folderId] };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('file', file);
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,webViewLink', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  if (!res.ok) throw new Error('UPLOAD_FAILED');
  return res.json();
}

// Lists all non-folder files currently inside a project's Drive folder.
export async function listProjectFiles(folderId) {
  const token = await ensureToken();
  const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType,webViewLink,thumbnailLink,createdTime)&orderBy=createdTime desc`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error('LIST_FAILED');
  const data = await res.json();
  return data.files || [];
}

export async function deleteProjectFile(fileId) {
  const token = await ensureToken();
  await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (blobUrlCache.has(fileId)) {
    URL.revokeObjectURL(blobUrlCache.get(fileId));
    blobUrlCache.delete(fileId);
  }
}

export async function deleteImage(fileId) {
  const token = await ensureToken();
  await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (blobUrlCache.has(fileId)) {
    URL.revokeObjectURL(blobUrlCache.get(fileId));
    blobUrlCache.delete(fileId);
  }
}
