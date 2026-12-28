const { describe, it, beforeEach, afterEach, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const child = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

// Only the input device is simulated. Bytes pass through the server's real
// command handler, silence detector, file writer and vault finalization.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wavesentry-session-'));
process.env.RECORDINGS_DIR = root;
const devices = [];
mock.method(child, 'execSync', () => '[]');
mock.method(child, 'spawnSync', () => ({ status: 0, stderr: '', stdout: '' }));
mock.method(child, 'spawn', (command, args) => {
  const input = Object.assign(new EventEmitter(), {
    command, args, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    kill() {
      this.stdout.end();
      this.stderr.end();
      this.emit('close', 0);
    }
  });
  devices.push(input);
  return input;
});
const server = require('../src/server');
const ws = new EventEmitter();
const messages = [];
ws.readyState = 1;
ws.send = data => messages.push(JSON.parse(data));
server.wss.clients.add(ws);
server.wss.emit('connection', ws);
const send = (command, params = {}) => ws.emit('message', JSON.stringify({ command, params }));
const device = 'Stereo Mix (Test input)';
const start = (auto, title) => send('start_recording', {
  device, title, artist: 'Fixture', autoSplitEnabled: auto, silenceThresholdDb: -45, silenceDurationMs: 500
});
const saved = () => messages.filter(m => m.type === 'recording_complete').map(m => m.data);
const status = () => messages.findLast(m => m.type === 'status')?.data;
function pcm(frames, offset = 0) {
  const block = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    block.writeInt16LE(7000 + ((i + offset) % 20000), 4 * i);
    block.writeInt16LE(-9000 - ((i * 7 + offset) % 21000), 4 * i + 2);
  }
  return block;
}
function samples(rec) {
  const file = fs.readFileSync(path.join(root, rec.filename));
  assert.equal(file.toString('ascii', 0, 4), 'RIFF');
  assert.equal(file.readUInt32LE(4), file.length - 8);
  assert.equal(file.readUInt16LE(20), 1);
  assert.equal(file.readUInt16LE(22), 2);
  assert.equal(file.readUInt32LE(24), 44100);
  assert.equal(file.readUInt16LE(34), 16);
  assert.equal(file.readUInt32LE(40), file.length - 44);
  assert.equal(rec.sizeBytes, file.length);
  return file.subarray(44);
}
async function awaitSaves(total) {
  for (let i = 0; i < 100 && saved().length < total; i++) await wait(10);
  assert.equal(saved().length, total, 'expected one complete WAV for every take');
}
after(async () => {
  await server.stopRecording();
  server.stopMonitoring();
  server.wss.clients.delete(ws);
  server.wss.close();
  mock.restoreAll();
  fs.rmSync(root, { recursive: true, force: true });
});
describe('recording continuity', () => {
  beforeEach(() => {
    devices.length = 0;
    messages.length = 0;
    send('start_monitoring', { device });
  });
  afterEach(async () => {
    await server.stopRecording();
    server.stopMonitoring();
  });

  it('keeps every stereo sample in three automatic takes, even in a buffered input burst', async () => {
    const before = saved().length;
    start(true, 'Split');
    assert.equal(status().recordingState, 'armed');
    const original = pcm(44100);
    const silence = Buffer.alloc(22050 * 4);
    const stream = Buffer.concat(Array(3).fill([original, silence]).flat());
    const source = devices.at(-1);
    for (let i = 0; i < stream.length; i += 65533) source.stdout.write(stream.subarray(i, i + 65533));
    // Give the writer time to release backpressure on the simulated pipe.
    await awaitSaves(before + 3);
    assert.equal(status().recordingState, 'armed', 'silence should re-arm even when input arrives faster than real time');
    assert.equal(devices.length, 1, 'opening a device for each split loses the first samples');
    assert.ok(source.args.includes('44100'));
    assert.equal(source.args.at(-1), '-');
    const tracks = saved().slice(before);
    assert.equal(new Set(tracks.map(t => t.filename)).size, 3);
    for (const rec of tracks) {
      assert.equal(rec.sourceKind, 'system_loopback');
      assert.ok(samples(rec).equals(Buffer.concat([original, silence])), 'saved samples differ from input');
      assert.equal(server.getRecordingMetadata(rec.filename).sourceKind, 'system_loopback');
    }
    send('stop_recording');
    assert.equal(status().recordingState, 'idle');
  });

  it('keeps three manual starts independent, including incomplete meter windows and staggered writes', async () => {
    const before = saved().length;
    const blocks = [pcm(32714, 43), pcm(10987, 154), pcm(44101, 322)];
    for (let i = 0; i < blocks.length; i++) {
      start(false, 'Take ' + (i + 1));
      const input = devices.at(-1);
      input.stdout.write(blocks[i].subarray(0, 31));
      input.stdout.write(blocks[i].subarray(31));
      send('stop_recording');
    }
    await awaitSaves(before + 3);
    assert.equal(devices.length, 1);
    for (let i = 0; i < blocks.length; i++) {
      const rec = saved().slice(before).find(t => t.filename.includes(`Take ${i + 1} [`));
      assert.ok(rec && samples(rec).equals(blocks[i]), `take ${i + 1} dropped or changed samples`);
    }
    assert.equal(status().recordingState, 'idle');
  });

  it('does not start a new split from stale meter levels or stop the input during recording', async () => {
    const before = saved().length;
    devices.at(-1).stdout.write(pcm(4410));
    start(true, 'Quiet');
    assert.equal(status().recordingState, 'armed');
    send('stop_monitoring');
    assert.equal(status().monitoring, true);
    devices.at(-1).stdout.write(Buffer.alloc(44100 * 4));
    send('stop_recording');
    assert.equal(status().recordingState, 'idle');
    assert.equal(saved().length, before);
  });

  it('flushes already buffered frames before switching manual takes under disk backpressure', async () => {
    const input = devices.at(-1);
    const first = pcm(44100 * 4);
    const second = pcm(4500, 133);
    start(false, 'Large');
    for (let i = 0; i < first.length; i += 32767) input.stdout.write(first.subarray(i, i + 32767));
    assert.ok(input.stdout.isPaused());
    send('stop_recording');
    start(false, 'Small');
    input.stdout.write(second);
    send('stop_recording');
    await awaitSaves(2);
    const large = saved().find(t => t.filename.includes('Large'));
    const small = saved().find(t => t.filename.includes('Small'));
    assert.ok(large && samples(large).equals(first));
    assert.ok(small && samples(small).equals(second));
  });

  it('retains only the most recent 100 ms of quiet audio before a split', async () => {
    start(true, 'Soft start');
    const pre = Buffer.alloc(4410 * 4);
    for (let i = 0; i < pre.length; i += 2) pre.writeInt16LE(40, i);
    const loud = pcm(8820);
    const input = devices.at(-1);
    input.stdout.write(Buffer.concat([Buffer.alloc(44100 * 4), pre, loud]));
    send('stop_recording');
    await awaitSaves(1);
    assert.ok(samples(saved()[0]).equals(Buffer.concat([pre, loud])));
  });

  it('saves the final partial window on disconnection and can reopen for the next take', async () => {
    const first = pcm(15678);
    start(false, 'Interrupted');
    const input = devices.at(-1);
    input.stdout.write(first);
    input.kill();
    await awaitSaves(1);
    assert.ok(samples(saved()[0]).equals(first));
    assert.equal(status().monitoring, false);
    assert.ok(messages.some(m => m.type === 'error' && /input stopped/i.test(m.data.message)));
    start(false, 'Reconnected');
    assert.notEqual(devices.at(-1), input);
    const next = pcm(4321);
    devices.at(-1).stdout.write(next);
    send('stop_recording');
    await awaitSaves(2);
    assert.ok(samples(saved()[1]).equals(next));
  });

  it('does not leave a phantom track or empty staging file when stopped before the first sample', async () => {
    start(false, 'Empty');
    await server.stopRecording();
    assert.equal(saved().length, 0);
    assert.equal(status().recordingState, 'idle');
    assert.deepEqual(fs.readdirSync(path.join(root, '.staging')), []);
  });

  it('captures the selected Windows output across takes and never falls back to an input', async t => {
    t.mock.method(os, 'platform', () => 'win32');
    const selected = 'wasapi-loopback:{render}.{focusrite}';
    send('start_monitoring', { device: selected });
    const helper = devices.at(-1);
    assert.equal(path.basename(helper.command), 'WaveSentryLoopback.exe');
    assert.deepEqual(helper.args, ['--capture', '{render}.{focusrite}']);
    for (let i = 1; i <= 2; i++) {
      const data = pcm(7500, i);
      send('start_recording', { device: selected, title: 'Playback ' + i });
      assert.equal(status().recordingDevice, selected);
      helper.stdout.write(data);
      send('stop_recording');
      await awaitSaves(i);
      const track = saved().at(-1);
      assert.ok(samples(track).equals(data));
      assert.equal(track.track.publishEligible, false);
      assert.equal(track.sourceKind, 'system_loopback');
      assert.equal(server.getRecordingMetadata(track.filename).captureDevice, selected);
      assert.equal(devices.at(-1), helper);
    }
    helper.kill();
    assert.equal(status().monitoring, false);
    assert.ok(messages.some(m => m.type === 'error' && /output capture stopped/i.test(m.data.message)));
    assert.equal(devices.at(-1), helper);
  });
});
