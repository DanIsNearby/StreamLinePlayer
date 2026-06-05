(function () {
  'use strict';

  if (window.__portalPip) {
    window.__portalPip._reinject = Date.now();
    return;
  }

  const BRAND_URL = 'https://x.com/danisnearby';
  const BRAND = 'Made by StreamLine';
  const DEFAULT_VOLUME = 0.75;
  const REFRESH_DELAY_MS = 400;
  const REFRESH_COOLDOWN_MS = 2500;
  const hookedVideos = new WeakSet();
  const replacedPlayers = new WeakMap();
  const replacedPlayerList = new Set();
  let refreshTimer = null;
  let lastRefreshAt = 0;
  let tabWasHidden = false;
  let tabSuspended = false;
  let tabLeaveSnapshot = null;
  let spoofedHiddenDesc = null;
  let settingsReady = false;

  let settings = {
    replacePlayer: false,
    volume: DEFAULT_VOLUME
  };

  const clampVolume = (value) => {
    const vol = Number(value);
    if (!Number.isFinite(vol)) return DEFAULT_VOLUME;
    return Math.min(1, Math.max(0.05, vol));
  };

  const persistVolume = (volume) => {
    const vol = clampVolume(volume);
    if (settings.volume === vol) return;
    settings.volume = vol;
    window.dispatchEvent(
      new CustomEvent('streamline-volume-change', { detail: { volume: vol } })
    );
  };

  const applyVolumeToPlayers = (volume) => {
    const vol = clampVolume(volume);
    for (const player of replacedPlayerList) {
      player.syncingVolume = true;
      player.volumeBeforeMute = vol;
      if (!player.source.muted) {
        player.source.volume = vol;
      }
      player.syncVolumeUI();
      player.syncingVolume = false;
    }
  };

  const getNativeTabHidden = () => {
    if (!spoofedHiddenDesc?.get) {
      return document.hidden;
    }

    try {
      delete document.hidden;
      return document.hidden;
    } catch {
      return false;
    } finally {
      Object.defineProperty(document, 'hidden', spoofedHiddenDesc);
    }
  };

  const dispatchPlayerSpace = (vid) => {
    const eventInit = {
      key: ' ',
      code: 'Space',
      keyCode: 32,
      which: 32,
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window
    };

    try {
      vid?.focus?.({ preventScroll: true });
    } catch {}

    const keydown = new KeyboardEvent('keydown', eventInit);
    const keyup = new KeyboardEvent('keyup', eventInit);
    const keypress = new KeyboardEvent('keypress', { ...eventInit, charCode: 32 });

    const targets = new Set([
      document.activeElement,
      vid,
      document.body,
      document.documentElement,
      document,
      window
    ]);

    for (const target of targets) {
      if (!target) continue;
      target.dispatchEvent(keydown);
      target.dispatchEvent(keypress);
      target.dispatchEvent(keyup);
    }
  };

  const clickNativePlayButton = () => {
    const playBtn =
      document.querySelector('[data-a-target="player-play-pause-button"]') ||
      [...document.querySelectorAll('button[aria-label]')].find((btn) =>
        /play/i.test(btn.getAttribute('aria-label') || '')
      );
    if (playBtn instanceof HTMLElement) playBtn.click();
  };

  const withNativePlayerVisible = (fn) => {
    const player = replacedPlayerList.values().next().value;
    if (!player?.hiddenElements?.length) {
      fn();
      return;
    }

    for (const { el, display } of player.hiddenElements) {
      el.style.display = display || '';
    }

    try {
      fn();
    } finally {
      for (const { el } of player.hiddenElements) {
        el.style.display = 'none';
      }
    }
  };

  const clickNativeUnmuteButton = () => {
    const tryClick = () => {
      const muteBtn = document.querySelector('[data-a-target="player-mute-unmute-button"]');
      if (!(muteBtn instanceof HTMLElement)) return;

      const label = (muteBtn.getAttribute('aria-label') || '').toLowerCase();
      if (label.includes('unmute')) muteBtn.click();
    };

    withNativePlayerVisible(tryClick);
  };

  const unmutePlayerAudio = (player, volume) => {
    if (!player?.source) return;

    const vol = clampVolume(
      volume ?? player.volumeBeforeFreeze ?? player.volumeBeforeMute ?? DEFAULT_VOLUME
    );

    player.syncingVolume = true;
    player.source.muted = false;
    player.source.volume = vol;
    player.volumeBeforeMute = vol;
    player.syncingVolume = false;
    player.syncVolumeUI();
    clickNativeUnmuteButton();
  };

  const keepPlaying = () => {
    for (const player of replacedPlayerList) {
      if (!player.source?.paused) continue;
      player.source.play().catch(() => {});
    }
  };

  const capturePlaybackSnapshot = (player) => ({
    isFrozen: player.isFrozen,
    volumeBeforeMute: player.volumeBeforeMute,
    muted: player.isFrozen ? player.wasMutedBeforeFreeze : player.source.muted,
    volume: player.isFrozen
      ? player.volumeBeforeFreeze
      : player.source.muted
        ? player.volumeBeforeMute
        : player.source.volume
  });

  const applyPlaybackSnapshot = (player, snapshot) => {
    if (!player || !snapshot) return;

    player.isFrozen = false;
    player.volumeBeforeMute = snapshot.volumeBeforeMute ?? DEFAULT_VOLUME;

    if (snapshot.forceUnmute || !snapshot.muted) {
      unmutePlayerAudio(player, snapshot.volume);
    } else {
      player.syncingVolume = true;
      player.source.muted = true;
      player.syncingVolume = false;
      player.syncVolumeUI();
    }

    player.syncPlayState();
  };

  const restoreFrozenState = (player, snapshot) => {
    if (!player || !snapshot) return;

    player.wasMutedBeforeFreeze = snapshot.muted ?? false;
    player.volumeBeforeFreeze = snapshot.volume ?? DEFAULT_VOLUME;

    const tryFreeze = (tryCount = 0) => {
      player.freeze({ preserveAudioState: true });
      if (!player.freezeCanvas && tryCount < 15) {
        setTimeout(() => tryFreeze(tryCount + 1), 100);
      }
    };

    tryFreeze();
  };

  const startPlaybackAfterRestart = (player, tryCount = 0, { unmute = false } = {}) => {
    if (!player?.source || player.isFrozen) return;

    player.isFrozen = false;
    if (unmute) {
      unmutePlayerAudio(player);
    }
    dispatchPlayerSpace(player.source);
    clickNativePlayButton();
    player.source.play().catch(() => {});
    player.syncPlayState();

    if (player.source.paused && tryCount < 20) {
      setTimeout(() => startPlaybackAfterRestart(player, tryCount + 1, { unmute }), 400);
    }
  };

  const rebuildPlayerFromSnapshot = (snapshot, { reason = 'restart' } = {}) => {
    if (!settings.replacePlayer || !snapshot) return;

    tabSuspended = true;
    clearTimeout(refreshTimer);

    const initialDelay = reason === 'unfreeze' ? 100 : REFRESH_DELAY_MS;

    const attempt = (tryCount = 0) => {
      const vid = findVideo();
      if (!vid) {
        if (tryCount < 20) {
          setTimeout(() => attempt(tryCount + 1), 300);
        } else {
          tabSuspended = false;
        }
        return;
      }

      hookVideo(vid);
      if (reason === 'unfreeze' || reason === 'tab-resume') {
        reconnectTwitchVideo(vid);
      }

      teardownReplacedPlayers();

      const rebuild = (rebuildTry = 0) => {
        if (!replacePlayer()) {
          if (rebuildTry < 15) {
            setTimeout(() => rebuild(rebuildTry + 1), 300);
          } else {
            tabSuspended = false;
          }
          return;
        }

        const player = replacedPlayerList.values().next().value;
        if (!player) {
          tabSuspended = false;
          return;
        }

        if (snapshot.isFrozen) {
          restoreFrozenState(player, snapshot);
        } else {
          applyPlaybackSnapshot(player, snapshot);
          const shouldUnmute = snapshot.forceUnmute || !snapshot.muted;
          setTimeout(() => startPlaybackAfterRestart(player, 0, { unmute: shouldUnmute }), 80);
          setTimeout(() => startPlaybackAfterRestart(player, 0, { unmute: shouldUnmute }), 500);
          setTimeout(() => startPlaybackAfterRestart(player, 0, { unmute: shouldUnmute }), 1200);
          if (shouldUnmute) {
            setTimeout(() => unmutePlayerAudio(player, snapshot.volume), 200);
            setTimeout(() => unmutePlayerAudio(player, snapshot.volume), 900);
            setTimeout(() => unmutePlayerAudio(player, snapshot.volume), 1800);
          }
        }

        tabSuspended = false;
      };

      setTimeout(() => rebuild(), reason === 'unfreeze' ? 500 : REFRESH_DELAY_MS);
    };

    setTimeout(() => attempt(), initialDelay);
  };

  const isTwitchFrame = () => {
    const host = location.hostname;
    return (
      host.endsWith('twitch.tv') ||
      host === 'player.twitch.tv' ||
      host === 'embed.twitch.tv' ||
      host === 'clips.twitch.tv'
    );
  };

  const isXFrame = () => {
    const host = location.hostname;
    return (
      host === 'x.com' ||
      host.endsWith('.x.com') ||
      host === 'twitter.com' ||
      host.endsWith('.twitter.com') ||
      host === 'platform.twitter.com'
    );
  };

  const isXVideo = (vid) => {
    if (isXFrame()) return true;
    if (vid.closest('[data-testid="videoComponent"]')) return true;
    if (vid.closest('article[role="article"]')) return true;

    const poster = vid.getAttribute('poster') || '';
    if (poster.includes('pscp.tv') || poster.includes('video.twimg.com')) return true;

    const src = vid.currentSrc || vid.querySelector('source')?.src || '';
    if (src.startsWith('blob:') && document.querySelector('[data-testid="videoComponent"]')) {
      return true;
    }

    return false;
  };

  const isTwitchVideo = (vid) => {
    const label = (vid.getAttribute('aria-label') || '').toLowerCase();
    return label.includes('twitch') || isTwitchFrame();
  };

  const isPortalHost = () => location.hostname.includes('abs.xyz');

  const isEmbedFrame = () => isTwitchFrame() || isXFrame();

  const isTargetVideo = (vid) => {
    if (isTwitchVideo(vid) || isXVideo(vid)) return true;

    if (isPortalHost() || isEmbedFrame()) {
      const rect = vid.getBoundingClientRect();
      return rect.width >= 200 && rect.height >= 120;
    }

    return false;
  };

  const isInNativePiP = (vid) => document.pictureInPictureElement === vid;

  const isPoppedOut = (vid) => isInNativePiP(vid);

  const injectStyles = (doc, id, css) => {
    if (doc.getElementById(id)) return;
    const style = doc.createElement('style');
    style.id = id;
    style.textContent = css;
    doc.head.appendChild(style);
  };

  const PLAYER_CSS = `
    .sl-player {
      position: relative;
      width: 100%;
      background: #0a0a0f;
      border-radius: 12px;
      overflow: hidden;
      border: 1px solid rgba(145, 70, 255, 0.3);
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
      font-family: system-ui, -apple-system, sans-serif;
    }
    .sl-player-fullscreen {
      position: fixed !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100% !important;
      z-index: 2147483647 !important;
      border-radius: 0 !important;
      margin: 0 !important;
      display: flex;
      flex-direction: column;
    }
    .sl-player-stage {
      position: relative;
      width: 100%;
      aspect-ratio: 16 / 9;
      background: #000;
    }
    .sl-player-fullscreen .sl-player-stage {
      flex: 1;
      aspect-ratio: unset;
      min-height: 0;
      display: flex;
      align-items: stretch;
      overflow: hidden;
    }
    .sl-vol-icon {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      padding: 0;
      border: none;
      border-radius: 6px;
      background: transparent;
      cursor: pointer;
      color: rgba(255, 255, 255, 0.65);
    }
    .sl-vol-icon:hover {
      background: rgba(255, 255, 255, 0.08);
      color: rgba(255, 255, 255, 0.9);
    }
    .sl-vol-icon.is-muted { color: rgba(255, 255, 255, 0.4); }
    .sl-vol-icon svg {
      width: 18px;
      height: 18px;
      fill: currentColor;
      display: block;
      flex-shrink: 0;
    }
    .sl-player-video {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
      background: #000;
    }
    .sl-freeze-frame {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: contain;
      z-index: 4;
      pointer-events: none;
      background: #000;
    }
    .sl-player-controls {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 12px;
      background: linear-gradient(180deg, #14141f, #0e0e14);
      border-top: 1px solid rgba(255, 255, 255, 0.06);
    }
    .sl-ctrl-btn {
      width: 36px;
      height: 36px;
      border: none;
      border-radius: 50%;
      background: rgba(145, 70, 255, 0.2);
      color: #fff;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .sl-ctrl-btn:hover { background: rgba(145, 70, 255, 0.4); }
    .sl-ctrl-btn svg { width: 22px; height: 22px; }
    .sl-ctrl-btn svg circle { fill: none; stroke: currentColor; stroke-width: 1.75; }
    .sl-ctrl-btn svg path,
    .sl-ctrl-btn svg rect { fill: currentColor; stroke: none; }
    .sl-pip-btn {
      position: absolute;
      top: 10px;
      right: 10px;
      z-index: 6;
      width: 32px;
      height: 32px;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      background: rgba(0, 0, 0, 0.35);
      color: rgba(255, 255, 255, 0.55);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      opacity: 0.5;
      transition: opacity 0.15s ease, background 0.15s ease, color 0.15s ease;
    }
    .sl-player-stage:hover .sl-pip-btn,
    .sl-pip-btn:hover,
    .sl-pip-btn:focus-visible {
      opacity: 1;
      background: rgba(0, 0, 0, 0.55);
      color: rgba(255, 255, 255, 0.9);
    }
    .sl-pip-btn.is-active {
      opacity: 0.85;
      color: #c4b5fd;
      border-color: rgba(145, 70, 255, 0.35);
    }
    .sl-pip-btn svg { width: 15px; height: 15px; fill: currentColor; }
    .sl-toolbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-left: auto;
      flex-shrink: 0;
    }
    .sl-pip-toolbar-btn {
      width: 28px;
      height: 28px;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.04);
      color: rgba(255, 255, 255, 0.55);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .sl-pip-toolbar-btn:hover {
      background: rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.9);
    }
    .sl-pip-toolbar-btn.is-active {
      color: #c4b5fd;
      border-color: rgba(145, 70, 255, 0.35);
      background: rgba(145, 70, 255, 0.15);
    }
    .sl-pip-toolbar-btn svg { width: 14px; height: 14px; fill: currentColor; }
    .sl-volume-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 1;
      min-width: 0;
    }
    .sl-volume-wrap svg {
      width: 18px;
      height: 18px;
      flex-shrink: 0;
      fill: rgba(255, 255, 255, 0.65);
    }
    .sl-volume {
      flex: 1;
      max-width: 120px;
      accent-color: #9146ff;
      cursor: pointer;
    }
    .sl-volume-val {
      font-size: 11px;
      color: rgba(255,255,255,0.45);
      min-width: 32px;
    }
    .sl-player-brand {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: rgba(255,255,255,0.35);
      white-space: nowrap;
    }
    .sl-player-brand a {
      text-decoration: none;
      color: inherit;
    }
    .sl-player-brand a:hover em { opacity: 0.85; }
    .sl-player-brand em {
      font-style: normal;
      background: linear-gradient(90deg, #9146ff, #53fc18);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }
  `;

  const ICONS = {
    play: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M10 7.8v8.4l6.8-4.2z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><rect x="9.2" y="8" width="2.4" height="8" rx=".4"/><rect x="12.4" y="8" width="2.4" height="8" rx=".4"/></svg>',
    volume: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>',
    volumeMuted: '<svg viewBox="0 0 24 24"><path d="M12 4L9.91 6.09 12 8.18V4M4.27 3 3 4.27 7.73 9H3v6h4l5 5v-5.27L16.25 18.97l1.41-1.41L4.27 3z"/></svg>',
    pip: '<svg viewBox="0 0 24 24"><path d="M19 7h-8v8h8V7zm0-2a2 2 0 012 2v8a2 2 0 01-2 2h-8a2 2 0 01-2-2V7a2 2 0 012-2h8zM7 5H5a2 2 0 00-2 2v10a2 2 0 002 2h2V5z"/></svg>'
  };

  class StreamLinePlayer {
    constructor(sourceVideo) {
      this.source = sourceVideo;
      this.root = null;
      this.stage = null;
      this.playBtn = null;
      this.pipBtn = null;
      this.pipToolbarBtn = null;
      this.volBtn = null;
      this.volumeSlider = null;
      this.volumeLabel = null;
      this.volumeBeforeMute = DEFAULT_VOLUME;
      this.hiddenElements = [];
      this.originalParent = sourceVideo.parentElement;
      this.originalNext = sourceVideo.nextSibling;
      this.savedSourceStyle = sourceVideo.getAttribute('style') || '';
      this.savedSourceClass = sourceVideo.getAttribute('class') || '';
      this.isFrozen = false;
      this.freezeCanvas = null;
      this.wasMutedBeforeFreeze = false;
      this.volumeBeforeFreeze = DEFAULT_VOLUME;
      this.refreshing = false;
      this.syncingVolume = false;
      this.build();

      if (!this.root) return;

      replacedPlayers.set(sourceVideo, this);
      replacedPlayerList.add(this);
    }

    hideNativeUI() {
      this.hiddenElements = [];

      for (const child of [...document.body.children]) {
        if (child === this.root) continue;
        this.hiddenElements.push({
          el: child,
          display: child.style.display
        });
        child.style.display = 'none';
      }

      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
      document.body.style.margin = '0';
      document.body.style.background = '#0a0a0f';
    }

    mountSourceInStage() {
      prepareVideo(this.source);
      this.source.removeAttribute('controls');
      this.source.controls = false;
      this.source.className = 'sl-player-video';
      this.source.playsInline = true;
      this.source.style.cssText =
        'width:100%;height:100%;object-fit:contain;display:block;background:#000;';
      this.stage.appendChild(this.source);
    }

    build() {
      injectStyles(document, 'sl-player-css', PLAYER_CSS);

      this.root = document.createElement('div');
      this.root.className = 'sl-player sl-player-fullscreen';
      this.root.dataset.streamline = 'player';

      this.stage = document.createElement('div');
      this.stage.className = 'sl-player-stage';
      this.mountSourceInStage();

      this.pipBtn = document.createElement('button');
      this.pipBtn.type = 'button';
      this.pipBtn.className = 'sl-pip-btn';
      this.pipBtn.setAttribute('aria-label', 'Pop out video');
      this.pipBtn.title = 'Pop out (Picture-in-Picture)';
      this.pipBtn.innerHTML = ICONS.pip;
      this.stage.appendChild(this.pipBtn);

      const controls = document.createElement('div');
      controls.className = 'sl-player-controls';

      this.playBtn = document.createElement('button');
      this.playBtn.type = 'button';
      this.playBtn.className = 'sl-ctrl-btn';
      this.playBtn.setAttribute('aria-label', 'Play / Pause');
      this.playBtn.innerHTML = ICONS.pause;

      const volWrap = document.createElement('div');
      volWrap.className = 'sl-volume-wrap';

      this.volBtn = document.createElement('button');
      this.volBtn.type = 'button';
      this.volBtn.className = 'sl-vol-icon';
      this.volBtn.setAttribute('aria-label', 'Mute / Unmute');
      this.volBtn.title = 'Mute / Unmute';
      this.volBtn.innerHTML = ICONS.volume;

      const initialVolume = clampVolume(settings.volume);
      this.volumeBeforeMute = initialVolume;
      this.source.muted = false;
      this.source.volume = initialVolume;

      this.volumeSlider = document.createElement('input');
      this.volumeSlider.type = 'range';
      this.volumeSlider.className = 'sl-volume';
      this.volumeSlider.min = '0';
      this.volumeSlider.max = '1';
      this.volumeSlider.step = '0.05';
      this.volumeSlider.value = String(initialVolume);

      this.volumeLabel = document.createElement('span');
      this.volumeLabel.className = 'sl-volume-val';
      this.volumeLabel.textContent = Math.round(initialVolume * 100) + '%';

      volWrap.append(this.volBtn, this.volumeSlider, this.volumeLabel);

      this.pipToolbarBtn = document.createElement('button');
      this.pipToolbarBtn.type = 'button';
      this.pipToolbarBtn.className = 'sl-pip-toolbar-btn';
      this.pipToolbarBtn.setAttribute('aria-label', 'Pop out video');
      this.pipToolbarBtn.title = 'Pop out (Picture-in-Picture)';
      this.pipToolbarBtn.innerHTML = ICONS.pip;

      const brand = document.createElement('div');
      brand.className = 'sl-player-brand';
      brand.innerHTML = `Made by <a href="${BRAND_URL}" target="_blank" rel="noopener noreferrer"><em>StreamLine</em></a>`;

      const toolbarRight = document.createElement('div');
      toolbarRight.className = 'sl-toolbar-right';
      toolbarRight.append(this.pipToolbarBtn, brand);

      controls.append(this.playBtn, volWrap, toolbarRight);
      this.root.append(this.stage, controls);
      document.body.appendChild(this.root);

      this.hideNativeUI();
      this.bindControls();
      this.syncPlayState();
      this.syncVolumeUI();
      this.source.play().catch(() => {});
    }

    showFreezeFrame() {
      this.hideFreezeFrame();

      const w = this.source.videoWidth;
      const h = this.source.videoHeight;
      if (!w || !h) return false;

      const canvas = document.createElement('canvas');
      canvas.className = 'sl-freeze-frame';
      canvas.width = w;
      canvas.height = h;

      try {
        canvas.getContext('2d').drawImage(this.source, 0, 0, w, h);
      } catch {
        return false;
      }

      this.source.insertAdjacentElement('afterend', canvas);
      this.freezeCanvas = canvas;
      this.source.style.visibility = 'hidden';
      return true;
    }

    hideFreezeFrame() {
      this.freezeCanvas?.remove();
      this.freezeCanvas = null;
      if (this.source) {
        this.source.style.visibility = '';
      }
    }

    freeze({ preserveAudioState = false } = {}) {
      if (this.isFrozen && this.freezeCanvas) return;

      if (!preserveAudioState) {
        this.wasMutedBeforeFreeze = this.source.muted;
        this.volumeBeforeFreeze = this.source.muted
          ? this.volumeBeforeMute
          : this.source.volume;
      }

      this.isFrozen = true;
      this.showFreezeFrame();

      this.syncingVolume = true;
      this.source.muted = true;
      this.syncingVolume = false;

      this.syncPlayState();
      this.syncVolumeUI();
    }

    unfreeze() {
      if (!this.isFrozen || !settings.replacePlayer) return;

      const snapshot = capturePlaybackSnapshot(this);
      snapshot.isFrozen = false;
      snapshot.forceUnmute = true;
      snapshot.muted = false;
      snapshot.volume = this.volumeBeforeFreeze;

      this.isFrozen = false;
      this.hideFreezeFrame();
      unmutePlayerAudio(this, this.volumeBeforeFreeze);
      this.syncPlayState();

      rebuildPlayerFromSnapshot(snapshot, { reason: 'unfreeze' });
    }

    syncVolumeUI() {
      if (!this.volBtn || !this.volumeSlider || !this.volumeLabel) return;

      if (this.isFrozen) {
        this.volBtn.classList.add('is-muted');
        this.volBtn.innerHTML = ICONS.volumeMuted;
        this.volumeSlider.value = String(this.volumeBeforeFreeze);
        this.volumeLabel.textContent = Math.round(this.volumeBeforeFreeze * 100) + '%';
        return;
      }

      if (this.source.muted) {
        this.volBtn.classList.add('is-muted');
        this.volBtn.innerHTML = ICONS.volumeMuted;
        this.volumeSlider.value = String(this.volumeBeforeMute);
        this.volumeLabel.textContent = Math.round(this.volumeBeforeMute * 100) + '%';
        return;
      }

      this.volBtn.classList.remove('is-muted');
      this.volBtn.innerHTML = ICONS.volume;
      const vol = this.source.volume;
      this.volumeSlider.value = String(vol);
      this.volumeLabel.textContent = Math.round(vol * 100) + '%';
      if (vol > 0) this.volumeBeforeMute = vol;
    }

    syncPipState(active) {
      for (const btn of [this.pipBtn, this.pipToolbarBtn]) {
        if (!btn) continue;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-label', active ? 'Exit pop out' : 'Pop out video');
      }
    }

    async togglePip() {
      prepareVideo(this.source);

      try {
        if (document.pictureInPictureElement === this.source) {
          await document.exitPictureInPicture();
          return;
        }

        if (this.isFrozen) {
          this.unfreeze();
        } else if (this.source.paused) {
          await this.source.play();
        }

        await this.source.requestPictureInPicture();
      } catch {}
    }

    bindControls() {
      const onPipClick = async (e) => {
        e.stopPropagation();
        await this.togglePip();
      };

      this.pipBtn.addEventListener('click', onPipClick);
      this.pipToolbarBtn.addEventListener('click', onPipClick);

      this.source.addEventListener('enterpictureinpicture', () => {
        this.syncPipState(true);
      });

      this.source.addEventListener('leavepictureinpicture', () => {
        this.syncPipState(false);
      });

      this.playBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        if (this.isFrozen) {
          this.unfreeze();
        } else {
          this.freeze();
        }
      });

      this.volBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.isFrozen) return;
        this.syncingVolume = true;

        if (this.source.muted) {
          this.source.muted = false;
          this.source.volume = this.volumeBeforeMute;
        } else {
          if (this.source.volume > 0) {
            this.volumeBeforeMute = this.source.volume;
          }
          this.source.muted = true;
        }

        this.syncVolumeUI();
        this.syncingVolume = false;
      });

      this.volumeSlider.addEventListener('input', () => {
        const vol = parseFloat(this.volumeSlider.value);
        if (this.isFrozen) {
          this.volumeBeforeFreeze = vol;
          this.volumeBeforeMute = vol;
          this.syncVolumeUI();
          return;
        }
        this.syncingVolume = true;
        this.source.muted = false;
        this.source.volume = vol;
        if (vol > 0) {
          this.volumeBeforeMute = vol;
          persistVolume(vol);
        }
        this.syncVolumeUI();
        this.syncingVolume = false;
      });

      this.source.addEventListener('play', () => {
        this.syncPlayState();
      });
      this.source.addEventListener('pause', () => {
        if (this.isFrozen) {
          this.source.play().catch(() => {});
          return;
        }
        this.syncPlayState();
        this.source.play().catch(() => {});
      });
      this.source.addEventListener('volumechange', () => {
        if (this.syncingVolume) return;
        this.syncVolumeUI();
      });
    }

    syncPlayState() {
      if (!this.playBtn) return;
      const paused = this.isFrozen;
      this.playBtn.innerHTML = paused ? ICONS.play : ICONS.pause;
      this.playBtn.setAttribute('aria-label', paused ? 'Play' : 'Pause');
    }

    destroy() {
      this.hideFreezeFrame();
      this.root?.remove();

      for (const { el, display } of this.hiddenElements) {
        el.style.display = display || '';
      }
      this.hiddenElements = [];

      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
      document.body.style.margin = '';
      document.body.style.background = '';

      if (this.originalParent) {
        this.source.setAttribute('style', this.savedSourceStyle);
        this.source.setAttribute('class', this.savedSourceClass);
        if (this.originalNext) {
          this.originalParent.insertBefore(this.source, this.originalNext);
        } else {
          this.originalParent.appendChild(this.source);
        }
      }

      replacedPlayers.delete(this.source);
      replacedPlayerList.delete(this);
    }
  }

  const snapshotTabLeave = () => {
    const player = replacedPlayerList.values().next().value;
    return player ? snapshotPlayer(player) : null;
  };

  const suspendCustomPlayer = () => {
    tabSuspended = true;
    clearTimeout(refreshTimer);
    teardownReplacedPlayers();
  };

  const resumeCustomPlayerAfterTab = () => {
    if (!settings.replacePlayer || !tabLeaveSnapshot) return;

    const snapshot = tabLeaveSnapshot;
    tabLeaveSnapshot = null;
    rebuildPlayerFromSnapshot(snapshot, { reason: 'tab-resume' });
  };

  const handleTabHidden = () => {
    if (tabWasHidden) return;
    tabWasHidden = true;

    if (settings.replacePlayer && replacedPlayerList.size > 0) {
      tabLeaveSnapshot = snapshotTabLeave();
      suspendCustomPlayer();
    }
  };

  const handleTabVisible = () => {
    if (!tabWasHidden) return;
    tabWasHidden = false;

    if (settings.replacePlayer) {
      resumeCustomPlayerAfterTab();
    } else {
      tabSuspended = false;
      tabLeaveSnapshot = null;
    }
  };

  const reconnectTwitchVideo = (vid) => {
    if (!vid || !(isTwitchVideo(vid) || isTwitchFrame())) return;

    const refreshBtn =
      document.querySelector('[data-a-target="player-refresh-button"]') ||
      [...document.querySelectorAll('button[aria-label]')].find((btn) =>
        /refresh/i.test(btn.getAttribute('aria-label') || '')
      );
    if (refreshBtn instanceof HTMLElement) {
      refreshBtn.click();
    }

    try {
      if (vid.seekable?.length) {
        vid.currentTime = vid.seekable.end(vid.seekable.length - 1);
      }
    } catch {}
  };

  const snapshotPlayer = (player) => capturePlaybackSnapshot(player);

  const restorePlayer = (player, snapshot) => {
    if (snapshot.isFrozen) {
      restoreFrozenState(player, snapshot);
      return;
    }

    applyPlaybackSnapshot(player, snapshot);
    startPlaybackAfterRestart(player);
  };

  const refreshReplacedPlayers = (reason = 'manual', { force = false } = {}) => {
    if (!settings.replacePlayer || replacedPlayerList.size === 0) return false;
    if (!force && Date.now() - lastRefreshAt < REFRESH_COOLDOWN_MS) return false;

    const players = [...replacedPlayerList];
    let refreshed = false;

    for (const player of players) {
      if (player.refreshing) continue;

      const snapshot = snapshotPlayer(player);
      const source = player.source;

      player.refreshing = true;
      reconnectTwitchVideo(source);
      player.destroy();

      if (!document.contains(source)) {
        player.refreshing = false;
        if (replacePlayer()) refreshed = true;
        continue;
      }

      hookVideo(source);
      const next = new StreamLinePlayer(source);
      next.refreshing = false;

      if (!next.root) continue;

      restorePlayer(next, snapshot);
      refreshed = true;
    }

    lastRefreshAt = Date.now();
    return refreshed;
  };

  const schedulePlayerRefresh = (reason, { force = false } = {}) => {
    if (!settings.replacePlayer || replacedPlayerList.size === 0) return;

    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshReplacedPlayers(reason, { force });
    }, REFRESH_DELAY_MS);
  };

  const prepareVideo = (vid) => {
    vid.removeAttribute('disablepictureinpicture');
    vid.disablePictureInPicture = false;
  };

  const scoreVideo = (vid) => {
    if (!isTargetVideo(vid)) return -1;
    if (replacedPlayers.has(vid)) return 999;

    let score = 0;
    const rect = vid.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) score += 40;
    if (!vid.paused) score += 80;
    if (vid.currentTime > 0) score += 40;
    if (vid.readyState >= 2) score += 20;
    if (vid.videoWidth > 0) score += 30;
    score += (rect.width * rect.height) / 5000;
    return score;
  };

  const collectVideos = (root = document, found = []) => {
    try {
      root.querySelectorAll('video').forEach((v) => {
        if (!v.classList.contains('sl-player-video') && !found.includes(v)) {
          found.push(v);
        }
      });
      root.querySelectorAll('*').forEach((el) => {
        if (el.shadowRoot) collectVideos(el.shadowRoot, found);
      });
    } catch {}
    return found;
  };

  const findVideo = () => {
    const candidates = collectVideos()
      .map((vid) => ({ vid, score: scoreVideo(vid) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score);
    return candidates[0]?.vid || null;
  };

  const spoofVisibility = () => {
    if (window.__portalPipSpoofed) return;
    window.__portalPipSpoofed = true;

    try {
      spoofedHiddenDesc = {
        get: () => false,
        configurable: true
      };
      Object.defineProperty(document, 'visibilityState', {
        get: () => 'visible',
        configurable: true
      });
      Object.defineProperty(document, 'hidden', spoofedHiddenDesc);
    } catch {}

    document.addEventListener(
      'visibilitychange',
      () => {
        const hidden = getNativeTabHidden();

        if (hidden) {
          handleTabHidden();
        } else {
          handleTabVisible();
        }

        keepPlaying();
        setTimeout(keepPlaying, 100);
        setTimeout(keepPlaying, 500);
      },
      true
    );

    document.addEventListener(
      'visibilitychange',
      (e) => {
        e.stopImmediatePropagation();
      },
      true
    );

    window.addEventListener(
      'blur',
      () => {
        setTimeout(keepPlaying, 50);
        setTimeout(keepPlaying, 300);
      },
      true
    );

    window.addEventListener('pagehide', () => {
      handleTabHidden();
      keepPlaying();
    }, true);
  };

  const canPauseVideo = (vid) => {
    if (replacedPlayers.has(vid)) return false;
    if (isPoppedOut(vid)) return false;
    return true;
  };

  const hookVideo = (vid) => {
    if (!vid || hookedVideos.has(vid)) return;
    hookedVideos.add(vid);
    prepareVideo(vid);

    const nativePause = vid.pause.bind(vid);
    vid.pause = function keepAlivePause() {
      if (!canPauseVideo(vid)) return;
      return nativePause();
    };

    vid.addEventListener('pause', () => {
      const player = replacedPlayers.get(vid);
      if (!player) return;

      requestAnimationFrame(() => {
        vid.play().catch(() => {});
      });
    });
  };

  const teardownReplacedPlayers = () => {
    for (const player of [...replacedPlayerList]) {
      player.destroy();
    }
  };

  const replacePlayer = () => {
    const vid = findVideo();
    if (!vid) return false;

    if (replacedPlayers.has(vid)) {
      const existing = replacedPlayers.get(vid);
      if (existing.root) return true;
      existing.destroy();
    }

    teardownReplacedPlayers();
    hookVideo(vid);

    const player = new StreamLinePlayer(vid);
    return !!player.root;
  };

  const popout = async () => {
    const vid = findVideo();
    if (!vid) return false;

    const source = replacedPlayers.has(vid)
      ? replacedPlayers.get(vid).source
      : vid;

    hookVideo(source);
    try {
      if (source.paused) await source.play();
    } catch {}

    try {
      await source.requestPictureInPicture();
      return true;
    } catch {
      return false;
    }
  };

  const hasRelevantContent = () => {
    return (
      isEmbedFrame() ||
      isPortalHost() ||
      collectVideos().some((v) => isTargetVideo(v))
    );
  };

  const scan = () => {
    if (!hasRelevantContent()) return;
    spoofVisibility();

    for (const vid of collectVideos()) {
      if (isTargetVideo(vid)) hookVideo(vid);
    }

    if (settingsReady && settings.replacePlayer && !tabSuspended) {
      replacePlayer();
    }
  };

  const applySettings = (next) => {
    settingsReady = true;
    const wasReplace = settings.replacePlayer;
    settings = { ...settings, ...next };

    if (next.replacePlayer !== undefined) {
      settings.replacePlayer = next.replacePlayer === true;
    }

    if (next.volume !== undefined) {
      settings.volume = clampVolume(next.volume);
      applyVolumeToPlayers(settings.volume);
    }

    if (!settings.replacePlayer) {
      teardownReplacedPlayers();
      return;
    }

    if (settings.replacePlayer && (!wasReplace || replacedPlayerList.size === 0) && !tabSuspended) {
      replacePlayer();
    }
  };

  window.addEventListener('streamline-settings', (e) => {
    applySettings(e.detail || {});
  });

  window.__portalPip = {
    findVideo,
    replacePlayer,
    refreshReplacedPlayers,
    popout,
    scan,
    applySettings,
    keepPlaying,
    brand: BRAND,
    brandUrl: BRAND_URL
  };

  spoofVisibility();
  scan();

  if (document.documentElement) {
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
  }

  document.addEventListener('DOMContentLoaded', scan);
  setInterval(scan, 800);
  setInterval(keepPlaying, 1500);
})();
