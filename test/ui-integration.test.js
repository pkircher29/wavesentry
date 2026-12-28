const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const publicDir = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(publicDir, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(publicDir, 'style.css'), 'utf8');

describe('owned-source Break-Wave UI', () => {
  it('collects artist and title instead of a system-capture prefix', () => {
    assert.match(html, /id="recording-artist"/);
    assert.match(html, /id="recording-title"/);
    assert.doesNotMatch(html, /id="filename-prefix"/);
    assert.match(app, /artist:\s*artist/);
    assert.match(app, /title:\s*title/);
  });

  it('offers the configured publish action and states the ownership boundary', () => {
    assert.match(app, /\/publish/);
    assert.match(app, /publish-btn/);
    assert.match(html, /purchased files directly to Auto-KJ/i);
    assert.match(html, /does not support capturing or ripping streaming services/i);
  });

  it('does not advertise loopback or Spotify capture', () => {
    assert.doesNotMatch(html, /virtual-audio-capturer/i);
    assert.doesNotMatch(html, /WASAPI Loopback/i);
    assert.doesNotMatch(html, /Spotify/i);
    assert.doesNotMatch(app, /virtual-audio-capturer/i);
  });

  it('opens an editable export form from each row as well as the player', () => {
    assert.match(app, /class="btn-rec-action export-btn"/);
    assert.match(app, /openExportModal\(rec\);/);
    assert.match(app, /openExportModal\(activeTrack\);/);
    assert.match(html, /<dialog id="export-modal"/);
    assert.match(html, /<input id="export-name"/);
    for (const format of ['wav', 'flac', 'mp3', 'aac', 'ogg']) {
      assert.ok(html.includes(`name="export-format" value="${format}"`));
    }
    assert.match(app, /window\.waveSentry\.saveTrack\(settings\)/);
    assert.match(app, /link\.download = output\.filename/);
  });

  it('wires device rescan, favorites, vault filters, and non-blocking notifications', () => {
    assert.match(html, /id="refresh-devices-btn"/);
    assert.match(app, /command:\s*'get_devices'/);
    assert.match(html, /id="filter-favorites"/);
    assert.match(html, /id="filter-eligible"/);
    assert.match(html, /id="meta-favorite"/);
    assert.match(html, /id="toast-container"/);
    assert.match(html, /id="delete-modal"/);
    assert.doesNotMatch(app, /window\.alert/);
    assert.doesNotMatch(css, /transition:\s*all\b/);
    assert.match(app, /rename-btn/);
    assert.match(app, /function startRename/);
    assert.match(css, /font-variant-numeric:\s*tabular-nums/);
  });
});
