const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('node:path');
const {
  startServer, stopMonitoring, stopRecording, server, getRecordingMetadata, RECORDINGS_DIR
} = require('./server.js');
const { exportPlan, saveExport } = require('./audio-export');

let mainWindow;
let origin;
let pendingExport = null;
let closing = false;

function isApplicationFrame(event) {
  const frame = event.senderFrame;
  return mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents &&
    frame && frame === event.sender.mainFrame && frame.url === origin + '/';
}

ipcMain.handle('wavesentry:save-track', async (event, settings) => {
  if (closing || !isApplicationFrame(event) || pendingExport) return { error: 'Export is unavailable.' };
  const controller = new AbortController();
  pendingExport = { controller, save: null };
  try {
    const output = exportPlan(settings.source, settings);
    const selection = await dialog.showSaveDialog(mainWindow, {
      title: 'Export track',
      defaultPath: path.join(app.getPath('music'), output.filename),
      filters: [{ name: output.label, extensions: [output.ext] }],
      properties: ['createDirectory', 'showOverwriteConfirmation']
    });
    if (selection.canceled || controller.signal.aborted) return { canceled: true };
    pendingExport.save = saveExport({
      output, recordingsDir: RECORDINGS_DIR,
      metadata: getRecordingMetadata(output.source), signal: controller.signal
    }, selection.filePath);
    return { filename: await pendingExport.save };
  } catch (err) {
    if (controller.signal.aborted) return { canceled: true };
    const message = {
      ENOENT: 'The source or destination is no longer available.',
      EACCES: 'Choose a folder where you have permission to save.',
      EEXIST: 'A file with that name exists. Choose another name.',
      ENOSPC: 'There is not enough space to export this recording.'
    }[err.code];
    return { error: message || (err.code ? 'Could not save this file. Choose another location.' : err.message) };
  } finally {
    pendingExport = null;
  }
});

ipcMain.on('wavesentry:cancel-export', event => {
  if (isApplicationFrame(event)) pendingExport?.controller.abort();
});

async function createWindow() {
  if (!origin) {
    try {
      origin = `http://127.0.0.1:${await startServer()}`;
    } catch (err) {
      console.error('Failed to start embedded server:', err);
      app.quit();
      return;
    }
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 680,
    backgroundColor: '#d9d4cc',
    autoHideMenuBar: true,
    title: 'WaveSentry Pro',
    icon: path.join(__dirname, '..', 'public', 'favicon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });

  mainWindow.loadURL(origin);
  mainWindow.on('closed', () => {
    pendingExport?.controller.abort();
    mainWindow = null;
  });
}

app.on('ready', createWindow);

app.on('before-quit', event => {
  if (closing) return;
  event.preventDefault();
  closing = true;
  pendingExport?.controller.abort();
  // Let the recorder finish its WAV and any canceled export remove its temporary file.
  const saved = stopRecording();
  stopMonitoring();
  server.close();
  Promise.allSettled([saved, pendingExport?.save]).then(() => app.quit());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (mainWindow === null) createWindow();
});
