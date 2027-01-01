// What Marquee needs from the browser itself: safe storage, the device key, dates, full screen and the video.
// The app (WebAssembly) calls these through `marquee`; see Bridge.kt for the other side.
(() => {
  'use strict';

  // ---- Storage ---------------------------------------------------------------------------------------------
  // The sign-in is encrypted with a key the browser keeps and never hands out, and so is the device's signing
  // key, so neither can be read from the browser's files or copied to another computer as text.

  const database = new Promise((done, failed) => {
    const open = indexedDB.open('marquee', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onsuccess = () => done(open.result);
    open.onerror = () => failed(open.error);
  });
  const keys = (mode, act) => database.then(db => new Promise((done, failed) => {
    const tx = db.transaction('keys', mode);
    const request = act(tx.objectStore('keys'));
    tx.oncomplete = () => done(request.result);
    tx.onerror = () => failed(tx.error);
  }));
  const toText = bytes => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s); };
  const toBytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

  let secretKey;
  let device;
  const SECRET = 'marquee.secret.';

  async function prepare() {
    if (!globalThis.isSecureContext || !crypto.subtle) throw new Error('This page has to be opened over https.');
    secretKey = await keys('readonly', s => s.get('secrets'));
    if (!secretKey) {
      secretKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await keys('readwrite', s => s.put(secretKey, 'secrets'));
    }
    device = await keys('readonly', s => s.get('device'));
    if (!device) {
      let pair;
      try {
        pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
      } catch {
        throw new Error('This browser is too old for Marquee. Update it, or use the latest Chrome, Edge, Firefox or Safari.');
      }
      device = { id: crypto.randomUUID(), client: crypto.randomUUID(), key: pair.privateKey, open: toText(await crypto.subtle.exportKey('raw', pair.publicKey)) };
      await keys('readwrite', s => s.put(device, 'device'));
    }
    const secrets = {};
    for (const name of Object.keys(localStorage).filter(k => k.startsWith(SECRET))) {
      try {
        const bytes = toBytes(localStorage.getItem(name));
        const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, secretKey, bytes.slice(12));
        secrets[name.slice(SECRET.length)] = new TextDecoder().decode(text);
      } catch { localStorage.removeItem(name); }
    }
    return JSON.stringify({ keyId: device.id, clientId: device.client, publicKey: device.open, secrets });
  }

  // One after the other, so the last value given is the one kept.
  let writing = Promise.resolve();
  function putSecret(name, value) {
    writing = writing.then(async () => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, secretKey, new TextEncoder().encode(value)));
      const all = new Uint8Array(12 + bytes.length);
      all.set(iv); all.set(bytes, 12);
      localStorage.setItem(SECRET + name, toText(all));
    }).catch(e => console.error('Could not store', name, e));
  }
  function deleteSecret(name) { writing = writing.then(() => localStorage.removeItem(SECRET + name)); }

  const sign = async data => toText(await crypto.subtle.sign({ name: 'Ed25519' }, device.key, toBytes(data)));

  // ---- Leaving the page --------------------------------------------------------------------------------------
  // What is sent while the page closes (the place in a film, freeing a tuner) must outlive it.
  let leaving = false;
  const plainFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (what, options) => plainFetch(what, leaving ? { ...options, keepalive: true, signal: undefined } : options);
  let onLeave = () => {};
  addEventListener('pagehide', () => { leaving = true; try { onLeave(); } finally { setTimeout(() => { leaving = false; }, 1000); } });

  // The browser's Back does what Back does in Marquee.
  function canvas() {
    const find = root => root.querySelector('canvas') ?? [...root.querySelectorAll('*')].map(e => e.shadowRoot && find(e.shadowRoot)).find(Boolean);
    const app = document.getElementById('app');
    return find(app.shadowRoot ?? app);
  }
  // Keys go to the app without a click first: once it is drawn, and whenever the page comes back to the front.
  function takeKeyboard(tries = 50) {
    const c = canvas();
    if (c) { if (document.activeElement === document.body) c.focus({ preventScroll: true }); } else if (tries > 0) setTimeout(() => takeKeyboard(tries - 1), 100);
  }
  addEventListener('focus', () => takeKeyboard(0));
  document.addEventListener('fullscreenchange', () => takeKeyboard(0));
  function pressEscape() {
    for (const type of ['keydown', 'keyup']) canvas()?.dispatchEvent(new KeyboardEvent(type, { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true, composed: true }));
  }
  history.replaceState({ marquee: 0 }, '');
  history.pushState({ marquee: 1 }, '');
  addEventListener('popstate', () => { history.pushState({ marquee: 1 }, ''); pressEscape(); });

  // ---- A trailer in a card: its own video element, under the app, where the card leaves a window for it ------
  const preview = document.getElementById('preview');
  const shown = { started: false, ended: false };
  preview.addEventListener('playing', () => { shown.started = true; });
  preview.addEventListener('ended', () => { shown.ended = true; });
  preview.addEventListener('error', () => { shown.ended = true; });
  function previewOpen(url, sound) {
    shown.started = false; shown.ended = false;
    preview.muted = !sound;
    preview.src = url;
    preview.hidden = false;
    // Sound needs a key press or click on the page first; without one it plays silently rather than not at all.
    preview.play().catch(e => {
      if (e.name !== 'NotAllowedError' || preview.muted) { shown.ended = true; return; }
      preview.muted = true;
      preview.play().catch(() => { shown.ended = true; });
    });
  }
  function previewClose() {
    preview.pause(); preview.removeAttribute('src'); preview.load(); preview.hidden = true;
  }
  // A tab in the background keeps no trailer going.
  document.addEventListener('visibilitychange', () => { if (document.hidden && !preview.hidden) { previewClose(); shown.ended = true; } });

  // ---- The video --------------------------------------------------------------------------------------------
  const video = document.getElementById('video');
  let Hls;
  let hls = null;
  let live = false;
  let failures = 0;
  let wantSubtitles = false;
  let raised = false;
  const state = { error: '', ended: false, loading: true };

  for (const name of ['waiting', 'seeking', 'stalled']) video.addEventListener(name, () => { if (video.readyState < 3) state.loading = true; });
  for (const name of ['playing', 'canplay', 'seeked']) video.addEventListener(name, () => { if (video.readyState >= 3) { state.loading = false; failures = 0; } });
  video.addEventListener('ended', () => { state.ended = true; });

  // Subtitles are drawn by the browser; they move up out of the way of the controls.
  function placeCues() {
    for (const track of video.textTracks) for (const cue of track.activeCues ?? []) if ('line' in cue) { cue.snapToLines = false; cue.line = (raised ? 81 : 96) - 6.5 * cue.text.split('\n').length; }
  }
  video.textTracks.addEventListener('addtrack', e => e.track?.addEventListener('cuechange', placeCues));
  function applySubtitles() {
    if (!hls) return;
    hls.subtitleDisplay = wantSubtitles;
    hls.subtitleTrack = wantSubtitles && hls.subtitleTracks.length ? 0 : -1;
  }

  function open(url, headers, startSeconds, isLive, subtitles) {
    close();
    live = isLive; failures = 0; wantSubtitles = subtitles;
    Object.assign(state, { error: '', ended: false, loading: true });
    video.hidden = false;
    // A plain video file (a trailer) the browser plays itself; it carries what it needs in its address.
    if (!/\.m3u8(\?|$)/.test(new URL(url).pathname + '?')) {
      video.src = url;
      video.onerror = () => { state.error = 'the video could not be loaded'; state.loading = false; };
      play();
      return;
    }
    video.onerror = null;
    if (!Hls?.isSupported()) { state.error = 'this browser has no support for streaming video'; return; }
    const send = JSON.parse(headers);
    // The server converts as it goes, so the first piece after a jump can take a while.
    const patient = { default: {
      maxTimeToFirstByteMs: 60000, maxLoadTimeMs: 120000,
      timeoutRetry: { maxNumRetry: 3, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
    } };
    const player = hls = new Hls({
      startPosition: isLive ? -1 : startSeconds,
      maxBufferLength: 40, maxMaxBufferLength: 90, backBufferLength: 60,
      // Live: play this many seconds behind the newest moment (LIVE_RESERVE_MS), where "Go live" lands too, and
      // never speed up to close the gap, so channels that arrive in bursts don't stop when one is late.
      liveSyncDuration: 12, maxLiveSyncPlaybackRate: 1,
      manifestLoadPolicy: patient, playlistLoadPolicy: patient, fragLoadPolicy: patient,
      xhrSetup: xhr => { for (const [name, value] of Object.entries(send)) xhr.setRequestHeader(name, value); },
    });
    // After hls.js has made its own choice, which it does right after telling of the tracks.
    player.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => setTimeout(applySubtitles));
    player.on(Hls.Events.MEDIA_ATTACHED, () => setTimeout(applySubtitles));
    player.on(Hls.Events.MANIFEST_PARSED, () => { play(); });
    player.on(Hls.Events.ERROR, (_, e) => {
      if (!e.fatal) return;
      console.warn('Video:', e.type, e.details, e.response?.code ?? '', e.error?.message ?? '');
      if (++failures > 5) { state.error = e.response?.code ? `the server answered ${e.response.code}` : e.details; player.stopLoad(); return; }
      state.loading = true;
      if (e.type === Hls.ErrorTypes.MEDIA_ERROR) player.recoverMediaError();
      else setTimeout(() => { if (hls === player) player.startLoad(); }, 1500);
    });
    player.loadSource(url);
    player.attachMedia(video);
  }
  // Refused when the page has not been touched yet; it then waits, paused, for a key or a click.
  function play() { video.play().catch(e => { if (e.name === 'NotAllowedError') state.loading = false; }); }
  function close() {
    hls?.destroy(); hls = null;
    video.pause(); video.removeAttribute('src'); video.load(); video.hidden = true;
  }
  const liveEdge = () => hls?.liveSyncPosition ?? (video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0);

  // ---- Full screen -----------------------------------------------------------------------------------------
  const isFull = () => document.fullscreenElement !== null;
  async function setFull(on) {
    try {
      if (on && !isFull()) {
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
        // Esc then means Back, as everywhere; holding it still leaves full screen.
        await navigator.keyboard?.lock?.(['Escape']);
      } else if (!on && isFull()) {
        navigator.keyboard?.unlock?.();
        await document.exitFullscreen();
      }
    } catch { /* the browser wants a key or click first */ }
  }

  const can = type => (globalThis.MediaSource ?? globalThis.ManagedMediaSource)?.isTypeSupported(type) ?? false;
  const date = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const fullDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Browser';
  const system = /Windows/.test(agent) ? 'Windows' : /Mac OS/.test(agent) ? 'Mac' : /CrOS/.test(agent) ? 'Chromebook' : 'computer';

  globalThis.marquee = {
    prepare, putSecret, deleteSecret, sign,
    getSetting: name => localStorage.getItem('marquee.setting.' + name),
    putSetting: (name, value) => localStorage.setItem('marquee.setting.' + name, value),
    browser: () => browser,
    system: () => system,
    videoCodecs: () => ['h264', ...(can('video/mp4; codecs="hvc1.2.4.L153.B0"') ? ['hevc'] : [])].join(),
    clock: seconds => time.format(seconds * 1000),
    day: seconds => date.format(seconds * 1000).replace(',', ''),
    date: seconds => fullDate.format(seconds * 1000),
    startPage: () => decodeURIComponent(location.hash.slice(1)),
    started: () => { document.getElementById('start')?.remove(); takeKeyboard(); },
    failed: message => { const p = document.createElement('p'); p.textContent = message; document.querySelector('#start > div')?.append(p); },
    // A window opened without a key or click would be blocked.
    openLink: url => { if (navigator.userActivation?.isActive === false) return false; window.open(url, '_blank', 'noopener'); return true; },
    onLeave: act => { onLeave = act; },
    rest: on => { document.body.classList.toggle('resting', on); },
    isFull,
    setFull: on => { setFull(on); },
    useHls: type => { Hls = type; },
    preview: {
      open: previewOpen,
      close: previewClose,
      // In CSS pixels.
      place: (x, y, w, h, radius) => { const s = preview.style; s.left = x + 'px'; s.top = y + 'px'; s.width = w + 'px'; s.height = h + 'px'; s.borderRadius = radius + 'px'; },
      started: () => shown.started,
      ended: () => shown.ended,
    },
    video: {
      open, close, play,
      pause: () => video.pause(),
      seek: seconds => { state.ended = false; video.currentTime = Math.max(0, seconds); },
      toLive: () => { video.currentTime = liveEdge(); play(); },
      behind: () => live ? Math.max(0, liveEdge() - video.currentTime) : 0,
      position: () => video.currentTime,
      paused: () => video.paused && !video.ended,
      loading: () => state.loading,
      ended: () => state.ended,
      error: () => state.error,
      volume: () => video.volume,
      setVolume: v => { video.volume = Math.min(1, Math.max(0, v)); video.muted = false; },
      muted: () => video.muted,
      setMuted: on => { video.muted = on; },
      speed: () => video.playbackRate,
      setSpeed: v => { video.playbackRate = v; },
      subtitles: () => wantSubtitles,
      setSubtitles: on => { wantSubtitles = on; applySubtitles(); },
      raise: on => { raised = on; placeCues(); },
      // For the Info panel.
      width: () => video.videoWidth,
      height: () => video.videoHeight,
      ahead: () => {
        const b = video.buffered, t = video.currentTime;
        for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= t) return b.end(i) - t;
        return 0;
      },
      dropped: () => video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0,
      codecs: () => { const l = hls?.levels?.[hls.currentLevel]; return l ? `${l.videoCodec ?? ''},${l.audioCodec ?? ''}` : ','; },
      estimate: () => hls?.bandwidthEstimate ?? 0,
    },
  };
})();
