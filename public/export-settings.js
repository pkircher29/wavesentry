'use strict';
// The download handler, desktop save dialog and renderer agree on the exact name.
const ExportSettings = (() => {
  const formats = {
    wav: { label: 'WAV', ext: 'wav', mime: 'audio/wav', lossless: true },
    flac: { label: 'FLAC', ext: 'flac', mime: 'audio/flac', lossless: true },
    mp3: { label: 'MP3', ext: 'mp3', mime: 'audio/mpeg' },
    aac: { label: 'M4A (AAC)', ext: 'm4a', mime: 'audio/mp4' },
    ogg: { label: 'Ogg Vorbis', ext: 'ogg', mime: 'audio/ogg' }
  };

  function plan({ name, format = 'mp3', bitrate = '320k' }) {
    const key = typeof format === 'string' ? format.toLowerCase() : '';
    const id = key === 'm4a' ? 'aac' : key;
    if (!Object.hasOwn(formats, id)) throw new Error('Unsupported export format');
    const target = formats[id];
    if (typeof name !== 'string' || /[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(name)) {
      throw new Error('Use a file name without path separators or reserved characters.');
    }
    const base = name.trim().normalize('NFC').replace(/(?:\.(?:wav|flac|mp3|m4a|aac|ogg))+$/i, '').trim();
    if (!base || /^\.+$/.test(base)) throw new Error('Enter a file name.');
    if (base.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) {
      throw new Error('Choose a different file name. This name is reserved.');
    }
    if (new TextEncoder().encode(base).length > 230) throw new Error('Choose a shorter file name.');
    const rate = ['128k', '192k', '256k', '320k'].includes(bitrate) ? bitrate : '320k';
    return { ...target, format: id, filename: `${base}.${target.ext}`, bitrate: target.lossless ? null : rate };
  }

  function suggestedName(track) {
    const source = track.filename.replace(/\.[^.]+$/, '');
    const named = track.title && track.title !== 'Owned Recording';
    const artist = track.artist && track.artist !== 'Unknown Artist' ? `${track.artist} - ` : '';
    let value = named ? artist + track.title : source;
    value = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
    return value || source;
  }
  return { formats, plan, suggestedName };
})();
if (typeof module !== 'undefined') module.exports = ExportSettings;
