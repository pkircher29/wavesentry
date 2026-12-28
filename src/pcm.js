'use strict';
const fs = require('node:fs');

const RATE = 44100;
const FRAME_BYTES = 4; // signed 16-bit little-endian stereo
const WINDOW_BYTES = RATE / 100 * FRAME_BYTES; // 10 ms, independent of pipe chunking
const MAX_DATA_BYTES = 0xffffffff - 36;

function wavHeader(bytes) {
  const h = Buffer.alloc(44);
  h.write('RIFF');
  h.writeUInt32LE(36 + bytes, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * FRAME_BYTES, 28);
  h.writeUInt16LE(FRAME_BYTES, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(bytes, 40);
  return h;
}

// Retain incomplete samples and meter windows across arbitrary OS pipe reads.
class PcmWindows {
  constructor(onWindow) {
    this.pending = Buffer.alloc(0);
    this.onWindow = onWindow;
  }

  push(chunk) {
    const block = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let i = 0;
    while (i + WINDOW_BYTES <= block.length) {
      this.onWindow(block.subarray(i, i + WINDOW_BYTES));
      i += WINDOW_BYTES;
    }
    this.pending = Buffer.from(block.subarray(i));
  }

  flush() {
    const end = this.pending.length - (this.pending.length % FRAME_BYTES);
    if (end) this.onWindow(this.pending.subarray(0, end));
    this.pending = this.pending.subarray(end);
  }
}

function levels(samples) {
  let sumL = 0, sumR = 0, peakL = 0, peakR = 0;
  for (let i = 0; i < samples.length; i += FRAME_BYTES) {
    const l = samples.readInt16LE(i) / 32768;
    const r = samples.readInt16LE(i + 2) / 32768;
    sumL += l * l;
    sumR += r * r;
    peakL = Math.max(peakL, Math.abs(l));
    peakR = Math.max(peakR, Math.abs(r));
  }
  const count = samples.length / FRAME_BYTES;
  return { rmsL: Math.sqrt(sumL / count), rmsR: Math.sqrt(sumR / count), peakL, peakR };
}

// Every take owns its descriptor and byte count. Sealing a previous take
// never stops the input or mutates the next take's buffers.
class WavWriter {
  constructor(file, input, onError) {
    this.file = file;
    this.input = input;
    this.onError = onError;
    this.bytes = 0;
    this.blocked = false;
  }

  // Wait for the first frame. A quick cancel or an unavailable input must
  // never leave a header-only file behind.
  open() {
    const fd = fs.openSync(this.file, 'wx', 0o600);
    this.stream = fs.createWriteStream(this.file, { fd, autoClose: false, highWaterMark: 256 * 1024 });
    this.closed = new Promise(resolve => {
      const close = (error) => {
        try {
          if (!error) {
            if (fs.fstatSync(fd).size !== 44 + this.bytes) throw new Error('Incomplete WAV payload');
            if (fs.writeSync(fd, wavHeader(this.bytes), 0, 44, 0) !== 44) throw new Error('Incomplete WAV header');
          }
        } catch (err) {
          error = err;
        } finally {
          try { fs.closeSync(fd); } catch (err) { error ||= err; }
          this.resumeInput();
        }
        resolve(error);
        if (error) this.onError(error);
      };
      this.stream.once('error', close);
      this.stream.once('finish', () => close(null));
    });
    this.stream.write(wavHeader(0));
  }

  resumeInput() {
    if (this.blocked) {
      this.blocked = false;
      this.input.resume();
    }
  }

  write(samples) {
    if (!this.stream) this.open();
    if (this.bytes + samples.length > MAX_DATA_BYTES) throw new Error('WAV size limit reached');
    this.bytes += samples.length;
    if (!this.stream.write(samples) && !this.blocked) {
      this.blocked = true;
      this.input.pause();
      this.stream.once('drain', () => this.resumeInput());
    }
  }

  async finish() {
    if (!this.stream) return;
    if (!this.stream.errored) this.stream.end();
    // The next take owns the input now, even while this descriptor closes.
    this.resumeInput();
    const failure = await this.closed;
    if (failure) throw failure;
  }
}

module.exports = { RATE, FRAME_BYTES, PcmWindows, WavWriter, levels };
