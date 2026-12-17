/**
 * Web-Port Browser Input & Window Bridge (replaces SDL3 / lwjgl-sdl in Blaze3D platform).
 * Handles Pointer Lock, keyboard, mouse buttons/movement/wheel, and Clipboard API.
 */
export class WebInputBridge {
  constructor(canvas) {
    this.canvas = canvas;
    this.keysDown = new Set();
    this.mouseButtons = 0;
    this.mouseX = 0;
    this.mouseY = 0;
    this.mouseNormX = 0;
    this.mouseNormY = 0;
    this.deltaX = 0;
    this.deltaY = 0;
    this.scrollY = 0;
    this.pointerLocked = false;
    this.wantPointerLock = false;
    this.eventQueue = [];

    this._bindEvents();
  }

  _bindEvents() {
    this.canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
    });

    const getMods = (e) =>
      (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 64 : 0) | (e.altKey ? 256 : 0) | (e.metaKey ? 1024 : 0);

    window.addEventListener('keydown', (e) => {
      this.keysDown.add(e.code);
      this.eventQueue.push({ type: 'key', code: e.code, key: e.key, down: true, repeat: e.repeat, mods: getMods(e) });
    });

    window.addEventListener('keyup', (e) => {
      this.keysDown.delete(e.code);
      this.eventQueue.push({ type: 'key', code: e.code, key: e.key, down: false, repeat: false, mods: getMods(e) });
    });

    const updateMouse = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const w = Math.max(1, rect.width);
      const h = Math.max(1, rect.height);
      this.mouseNormX = (e.clientX - rect.left) / w;
      this.mouseNormY = (e.clientY - rect.top) / h;
      this.mouseX = this.mouseNormX * this.canvas.width;
      this.mouseY = this.mouseNormY * this.canvas.height;
    };

    this.canvas.addEventListener('mousedown', (e) => {
      if (this.wantPointerLock && !this.pointerLocked) {
        this._tryLock();
      }
      if (!this.pointerLocked) updateMouse(e);
      this.mouseButtons |= (1 << e.button);
      this.eventQueue.push({ type: 'mouseButton', button: e.button, down: true, mods: getMods(e) });
    });

    window.addEventListener('mouseup', (e) => {
      if (!this.pointerLocked) updateMouse(e);
      this.mouseButtons &= ~(1 << e.button);
      this.eventQueue.push({ type: 'mouseButton', button: e.button, down: false, mods: getMods(e) });
    });

    window.addEventListener('mousemove', (e) => {
      if (this.pointerLocked) {
        this.deltaX += e.movementX || 0;
        this.deltaY += e.movementY || 0;
      } else {
        updateMouse(e);
        // Fallback look-around when embedded webview blocks Pointer Lock
        if (this.wantPointerLock && e.target === this.canvas) {
          this.deltaX += e.movementX || 0;
          this.deltaY += e.movementY || 0;
        }
      }
    });

    this.canvas.addEventListener('wheel', (e) => {
      this.scrollY += e.deltaY;
    }, { passive: true });

    document.addEventListener('pointerlockchange', () => {
      this.pointerLocked = (document.pointerLockElement === this.canvas);
    });
  }

  _tryLock() {
    if (this.canvas.requestPointerLock) {
      try {
        const res = this.canvas.requestPointerLock();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch {}
    }
  }

  requestPointerLock() {
    this.wantPointerLock = true;
    this._tryLock();
  }

  exitPointerLock() {
    this.wantPointerLock = false;
    if (document.exitPointerLock && this.pointerLocked) {
      try { document.exitPointerLock(); } catch {}
    }
  }

  consumeDeltas() {
    const out = { dx: this.deltaX, dy: this.deltaY, scrollY: this.scrollY };
    this.deltaX = 0;
    this.deltaY = 0;
    this.scrollY = 0;
    return out;
  }

  drainEvents() {
    const events = this.eventQueue;
    this.eventQueue = [];
    return events;
  }
}

window.WebInputBridge = WebInputBridge;
