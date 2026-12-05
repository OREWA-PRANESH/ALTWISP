const { app, screen } = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const appDirArg = process.argv.find(arg => arg.startsWith('--app-dir='));
const appDir = appDirArg ? appDirArg.slice('--app-dir='.length) : path.join(__dirname, '..');
const { RecorderOverlay } = require(path.join(appDir, 'electron/recorder-overlay'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let recorder;
app.on('window-all-closed', () => {});

async function until(check, message, timeout = 3000) {
  const deadline = performance.now() + timeout;
  do {
    if (await check()) return;
    await wait(15);
  } while (performance.now() < deadline);
  assert.fail(message);
}

async function painted(win) {
  let image;
  try { image = await win.webContents.capturePage(); }
  catch (error) {
    if (error.message === 'UnknownVizError') return false;
    throw error;
  }
  if (image.isEmpty()) return false;
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  const center = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
  return bitmap[center] > 85 && bitmap[center + 3] > 240;
}

app.whenReady().then(async () => {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  recorder = new RecorderOverlay();
  const state = value => recorder.handle({ type: 'state', value });
  const volume = value => recorder.handle({ type: 'volume', value });

  // Activation before the page has finished loading must be retained.
  state('starting');
  const win = recorder.window;
  await until(() => win.isVisible(), 'Cold activation never showed the native window');
  await until(() => painted(win), 'Cold activation did not paint the orb');
  assert.equal(win.isFocused(), false);
  state('listening');
  const bounds = win.getBounds();
  assert.ok(bounds.y + bounds.height <= display.workArea.y + display.workArea.height - 10);
  volume(1);
  const animated = () => win.webContents.executeJavaScript("!!document.querySelector('.reactive').style.transform");
  await until(animated, 'Volume did not change the orb');
  await until(async () => !(await animated()), 'Orb did not settle when volume samples stopped');
  state('processing');
  assert.equal(win.isVisible(), false);

  const timings = [];
  for (let i = 0; i < 100; i++) {
    const started = performance.now();
    state('starting');
    assert.ok(win.isVisible(), `Native window hidden at activation ${i + 1}`);
    await until(() => painted(win), `Painted orb missing at activation ${i + 1}`);
    timings.push(performance.now() - started);
    state('listening');
    assert.deepEqual(win.getBounds(), bounds, `Geometry changed at activation ${i + 1}`);
    assert.equal(win.isFocused(), false);
    state('processing');
    assert.equal(win.isVisible(), false);
    state('idle');
  }
  timings.sort((a, b) => a - b);
  console.log('100 warm activations, first captured orb pixels in ms', JSON.stringify({
    median: +timings[49].toFixed(1), p95: +timings[94].toFixed(1), max: +timings[99].toFixed(1)
  }));

  state('starting');
  state('listening');
  win.webContents.forcefullyCrashRenderer();
  await until(() => recorder.window && recorder.window !== win && recorder.window.isVisible(),
    'Renderer crash left the active recorder window hidden');
  await until(() => painted(recorder.window), 'Replacement renderer did not paint the orb');
  state('idle');
  assert.equal(recorder.window.isVisible(), false);
  recorder.close();
  console.log('PASS: cold activation, 100 visible cycles, meter and idle, stable bounds, no focus steal, renderer recovery');
  app.quit();
}).catch(error => {
  console.error(error);
  recorder?.close();
  app.exit(1);
});
