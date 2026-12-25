/**
 * Site audio player: a slim bar in the footer.
 *
 * Public API (used by main.js): window.globalPlayer
 *   tracks, currentTrackIndex, isPlaying
 *   loadTrack(index, { play, user })  select a track, optionally start it
 *   toggle(), play(), pause()
 *   getCurrentTrackId()
 *   selectInitial(trackId)            pick the track named in the URL; with none named, a
 *                                     random one; if there is no such track, say so
 *   findIndexById(trackId)            its index, or -1
 *   setOrder(indices)                 the order Previous, Next and autoplay follow
 *
 * Every state change dispatches `player:change` on document, with
 * detail { index, playing, user }, so the page can stay in sync without polling.
 */
(function () {
  // Seconds each key moves the seek bar
  const SEEK_KEYS = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -30, PageUp: 30 };
  // Names too long for the player glide sideways: pixels per second, and the rest in
  // milliseconds at each end. Visitors who ask for less motion see them cut short instead.
  const GLIDE_SPEED = 30;
  const GLIDE_REST = 2500;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const MAX_SKIPS = 3; // failed tracks autoplay passes over before it stops, as when offline

  const ICONS = {
    play: '<path d="M8 5.5 18.5 12 8 18.5Z"/>',
    pause: '<path d="M8.5 5.5v13M15.5 5.5v13"/>',
    prev: '<path d="M6.5 5.5v13M18 5.5 9.5 12l8.5 6.5Z"/>',
    next: '<path d="M17.5 5.5v13M6 5.5l8.5 6.5L6 18.5Z"/>',
    volume: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4Z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
    muted: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4Z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>'
  };

  function icon(name, extra) {
    return `<svg class="icon${extra ? ' ' + extra : ''}" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
  }

  // Both states drawn and stacked; toggling .is-on on the button cross-fades them
  function swapIcons(off, on) {
    return icon(off, 'swap-icon swap-icon--off') + icon(on, 'swap-icon swap-icon--on');
  }

  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
    } catch { /* storage can be unavailable (private browsing) */ }
    return null;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  class SitePlayer {
    constructor(container) {
      this.container = container;
      this.tracks = (window.tracksData && window.tracksData.tracks) || [];
      this.order = this.tracks.map((_, i) => i);
      this.currentTrackIndex = -1;
      this.autoplaying = false; // the current track was started by the one before it ending
      this.skips = 0;
      this.volume = 0.7;
      this.previousVolume = 0.7;

      this.render();
      this.bind();

      const saved = parseFloat(store('playerVolume'));
      const volume = Number.isFinite(saved) ? saved : (window.tracksData?.defaultVolume ?? 0.7);
      this.setVolume(volume);
      this.checkVolumeControl();
      this.setupMediaSession();
    }

    get isPlaying() { return !this.audio.paused && !this.audio.error; }

    render() {
      this.container.innerHTML = `
        <div class="player" role="region" aria-label="Audio player">
          <div class="player-now">
            <div class="player-title"><span>Select a track</span></div>
            <div class="player-sub"><span></span></div>
          </div>
          <div class="player-controls">
            <button type="button" class="icon-btn prev-btn" aria-label="Previous track">${icon('prev')}</button>
            <button type="button" class="icon-btn icon-btn--primary play-btn" aria-label="Play">${swapIcons('play', 'pause')}</button>
            <button type="button" class="icon-btn next-btn" aria-label="Next track">${icon('next')}</button>
          </div>
          <div class="player-timeline">
            <span class="time time-current">0:00</span>
            <input type="range" class="progress" min="0" max="100" value="0" step="0.1" aria-label="Seek" disabled>
            <span class="time time-duration">0:00</span>
          </div>
          <div class="player-volume">
            <button type="button" class="icon-btn mute-btn" aria-label="Mute">${swapIcons('volume', 'muted')}</button>
            <input type="range" class="volume" min="0" max="100" value="70" step="1" aria-label="Volume">
          </div>
          <audio preload="metadata"></audio>
        </div>`;
      const $ = (sel) => this.container.querySelector(sel);
      this.audio = $('audio');
      this.nowEl = $('.player-now');
      this.titleEl = $('.player-title');
      this.subEl = $('.player-sub');
      this.playBtn = $('.play-btn');
      this.prevBtn = $('.prev-btn');
      this.nextBtn = $('.next-btn');
      this.progress = $('.progress');
      this.currentEl = $('.time-current');
      this.durationEl = $('.time-duration');
      this.muteBtn = $('.mute-btn');
      this.volumeEl = $('.volume');
      this.details = [''];
      this.glides = [];
    }

    bind() {
      this.playBtn.addEventListener('click', () => this.toggle(true));
      this.prevBtn.addEventListener('click', () => this.previous());
      this.nextBtn.addEventListener('click', () => this.next(true));
      this.muteBtn.addEventListener('click', () => this.toggleMute());
      this.volumeEl.addEventListener('input', () => this.setVolume(this.volumeEl.value / 100));
      this.progress.addEventListener('input', () => {
        this.progress.style.setProperty('--p', this.progress.value + '%');
        const d = this.audio.duration;
        if (Number.isFinite(d)) this.audio.currentTime = (this.progress.value / 100) * d;
      });
      this.progress.addEventListener('keydown', (e) => {
        const seconds = SEEK_KEYS[e.key];
        if (!seconds || e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        this.seekBy(seconds);
      });

      // Refit the text when its space changes or the web fonts arrive
      new ResizeObserver(([entry]) => {
        const { width } = entry.contentRect;
        if (width === this.fittedWidth) return;
        this.fittedWidth = width;
        this.fitText();
      }).observe(this.nowEl);
      document.fonts?.addEventListener('loadingdone', () => this.fitText());
      reducedMotion.addEventListener('change', () => this.fitText());

      // Pointing at a gliding name, or holding a finger on it, pauses it
      this.nowEl.addEventListener('pointerenter', () => this.glides.forEach(glide => glide.pause()));
      this.nowEl.addEventListener('pointerleave', () => this.glides.forEach(glide => glide.play()));

      this.audio.addEventListener('timeupdate', () => this.updateProgress());
      this.audio.addEventListener('loadedmetadata', () => {
        this.durationEl.textContent = formatTime(this.audio.duration);
        this.progress.disabled = false;
      });
      this.audio.addEventListener('playing', () => { this.skips = 0; });
      this.audio.addEventListener('play', () => this.syncState(false));
      this.audio.addEventListener('pause', () => this.syncState(false));
      this.audio.addEventListener('ended', () => this.next(false, true));
      this.audio.addEventListener('error', () => {
        if (this.currentTrackIndex < 0) return;
        if (this.autoplaying && this.skips < MAX_SKIPS) {
          this.skips += 1;
          this.next(false, true);
          return;
        }
        this.showText(this.tracks[this.currentTrackIndex].title, ['Couldn’t be loaded']);
        this.syncState(false);
      });
    }

    /* ---- track selection ---- */

    findIndexById(id) {
      if (!id) return -1;
      let i = this.tracks.findIndex(t => t.id === id);
      if (i === -1) i = this.tracks.findIndex(t => t.legacyId === id); // older shared links
      return i;
    }

    setOrder(indices) { this.order = indices; }

    // The track `step` places along in the play order, wrapping at the ends
    neighbour(step) {
      const at = this.order.indexOf(this.currentTrackIndex);
      if (at === -1) return this.order.at(step > 0 ? 0 : -1); // no track yet
      return this.order[(at + step + this.order.length) % this.order.length];
    }

    selectInitial(trackId) {
      if (!this.tracks.length) return;
      const i = this.findIndexById(trackId);
      if (trackId && i === -1) {
        this.showText('Track not found', ['Choose one in Music']);
        return;
      }
      this.loadTrack(i !== -1 ? i : Math.floor(Math.random() * this.tracks.length));
    }

    showDetails(track) {
      const dates = [track.dateDisplay, track.dateShort, (track.date || '').slice(0, 4), ''];
      this.showText(track.title || 'Untitled', dates.map(d => [track.tuning, d].filter(Boolean).join(' · ')));
    }

    loadTrack(index, { play = false, user = false, auto = false } = {}) {
      if (!this.tracks.length || index < 0 || index >= this.tracks.length) return;
      this.autoplaying = auto;
      const changed = index !== this.currentTrackIndex;
      this.currentTrackIndex = index;
      const track = this.tracks[index];

      if (changed) {
        this.audio.src = track.file;
        this.showDetails(track);
        this.progress.value = 0;
        this.progress.style.setProperty('--p', '0%');
        this.progress.disabled = true;
        this.currentEl.textContent = '0:00';
        this.durationEl.textContent = '0:00';
        this.updateMediaSession(track);
      }
      if (play) this.play();
      this.syncState(user);
    }

    next(user = false, auto = false) {
      if (!this.tracks.length) return;
      const wasPlaying = this.isPlaying || auto;
      this.loadTrack(this.neighbour(1), { play: wasPlaying, user, auto });
    }

    previous() {
      if (!this.tracks.length) return;
      if (this.audio.currentTime > 3) { this.audio.currentTime = 0; return; }
      const wasPlaying = this.isPlaying;
      this.loadTrack(this.neighbour(-1), { play: wasPlaying, user: true });
    }

    /* ---- transport ---- */

    play() {
      if (this.currentTrackIndex < 0) this.loadTrack(this.order[0] ?? 0);
      if (this.audio.error) { // the last attempt failed, so fetch the file again
        this.autoplaying = false;
        this.showDetails(this.tracks[this.currentTrackIndex]);
        this.audio.load();
      }
      return this.audio.play().catch(() => { /* blocked or interrupted; state resyncs from events */ });
    }

    pause() { this.audio.pause(); }

    seekBy(seconds) {
      const { currentTime, duration } = this.audio;
      if (!Number.isFinite(duration)) return;
      this.audio.currentTime = Math.min(duration, Math.max(0, currentTime + seconds));
      this.updateProgress();
    }

    toggle(user = false) {
      if (this.isPlaying) this.pause(); else this.play();
      if (user) this.syncState(true);
    }

    /* ---- volume ---- */

    // Silence uses the audio element's own mute as well as the volume, because Safari on
    // iPhone and iPad ignores the volume a page asks for.
    setVolume(v) {
      this.volume = Math.min(1, Math.max(0, Number(v) || 0));
      this.audio.volume = this.volume;
      this.audio.muted = this.volume === 0;
      this.volumeEl.value = Math.round(this.volume * 100);
      this.volumeEl.style.setProperty('--p', this.volumeEl.value + '%');
      if (this.volume > 0) { this.previousVolume = this.volume; store('playerVolume', String(this.volume)); }
      this.updateMuteButton();
    }

    toggleMute() {
      this.setVolume(this.volume > 0 ? 0 : this.previousVolume || 0.7);
    }

    // Hide the slider where it cannot work. Those browsers can report the new volume at
    // first and drop it a moment later, so look again after a tick.
    checkVolumeControl() {
      const probe = new Audio();
      probe.volume = 0.5;
      setTimeout(() => {
        if (probe.volume !== 0.5) this.volumeEl.hidden = true;
      });
    }

    updateMuteButton() {
      const muted = this.volume === 0;
      this.muteBtn.classList.toggle('is-on', muted);
      this.muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    }

    /* ---- display ---- */

    // `details` holds the second line at several lengths, longest first
    showText(title, details) {
      this.titleEl.firstChild.textContent = title;
      this.details = details;
      this.subEl.title = details[0];
      this.fitText();
    }

    // Shorten the second line until it fits; any line that still doesn't fit glides
    fitText() {
      const isCut = (el) => el.scrollWidth > el.clientWidth;
      const lines = [this.titleEl, this.subEl];
      this.glides.forEach(glide => glide.cancel());
      lines.forEach(el => el.classList.remove('is-gliding'));

      const fits = this.details.some(text => {
        this.subEl.firstChild.textContent = text;
        return !isCut(this.subEl);
      });
      if (!fits) this.subEl.firstChild.textContent = this.details.at(-2) ?? this.details[0]; // tuning and year

      this.glides = reducedMotion.matches ? [] : lines.filter(isCut).map(el => this.glide(el));
    }

    // Move a line slowly to its end and back, resting at both
    glide(el) {
      el.classList.add('is-gliding');
      const distance = el.scrollWidth - el.clientWidth;
      const duration = GLIDE_REST + (distance / GLIDE_SPEED) * 1000;
      const rest = GLIDE_REST / 2 / duration; // the other half of each rest is in the next pass
      const start = 'translateX(0)';
      const end = `translateX(${-distance}px)`;
      return el.firstChild.animate(
        [{ transform: start }, { transform: start, offset: rest }, { transform: end, offset: 1 - rest }, { transform: end }],
        { duration, delay: GLIDE_REST / 2, direction: 'alternate', iterations: Infinity }
      );
    }

    updateProgress() {
      const { currentTime, duration } = this.audio;
      this.currentEl.textContent = formatTime(currentTime);
      if (duration > 0) {
        this.progress.value = (currentTime / duration) * 100;
        this.progress.style.setProperty('--p', this.progress.value + '%');
        this.progress.setAttribute('aria-valuetext', `${formatTime(currentTime)} of ${formatTime(duration)}`);
      }
    }

    syncState(user) {
      const playing = this.isPlaying;
      this.playBtn.classList.toggle('is-on', playing);
      this.playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
      document.dispatchEvent(new CustomEvent('player:change', {
        detail: { index: this.currentTrackIndex, playing, user: !!user }
      }));
    }

    getCurrentTrackId() {
      const t = this.tracks[this.currentTrackIndex];
      return t ? t.id : null;
    }

    /* ---- lock screen / media keys ---- */

    setupMediaSession() {
      if (!('mediaSession' in navigator)) return;
      const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported action */ } };
      set('play', () => this.play());
      set('pause', () => this.pause());
      set('previoustrack', () => this.previous());
      set('nexttrack', () => this.next(true));
      set('seekto', (d) => { if (d.seekTime != null) this.audio.currentTime = d.seekTime; });
    }

    updateMediaSession(track) {
      if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist || 'Nick Vuci',
        album: track.tuning || ''
      });
    }
  }

  const mount = document.querySelector('.player-mount');
  if (mount) window.globalPlayer = new SitePlayer(mount);
})();
