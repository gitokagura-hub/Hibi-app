/**
 * Google Driveへの自動バックアップ(デバウンス方式)。
 *
 * データが変わってから DEBOUNCE_MS 操作が止まったら1回だけ書き込む。
 * iPhoneはアプリを閉じるとタイマーが止まるため、画面が隠れた瞬間(閉じる・
 * 別アプリへ切り替え)にも、待っている分をすぐ書き込む。
 *
 * 結果(成功/失敗と時刻)は backupStatus に残し、画面に出せるようにする。
 * 以前は失敗しても何も残らず、10月末から控えが止まっていたのに気づけなかった。
 */

import { isDriveConnected, ensureDriveReady, wasDriveConnectedBefore } from './googleDrive';

const DEBOUNCE_MS = 60 * 1000; // 1分操作が止まったら書き込む
const STATUS_PREFIX = 'hibi-backup-status-';
export const BACKUP_STATUS_EVENT = 'hibi-backup-status';
const timers = {};
const pending = {};

export function getBackupStatus(key) {
  try {
    return JSON.parse(localStorage.getItem(STATUS_PREFIX + key)) || null;
  } catch {
    return null;
  }
}

export function setBackupStatus(key, status) {
  const value = { ...status, at: Date.now() };
  try { localStorage.setItem(STATUS_PREFIX + key, JSON.stringify(value)); } catch {}
  try { window.dispatchEvent(new CustomEvent(BACKUP_STATUS_EVENT, { detail: { key, ...value } })); } catch {}
}

async function run(key) {
  const job = pending[key];
  delete pending[key];
  if (timers[key]) { clearTimeout(timers[key]); delete timers[key]; }
  if (!job) return;
  if (!(await ensureDriveReady())) {
    setBackupStatus(key, { ok: false, reason: 'NOT_CONNECTED' });
    return;
  }
  try {
    await job.writeFn(job.data);
    setBackupStatus(key, { ok: true });
  } catch {
    setBackupStatus(key, { ok: false, reason: 'FAILED' });
  }
}

export function scheduleAutoBackup(key, data, writeFn) {
  // 一度も連携していないなら何もしない。
  if (!isDriveConnected() && !wasDriveConnectedBefore()) return;
  pending[key] = { data, writeFn };
  if (timers[key]) clearTimeout(timers[key]);
  timers[key] = setTimeout(() => run(key), DEBOUNCE_MS);
}

// 待っている分を今すぐ全部書き込む。
export function flushAutoBackups() {
  Object.keys(pending).forEach((key) => run(key));
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAutoBackups();
  });
  window.addEventListener('pagehide', flushAutoBackups);
}
