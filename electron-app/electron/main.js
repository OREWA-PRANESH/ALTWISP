const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { RecorderOverlay } = require('./recorder-overlay');

let dashboard, overlay, tray, worker;
let latestAgentState = { value: 'unavailable', message: 'Starting background worker…' };
let workerRestartAttempts = 0;
let workerRestartTimer;
let nextRequest = 1;
const pending = new Map();
const LOGIN_ARGS = ['--background'];

function page(name) { return path.join(__dirname, '..', 'renderer', name); }
function createWindows() {
  const background = process.argv.includes('--background');
  dashboard = new BrowserWindow({
    width: 1180, height: 800, minWidth: 980, minHeight: 680, show: false,
    backgroundColor: '#f5f7fb', titleBarStyle: 'hidden', paintWhenInitiallyHidden: !background,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  dashboard.webContents.on('did-finish-load', () => dashboard.webContents.send('agent-event', { type: 'state', ...latestAgentState }));
  dashboard.on('close', e => { if (!app.isQuitting) { e.preventDefault(); dashboard.hide(); } });
  if (!background) dashboard.once('ready-to-show', () => dashboard.show());
  dashboard.loadFile(page('index.html')).catch(error => console.error('Dashboard failed to load:', error.message));
  overlay = new RecorderOverlay();
}

function workerCommand(name, payload = {}) {
  return new Promise((resolve, reject) => {
    if (!worker?.stdin.writable) return reject(new Error('Native worker is unavailable'));
    const id = nextRequest++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Worker did not respond')); }, 6000);
    pending.set(id, { resolve, reject, timer });
    worker.stdin.write(JSON.stringify({ id, name, payload }) + '\n', error => {
      if (!error || !pending.has(id)) return;
      clearTimeout(timer); pending.delete(id); reject(error);
    });
  });
}
function broadcast(event) {
  if (event.type === 'state') {
    latestAgentState = { value: event.value, message: event.message || '' };
    tray?.setToolTip(`ALTWISP — ${latestAgentState.message || event.value}`);
  }
  overlay?.handle(event);
  if (!dashboard?.isDestroyed() && (event.type !== 'volume' || dashboard?.isVisible())) {
    dashboard?.webContents.send('agent-event', event);
  }
}
function startWorker() {
  const sourcePython = [
    path.join(__dirname, '..', '.venv-worker', 'Scripts', 'python.exe')
  ].find(fs.existsSync);
  const executable = app.isPackaged ? path.join(process.resourcesPath, 'native', 'altwisp-worker.exe') : sourcePython;
  if (!executable) {
    broadcast({ type: 'state', value: 'unavailable', message: 'Background worker unavailable' });
    broadcast({ type: 'error', title: 'Background worker unavailable', message: 'Run npm run build:worker once to prepare the native hotkey and microphone worker.' });
    return;
  }
  const args = app.isPackaged ? [] : [path.join(__dirname, '..', 'native', 'agent.py')];
  const workerCwd = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
  worker = spawn(executable, args, { cwd: workerCwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const currentWorker = worker;
  const stableTimer = setTimeout(() => { if (worker === currentWorker) workerRestartAttempts = 0; }, 30000);
  worker.on('error', error => {
    console.error('Native worker failed to start:', error);
    broadcast({ type: 'state', value: 'unavailable', message: 'Background worker unavailable' });
    broadcast({ type: 'error', title: 'Background worker unavailable', message: error.message });
  });
  currentWorker.stdin.on('error', error => console.error('Worker command pipe failed:', error.code));
  readline.createInterface({ input: worker.stdout }).on('line', line => {
    if (worker !== currentWorker) return;
    let msg;
    try { msg = JSON.parse(line); }
    catch { console.error('Worker emitted an invalid message'); return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.replyTo) { const p = pending.get(msg.replyTo); if (!p) return; clearTimeout(p.timer); pending.delete(msg.replyTo); msg.ok ? p.resolve(msg.data) : p.reject(new Error(msg.error)); }
    else if (msg.type) broadcast(msg);
  });
  worker.stderr.on('data', data => console.error(String(data).trim()));
  worker.on('close', code => {
    clearTimeout(stableTimer);
    if (worker !== currentWorker) return;
    worker = null;
    for (const [id, request] of pending) { clearTimeout(request.timer); request.reject(new Error('Background worker stopped')); pending.delete(id); }
    if (app.isQuitting) return;
    broadcast({ type: 'state', value: 'unavailable', message: 'Reconnecting background worker…' });
    if (workerRestartAttempts < 5) {
      workerRestartAttempts += 1;
      workerRestartTimer = setTimeout(() => { workerRestartTimer = undefined; startWorker(); }, Math.min(1000 * workerRestartAttempts, 5000));
      broadcast({ type: 'error', title: 'Background worker restarted', message: `Worker stopped (exit ${code}); retrying automatically.` });
    } else {
      broadcast({ type: 'error', title: 'Background worker stopped', message: `Exit code ${code}. Restart ALTWISP to try again.` });
    }
  });
}
function createTray() {
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'assets', 'tray.png')
    : path.join(__dirname, '..', 'assets', 'tray.png');
  tray = new Tray(nativeImage.createFromPath(iconPath).resize({width: 20, height: 20}));
  tray.setToolTip(`ALTWISP — ${latestAgentState.message}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open dashboard', click: () => { dashboard.show(); dashboard.focus(); } },
    { label: 'Start / stop dictation', click: () => workerCommand('toggle').catch(error => {
      tray.displayBalloon({ title: 'ALTWISP could not toggle dictation', content: error.message });
    }) },
    { type: 'separator' }, { label: 'Quit ALTWISP', click: () => { app.isQuitting = true; app.quit(); } }
  ]));
  tray.on('click', () => { dashboard.show(); dashboard.focus(); });
  tray.on('double-click', () => { dashboard.show(); dashboard.focus(); });
}

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(() => {
  createWindows();
  startWorker();
  createTray();
});
app.on('second-instance', () => { dashboard?.show(); dashboard?.focus(); });
let shutdownStarted = false;
let shutdownFinished = false;
app.on('before-quit', event => {
  app.isQuitting = true;
  overlay?.close();
  overlay = null;
  if (workerRestartTimer) clearTimeout(workerRestartTimer);
  if (!worker || shutdownFinished) return;
  event.preventDefault();
  if (shutdownStarted) return;
  shutdownStarted = true;
  const exitingWorker = worker;
  const deadline = setTimeout(() => { shutdownFinished = true; exitingWorker.kill(); app.quit(); }, 3000);
  exitingWorker.once('close', () => { clearTimeout(deadline); shutdownFinished = true; app.quit(); });
  try { exitingWorker.stdin.end(JSON.stringify({name:'quit'})+'\n'); }
  catch { exitingWorker.kill(); }
});
app.on('window-all-closed', () => {});
ipcMain.handle('agent-command', async (_, {name,payload}) => {
  if (name === 'openReleases') return shell.openExternal('https://github.com/OREWA-PRANESH/ALTWISP/releases/latest');
  if (name === 'checkForUpdates') {
    const response = await fetch('https://api.github.com/repos/OREWA-PRANESH/ALTWISP/releases/latest', {
      headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'ALTWISP' },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(response.status === 404 ? 'Release information is private. Open the release page with an authorized GitHub account.' : `GitHub returned HTTP ${response.status}`);
    const release = await response.json();
    const latest = String(release.tag_name || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(latest)) throw new Error('The latest release has no valid version tag');
    const current = app.getVersion();
    const toParts = version => version.split('.').map(Number);
    const a = toParts(latest), b = toParts(current);
    return { latest, current, available: a.some((part, index) => part > b[index] && a.slice(0, index).every((earlier, i) => earlier === b[i])) };
  }
  const data = await workerCommand(name,payload);
  if (name === 'saveSettings' && Object.hasOwn(payload, 'launch_at_login')) {
    app.setLoginItemSettings({ openAtLogin: !!payload.launch_at_login, args: LOGIN_ARGS });
  }
  return data;
});
ipcMain.on('window-action', (_, action) => { if(action==='minimize') dashboard.minimize(); if(action==='maximize') dashboard.isMaximized() ? dashboard.unmaximize() : dashboard.maximize(); if(action==='close') dashboard.hide(); if(action==='quit'){app.isQuitting=true;app.quit();} });
