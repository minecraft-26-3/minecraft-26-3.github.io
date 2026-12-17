/**
 * Web-Port RenderPearl -> WebGPU Bridge Driver.
 *
 * Maps Minecraft 26.3's RenderPearl backend API (GpuDeviceBackend, CommandEncoderBackend,
 * RenderPassBackend, GpuSurfaceBackend) directly onto browser WebGPU using integer handle
 * tables and precompiled WGSL shaders (Web-Port/assets/shaders_wgsl.json).
 */
export class WebGpuBridge {
  constructor() {
    this.adapter = null;
    this.device = null;
    this.canvas = null;
    this.context = null;
    this.swapFormat = null;

    this.nextId = 1;
    this.buffers = new Map();
    this.bufferUsage = new Map();   // bufferId -> rpUsage flags
    this.bufferShadows = new Map(); // bufferId -> Uint8Array mirror ONLY for staging buffers used by copyBufferToTexture
    this.textures = new Map();
    this.texMeta = new Map();     // textureId -> { format, depthOrLayers }
    this.textureViews = new Map();
    this.viewMeta = new Map();    // viewId -> { format }
    this.samplers = new Map();
    this.pipelines = new Map();   // id -> { variants: Map, desc, vertBindings, fragBindings, failed }
    this.encoders = new Map();
    this.passes = new Map();    // id -> { pass, pipelineId, pipelineInfo, uniforms: Map, dirty: boolean }
    this._bgCache = new Map();  // key -> GPUBindGroup (prevents D3D12 CreateDescriptorHeap E_OUTOFMEMORY)
    this.shadersWgsl = null;
    this.shaderModuleCache = new Map();
    this.blitPipeline = null;
    this.blitSampler = null;
    this.fallbackTextureView = null;
    this.fallbackSampler = null;
    this.fallbackUniformBuffer = null;
  }

  async init(canvas, shadersWgslUrl = './assets/shaders_wgsl.json') {
    if (!navigator.gpu) {
      throw new Error('WebGPU is not supported in this browser. Use Chrome/Edge/Safari with WebGPU enabled.');
    }
    this.canvas = canvas;
    this.adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!this.adapter) {
      throw new Error('Failed to acquire a WebGPU adapter.');
    }
    this.device = await this.adapter.requestDevice();
    this._seenGpuErrors = new Set();
    this._deferredDestroy = [];
    this._blitCount = 0;
    this._drawCount = 0;
    this._cbtLog = 0;
    this._textDrawLog = 0;
    this.device.addEventListener('uncapturederror', (ev) => {
      const msg = ev.error?.message || String(ev.error);
      if (!this._seenGpuErrors.has(msg)) {
        this._seenGpuErrors.add(msg);
        console.error('[WebGPU uncapturederror]', msg);
      }
    });
    this.device.lost.then((info) => {
      console.error('[WebGPU] Device lost:', info.message);
    });

    this.context = canvas.getContext('webgpu');
    this.swapFormat = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({
      device: this.device,
      format: this.swapFormat,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
    });

    // 1x1 white fallback texture + sampler + 256-byte zero UBO for unbound optional slots
    const fbTex = this.device.createTexture({
      label: 'fallback_1x1',
      size: [1, 1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture({ texture: fbTex }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1, 1]);
    this.fallbackTextureView = fbTex.createView();
    const fbCube = this.device.createTexture({
      label: 'fallback_cube_1x1',
      size: [1, 1, 6],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.fallbackCubeTextureView = fbCube.createView({ dimension: 'cube' });
    this.fallbackSampler = this.device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
    this.fallbackUniformBuffer = this.device.createBuffer({
      label: 'fallback_ubo',
      size: 1024,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    if (shadersWgslUrl) {
      try {
        const resp = await fetch(shadersWgslUrl);
        if (resp.ok) {
          const json = await resp.json();
          this.shadersWgsl = json.shaders || {};
          console.log(`[WebGPU] Loaded ${Object.keys(this.shadersWgsl).length} precompiled 26.3 WGSL shaders`);
        }
      } catch (e) {
        console.warn('[WebGPU] Could not preload shaders_wgsl.json:', e);
      }
    }

    return this;
  }

  getDeviceInfo() {
    const info = this.adapter?.info || {};
    return {
      vendor: info.vendor || 'WebGPU',
      architecture: info.architecture || 'unknown',
      device: info.device || 'WebGPU Adapter',
      description: info.description || `WebGPU (${this.swapFormat})`,
      maxTextureDimension2D: this.device?.limits?.maxTextureDimension2D || 8192,
    };
  }

  getCanvasWidth() {
    return this.canvas ? this.canvas.width : 1280;
  }

  getCanvasHeight() {
    return this.canvas ? this.canvas.height : 720;
  }

  // --- Resource Creation ---

  createBuffer(label, usageFlags, byteLength) {
    const id = this.nextId++;
    const alignedSize = Math.max(256, (byteLength + 15) & ~15);
    const buffer = this.device.createBuffer({
      label: label || `buf_${id}`,
      size: alignedSize,
      usage: this._mapBufferUsage(usageFlags),
    });
    this.buffers.set(id, buffer);
    this.bufferUsage.set(id, usageFlags | 0);
    return id;
  }

  writeBuffer(bufferId, dstOffset, uint8Data) {
    const buffer = this.buffers.get(bufferId);
    if (!buffer || !uint8Data || uint8Data.byteLength === 0) return;
    const len = uint8Data.byteLength;
    // Only shadow-copy staging buffers (not VERTEX/INDEX/UNIFORM/INDIRECT) that may be copied into textures
    const rpUsage = this.bufferUsage.get(bufferId) || 0;
    const isGpuDrawBuf = (rpUsage & (32 | 64 | 128 | 512)) !== 0;
    if (!isGpuDrawBuf && buffer.size <= 32 * 1024 * 1024) {
      let shadow = this.bufferShadows.get(bufferId);
      if (!shadow) {
        shadow = new Uint8Array(buffer.size);
        this.bufferShadows.set(bufferId, shadow);
      }
      if (dstOffset + len <= shadow.byteLength) {
        shadow.set(uint8Data, dstOffset);
      }
    }
    if ((len & 3) === 0) {
      this.device.queue.writeBuffer(buffer, dstOffset, uint8Data);
    } else {
      const padded = new Uint8Array((len + 3) & ~3);
      padded.set(uint8Data);
      this.device.queue.writeBuffer(buffer, dstOffset, padded);
    }
  }

  destroyBuffer(bufferId) {
    const buffer = this.buffers.get(bufferId);
    if (buffer) {
      this._deferredDestroy.push(buffer);
      this.buffers.delete(bufferId);
      this.bufferUsage.delete(bufferId);
      this.bufferShadows.delete(bufferId);
      // Only evict cached bind groups that actually reference this destroyed bufferId
      const needle = `:${bufferId}:`;
      for (const k of this._bgCache.keys()) {
        if (k.includes(needle)) this._bgCache.delete(k);
      }
    }
  }

  createTexture(label, usageFlags, formatName, width, height, depthOrLayers, mipLevels) {
    const id = this.nextId++;
    const rawFormat = this._mapFormat(formatName);
    const isR8 = rawFormat === 'r8unorm';
    const format = isR8 ? 'rgba8unorm' : rawFormat;
    const layers = Math.max(1, depthOrLayers);
    const tex = this.device.createTexture({
      label: label || `tex_${id}`,
      size: [Math.max(1, width), Math.max(1, height), layers],
      mipLevelCount: Math.max(1, mipLevels),
      format,
      usage: this._mapTextureUsage(usageFlags),
    });
    this.textures.set(id, tex);
    this.texMeta.set(id, { format, isR8, depthOrLayers: layers });
    return id;
  }

  createTextureView(textureId, baseMipLevel, mipLevelCount) {
    const tex = this.textures.get(textureId);
    if (!tex) return 0;
    const meta = this.texMeta.get(textureId) || { format: 'rgba8unorm', depthOrLayers: 1 };
    const id = this.nextId++;
    const viewDesc = {
      baseMipLevel,
      mipLevelCount: mipLevelCount > 0 ? mipLevelCount : undefined,
    };
    if (meta.depthOrLayers === 6) {
      viewDesc.dimension = 'cube';
    }
    const view = tex.createView(viewDesc);
    this.textureViews.set(id, view);
    this.viewMeta.set(id, { format: meta.format });
    return id;
  }

  writeTexture(textureId, uint8Data, bytesPerRow, rowsPerImage, x, y, z, width, height, mipLevel = 0) {
    const tex = this.textures.get(textureId);
    if (!tex || !uint8Data) return;
    const meta = this.texMeta.get(textureId);
    if (meta?.isR8) {
      const rgba = new Uint8Array(width * height * 4);
      for (let row = 0; row < height; row++) {
        const srcRow = row * bytesPerRow;
        const dstRow = row * width * 4;
        for (let col = 0; col < width; col++) {
          const a = uint8Data[srcRow + col];
          rgba[dstRow + col * 4] = 255;
          rgba[dstRow + col * 4 + 1] = 255;
          rgba[dstRow + col * 4 + 2] = 255;
          rgba[dstRow + col * 4 + 3] = a;
        }
      }
      this.device.queue.writeTexture(
        { texture: tex, mipLevel, origin: [x, y, z || 0] },
        rgba,
        { bytesPerRow: width * 4, rowsPerImage: height },
        [width, height, 1]
      );
      return;
    }
    this.device.queue.writeTexture(
      { texture: tex, mipLevel, origin: [x, y, z || 0] },
      uint8Data,
      { bytesPerRow, rowsPerImage },
      [width, height, 1]
    );
  }

  copyBufferToTexture(srcBufId, srcOffset, srcX, srcY, srcW, srcH, dstTexId, dstX, dstY, copyW, copyH, mipLevel, layer) {
    const tex = this.textures.get(dstTexId);
    const shadow = this.bufferShadows.get(srcBufId);
    if (!tex || !shadow || copyW <= 0 || copyH <= 0) return;
    const meta = this.texMeta.get(dstTexId);
    const stridePx = Math.max(copyW, srcW);
    if (meta?.isR8) {
      const rgba = new Uint8Array(copyW * copyH * 4);
      for (let row = 0; row < copyH; row++) {
        const srcRow = srcOffset + (srcY + row) * stridePx + srcX;
        const dstRow = row * copyW * 4;
        for (let col = 0; col < copyW; col++) {
          const a = shadow[srcRow + col] || 0;
          rgba[dstRow + col * 4] = 255;
          rgba[dstRow + col * 4 + 1] = 255;
          rgba[dstRow + col * 4 + 2] = 255;
          rgba[dstRow + col * 4 + 3] = a;
        }
      }
      this.device.queue.writeTexture(
        { texture: tex, mipLevel: mipLevel || 0, origin: [dstX, dstY, layer || 0] },
        rgba,
        { bytesPerRow: copyW * 4, rowsPerImage: copyH },
        [copyW, copyH, 1]
      );
      return;
    }
    const rowBytes = stridePx * 4;
    const byteOffset = srcOffset + (srcY * stridePx + srcX) * 4;
    if (byteOffset < 0 || byteOffset >= shadow.byteLength) return;
    this.device.queue.writeTexture(
      { texture: tex, mipLevel: mipLevel || 0, origin: [dstX, dstY, layer || 0] },
      shadow,
      { offset: byteOffset, bytesPerRow: rowBytes, rowsPerImage: Math.max(copyH, srcH) },
      [copyW, copyH, 1]
    );
  }

  destroyTexture(textureId) {
    const tex = this.textures.get(textureId);
    if (tex) {
      this._deferredDestroy.push(tex);
      this.textures.delete(textureId);
      this.texMeta.delete(textureId);
      if (this._blitBgCache) this._blitBgCache.clear();
      this._bgCache.clear();
    }
  }

  createSampler(addressU, addressV, minFilter, magFilter, maxAnisotropy, maxLod) {
    const id = this.nextId++;
    const au = addressU || 'clamp-to-edge';
    const av = addressV || 'clamp-to-edge';
    const minF = minFilter || 'nearest';
    const magF = magFilter || 'nearest';
    const canAniso = minF === 'linear' && magF === 'linear';
    const aniso = canAniso ? Math.max(1, maxAnisotropy || 1) : 1;
    const lod = maxLod >= 0 ? maxLod : 32;
    const key = `${au}|${av}|${minF}|${magF}|${aniso}|${lod}`;
    if (!this._samplerCache) this._samplerCache = new Map();
    let sampler = this._samplerCache.get(key);
    if (!sampler) {
      sampler = this.device.createSampler({
        addressModeU: au,
        addressModeV: av,
        minFilter: minF,
        magFilter: magF,
        mipmapFilter: canAniso ? 'linear' : 'nearest',
        maxAnisotropy: aniso,
        lodMaxClamp: lod,
      });
      this._samplerCache.set(key, sampler);
    }
    this.samplers.set(id, sampler);
    return id;
  }

  // --- Generic RenderPearl -> WebGPU Pipeline Creation ---

  _parseVertexInputs(wgsl) {
    const inputs = [];
    const m = /@vertex[\s\S]*?fn\s+main\s*\(([\s\S]*?)\)\s*->/.exec(wgsl || '');
    if (!m) return inputs;
    const rx = /@location\((\d+)\)\s+(\w+)\s*:\s*([\w<>]+)/g;
    let match;
    while ((match = rx.exec(m[1])) !== null) {
      inputs.push({ location: Number(match[1]), name: match[2], type: match[3] });
    }
    return inputs;
  }

  _wgslTypeToVertexFormat(t) {
    switch (t) {
      case 'vec2<i32>': return 'sint16x2';
      case 'vec2<u32>': return 'uint16x2';
      case 'vec4<i32>': return 'sint8x4';
      case 'vec4<u32>': return 'uint8x4';
      case 'vec4<f32>': return 'unorm8x4';
      case 'vec3<f32>': return 'float32x3';
      case 'vec2<f32>': return 'float32x2';
      case 'i32': return 'sint32';
      case 'u32': return 'uint32';
      default: return 'float32';
    }
  }

  _getShaderModule(path, alphaCutout = 0) {
    const cacheKey = alphaCutout > 0 ? `${path}#cutout=${alphaCutout}` : path;
    if (this.shaderModuleCache.has(cacheKey)) return this.shaderModuleCache.get(cacheKey);
    const entry = this.shadersWgsl?.[path];
    if (!entry) return null;
    let code = entry.wgsl;
    // Universal OpenGL/Vulkan -> WebGPU NDC Y-flip for all vertex shaders so render-to-texture
    // atlases (animate_sprite_blit -> gui.png-atlas / blocks.png-atlas), MainTarget, and 3D world
    // all share WebGPU's top-left UV origin consistently.
    if (code.includes('@vertex') && code.includes('gl_Position')) {
      const vIdx = code.indexOf('@vertex');
      const head = code.slice(0, vIdx);
      const tail = code.slice(vIdx).replace('main_1();', 'main_1();\n    gl_Position.y = -gl_Position.y;');
      code = head + tail;
    }
    // Inject ALPHA_CUTOUT discard for cutout pipelines (grass_block_side_overlay, leaf litter, leaves, vines, flowers, etc.)
    if (alphaCutout > 0 && code.includes('@fragment') && code.includes('fragColor')) {
      const fIdx = code.indexOf('@fragment');
      const head = code.slice(0, fIdx);
      const tail = code.slice(fIdx).replace('main_1();', `main_1();\n    if (fragColor.w < ${alphaCutout}f) { discard; }`);
      code = head + tail;
    }
    const mod = this.device.createShaderModule({ label: cacheKey, code });
    const info = {
      module: mod,
      bindings: entry.bindings || [],
      vertexInputs: this._parseVertexInputs(entry.wgsl),
    };
    this.shaderModuleCache.set(cacheKey, info);
    return info;
  }

  _buildBindGroupLayout(bindings, visibility) {
    const entries = [];
    for (const b of (bindings || [])) {
      if (b.kind === 'uniformBuffer') {
        entries.push({ binding: b.binding, visibility, buffer: { type: 'uniform' } });
      } else if (b.kind === 'storageBuffer') {
        entries.push({ binding: b.binding, visibility, buffer: { type: 'read-only-storage' } });
      } else if (b.kind === 'texture') {
        const isCube = String(b.glslType || '').toLowerCase().includes('cube');
        entries.push({
          binding: b.binding,
          visibility,
          texture: { sampleType: 'float', viewDimension: isCube ? 'cube' : '2d' },
        });
      } else if (b.kind === 'sampler') {
        entries.push({ binding: b.binding, visibility, sampler: { type: 'filtering' } });
      }
    }
    return this.device.createBindGroupLayout({ entries });
  }

  createRenderPipelineFromSpec(vertPath, fragPath, specJson) {
    const spec = specJson ? JSON.parse(specJson) : {};
    const pName = String(spec.name || '').toLowerCase();
    let alphaCutout = (typeof spec.alphaCutout === 'number' && spec.alphaCutout > 0) ? spec.alphaCutout : 0;
    if (alphaCutout === 0 && fragPath && (fragPath.endsWith('/terrain.fsh') || fragPath.endsWith('/block.fsh')
        || fragPath.endsWith('/entity.fsh') || fragPath.endsWith('/item.fsh'))) {
      if (pName.includes('cutout') || pName.includes('tripwire') || pName.includes('decal') || pName.includes('leaves')) {
        alphaCutout = (fragPath.endsWith('/terrain.fsh') && !pName.includes('tripwire')) ? 0.5 : 0.1;
      } else if (fragPath.endsWith('/entity.fsh') || fragPath.endsWith('/item.fsh')) {
        if (!pName.includes('solid') && !pName.includes('opaque')) alphaCutout = 0.1;
      }
    }
    const vInfo = this._getShaderModule(vertPath, 0);
    const fInfo = this._getShaderModule(fragPath, alphaCutout);
    if (!vInfo || !fInfo) {
      return 0;
    }
    const buffers = (spec.vertexBuffers || []).map((vb) => ({
      arrayStride: vb.stride,
      stepMode: vb.stepRate > 0 ? 'instance' : 'vertex',
      attributes: (vb.attributes || []).map((a) => ({
        shaderLocation: a.location,
        offset: a.offset,
        format: this._mapVertexFormat(a.format),
      })),
    }));

    // Remap vertex attributes to match WGSL @location(N) when VertexFormat element order
    // differs from GLSL/WGSL input order (e.g. gui_text has Position, UV0, Color while text.vsh
    // declares @location(0) Position, @location(1) Color, @location(2) UV0, @location(3) UV2).
    if (buffers.length > 0 && vInfo.vertexInputs && vInfo.vertexInputs.length > 0) {
      const attrs = buffers[0].attributes;
      const expectedKind = (t) => {
        if (t === 'vec3<f32>') return 'v3f';
        if (t === 'vec2<f32>') return 'v2f';
        if (t === 'vec4<f32>') return 'v4f';
        if (t === 'vec2<i32>' || t === 'vec2<u32>') return 'v2i';
        return t;
      };
      const attrKind = (fmt) => {
        if (fmt === 'float32x3') return 'v3f';
        if (fmt === 'float32x2') return 'v2f';
        if (fmt === 'unorm8x4' || fmt === 'float32x4' || fmt === 'snorm8x4') return 'v4f';
        if (fmt === 'sint16x2' || fmt === 'uint16x2' || fmt === 'sint32x2') return 'v2i';
        return fmt;
      };
      // If VertexFormat has exact same attribute count as shader inputs but shader skipped a @location
      // (e.g. item.vsh declares 0:Position, 1:Color, 2:UV0, 3:UV1, 4:UV2, 6:Normal skipping 5),
      // align shaderLocations directly in order so Normal binds to @location(6) instead of auto-filling offset 0!
      const sortedInputs = [...vInfo.vertexInputs].sort((a, b) => a.location - b.location);
      if (attrs.length === sortedInputs.length) {
        let skippedLoc = false;
        for (let i = 0; i < attrs.length; i++) {
          if (attrs[i].shaderLocation !== sortedInputs[i].location) {
            skippedLoc = true;
            break;
          }
        }
        if (skippedLoc) {
          for (let i = 0; i < attrs.length; i++) {
            attrs[i].shaderLocation = sortedInputs[i].location;
          }
        }
      }
      // Only remap if any existing attribute's kind disagrees with the shader's input at that location
      const byLoc = new Map(vInfo.vertexInputs.map((inp) => [inp.location, inp]));
      let mismatch = false;
      for (const a of attrs) {
        const inp = byLoc.get(a.shaderLocation);
        if (inp && expectedKind(inp.type) !== attrKind(a.format)) {
          // snorm8x4 is valid for vec3<f32> Normal in Minecraft VertexFormats
          if (inp.type === 'vec3<f32>' && a.format === 'snorm8x4') continue;
          mismatch = true;
          break;
        }
      }
      if (mismatch) {
        const used = new Set();
        const remapped = [];
        for (const inp of vInfo.vertexInputs) {
          const want = expectedKind(inp.type);
          const idx = attrs.findIndex((a, i) => !used.has(i) && attrKind(a.format) === want);
          if (idx >= 0) {
            used.add(idx);
            remapped.push({ ...attrs[idx], shaderLocation: inp.location });
          }
        }
        if (remapped.length > 0) {
          buffers[0].attributes = remapped;
        }
      }
      // Auto-fill any still-missing shader @location(N) (e.g. UV2 in gui_text)
      const provided = new Set();
      for (const b of buffers) {
        for (const a of b.attributes) provided.add(a.shaderLocation);
      }
      for (const inp of vInfo.vertexInputs) {
        if (!provided.has(inp.location)) {
          buffers[0].attributes.push({
            shaderLocation: inp.location,
            offset: 0,
            format: this._wgslTypeToVertexFormat(inp.type),
          });
        }
      }
    }

    const colorFormat = spec.colorFormat ? this._mapFormat(spec.colorFormat) : 'rgba8unorm';
    const target = { format: colorFormat };
    if (typeof spec.writeMask === 'number') {
      target.writeMask = spec.writeMask & 0xF;
    }
    if (spec.blend) {
      const mapComp = (c, defSrc, defDst) => c ? {
        srcFactor: this._mapBlendFactor(c.src),
        dstFactor: this._mapBlendFactor(c.dst),
        operation: this._mapBlendOp(c.op),
      } : { srcFactor: defSrc, dstFactor: defDst, operation: 'add' };
      target.blend = {
        color: mapComp(spec.blendColor, 'src-alpha', 'one-minus-src-alpha'),
        alpha: mapComp(spec.blendAlpha, 'one', 'one-minus-src-alpha'),
      };
    }

    // Explicit GPUPipelineLayout from shader metadata so unused WGSL globals (e.g. Fog in text.vsh)
    // never cause auto-layout binding mismatch errors.
    const bgl0 = this._buildBindGroupLayout(vInfo.bindings, GPUShaderStage.VERTEX);
    const bgl1 = this._buildBindGroupLayout(fInfo.bindings, GPUShaderStage.FRAGMENT);
    const pipelineLayout = this.device.createPipelineLayout({ bindGroupLayouts: [bgl0, bgl1] });

    const desc = {
      label: spec.name || `${vertPath}+${fragPath}`,
      layout: pipelineLayout,
      vertex: { module: vInfo.module, entryPoint: 'main', buffers },
      fragment: { module: fInfo.module, entryPoint: 'main', targets: [target] },
      primitive: {
        topology: this._mapTopology(spec.topology),
        frontFace: 'cw',
        cullMode: spec.cull ? 'back' : 'none',
      },
    };
    const depthSpec = spec.depth ? {
      format: 'depth32float',
      depthWriteEnabled: Boolean(spec.depthWrite),
      depthCompare: this._mapCompareOp(spec.depthCompare),
      ...(spec.depthBias ? { depthBias: spec.depthBias } : {}),
      ...(spec.depthBiasSlopeScale ? { depthBiasSlopeScale: spec.depthBiasSlopeScale } : {}),
    } : null;

    const id = this.nextId++;
    this.pipelines.set(id, {
      variants: new Map(), // (colorFormat|depthFormat) -> GPURenderPipeline (Lossless Opt #9)
      desc,
      depthSpec,
      bgl0,
      bgl1,
      vertBindings: vInfo.bindings,
      fragBindings: fInfo.bindings,
    });
    return id;
  }

  // --- Command Encoding & Render Passes ---

  createCommandEncoder(label) {
    const id = this.nextId++;
    const encoder = this.device.createCommandEncoder({ label: label || `enc_${id}` });
    this.encoders.set(id, encoder);
    return id;
  }

  beginRenderPassWithTargets(encoderId, colorViewId, hasClearColor, r, g, b, a, depthViewId, hasClearDepth, clearDepth) {
    const encoder = this.encoders.get(encoderId);
    if (!encoder) return 0;
    const colorView = colorViewId > 0
      ? this.textureViews.get(colorViewId)
      : this.context.getCurrentTexture().createView();
    if (!colorView) return 0;

    const passDesc = {
      colorAttachments: [
        {
          view: colorView,
          clearValue: { r, g, b, a },
          loadOp: hasClearColor ? 'clear' : 'load',
          storeOp: 'store',
        },
      ],
    };
    const colorFormat = colorViewId > 0
      ? (this.viewMeta.get(colorViewId)?.format || 'rgba8unorm')
      : this.swapFormat;
    let depthFormat = null;
    if (depthViewId > 0) {
      const depthView = this.textureViews.get(depthViewId);
      if (depthView) {
        depthFormat = this.viewMeta.get(depthViewId)?.format || 'depth32float';
        passDesc.depthStencilAttachment = {
          view: depthView,
          depthClearValue: clearDepth,
          depthLoadOp: hasClearDepth ? 'clear' : 'load',
          depthStoreOp: 'store',
        };
      }
    }

    const passId = this.nextId++;
    const pass = encoder.beginRenderPass(passDesc);
    this.passes.set(passId, {
      pass,
      colorFormat,
      depthFormat,
      pipelineId: 0,
      pipeline: null,
      pipelineInfo: null,
      lastBg0: null,
      lastBg1: null,
      uniforms: new Map(),
      dirty: true,
    });
    return passId;
  }

  beginSurfaceClearPass(encoderId, r, g, b, a) {
    return this.beginRenderPassWithTargets(encoderId, 0, true, r, g, b, a, 0, false, 1.0);
  }

  _getMip0View(textureId, tex) {
    const meta = this.texMeta.get(textureId);
    if (meta && meta._mip0View) return meta._mip0View;
    const v = tex.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    if (meta) meta._mip0View = v;
    return v;
  }

  clearColorTexture(encoderId, textureId, r, g, b, a) {
    const encoder = this.encoders.get(encoderId);
    const tex = this.textures.get(textureId);
    if (!encoder || !tex) return;
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this._getMip0View(textureId, tex),
        clearValue: { r, g, b, a },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    pass.end();
  }

  clearDepthTexture(encoderId, textureId, depth) {
    const encoder = this.encoders.get(encoderId);
    const tex = this.textures.get(textureId);
    if (!encoder || !tex) return;
    const pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: this._getMip0View(textureId, tex),
        depthClearValue: depth,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });
    pass.end();
  }

  blitTextureToCanvas(encoderId, sourceViewId) {
    const encoder = this.encoders.get(encoderId);
    const srcView = this.textureViews.get(sourceViewId);
    if (!encoder || !srcView) return;

    if (!this.blitPipeline) {
      const blitMod = this.device.createShaderModule({
        label: 'surface_blit_wgsl',
        code: `
          struct VSOut {
            @builtin(position) pos: vec4<f32>,
            @location(0) uv: vec2<f32>,
          };
          @vertex
          fn vs_main(@builtin(vertex_index) vid: u32) -> VSOut {
            let x = f32((vid << 1u) & 2u);
            let y = f32(vid & 2u);
            var out: VSOut;
            out.pos = vec4<f32>(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
            out.uv = vec2<f32>(x, y);
            return out;
          }
          @group(0) @binding(0) var srcTex: texture_2d<f32>;
          @group(0) @binding(1) var srcSmp: sampler;
          @fragment
          fn fs_main(@location(0) uv: vec2<f32>) -> @location(0) vec4<f32> {
            return textureSample(srcTex, srcSmp, uv);
          }
        `,
      });
      this.blitPipeline = this.device.createRenderPipeline({
        label: 'surface_blit',
        layout: 'auto',
        vertex: { module: blitMod, entryPoint: 'vs_main' },
        fragment: { module: blitMod, entryPoint: 'fs_main', targets: [{ format: this.swapFormat }] },
        primitive: { topology: 'triangle-list' },
      });
      this.blitSampler = this.device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
    }

    if (!this._blitBgCache) this._blitBgCache = new Map();
    let bg = this._blitBgCache.get(sourceViewId);
    if (!bg) {
      bg = this.device.createBindGroup({
        layout: this.blitPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: srcView },
          { binding: 1, resource: this.blitSampler },
        ],
      });
      this._blitBgCache.set(sourceViewId, bg);
    }
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(this.blitPipeline);
    pass.setBindGroup(0, bg);
    pass.draw(3, 1, 0, 0);
    pass.end();
    this._blitCount++;
    if (this._blitCount === 1 || this._blitCount === 60) {
      console.log(`[WebGPU] Blit #${this._blitCount} (draws=${this._drawCount}, gpuErrors=${this._seenGpuErrors.size})`);
    }
  }

  copyBufferToBuffer(encoderId, srcBufId, srcOffset, dstBufId, dstOffset, size) {
    const encoder = this.encoders.get(encoderId);
    const src = this.buffers.get(srcBufId);
    const dst = this.buffers.get(dstBufId);
    if (encoder && src && dst && size > 0) {
      encoder.copyBufferToBuffer(src, srcOffset, dst, dstOffset, size);
    }
  }

  copyTextureToTexture(encoderId, srcTexId, dstTexId, mipLevel, srcX, srcY, dstX, dstY, w, h) {
    const encoder = this.encoders.get(encoderId);
    const src = this.textures.get(srcTexId);
    const dst = this.textures.get(dstTexId);
    if (encoder && src && dst) {
      encoder.copyTextureToTexture(
        { texture: src, mipLevel, origin: [srcX, srcY, 0] },
        { texture: dst, mipLevel, origin: [dstX, dstY, 0] },
        [w, h, 1]
      );
    }
  }

  // --- Render Pass Commands ---

  passSetPipeline(passId, pipelineId) {
    const state = this.passes.get(passId);
    const pipeInfo = this.pipelines.get(pipelineId);
    if (!state || !pipeInfo) return;
    const key = `${state.colorFormat}|${state.depthFormat || 'none'}`;
    let pipeline = pipeInfo.variants.get(key);
    if (pipeline === null) return; // previously failed
    if (!pipeline) {
      const target0 = { ...pipeInfo.desc.fragment.targets[0], format: state.colorFormat };
      const variantDesc = {
        ...pipeInfo.desc,
        fragment: { ...pipeInfo.desc.fragment, targets: [target0] },
      };
      if (state.depthFormat) {
        variantDesc.depthStencil = pipeInfo.depthSpec
          ? { ...pipeInfo.depthSpec, format: state.depthFormat }
          : { format: state.depthFormat, depthWriteEnabled: false, depthCompare: 'always' };
      }
      try {
        pipeline = this.device.createRenderPipeline(variantDesc);
        pipeInfo.variants.set(key, pipeline);
      } catch (e) {
        pipeInfo.variants.set(key, null);
        console.warn(`[WebGPU] Lazy createRenderPipeline failed for ${pipeInfo.desc.label} (${key}):`, e.message);
        return;
      }
    }
    state.pass.setPipeline(pipeline);
    state.pipelineId = pipelineId;
    state.pipeline = pipeline;
    state.pipelineInfo = pipeInfo;
    state.lastBg0 = null;
    state.lastBg1 = null;
    state.dirty = true;
  }

  passSetUniformBuffer(passId, name, bufferId, offset, size) {
    const state = this.passes.get(passId);
    const buf = this.buffers.get(bufferId);
    if (!state || !buf) return;
    const prev = state.uniforms.get(name);
    if (prev && prev.kind === 'ubo') {
      if (prev.bufferId === bufferId && prev.offset === offset && prev.size === size) return;
      prev.bufferId = bufferId;
      prev.buffer = buf;
      prev.offset = offset;
      prev.size = size;
    } else {
      state.uniforms.set(name, { kind: 'ubo', bufferId, buffer: buf, offset, size });
    }
    state.dirty = true;
  }

  passSetTextureSampler(passId, name, viewId, samplerId) {
    const state = this.passes.get(passId);
    const view = this.textureViews.get(viewId);
    const sampler = this.samplers.get(samplerId);
    if (!state || !view || !sampler) return;
    const prev = state.uniforms.get(name);
    if (prev && prev.kind === 'tex') {
      if (prev.viewId === viewId && prev.samplerId === samplerId) return;
      prev.viewId = viewId;
      prev.samplerId = samplerId;
      prev.view = view;
      prev.sampler = sampler;
    } else {
      state.uniforms.set(name, { kind: 'tex', viewId, samplerId, view, sampler });
    }
    state.dirty = true;
  }

  _flushBindGroups(state) {
    if (!state.dirty || !state.pipelineInfo || !state.pipeline) return;
    state.dirty = false;
    const { bgl0, bgl1, vertBindings, fragBindings } = state.pipelineInfo;
    for (const [groupIdx, bgl, bindings] of [[0, bgl0, vertBindings], [1, bgl1, fragBindings]]) {
      if (!bindings || bindings.length === 0) continue;
      let cacheKey = `${state.pipelineId}|${groupIdx}`;
      for (const b of bindings) {
        if (b.kind === 'uniformBuffer' || b.kind === 'storageBuffer') {
          const u = state.uniforms.get(b.name);
          if (u && u.kind === 'ubo') {
            const avail = Math.max(0, u.buffer.size - u.offset);
            const paddedSize = u.size > 0 ? Math.min(avail, (u.size + 15) & ~15) : -1;
            cacheKey += `|b${b.binding}:${u.bufferId}:${u.offset}:${paddedSize}`;
          } else {
            cacheKey += `|b${b.binding}:fb`;
          }
        } else if (b.kind === 'texture') {
          const u = state.uniforms.get(b.name);
          cacheKey += `|t${b.binding}:${(u && u.kind === 'tex') ? u.viewId : 'fb'}`;
        } else if (b.kind === 'sampler') {
          const baseName = b.name.endsWith('_sampler') ? b.name.slice(0, -8) : b.name;
          const u = state.uniforms.get(baseName);
          cacheKey += `|s${b.binding}:${(u && u.kind === 'tex') ? u.samplerId : 'fb'}`;
        }
      }
      let bg = this._bgCache.get(cacheKey);
      if (!bg) {
        const entries = [];
        for (const b of bindings) {
          if (b.kind === 'uniformBuffer' || b.kind === 'storageBuffer') {
            const u = state.uniforms.get(b.name);
            let res;
            if (u && u.kind === 'ubo') {
              const avail = Math.max(0, u.buffer.size - u.offset);
              const paddedSize = u.size > 0 ? Math.min(avail, (u.size + 15) & ~15) : undefined;
              res = { buffer: u.buffer, offset: u.offset, size: paddedSize };
            } else {
              res = { buffer: this.fallbackUniformBuffer };
            }
            entries.push({ binding: b.binding, resource: res });
          } else if (b.kind === 'texture') {
            const u = state.uniforms.get(b.name);
            const isCube = String(b.glslType || '').toLowerCase().includes('cube');
            entries.push({
              binding: b.binding,
              resource: (u && u.kind === 'tex') ? u.view : (isCube ? this.fallbackCubeTextureView : this.fallbackTextureView),
            });
          } else if (b.kind === 'sampler') {
            const baseName = b.name.endsWith('_sampler') ? b.name.slice(0, -8) : b.name;
            const u = state.uniforms.get(baseName);
            entries.push({
              binding: b.binding,
              resource: (u && u.kind === 'tex') ? u.sampler : this.fallbackSampler,
            });
          }
        }
        if (entries.length === 0) continue;
        bg = this.device.createBindGroup({
          layout: bgl,
          entries,
        });
        if (this._bgCache.size >= 16384) {
          // Evict oldest 4096 entries instead of wiping the whole cache
          let n = 0;
          for (const oldKey of this._bgCache.keys()) {
            this._bgCache.delete(oldKey);
            if (++n >= 4096) break;
          }
        }
        this._bgCache.set(cacheKey, bg);
      }
      if (groupIdx === 0) {
        if (state.lastBg0 !== bg) {
          state.pass.setBindGroup(0, bg);
          state.lastBg0 = bg;
        }
      } else {
        if (state.lastBg1 !== bg) {
          state.pass.setBindGroup(1, bg);
          state.lastBg1 = bg;
        }
      }
    }
  }

  passSetVertexBuffer(passId, slot, bufferId, offset, size) {
    const state = this.passes.get(passId);
    const buf = this.buffers.get(bufferId);
    if (state && buf) state.pass.setVertexBuffer(slot, buf, offset, size > 0 ? size : undefined);
  }

  passSetIndexBuffer(passId, bufferId, isUint32) {
    const state = this.passes.get(passId);
    const buf = this.buffers.get(bufferId);
    if (state && buf) state.pass.setIndexBuffer(buf, isUint32 ? 'uint32' : 'uint16');
  }

  passSetScissorRect(passId, x, y, w, h) {
    const state = this.passes.get(passId);
    if (state && w > 0 && h > 0) state.pass.setScissorRect(x, y, w, h);
  }

  passResetScissorRect(passId) {
    const state = this.passes.get(passId);
    if (state && this.canvas) state.pass.setScissorRect(0, 0, this.canvas.width, this.canvas.height);
  }

  passDraw(passId, vertexCount, instanceCount, firstVertex, firstInstance) {
    const state = this.passes.get(passId);
    if (state && state.pipelineInfo) {
      this._flushBindGroups(state);
      state.pass.draw(vertexCount, instanceCount, firstVertex, firstInstance);
      this._drawCount++;
    }
  }

  passDrawIndexed(passId, indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
    const state = this.passes.get(passId);
    if (state && state.pipelineInfo) {
      this._flushBindGroups(state);
      state.pass.drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance);
      this._drawCount++;
    }
  }

  passDrawIndirect(passId, bufferId, offset) {
    const state = this.passes.get(passId);
    const buf = this.buffers.get(bufferId);
    if (state && state.pipelineInfo && buf) {
      this._flushBindGroups(state);
      state.pass.drawIndirect(buf, offset);
    }
  }

  passDrawIndexedIndirect(passId, bufferId, offset) {
    const state = this.passes.get(passId);
    const buf = this.buffers.get(bufferId);
    if (state && state.pipelineInfo && buf) {
      this._flushBindGroups(state);
      state.pass.drawIndexedIndirect(buf, offset);
    }
  }

  endRenderPass(passId) {
    const state = this.passes.get(passId);
    if (state) {
      state.pass.end();
      this.passes.delete(passId);
    }
  }

  submitEncoder(encoderId) {
    const encoder = this.encoders.get(encoderId);
    if (encoder) {
      this.device.queue.submit([encoder.finish()]);
      this.encoders.delete(encoderId);
      if (this._deferredDestroy.length > 0) {
        for (const res of this._deferredDestroy) {
          try { res.destroy(); } catch {}
        }
        this._deferredDestroy.length = 0;
      }
    }
  }

  // --- Format & Usage Mappers ---

  _mapCompareOp(op) {
    switch (String(op || '').toUpperCase()) {
      case 'ALWAYS_PASS':
      case 'ALWAYS': return 'always';
      case 'NEVER_PASS':
      case 'NEVER': return 'never';
      case 'LESS_THAN':
      case 'LESS': return 'less';
      case 'LESS_THAN_OR_EQUAL':
      case 'LESS-EQUAL': return 'less-equal';
      case 'EQUAL': return 'equal';
      case 'NOT_EQUAL':
      case 'NOT-EQUAL': return 'not-equal';
      case 'GREATER_THAN':
      case 'GREATER': return 'greater';
      case 'GREATER_THAN_OR_EQUAL':
      case 'GREATER-EQUAL': return 'greater-equal';
      default: return 'greater-equal';
    }
  }

  _mapBlendFactor(f) {
    switch (String(f || '').toUpperCase()) {
      case 'ZERO': return 'zero';
      case 'ONE': return 'one';
      case 'SRC_COLOR': return 'src';
      case 'ONE_MINUS_SRC_COLOR': return 'one-minus-src';
      case 'SRC_ALPHA': return 'src-alpha';
      case 'ONE_MINUS_SRC_ALPHA': return 'one-minus-src-alpha';
      case 'DST_COLOR': return 'dst';
      case 'ONE_MINUS_DST_COLOR': return 'one-minus-dst';
      case 'DST_ALPHA': return 'dst-alpha';
      case 'ONE_MINUS_DST_ALPHA': return 'one-minus-dst-alpha';
      case 'SRC_ALPHA_SATURATE': return 'src-alpha-saturated';
      case 'CONSTANT_COLOR': return 'constant';
      case 'ONE_MINUS_CONSTANT_COLOR': return 'one-minus-constant';
      case 'CONSTANT_ALPHA': return 'constant';
      case 'ONE_MINUS_CONSTANT_ALPHA': return 'one-minus-constant';
      default: return 'one';
    }
  }

  _mapBlendOp(op) {
    switch (String(op || '').toUpperCase()) {
      case 'SUBTRACT': return 'subtract';
      case 'REVERSE_SUBTRACT': return 'reverse-subtract';
      case 'MIN': return 'min';
      case 'MAX': return 'max';
      default: return 'add';
    }
  }

  _mapTopology(t) {
    switch (String(t || '').toUpperCase()) {
      case 'LINE_LIST':
      case 'LINES': return 'line-list';
      case 'LINE_STRIP': return 'line-strip';
      case 'TRIANGLE_STRIP': return 'triangle-strip';
      case 'POINT_LIST': return 'point-list';
      default: return 'triangle-list';
    }
  }

  _mapVertexFormat(name) {
    switch (String(name || '').toUpperCase()) {
      case 'R32_FLOAT': return 'float32';
      case 'RG32_FLOAT': return 'float32x2';
      case 'RGB32_FLOAT': return 'float32x3';
      case 'RGBA32_FLOAT': return 'float32x4';
      case 'RGBA8_UNORM': return 'unorm8x4';
      case 'RGBA8_SNORM': return 'snorm8x4';
      case 'RGBA8_UINT': return 'uint8x4';
      case 'RGBA8_SINT': return 'sint8x4';
      case 'RG16_SINT': return 'sint16x2';
      case 'RG16_UINT': return 'uint16x2';
      case 'RG16_UNORM': return 'unorm16x2';
      case 'R32_SINT': return 'sint32';
      case 'R32_UINT': return 'uint32';
      case 'RG32_SINT': return 'sint32x2';
      case 'RGB32_SINT': return 'sint32x3';
      default: return 'float32x3';
    }
  }

  _mapBufferUsage(rpUsage) {
    let out = GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE;
    if (rpUsage & 32) out |= GPUBufferUsage.VERTEX;
    if (rpUsage & 64) out |= GPUBufferUsage.INDEX;
    if (rpUsage & 128) out |= GPUBufferUsage.UNIFORM;
    if (rpUsage & 512) out |= GPUBufferUsage.INDIRECT;
    if (out === (GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE)) {
      out |= GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.UNIFORM;
    }
    return out;
  }

  _mapTextureUsage(rpUsage) {
    let out = GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING;
    if (rpUsage & 8) out |= GPUTextureUsage.RENDER_ATTACHMENT;
    return out;
  }

  _mapFormat(name) {
    switch (String(name || '').toUpperCase()) {
      case 'RGBA8':
      case 'RGBA8_UNORM': return 'rgba8unorm';
      case 'BGRA8':
      case 'BGRA8_UNORM': return 'bgra8unorm';
      case 'R8_UNORM':
      case 'RED8': return 'r8unorm';
      case 'D32_FLOAT':
      case 'DEPTH32':
      case 'DEPTH32_FLOAT': return 'depth32float';
      case 'D24_UNORM_S8_UINT':
      case 'DEPTH24_STENCIL8': return 'depth24plus-stencil8';
      default: return 'rgba8unorm';
    }
  }
}

window.WebGpuBridge = WebGpuBridge;
