// Muse Desktop (Full) - frameless Electron shell with custom title bar + Steam-style tray + auto-update.
const { app, BrowserWindow, Menu, shell, Tray, nativeImage, WebContentsView, ipcMain, dialog } = require('electron');
const { exec, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUpdater } = require('./updater');

const ICON_PATH = path.join(__dirname, '..', '..', 'muse.ico');
const AGENT_PATH = path.join(os.homedir(), 'AppData', 'Local', 'MuseAgent', 'MuseAgent-v2.exe');
const TITLEBAR_H = 36;

try { app.setAppUserModelId('ai.muse.desktop'); } catch (e) {}

function ensureAgent() {
  try {
    if (!fs.existsSync(AGENT_PATH)) return;
    exec('tasklist /FI "IMAGENAME eq MuseAgent-v2.exe"', (err, stdout) => {
      if (!err && stdout && stdout.indexOf('MuseAgent-v2.exe') !== -1) return;
      try {
        const p = spawn(AGENT_PATH, [], { detached: true, windowsHide: true, stdio: 'ignore' });
        p.unref();
      } catch (e) {}
    });
  } catch (e) {}
}

let win = null;
let view = null;
let tray = null;
let isQuitting = false;

const updater = createUpdater({
  app,
  dialog,
  getWindow: () => win,
  restart: () => { isQuitting = true; app.relaunch(); app.quit(); }
});

function layoutView() {
  if (!win || !view) return;
  const b = win.getContentBounds();
  view.setBounds({ x: 0, y: TITLEBAR_H, width: b.width, height: Math.max(0, b.height - TITLEBAR_H) });
}

function showWindow() {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  if (tray) return;
  let img = nativeImage.createFromPath(ICON_PATH);
  if (img.isEmpty()) img = nativeImage.createEmpty();
  tray = new Tray(img);
  tray.setToolTip('Muse ' + app.getVersion());
  const menu = Menu.buildFromTemplate([
    { label: '打开 Muse', click: showWindow },
    { label: '刷新页面', click: () => { if (view) { showWindow(); view.webContents.reload(); } } },
    { type: 'separator' },
    { label: '检查更新（当前 ' + app.getVersion() + '）', click: () => updater.check(true) },
    { label: '回滚上一版', enabled: updater.hasBackup(), click: () => updater.rollback() },
    { type: 'separator' },
    { label: '放大', click: () => { if (view) view.webContents.setZoomLevel(view.webContents.getZoomLevel() + 0.5); } },
    { label: '缩小', click: () => { if (view) view.webContents.setZoomLevel(view.webContents.getZoomLevel() - 0.5); } },
    { type: 'separator' },
    { label: '退出 Muse', click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 840, minWidth: 900, minHeight: 600,
    title: 'Muse 桌面端',
    icon: ICON_PATH,
    frame: false,
    backgroundColor: '#f7f7f5',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.loadFile(path.join(__dirname, 'titlebar.html'));

  view = new WebContentsView({
    webPreferences: {
      partition: 'persist:muse',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.contentView.addChildView(view);
  layoutView();
  view.webContents.loadURL('https://muse.ai');
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://muse.ai') || url.includes('meta.com') || url.includes('facebook.com')) {
      view.webContents.loadURL(url);
      return { action: 'deny' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('resize', layoutView);
  win.on('maximize', layoutView);
  win.on('unmaximize', layoutView);
  win.on('minimize', (e) => { e.preventDefault(); win.hide(); });
  win.on('close', (e) => { if (!isQuitting) { e.preventDefault(); win.hide(); } });
  win.on('closed', () => { win = null; view = null; });

  const menu = Menu.buildFromTemplate([
    { label: 'Muse', submenu: [
      { label: '后退', accelerator: 'Alt+Left', click: () => view && view.webContents.navigationHistory.goBack() },
      { label: '前进', accelerator: 'Alt+Right', click: () => view && view.webContents.navigationHistory.goForward() },
      { label: '刷新', accelerator: 'CmdOrCtrl+R', click: () => view && view.webContents.reload() },
      { type: 'separator' },
      { label: '放大', accelerator: 'CmdOrCtrl+=', click: () => view && view.webContents.setZoomLevel(view.webContents.getZoomLevel() + 0.5) },
      { label: '缩小', accelerator: 'CmdOrCtrl+-', click: () => view && view.webContents.setZoomLevel(view.webContents.getZoomLevel() - 0.5) },
      { label: '实际大小', accelerator: 'CmdOrCtrl+0', click: () => view && view.webContents.setZoomLevel(0) },
      { type: 'separator' },
      { label: '最小化到托盘', click: () => win && win.hide() },
      { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } }
    ]}
  ]);
  Menu.setApplicationMenu(menu);
}

ipcMain.on('win-min', () => { if (win) win.hide(); });
ipcMain.on('win-max', () => { if (win) { if (win.isMaximized()) win.unmaximize(); else win.maximize(); } });
ipcMain.on('win-close', () => { if (win) win.hide(); });

app.whenReady().then(() => { ensureAgent(); createWindow(); createTray(); updater.startAutoCheck(); });
app.on('before-quit', () => { isQuitting = true; });
app.on('window-all-closed', () => { /* stay in tray; quit only via tray menu */ });
app.on('activate', () => { if (!win) createWindow(); else showWindow(); });
