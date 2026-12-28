'use strict';
const { describe, it, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const child = require('node:child_process');
const { helperPath, parseWindowsOutputs } = require('../src/windows-loopback');
const { isDedicatedInputDevice, buildCaptureProcessSpec, sourceKindForDevice } = require('../src/owned-audio');

const outputs = [
  { id: '{render}.{screen}', name: 'Display', isDefault: false },
  { id: '{render}.{speakers}', name: 'Speakers (Focusrite USB Audio)', isDefault: true }
];
const id = 'wasapi-loopback:' + outputs[1].id;
const lineIn = 'Analogue 1 + 2 (Focusrite USB Audio)';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wavesentry-loopback-'));
process.env.RECORDINGS_DIR = root;
let missing = '';
const scan = mock.method(child, 'spawnSync', (command, args, opts) => {
  if (missing === command) return { error: new Error('Missing for test') };
  if (command === 'ffmpeg') return { status: 1, stdout: '', stderr: '[dshow] "' + lineIn + '" (audio)' };
  if (command !== helperPath() || args.join(' ') !== '--list' || !opts.windowsHide) {
    return { status: 2, stderr: 'Unexpected command' };
  }
  return { status: 0, stdout: JSON.stringify(outputs) };
});
const server = require('../src/server');
after(() => {
  server.wss.close();
  mock.restoreAll();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Windows speaker output', () => {
  it('lists the default playback endpoint first and retains the separate physical input', () => {
    missing = '';
    const devices = server.listDevicesWindows();
    assert.equal(scan.mock.callCount(), 2);
    assert.deepEqual(devices.map(d => d.type), ['output', 'output', 'input']);
    assert.deepEqual(devices.map(d => d.isDefault), [true, false, false]);
    assert.equal(devices[0].id, id);
    assert.equal(devices[0].description, 'System audio: Speakers (Focusrite USB Audio)');
    assert.equal(devices[0].captureMode, 'system_loopback');
    assert.equal(devices[2].id, lineIn);
    assert.equal(devices[2].captureMode, 'owned_input');
  });

  it('keeps physical inputs and playback independent on scan failures', () => {
    missing = helperPath();
    const available = server.listDevicesWindows();
    assert.deepEqual(available.map(d => d.name), [lineIn]);
    assert.equal(available[0].isDefault, true);
    missing = 'ffmpeg';
    assert.deepEqual(server.listDevicesWindows().map(d => d.type), ['output', 'output']);
    missing = '';
  });

  it('distinguishes identically named devices by ID and ignores invalid or repeated entries', () => {
    const name = 'Monitor "L" & R — Áudio';
    const devices = parseWindowsOutputs(JSON.stringify([
      { name, id: 'opaque 1' }, { name, id: 'opaque 2' }, { name, id: 'opaque 1' },
      { id: 'a' }, null, { id: '', name }, { id: 'bad\0id', name }
    ]));
    assert.equal(devices.length, 2);
    assert.equal(devices[0].name, name);
    assert.notEqual(devices[0].id, devices[1].id);
    assert.throws(() => parseWindowsOutputs('{}'), /device list/);
  });

  it('routes only the selected endpoint to the packaged PCM helper and excludes it from handoff', () => {
    const spec = buildCaptureProcessSpec({ platform: 'win32', device: id });
    assert.ok(path.isAbsolute(spec.command));
    assert.equal(path.basename(spec.command), 'WaveSentryLoopback.exe');
    assert.deepEqual(spec.args, ['--capture', outputs[1].id]);
    assert.equal(isDedicatedInputDevice(id), false);
    assert.equal(sourceKindForDevice(id), 'system_loopback');
    assert.equal(buildCaptureProcessSpec({ platform: 'win32', device: lineIn }).command, 'ffmpeg');
    assert.throws(() => buildCaptureProcessSpec({ platform: 'win32', device: 'wasapi-loopback:' }), /playback device/);
    assert.throws(() => buildCaptureProcessSpec({ platform: 'win32', device: id, sampleRate: 48000 }), /44.1/);
  });
});
