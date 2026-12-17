/**
 * Web-Port Virtual Filesystem (OPFS + Single-Pack JAR Assets + Lazy SHA-1 External Objects).
 * Lossless Optimization #1 & #2:
 *  - Loads jar_assets.pack (7.78 MB) once, caches in OPFS, and inflates entries via native DecompressionStream.
 *  - Streams external 26.3 assets (485 MB) lazily by SHA-1 hash on first access and caches them in OPFS.
 */
export class WebPortVFS {
  constructor() {
    this.manifest = null;
    this.jarPackBuffer = null; // Uint8Array of jar_assets.pack
    this.opfsRoot = null;
    this.memoryFiles = new Map(); // Writable virtual files (e.g. options.txt)
    this.decompressedCache = new Map();
    this.externalOverrides = new Map(); // entryPath -> Uint8Array (for sync readJarEntryRaw precedence)
  }

  async init(baseUrl = '.') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    if (navigator.storage && navigator.storage.getDirectory) {
      try {
        this.opfsRoot = await navigator.storage.getDirectory();
      } catch (e) {
        console.warn('[VFS] OPFS unavailable, using in-memory cache:', e);
      }
    }

    const manifestResp = await fetch(`${this.baseUrl}/assets/manifest.json`);
    if (!manifestResp.ok) throw new Error(`Failed to load manifest.json: ${manifestResp.status}`);
    this.manifest = await manifestResp.json();
    // Lossless Optimization #11: pre-index JAR keys by 3-segment prefix for O(k) listJarEntries
    this._jarKeys = Object.keys(this.manifest?.jarEntries || {});
    this._jarPrefixIndex = new Map();
    for (const k of this._jarKeys) {
      const p1 = k.indexOf('/');
      const p2 = p1 >= 0 ? k.indexOf('/', p1 + 1) : -1;
      const p3 = p2 >= 0 ? k.indexOf('/', p2 + 1) : -1;
      const bucket = p3 >= 0 ? k.slice(0, p3 + 1) : '';
      let list = this._jarPrefixIndex.get(bucket);
      if (!list) { list = []; this._jarPrefixIndex.set(bucket, list); }
      list.push(k);
    }

    // Load jar_assets.pack from OPFS cache or fetch once
    const packKey = `jar_assets_${this.manifest.minecraftVersion}_${this.manifest.jarPackedBytes}.pack`;
    const cached = await this._readOPFS(packKey);
    if (cached && cached.byteLength === this.manifest.jarPackedBytes) {
      this.jarPackBuffer = cached;
      console.log(`[VFS] Loaded ${packKey} from OPFS (${(cached.byteLength / 1e6).toFixed(2)} MB)`);
    } else {
      const resp = await fetch(`${this.baseUrl}/${this.manifest.jarPackFile}`);
      if (!resp.ok) throw new Error(`Failed to fetch jar_assets.pack: ${resp.status}`);
      const buf = new Uint8Array(await resp.arrayBuffer());
      this.jarPackBuffer = buf;
      await this._writeOPFS(packKey, buf);
      console.log(`[VFS] Fetched & cached ${packKey} (${(buf.byteLength / 1e6).toFixed(2)} MB)`);
    }

    // Preload real HD Title Screen panorama faces, app icon, and sounds.json from external assets/objects
    const preloadExt = [
      'minecraft/textures/gui/title/background/panorama_0.png',
      'minecraft/textures/gui/title/background/panorama_1.png',
      'minecraft/textures/gui/title/background/panorama_2.png',
      'minecraft/textures/gui/title/background/panorama_3.png',
      'minecraft/textures/gui/title/background/panorama_4.png',
      'minecraft/textures/gui/title/background/panorama_5.png',
      'minecraft/sounds.json',
      'icons/icon_256x256.png',
    ];
    await Promise.all(preloadExt.map(async (extKey) => {
      const data = await this.readExternalAsset(extKey);
      if (data) {
        this.externalOverrides.set(`assets/${extKey}`, data);
        if (extKey.startsWith('icons/')) this.externalOverrides.set(extKey, data);
      }
    }));

    return this;
  }

  hasJarEntry(entryPath) {
    return Boolean(this.manifest?.jarEntries?.[entryPath]);
  }

  /**
   * Synchronous raw slice lookup for TeaVM WasmGC (zero-Promise, inflated via Java Inflater if compressed).
   * Returns { bytes: Uint8Array, rawLen: number, compressed: boolean } or null.
   */
  readJarEntryRaw(entryPath) {
    const ext = this.externalOverrides?.get(entryPath);
    if (ext) {
      return { bytes: ext, rawLen: ext.byteLength, compressed: false };
    }
    const meta = this.manifest?.jarEntries?.[entryPath];
    if (!meta || !this.jarPackBuffer) return null;
    const [offset, compLen, rawLen, isCompressed] = meta;
    return {
      bytes: this.jarPackBuffer.subarray(offset, offset + compLen),
      rawLen,
      compressed: Boolean(isCompressed),
    };
  }

  /**
   * Lists all JAR entry paths starting with the given prefix (synchronous).
   */
  listJarEntries(prefix) {
    if (!this._jarKeys) return [];
    const p1 = prefix.indexOf('/');
    const p2 = p1 >= 0 ? prefix.indexOf('/', p1 + 1) : -1;
    const p3 = p2 >= 0 ? prefix.indexOf('/', p2 + 1) : -1;
    const source = (p3 >= 0 && this._jarPrefixIndex.has(prefix.slice(0, p3 + 1)))
      ? this._jarPrefixIndex.get(prefix.slice(0, p3 + 1))
      : this._jarKeys;
    const out = [];
    for (let i = 0; i < source.length; i++) {
      if (source[i].startsWith(prefix)) out.push(source[i]);
    }
    return out;
  }

  /**
   * Reads a JAR asset or data file (e.g. "assets/minecraft/textures/block/stone.png" or "version.json").
   * Returns a Uint8Array (100% lossless).
   */
  async readJarEntry(entryPath) {
    if (this.decompressedCache.has(entryPath)) {
      return this.decompressedCache.get(entryPath);
    }
    const meta = this.manifest?.jarEntries?.[entryPath];
    if (!meta) return null;
    const [offset, compLen, rawLen, isCompressed] = meta;
    const slice = this.jarPackBuffer.subarray(offset, offset + compLen);
    let out;
    if (isCompressed) {
      out = await this._inflateZlib(slice, rawLen);
    } else {
      out = slice;
    }
    if (rawLen <= 256 * 1024) {
      this.decompressedCache.set(entryPath, out);
    }
    return out;
  }

  /**
   * Lazily reads an external Minecraft asset by virtual path (e.g. "minecraft/sounds/dig/stone1.ogg").
   */
  async readExternalAsset(virtualPath) {
    const obj = this.manifest?.externalObjects?.[virtualPath];
    if (!obj) return null;
    const cacheName = `obj_${obj.hash}`;
    const cached = await this._readOPFS(cacheName);
    if (cached && cached.byteLength === obj.size) {
      return cached;
    }
    // GitHub Pages / standalone static deployment uses relative ./assets/objects/<hh>/<hash>;
    // local dev server (serve_webport.mjs) also serves /mc-objects/<hash>.
    let resp = await fetch(`${this.baseUrl}/assets/objects/${obj.hash.slice(0, 2)}/${obj.hash}`).catch(() => null);
    if (!resp || !resp.ok) {
      resp = await fetch(`/mc-objects/${obj.hash}`).catch(() => null);
    }
    if (!resp || !resp.ok) return null;
    const data = new Uint8Array(await resp.arrayBuffer());
    await this._writeOPFS(cacheName, data);
    return data;
  }

  /**
   * Unified Minecraft asset lookup: checks external asset index (e.g. high-res panoramas/sounds)
   * first, then falls back to jar_assets.pack (matching VanillaPackResources precedence).
   */
  async readAsset(entryPath) {
    const extKey = entryPath.startsWith('assets/') ? entryPath.slice('assets/'.length) : entryPath;
    if (this.manifest?.externalObjects?.[extKey]) {
      const ext = await this.readExternalAsset(extKey);
      if (ext) return ext;
    }
    return this.readJarEntry(entryPath);
  }

  async readText(entryPath) {
    const bytes = await this.readJarEntry(entryPath);
    return bytes ? new TextDecoder('utf-8').decode(bytes) : null;
  }

  async writeUserFile(relPath, bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
    this.memoryFiles.set(relPath, data);
    await this._writeOPFS(`user_${relPath.replace(/[^a-zA-Z0-9._-]/g, '_')}`, data);
  }

  async readUserFile(relPath) {
    if (this.memoryFiles.has(relPath)) return this.memoryFiles.get(relPath);
    const data = await this._readOPFS(`user_${relPath.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
    if (data) this.memoryFiles.set(relPath, data);
    return data;
  }

  promptZipFiles(onFile) {
    if (typeof document === 'undefined' || !onFile) return;
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.zip';
    inp.multiple = true;
    inp.onchange = async () => {
      for (const f of (inp.files || [])) {
        const buf = await f.arrayBuffer();
        onFile(f.name, new Int8Array(buf));
      }
    };
    inp.click();
  }

  async _inflateZlib(compressedBytes, expectedLen) {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    writer.write(compressedBytes);
    writer.close();
    const out = new Uint8Array(expectedLen);
    const reader = ds.readable.getReader();
    let offset = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      out.set(value, offset);
      offset += value.byteLength;
    }
    return out;
  }

  async _readOPFS(filename) {
    if (!this.opfsRoot) return null;
    try {
      const handle = await this.opfsRoot.getFileHandle(filename);
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      return null;
    }
  }

  async _writeOPFS(filename, uint8Array) {
    if (!this.opfsRoot) return;
    try {
      const handle = await this.opfsRoot.getFileHandle(filename, { create: true });
      const writable = await handle.createWritable();
      await writable.write(uint8Array);
      await writable.close();
    } catch (e) {
      console.warn(`[VFS] OPFS write skipped for ${filename}:`, e);
    }
  }
}

window.WebPortVFS = WebPortVFS;
