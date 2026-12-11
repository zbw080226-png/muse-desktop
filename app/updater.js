// Muse Desktop auto-updater.
// Checks a signed manifest, downloads changed app files, verifies SHA-256,
// backs up the current version, then applies and offers a restart.
// Only files on the whitelist below can ever be replaced.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const APP_DIR = __dirname;
const CONFIG_PATH = path.join(APP_DIR, 'update-config.json');
const BACKUP_ROOT = path.join(APP_DIR, 'backup');
const STAGING_DIR = path.join(APP_DIR, '.update-staging');
const ALLOWED_FILES = new Set([
  'main.js', 'preload.js', 'titlebar.html', 'updater.js', 'package.json', 'muse.png'
]);

// Ed25519 public key. The matching private key stays with the publisher;
// a manifest that is not signed by it is rejected, even if the host is compromised.
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAkAIvWUuyhe0MXA+TBkH9zGNeD6+2CvcZO6N4gX7BL24=
-----END PUBLIC KEY-----`;

function loadConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (cfg && typeof cfg.manifestUrl === 'string') return cfg;
  } catch (e) {}
  return { manifestUrl: '' };
}

function compareSemver(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function verifySignature(manifestBytes, signatureB64) {
  try {
    return crypto.verify(null, manifestBytes, PUBLIC_KEY_PEM, Buffer.from(signatureB64.trim(), 'base64'));
  } catch (e) {
    return false;
  }
}

function isAllowedUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol === 'https:') return true;
    // Plain http only for local testing.
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch (e) {
    return false;
  }
}

async function fetchBytes(url) {
  if (!isAllowedUrl(url)) throw new Error('不允许的更新地址: ' + url);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status + ': ' + url);
  return Buffer.from(await res.arrayBuffer());
}

async function fetchManifest(manifestUrl) {
  const manifestBytes = await fetchBytes(manifestUrl);
  const sigBytes = await fetchBytes(manifestUrl + '.sig');
  if (!verifySignature(manifestBytes, sigBytes.toString('utf8'))) {
    throw new Error('更新清单签名验证失败，已拒绝');
  }
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (!manifest.version || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('更新清单格式不正确');
  }
  for (const f of manifest.files) {
    if (!ALLOWED_FILES.has(f.path)) throw new Error('更新清单包含不允许的文件: ' + f.path);
    if (!/^[0-9a-f]{64}$/.test(f.sha256 || '')) throw new Error('更新清单缺少校验值: ' + f.path);
    if (!isAllowedUrl(f.url)) throw new Error('更新文件地址不允许: ' + f.path);
  }
  return manifest;
}

// Downloads and verifies every file into staging. Returns staged file list.
async function stageUpdate(manifest) {
  fs.rmSync(STAGING_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGING_DIR, { recursive: true });
  const staged = [];
  for (const f of manifest.files) {
    const buf = await fetchBytes(f.url);
    if (sha256(buf) !== f.sha256) throw new Error('文件校验失败: ' + f.path);
    if (f.path.endsWith('.js')) new vm.Script(buf.toString('utf8'), { filename: f.path }); // syntax check
    if (f.path === 'package.json') JSON.parse(buf.toString('utf8'));
    fs.writeFileSync(path.join(STAGING_DIR, f.path), buf);
    staged.push(f.path);
  }
  return staged;
}

function backupCurrent(version, files) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_ROOT, version + '-' + stamp);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of files) {
    const src = path.join(APP_DIR, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, name));
  }
  fs.writeFileSync(path.join(dir, 'backup-info.json'),
    JSON.stringify({ fromVersion: version, createdAt: new Date().toISOString(), files }, null, 2));
  // Keep only the 3 newest backups.
  const all = fs.readdirSync(BACKUP_ROOT).sort();
  while (all.length > 3) fs.rmSync(path.join(BACKUP_ROOT, all.shift()), { recursive: true, force: true });
  return dir;
}

function applyStaged(files) {
  for (const name of files) {
    const tmp = path.join(APP_DIR, name + '.new');
    fs.copyFileSync(path.join(STAGING_DIR, name), tmp);
    fs.renameSync(tmp, path.join(APP_DIR, name));
  }
  fs.rmSync(STAGING_DIR, { recursive: true, force: true });
}

function latestBackup() {
  try {
    const all = fs.readdirSync(BACKUP_ROOT).sort();
    if (!all.length) return null;
    const dir = path.join(BACKUP_ROOT, all[all.length - 1]);
    const info = JSON.parse(fs.readFileSync(path.join(dir, 'backup-info.json'), 'utf8'));
    return { dir, info };
  } catch (e) {
    return null;
  }
}

function rollbackLatest() {
  const b = latestBackup();
  if (!b) return null;
  for (const name of b.info.files) {
    if (!ALLOWED_FILES.has(name)) continue;
    const src = path.join(b.dir, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(APP_DIR, name));
  }
  return b.info.fromVersion;
}

// deps: { app, dialog, getWindow, restart }
function createUpdater(deps) {
  const { app, dialog, getWindow, restart } = deps;
  let checking = false;

  async function check(manual) {
    if (checking) return;
    checking = true;
    try {
      const cfg = loadConfig();
      if (!cfg.manifestUrl) {
        if (manual) await dialog.showMessageBox(getWindow(), {
          type: 'info', title: '检查更新', message: '更新源还没有配置好。',
          detail: '当前版本 ' + app.getVersion() + '。配置好更新源后，这里就能自动检查新版。'
        });
        return;
      }
      const manifest = await fetchManifest(cfg.manifestUrl);
      const current = app.getVersion();
      if (compareSemver(manifest.version, current) <= 0) {
        if (manual) await dialog.showMessageBox(getWindow(), {
          type: 'info', title: '检查更新', message: '已经是最新版（' + current + '）。'
        });
        return;
      }
      const choice = await dialog.showMessageBox(getWindow(), {
        type: 'info', title: '发现新版',
        message: 'Muse 桌面端 ' + manifest.version + ' 可以更新（当前 ' + current + '）',
        detail: manifest.notes || '',
        buttons: ['立即更新', '稍后'], defaultId: 0, cancelId: 1
      });
      if (choice.response !== 0) return;

      const files = await stageUpdate(manifest);
      backupCurrent(current, files);
      applyStaged(files);

      const done = await dialog.showMessageBox(getWindow(), {
        type: 'info', title: '更新完成',
        message: '已更新到 ' + manifest.version + '，重启后生效。',
        detail: '旧版已备份，托盘菜单里可以回滚。',
        buttons: ['立即重启', '稍后'], defaultId: 0, cancelId: 1
      });
      if (done.response === 0) restart();
    } catch (err) {
      try { fs.rmSync(STAGING_DIR, { recursive: true, force: true }); } catch (e) {}
      if (manual) await dialog.showMessageBox(getWindow(), {
        type: 'error', title: '检查更新失败', message: String(err && err.message || err)
      });
    } finally {
      checking = false;
    }
  }

  async function rollback() {
    const b = latestBackup();
    if (!b) {
      await dialog.showMessageBox(getWindow(), {
        type: 'info', title: '回滚', message: '没有可回滚的备份。'
      });
      return;
    }
    const choice = await dialog.showMessageBox(getWindow(), {
      type: 'warning', title: '回滚上一版',
      message: '回滚到 ' + b.info.fromVersion + '？',
      detail: '备份时间 ' + b.info.createdAt + '，回滚后需要重启。',
      buttons: ['回滚并重启', '取消'], defaultId: 1, cancelId: 1
    });
    if (choice.response !== 0) return;
    rollbackLatest();
    restart();
  }

  function startAutoCheck() {
    setTimeout(() => check(false), 15000);
    setInterval(() => check(false), 6 * 60 * 60 * 1000);
  }

  return { check, rollback, startAutoCheck, hasBackup: () => !!latestBackup() };
}

module.exports = {
  createUpdater,
  _test: { compareSemver, sha256, verifySignature, isAllowedUrl, fetchManifest, stageUpdate, backupCurrent, applyStaged, rollbackLatest, ALLOWED_FILES }
};
