/**
 * Web-Port Browser Audio Engine (replaces OpenAL / com.mojang.blaze3d.audio).
 * Lossless Optimization #5: Offloads OGG decoding to native browser AudioContext.decodeAudioData.
 * Supports 2D UI sounds and 3D HRTF positional audio via PannerNode.
 */
export class WebAudioBridge {
  constructor(vfs) {
    this.vfs = vfs;
    this.ctx = null;
    this.masterGain = null;
    this.bufferCache = new Map();
    this.pendingDecodes = new Map();
    this.soundEvents = null;
    this.categoryGains = new Map();
    this.categoryVols = new Map();
    this.activeMusic = null;
    this.muted = false;
  }

  _getCategoryGain(category) {
    const ctx = this.ensureContext();
    if (!ctx) return null;
    const key = String(category || 'MASTER').toUpperCase();
    if (key === 'MASTER') return this.masterGain;
    let g = this.categoryGains.get(key);
    if (!g) {
      g = ctx.createGain();
      g.gain.value = this.categoryVols.has(key) ? this.categoryVols.get(key) : 1.0;
      g.connect(this.masterGain);
      this.categoryGains.set(key, g);
    }
    return g;
  }

  setCategoryVolume(category, vol) {
    const v = Math.max(0, Math.min(1, Number(vol) || 0));
    const key = String(category || 'MASTER').toUpperCase();
    this.categoryVols.set(key, v);
    if (key === 'MASTER') {
      if (this.masterGain) this.masterGain.gain.value = this.muted ? 0 : v;
      return;
    }
    const g = this.categoryGains.get(key);
    if (g) g.gain.value = v;
    if (key === 'MUSIC' && v <= 0.001) {
      this.stopMusic();
    }
  }

  isMusicPlaying() {
    return this.activeMusic !== null;
  }

  stopMusic() {
    if (this.activeMusic) {
      try { this.activeMusic.source.stop(); } catch {}
      this.activeMusic = null;
    }
  }

  _ensureSoundEvents() {
    if (this.soundEvents) return this.soundEvents;
    try {
      const raw = this.vfs?.externalOverrides?.get('assets/minecraft/sounds.json');
      if (raw) {
        this.soundEvents = JSON.parse(new TextDecoder('utf-8').decode(raw));
        console.log(`[Audio] Loaded ${Object.keys(this.soundEvents).length} Minecraft sound events from sounds.json`);
      }
    } catch (e) {
      console.warn('[Audio] Failed to parse sounds.json:', e);
    }
    return this.soundEvents;
  }

  _resolveSoundEntry(eventName, depth = 0) {
    if (depth > 4) return null;
    const events = this._ensureSoundEvents();
    if (!events) return null;
    const key = eventName.startsWith('minecraft:') ? eventName.slice(10) : eventName;
    const def = events[key];
    if (!def || !Array.isArray(def.sounds) || def.sounds.length === 0) return null;
    let totalWeight = 0;
    for (const s of def.sounds) totalWeight += (typeof s === 'object' && s.weight) ? s.weight : 1;
    let r = Math.random() * totalWeight;
    let chosen = def.sounds[0];
    for (const s of def.sounds) {
      r -= (typeof s === 'object' && s.weight) ? s.weight : 1;
      if (r <= 0) { chosen = s; break; }
    }
    if (typeof chosen === 'string') {
      return { name: chosen, volume: 1.0, pitch: 1.0 };
    }
    if (chosen.type === 'event') {
      const sub = this._resolveSoundEntry(chosen.name, depth + 1);
      if (!sub) return null;
      return { name: sub.name, volume: sub.volume * (chosen.volume ?? 1.0), pitch: sub.pitch * (chosen.pitch ?? 1.0) };
    }
    return { name: chosen.name, volume: chosen.volume ?? 1.0, pitch: chosen.pitch ?? 1.0 };
  }

  playEvent(eventId, category, x, y, z, isRelative, volume = 1.0, pitch = 1.0) {
    if (this.muted || volume <= 0.001) return;
    const cat = String(category || 'MASTER').toUpperCase();
    const isMusic = cat === 'MUSIC' || String(eventId).includes('music.');
    if (isMusic && this.activeMusic) return; // Prevent overlapping music tracks
    const entry = this._resolveSoundEntry(eventId);
    if (!entry || !entry.name) return;
    const clean = entry.name.startsWith('minecraft:') ? entry.name.slice(10) : entry.name;
    const vpath = `minecraft/sounds/${clean}.ogg`;
    const finalVol = Math.max(0, Math.min(2, volume * entry.volume));
    const finalPitch = Math.max(0.5, Math.min(2.0, pitch * entry.pitch));
    if (isRelative || isMusic) {
      this.playSound(vpath, finalVol, finalPitch, cat, isMusic);
    } else {
      this.playSound3D(vpath, x, y, z, finalVol, finalPitch, cat);
    }
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : 0.7;
      this.masterGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  setVolume(vol) {
    if (this.masterGain) {
      this.masterGain.gain.value = Math.max(0, Math.min(1, vol));
    }
  }

  updateListener(x, y, z, fwdX, fwdY, fwdZ, upX, upY, upZ) {
    if (!this.ctx || !this.ctx.listener) return;
    const l = this.ctx.listener;
    if (l.positionX) {
      l.positionX.value = x;
      l.positionY.value = y;
      l.positionZ.value = z;
      l.forwardX.value = fwdX;
      l.forwardY.value = fwdY;
      l.forwardZ.value = fwdZ;
      l.upX.value = upX;
      l.upY.value = upY;
      l.upZ.value = upZ;
    }
  }

  async _loadBuffer(soundPath) {
    if (this.bufferCache.has(soundPath)) return this.bufferCache.get(soundPath);
    if (this.pendingDecodes.has(soundPath)) return this.pendingDecodes.get(soundPath);

    const p = (async () => {
      const ctx = this.ensureContext();
      if (!ctx || !this.vfs) return null;
      const bytes = await this.vfs.readExternalAsset(soundPath);
      if (!bytes) return null;
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const audioBuf = await ctx.decodeAudioData(copy);
      this.bufferCache.set(soundPath, audioBuf);
      return audioBuf;
    })().catch((e) => {
      console.warn(`[Audio] Failed to decode ${soundPath}:`, e);
      return null;
    }).finally(() => {
      this.pendingDecodes.delete(soundPath);
    });

    this.pendingDecodes.set(soundPath, p);
    return p;
  }

  async playSound(soundPath, volume = 0.8, pitch = 1.0, category = 'MASTER', isMusic = false) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (isMusic && this.activeMusic) return;
    if (isMusic) this.activeMusic = { loading: true, source: null };
    const buf = await this._loadBuffer(soundPath);
    if (!buf) {
      if (isMusic && this.activeMusic?.loading) this.activeMusic = null;
      return;
    }
    if (isMusic && (!this.activeMusic || !this.activeMusic.loading)) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = pitch;
    const gain = ctx.createGain();
    gain.gain.value = volume;
    const dest = this._getCategoryGain(category) || this.masterGain;
    src.connect(gain);
    gain.connect(dest);
    if (isMusic) {
      this.activeMusic = { loading: false, source: src };
      src.onended = () => {
        if (this.activeMusic?.source === src) this.activeMusic = null;
      };
    }
    src.start(0);
  }

  async playSound3D(soundPath, x, y, z, volume = 0.8, pitch = 1.0, category = 'MASTER') {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const buf = await this._loadBuffer(soundPath);
    if (!buf) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = pitch;
    const panner = ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = 2;
    panner.maxDistance = 48;
    panner.positionX.value = x;
    panner.positionY.value = y;
    panner.positionZ.value = z;
    const gain = ctx.createGain();
    gain.gain.value = volume;
    const dest = this._getCategoryGain(category) || this.masterGain;
    src.connect(gain);
    gain.connect(panner);
    panner.connect(dest);
    src.start(0);
  }
}

window.WebAudioBridge = WebAudioBridge;
