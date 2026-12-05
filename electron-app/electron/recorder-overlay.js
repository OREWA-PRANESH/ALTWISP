const { BrowserWindow, screen } = require('electron');
const path = require('node:path');
const { positionOverlay } = require('./overlay-geometry');

class RecorderOverlay {
  constructor() {
    this.state = 'idle';
    this.remainingRetries = 2;
    this.displayChanged = () => this.position();
    for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
      screen.on(event, this.displayChanged);
    }
    this.createWindow();
  }

  createWindow() {
    const win = this.window = new BrowserWindow({
      width: 58, height: 58, frame: false, transparent: true, backgroundColor: '#00000000',
      thickFrame: false, roundedCorners: false, resizable: false, show: false,
      skipTaskbar: true, focusable: false, alwaysOnTop: true, hasShadow: false,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true }
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true);
    win.setTitle('ALTWISP Recorder');
    win.webContents.on('did-start-loading', () => {
      this.ready = false;
      this.sync();
    });
    win.webContents.on('did-finish-load', () => {
      this.ready = true;
      this.sync();
    });
    win.webContents.on('render-process-gone', (_, details) => {
      if (!win.isDestroyed()) {
        console.error('Recorder renderer exited:', details.reason);
        win.destroy();
      }
    });
    win.on('closed', () => {
      this.window = null;
      this.ready = false;
      if (!this.closed && this.remainingRetries > 0) {
        this.remainingRetries--;
        this.retry = setTimeout(() => {
          this.retry = null;
          this.createWindow();
        }, 250);
      }
    });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'overlay.html')).catch(error => {
      if (!win.isDestroyed()) {
        console.error('Recorder overlay failed to load:', error.message);
        win.destroy();
      }
    });
  }

  position() {
    if (!this.window?.isVisible()) return;
    const display = screen.getAllDisplays().find(item => item.id === this.displayId)
      || screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    this.displayId = display.id;
    positionOverlay(this.window, display);
  }

  sync() {
    const win = this.window;
    if (!win) return;
    if (!this.ready || !['starting', 'listening'].includes(this.state)) {
      if (win.isVisible()) win.hide();
      return;
    }
    if (win.isVisible()) return;
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    this.displayId = display.id;
    positionOverlay(win, display);
    win.showInactive();
  }

  handle(event) {
    if (this.closed) return;
    if (event.type === 'state') {
      const activated = event.value === 'starting' && this.state !== 'starting';
      this.state = event.value;
      if (activated) {
        this.remainingRetries = 2;
        if (!this.window && !this.retry) this.createWindow();
      }
      this.sync();
    } else if (event.type === 'volume' && this.state === 'listening' && this.window?.isVisible()) {
      this.window.webContents.send('agent-event', event);
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    for (const event of ['display-metrics-changed', 'display-added', 'display-removed']) {
      screen.removeListener(event, this.displayChanged);
    }
    this.window?.destroy();
  }
}

module.exports = { RecorderOverlay };
