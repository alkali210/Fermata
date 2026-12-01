import type { TimelineIR } from '@core/model/timeline';
import { getNotesInWindow, getPedalStateAt } from '@core/model/timeline';
import type { VisualPreset } from '@core/model/project';
import {
  evaluateDeterministicParticlesAt,
  type ParticleSimConfig,
  type ParticleSystemState,
  type TimedParticleTrigger,
} from '@core/model/visualState';
import type { ScoreFollowState } from '@engines/score/scoreFollower';
import type { WebGpuDeviceContext } from './webgpuContext';
import backgroundWgsl from './shaders/background.wgsl?raw';
import instancedRectWgsl from './shaders/instancedRect.wgsl?raw';
import hitLineWgsl from './shaders/hitLine.wgsl?raw';
import particleWgsl from './shaders/particle.wgsl?raw';
import scoreOverlayWgsl from './shaders/scoreOverlay.wgsl?raw';
import bloomWgsl from './shaders/bloom.wgsl?raw';

const MAX_RECT_INSTANCES = 4096;
const RESERVED_FIXED_RECTS = 160; // Guaranteed capacity for 88 piano keys + pedal indicator
const MAX_DYNAMIC_RECTS = MAX_RECT_INSTANCES - RESERVED_FIXED_RECTS;
const RECT_FLOATS_PER_INSTANCE = 16; // 64 bytes
const MAX_PARTICLE_INSTANCES = 4096;
const PARTICLE_FLOATS_PER_INSTANCE = 8; // 32 bytes

const BLACK_KEY_SEMITONES = new Set([1, 3, 6, 8, 10]);

interface KeyGeometry {
  midiPitch: number;
  isBlack: boolean;
  xNorm: number; // 0..1 across keyboard width
  wNorm: number;
}

function parseHexToLinearRgba(hex: string, alpha = 1): [number, number, number, number] {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean;
  const rSrgb = Number.parseInt(full.slice(0, 2), 16) / 255 || 0;
  const gSrgb = Number.parseInt(full.slice(2, 4), 16) / 255 || 0;
  const bSrgb = Number.parseInt(full.slice(4, 6), 16) / 255 || 0;
  const toLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return [toLin(rSrgb), toLin(gSrgb), toLin(bSrgb), alpha];
}

function buildKeyboardGeometry(minMidi: number, maxMidi: number): KeyGeometry[] {
  const whiteKeys: number[] = [];
  for (let m = minMidi; m <= maxMidi; m++) {
    if (!BLACK_KEY_SEMITONES.has(((m % 12) + 12) % 12)) {
      whiteKeys.push(m);
    }
  }
  const totalWhite = Math.max(1, whiteKeys.length);
  const whiteW = 1 / totalWhite;
  const blackW = whiteW * 0.62;

  const whiteIndexMap = new Map<number, number>();
  whiteKeys.forEach((m, idx) => whiteIndexMap.set(m, idx));

  const keys: KeyGeometry[] = [];
  for (let m = minMidi; m <= maxMidi; m++) {
    const isBlack = BLACK_KEY_SEMITONES.has(((m % 12) + 12) % 12);
    if (!isBlack) {
      const idx = whiteIndexMap.get(m)!;
      keys.push({
        midiPitch: m,
        isBlack: false,
        xNorm: idx * whiteW,
        wNorm: whiteW,
      });
    } else {
      const prevWhiteIdx = whiteIndexMap.get(m - 1) ?? 0;
      const boundaryX = (prevWhiteIdx + 1) * whiteW;
      keys.push({
        midiPitch: m,
        isBlack: true,
        xNorm: boundaryX - blackW * 0.5,
        wNorm: blackW,
      });
    }
  }
  return keys;
}

export interface RenderFrameParams {
  timeline: TimelineIR;
  compositionMicros: number;
  dtSeconds: number;
  visual: VisualPreset;
  particleState: ParticleSystemState;
  cursorNormalizedX?: number;
  scoreFollowState?: ScoreFollowState;
}

export class WebGpuOffscreenRenderer {
  readonly canvas: OffscreenCanvas | HTMLCanvasElement;
  width: number;
  height: number;

  private readonly device: GPUDevice;
  private readonly canvasContext: GPUCanvasContext;
  private readonly preferredFormat: GPUTextureFormat;
  private readonly hdrFormat: GPUTextureFormat;

  // Render targets (recreated on resize)
  private bgHdrTexture!: GPUTexture;
  private bgHdrView!: GPUTextureView;
  private hdrTexture!: GPUTexture;
  private hdrView!: GPUTextureView;
  private bloomTextures: GPUTexture[] = [];
  private bloomViews: GPUTextureView[] = [];

  private readonly dummyTex: GPUTexture;
  private readonly dummyView: GPUTextureView;
  private readonly dummyFloatTex: GPUTexture;
  private readonly dummyFloatView: GPUTextureView;

  private scoreTexture: GPUTexture | null = null;
  private scoreView: GPUTextureView | null = null;
  private scoreImageSize: [number, number] = [1, 1];
  private bgTexture: GPUTexture | null = null;
  private bgView: GPUTextureView | null = null;
  private bgImageSize: [number, number] = [1, 1];

  private readonly linearSampler: GPUSampler;

  // Pipelines
  private readonly bgPipeline: GPURenderPipeline;
  private readonly rectPipeline: GPURenderPipeline;
  private readonly hitLinePipeline: GPURenderPipeline;
  private readonly particlePipeline: GPURenderPipeline;
  private readonly scorePipeline: GPURenderPipeline;
  private readonly brightPassPipeline: GPURenderPipeline;
  private readonly downsamplePipeline: GPURenderPipeline;
  private readonly upsamplePipeline: GPURenderPipeline;
  private readonly compositePipeline: GPURenderPipeline;

  // Uniform & storage buffers (pre-allocated)
  private readonly bgUniformBuf: GPUBuffer;
  private readonly sceneUniformBuf: GPUBuffer;
  private readonly rectStorageBuf: GPUBuffer;
  private readonly hitLineUniformBuf: GPUBuffer;
  private readonly particleStorageBuf: GPUBuffer;
  private readonly scoreUniformBuf: GPUBuffer;
  private readonly bloomUniformBufs: GPUBuffer[];

  private readonly bgUniformData = new ArrayBuffer(80);
  private readonly bgUniformF32 = new Float32Array(this.bgUniformData);
  private readonly bgUniformU32 = new Uint32Array(this.bgUniformData);

  private readonly sceneUniformData = new Float32Array(4);
  private readonly rectStaging = new Float32Array(MAX_RECT_INSTANCES * RECT_FLOATS_PER_INSTANCE);
  private readonly particleStaging = new Float32Array(MAX_PARTICLE_INSTANCES * PARTICLE_FLOATS_PER_INSTANCE);

  private readonly hitUniformData = new Float32Array(12);
  private readonly scoreUniformData = new ArrayBuffer(112);
  private readonly scoreUniformF32 = new Float32Array(this.scoreUniformData);
  private readonly scoreUniformU32 = new Uint32Array(this.scoreUniformData);

  private readonly bloomUniformData = new Float32Array(8);

  // Bind groups
  private readonly bloomBindGroupLayout: GPUBindGroupLayout;
  private readonly sceneBindGroup: GPUBindGroup;
  private readonly hitLineBindGroup: GPUBindGroup;
  private readonly particleBindGroup: GPUBindGroup;
  private bgBindGroup: GPUBindGroup;
  private scoreBindGroup!: GPUBindGroup;
  private bloomBindGroups: GPUBindGroup[] = [];

  private lastMinMidi = -1;
  private lastMaxMidi = -1;
  private cachedKeys: KeyGeometry[] = [];
  private cachedKeyByPitch = new Map<number, KeyGeometry>();
  private readonly releaseGlowByPitch = new Float32Array(128);

  constructor(
    ctx: WebGpuDeviceContext,
    width: number,
    height: number,
    targetCanvas?: HTMLCanvasElement | OffscreenCanvas,
  ) {
    this.device = ctx.device;
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.preferredFormat = ctx.preferredFormat;
    this.hdrFormat = ctx.diagnostics.supportsRgba16FloatRenderable ? 'rgba16float' : 'rgba8unorm';

    if (targetCanvas) {
      targetCanvas.width = this.width;
      targetCanvas.height = this.height;
      this.canvas = targetCanvas;
    } else {
      this.canvas = new OffscreenCanvas(this.width, this.height);
    }

    const canvasCtx = this.canvas.getContext('webgpu') as GPUCanvasContext | null;
    if (!canvasCtx) {
      throw new Error('Failed to obtain WebGPU context from target canvas');
    }
    this.canvasContext = canvasCtx;
    this.canvasContext.configure({
      device: this.device,
      format: this.preferredFormat,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });

    this.dummyTex = this.device.createTexture({
      size: { width: 1, height: 1 },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture(
      { texture: this.dummyTex },
      new Uint8Array([0, 0, 0, 0]),
      { bytesPerRow: 4 },
      { width: 1, height: 1 },
    );
    this.dummyView = this.dummyTex.createView();

    this.dummyFloatTex = this.device.createTexture({
      size: { width: 1, height: 1 },
      format: this.hdrFormat,
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this.dummyFloatView = this.dummyFloatTex.createView();

    this.linearSampler = this.device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    // Buffers
    this.bgUniformBuf = this.device.createBuffer({
      size: 80,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.sceneUniformBuf = this.device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.rectStorageBuf = this.device.createBuffer({
      size: MAX_RECT_INSTANCES * RECT_FLOATS_PER_INSTANCE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.hitLineUniformBuf = this.device.createBuffer({
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.particleStorageBuf = this.device.createBuffer({
      size: MAX_PARTICLE_INSTANCES * PARTICLE_FLOATS_PER_INSTANCE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.scoreUniformBuf = this.device.createBuffer({
      size: 112,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.bloomUniformBufs = Array.from({ length: 8 }, () =>
      this.device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
    );

    const alphaBlend: GPUBlendState = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };

    const additiveBlend: GPUBlendState = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    };

    const bgMod = this.device.createShaderModule({ code: backgroundWgsl });
    this.bgPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: bgMod, entryPoint: 'vsMain' },
      fragment: { module: bgMod, entryPoint: 'fsMain', targets: [{ format: this.hdrFormat }] },
      primitive: { topology: 'triangle-list' },
    });

    const rectMod = this.device.createShaderModule({ code: instancedRectWgsl });
    this.rectPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: rectMod, entryPoint: 'vsMain' },
      fragment: {
        module: rectMod,
        entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: alphaBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });

    const hitMod = this.device.createShaderModule({ code: hitLineWgsl });
    this.hitLinePipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: hitMod, entryPoint: 'vsMain' },
      fragment: {
        module: hitMod,
        entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: additiveBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });

    const partMod = this.device.createShaderModule({ code: particleWgsl });
    this.particlePipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: partMod, entryPoint: 'vsMain' },
      fragment: {
        module: partMod,
        entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: additiveBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });

    const scoreMod = this.device.createShaderModule({ code: scoreOverlayWgsl });
    this.scorePipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: scoreMod, entryPoint: 'vsMain' },
      fragment: {
        module: scoreMod,
        entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: alphaBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.bloomBindGroupLayout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    const bloomLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [this.bloomBindGroupLayout],
    });
    const bloomMod = this.device.createShaderModule({ code: bloomWgsl });

    this.brightPassPipeline = this.device.createRenderPipeline({
      layout: bloomLayout,
      vertex: { module: bloomMod, entryPoint: 'vsMain' },
      fragment: { module: bloomMod, entryPoint: 'fsBrightPass', targets: [{ format: this.hdrFormat }] },
      primitive: { topology: 'triangle-list' },
    });
    this.downsamplePipeline = this.device.createRenderPipeline({
      layout: bloomLayout,
      vertex: { module: bloomMod, entryPoint: 'vsMain' },
      fragment: { module: bloomMod, entryPoint: 'fsDownsample', targets: [{ format: this.hdrFormat }] },
      primitive: { topology: 'triangle-list' },
    });
    this.upsamplePipeline = this.device.createRenderPipeline({
      layout: bloomLayout,
      vertex: { module: bloomMod, entryPoint: 'vsMain' },
      fragment: {
        module: bloomMod,
        entryPoint: 'fsUpsample',
        targets: [
          {
            format: this.hdrFormat,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
              alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            },
          },
        ],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.compositePipeline = this.device.createRenderPipeline({
      layout: bloomLayout,
      vertex: { module: bloomMod, entryPoint: 'vsMain' },
      fragment: {
        module: bloomMod,
        entryPoint: 'fsComposite',
        targets: [{ format: this.preferredFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.sceneBindGroup = this.device.createBindGroup({
      layout: this.rectPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.sceneUniformBuf } },
        { binding: 1, resource: { buffer: this.rectStorageBuf } },
      ],
    });
    this.hitLineBindGroup = this.device.createBindGroup({
      layout: this.hitLinePipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.hitLineUniformBuf } }],
    });
    this.particleBindGroup = this.device.createBindGroup({
      layout: this.particlePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.sceneUniformBuf } },
        { binding: 1, resource: { buffer: this.particleStorageBuf } },
      ],
    });

    this.bgBindGroup = this.createBgBindGroup(this.dummyView);
    this.allocateRenderTargets(this.width, this.height);
  }

  private allocateRenderTargets(width: number, height: number): void {
    this.bgHdrTexture?.destroy();
    this.hdrTexture?.destroy();
    for (const tex of this.bloomTextures) tex.destroy();

    this.bgHdrTexture = this.device.createTexture({
      size: { width, height },
      format: this.hdrFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    this.bgHdrView = this.bgHdrTexture.createView();

    this.hdrTexture = this.device.createTexture({
      size: { width, height },
      format: this.hdrFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST,
    });
    this.hdrView = this.hdrTexture.createView();

    this.scoreBindGroup = this.createScoreBindGroup(this.scoreView ?? this.dummyView, this.bgHdrView);

    this.bloomTextures = [];
    this.bloomViews = [];
    for (let level = 1; level <= 4; level++) {
      const w = Math.max(1, Math.floor(width / (1 << level)));
      const h = Math.max(1, Math.floor(height / (1 << level)));
      const tex = this.device.createTexture({
        size: { width: w, height: h },
        format: this.hdrFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.bloomTextures.push(tex);
      this.bloomViews.push(tex.createView());
    }

    const makeBloomBg = (bufIdx: number, mainView: GPUTextureView, bloomView: GPUTextureView) =>
      this.device.createBindGroup({
        layout: this.bloomBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: this.bloomUniformBufs[bufIdx]! } },
          { binding: 1, resource: this.linearSampler },
          { binding: 2, resource: mainView },
          { binding: 3, resource: bloomView },
        ],
      });

    this.bloomBindGroups = [
      makeBloomBg(0, this.hdrView, this.dummyFloatView),
      makeBloomBg(1, this.bloomViews[0]!, this.dummyFloatView),
      makeBloomBg(2, this.bloomViews[1]!, this.dummyFloatView),
      makeBloomBg(3, this.bloomViews[2]!, this.dummyFloatView),
      makeBloomBg(4, this.bloomViews[3]!, this.dummyFloatView),
      makeBloomBg(5, this.bloomViews[2]!, this.dummyFloatView),
      makeBloomBg(6, this.bloomViews[1]!, this.dummyFloatView),
      makeBloomBg(7, this.hdrView, this.bloomViews[0]!),
    ];
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.canvas.width = w;
    this.canvas.height = h;
    this.canvasContext.configure({
      device: this.device,
      format: this.preferredFormat,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    this.allocateRenderTargets(w, h);
  }

  resetPlaybackState(): void {
    this.releaseGlowByPitch.fill(0);
  }

  private createBgBindGroup(texView: GPUTextureView): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.bgPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.bgUniformBuf } },
        { binding: 1, resource: this.linearSampler },
        { binding: 2, resource: texView },
      ],
    });
  }

  private createScoreBindGroup(
    texView: GPUTextureView,
    bgHdrView: GPUTextureView,
  ): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.scorePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.scoreUniformBuf } },
        { binding: 1, resource: this.linearSampler },
        { binding: 2, resource: texView },
        { binding: 3, resource: bgHdrView },
      ],
    });
  }

  setScoreImageBitmap(bitmap: ImageBitmap | null): void {
    this.scoreTexture?.destroy();
    this.scoreTexture = null;
    this.scoreView = null;
    this.scoreImageSize = [1, 1];

    if (!bitmap) {
      this.scoreBindGroup = this.createScoreBindGroup(this.dummyView, this.bgHdrView);
      return;
    }

    this.scoreTexture = this.device.createTexture({
      size: { width: bitmap.width, height: bitmap.height },
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: this.scoreTexture, premultipliedAlpha: false },
      { width: bitmap.width, height: bitmap.height },
    );
    this.scoreView = this.scoreTexture.createView();
    this.scoreImageSize = [bitmap.width, bitmap.height];
    this.scoreBindGroup = this.createScoreBindGroup(this.scoreView, this.bgHdrView);
  }

  setBackgroundImageBitmap(bitmap: ImageBitmap | null): void {
    this.bgTexture?.destroy();
    this.bgTexture = null;
    this.bgView = null;
    this.bgImageSize = [1, 1];

    if (!bitmap) {
      this.bgBindGroup = this.createBgBindGroup(this.dummyView);
      return;
    }

    this.bgTexture = this.device.createTexture({
      size: { width: bitmap.width, height: bitmap.height },
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: this.bgTexture },
      { width: bitmap.width, height: bitmap.height },
    );
    this.bgView = this.bgTexture.createView();
    this.bgImageSize = [bitmap.width, bitmap.height];
    this.bgBindGroup = this.createBgBindGroup(this.bgView);
  }

  private ensureKeyGeometry(minMidi: number, maxMidi: number): void {
    if (this.lastMinMidi === minMidi && this.lastMaxMidi === maxMidi) return;
    this.lastMinMidi = minMidi;
    this.lastMaxMidi = maxMidi;
    this.cachedKeys = buildKeyboardGeometry(minMidi, maxMidi);
    this.cachedKeyByPitch.clear();
    for (const k of this.cachedKeys) {
      this.cachedKeyByPitch.set(k.midiPitch, k);
    }
  }

  private writeRectInstance(
    index: number,
    x: number,
    y: number,
    w: number,
    h: number,
    topRgba: [number, number, number, number],
    botRgba: [number, number, number, number],
    cornerRadiusPx: number,
    emissiveBoost: number,
    glowSoftnessPx: number,
    borderHighlight: number,
  ): void {
    if (index >= MAX_RECT_INSTANCES) return;
    const o = index * RECT_FLOATS_PER_INSTANCE;
    const s = this.rectStaging;
    s[o] = x;
    s[o + 1] = y;
    s[o + 2] = w;
    s[o + 3] = h;
    s[o + 4] = topRgba[0];
    s[o + 5] = topRgba[1];
    s[o + 6] = topRgba[2];
    s[o + 7] = topRgba[3];
    s[o + 8] = botRgba[0];
    s[o + 9] = botRgba[1];
    s[o + 10] = botRgba[2];
    s[o + 11] = botRgba[3];
    s[o + 12] = cornerRadiusPx;
    s[o + 13] = emissiveBoost;
    s[o + 14] = glowSoftnessPx;
    s[o + 15] = borderHighlight;
  }

  renderFrame(params: RenderFrameParams): void {
    const { timeline, compositionMicros, visual, scoreFollowState } = params;
    const W = this.width;
    const H = this.height;
    // Uniform logical canvas scale anchored at 1080p minor axis so preview and export match visually.
    const uiScale = Math.min(W, H) / 1080;

    const pad = visual.layout.paddingPx * uiScale;
    const gap = visual.layout.gapPx * uiScale;
    const innerW = Math.max(1, W - pad * 2);
    const innerH = Math.max(1, H - pad * 2);

    // 1. Layout 3 zones with normalized ratios (decouple waterfall top from score vertical offset)
    const scoreH = visual.layout.score.visible ? innerH * visual.layout.score.heightRatio : 0;
    const kbdH = visual.layout.keyboard.visible ? innerH * visual.layout.keyboard.heightRatio : 0;
    const scoreTop = pad + visual.layout.score.offsetYRatio * innerH;
    const waterfallTop =
      pad + (scoreH > 0 ? scoreH + gap : 0) + visual.layout.waterfall.offsetYRatio * innerH;
    const kbdTop = H - pad - kbdH + visual.layout.keyboard.offsetYRatio * innerH;
    const waterfallBottom = Math.max(waterfallTop + 10 * uiScale, kbdTop);
    const waterfallH = waterfallBottom - waterfallTop;

    // 2. Background uniforms
    this.bgUniformF32[0] = W;
    this.bgUniformF32[1] = H;
    this.bgUniformF32[2] = this.bgImageSize[0];
    this.bgUniformF32[3] = this.bgImageSize[1];
    const bg = visual.background;
    if (bg.kind === 'solid') {
      this.bgUniformU32[4] = 0;
      this.bgUniformU32[5] = 0;
      this.bgUniformF32[6] = 0;
      this.bgUniformF32[7] = 0;
      const c = parseHexToLinearRgba(bg.colorHex, 1);
      this.bgUniformF32.set(c, 8);
      this.bgUniformF32.set(c, 12);
      this.bgUniformF32[16] = 0;
    } else if (bg.kind === 'linear-gradient' || bg.kind === 'radial-gradient') {
      this.bgUniformU32[4] = bg.kind === 'linear-gradient' ? 1 : 2;
      this.bgUniformU32[5] = 0;
      this.bgUniformF32[6] = bg.kind === 'linear-gradient' ? (bg.angleDegrees * Math.PI) / 180 : 0;
      this.bgUniformF32[7] = 0;
      const cA = parseHexToLinearRgba(bg.stops[0]?.colorHex ?? '#09090b', 1);
      const cB = parseHexToLinearRgba(bg.stops[bg.stops.length - 1]?.colorHex ?? '#1e1b4b', 1);
      this.bgUniformF32.set(cA, 8);
      this.bgUniformF32.set(cB, 12);
      this.bgUniformF32[16] = 0;
    } else {
      this.bgUniformU32[4] = this.bgView ? 3 : 0;
      this.bgUniformU32[5] = bg.fit === 'cover' ? 0 : 1;
      this.bgUniformF32[6] = 0;
      this.bgUniformF32[7] = bg.dimOpacity;
      const fallbackBg = parseHexToLinearRgba('#0B0D12', 1);
      this.bgUniformF32.set(fallbackBg, 8);
      this.bgUniformF32.set(fallbackBg, 12);
      this.bgUniformF32[16] = bg.blurPx * uiScale;
    }
    this.device.queue.writeBuffer(this.bgUniformBuf, 0, this.bgUniformData);

    // 3. Scene uniforms
    this.sceneUniformData[0] = W;
    this.sceneUniformData[1] = H;
    this.device.queue.writeBuffer(this.sceneUniformBuf, 0, this.sceneUniformData);

    // 4. Score overlay uniforms — preserve exact single-system bitmap aspect ratio inside panel
    const scoreMargin = visual.score.marginPx * uiScale;
    const scoreRectX = pad + scoreMargin;
    const scoreRectY = scoreTop + scoreMargin;
    const scoreRectW = Math.max(10, innerW - scoreMargin * 2);
    const scoreRectH = Math.max(10, scoreH - scoreMargin * 2);

    const scoreInnerPad = 4 * uiScale;
    const availW = Math.max(10, scoreRectW - scoreInnerPad * 2);
    const availH = Math.max(10, scoreRectH - scoreInnerPad * 2);
    const scoreTexW = Math.max(1, this.scoreImageSize[0]);
    const scoreTexH = Math.max(1, this.scoreImageSize[1]);
    const fitScale = Math.min(availW / scoreTexW, availH / scoreTexH) * Math.max(0.25, visual.score.scale);
    const drawW = Math.max(1, scoreTexW * fitScale);
    const drawH = Math.max(1, scoreTexH * fitScale);
    const drawX = scoreRectX + (scoreRectW - drawW) * 0.5;
    const drawY = scoreRectY + (scoreRectH - drawH) * 0.5;

    const useTightCard = visual.score.backplate.enabled;
    const panelX = useTightCard ? scoreRectX : Math.max(0, Math.min(scoreRectX, drawX - 4 * uiScale));
    const panelY = useTightCard ? scoreRectY : Math.max(0, Math.min(scoreRectY, drawY - 4 * uiScale));
    const panelR = useTightCard
      ? scoreRectX + scoreRectW
      : Math.min(W, Math.max(scoreRectX + scoreRectW, drawX + drawW + 4 * uiScale));
    const panelB = useTightCard
      ? scoreRectY + scoreRectH
      : Math.min(H, Math.max(scoreRectY + scoreRectH, drawY + drawH + 4 * uiScale));
    const panelW = Math.max(10, panelR - panelX);
    const panelH = Math.max(10, panelB - panelY);

    const fadeAlpha = scoreFollowState?.systemFadeAlpha ?? 1;
    const curNorm =
      scoreFollowState?.cursorNormalizedX ??
      params.cursorNormalizedX ??
      (compositionMicros / Math.max(1, timeline.durationMicros)) % 1;
    const cursorWorldX = Math.max(panelX, Math.min(panelX + panelW, drawX + curNorm * drawW));

    this.scoreUniformF32[0] = W;
    this.scoreUniformF32[1] = H;
    this.scoreUniformF32[4] = panelX;
    this.scoreUniformF32[5] = panelY;
    this.scoreUniformF32[6] = panelW;
    this.scoreUniformF32[7] = panelH;
    const bpCol = visual.score.backplate.enabled
      ? parseHexToLinearRgba(visual.score.backplate.colorHex, visual.score.backplate.opacity)
      : ([0, 0, 0, 0] as [number, number, number, number]);
    this.scoreUniformF32.set(bpCol, 8);
    const curCol = parseHexToLinearRgba(visual.score.cursorColorHex, 0.9 * fadeAlpha);
    this.scoreUniformF32.set(curCol, 12);
    this.scoreUniformF32[16] = (panelX - drawX) / drawW; // uOffset
    this.scoreUniformF32[17] = (panelY - drawY) / drawH; // vOffset
    this.scoreUniformF32[18] = panelW / drawW; // uScale
    this.scoreUniformF32[19] = panelH / drawH; // vScale
    this.scoreUniformF32[20] = visual.score.backplate.cornerRadiusPx * uiScale;
    this.scoreUniformF32[21] = cursorWorldX;
    this.scoreUniformU32[22] = visual.score.cursorEnabled ? 1 : 0;
    this.scoreUniformU32[23] = this.scoreView ? 1 : 0;
    this.scoreUniformF32[24] = visual.score.opacity * fadeAlpha;
    this.scoreUniformF32[25] = visual.score.backplate.enabled
      ? visual.score.backplate.blurPx * uiScale
      : 0;
    this.device.queue.writeBuffer(this.scoreUniformBuf, 0, this.scoreUniformData);

    // 5. Pack rect instances: [scoreNoteHighlights..., waterfallNotes..., keyboardKeys...]
    let rectCount = 0;

    // 5a. GPU score note highlights mapped into the fitted single-system box
    const scoreHighlightStartIdx = rectCount;
    if (
      visual.layout.score.visible &&
      scoreH > 12 * uiScale &&
      visual.score.highlightEnabled &&
      fadeAlpha > 0.01 &&
      scoreFollowState &&
      scoreFollowState.activeNoteBoxes.length > 0
    ) {
      const hlCol = parseHexToLinearRgba(visual.score.highlightColorHex, 0.55 * fadeAlpha);
      const padX = 4 * uiScale;
      const padY = 3 * uiScale;
      for (const box of scoreFollowState.activeNoteBoxes) {
        if (rectCount >= MAX_DYNAMIC_RECTS) break;
        const hx = drawX + box.x * drawW - padX;
        const hy = drawY + box.y * drawH - padY;
        const hw = Math.max(8 * uiScale, box.width * drawW + padX * 2);
        const hh = Math.max(8 * uiScale, box.height * drawH + padY * 2);
        if (
          hx + hw < panelX ||
          hx > panelX + panelW ||
          hy + hh < panelY ||
          hy > panelY + panelH
        ) {
          continue;
        }
        this.writeRectInstance(
          rectCount++,
          hx,
          hy,
          hw,
          hh,
          hlCol,
          hlCol,
          4 * uiScale,
          0.9 * fadeAlpha,
          5.0 * uiScale,
          0.8 * fadeAlpha,
        );
      }
    }
    const scoreHighlightCount = rectCount - scoreHighlightStartIdx;

    // 5b. Track lookup + keyboard geometry + history-independent release glow
    const trackColorMap = new Map<string, [number, number, number, number]>();
    const trackIndexMap = new Map<string, number>();
    const visibleTracks = new Set<string>();
    timeline.tracks.forEach((tr, idx) => {
      trackColorMap.set(tr.id, parseHexToLinearRgba(tr.colorHex, visual.waterfall.noteOpacity));
      trackIndexMap.set(tr.id, idx);
      if (tr.visible) visibleTracks.add(tr.id);
    });

    const minMidi = visual.waterfall.keyboard.minMidiPitch;
    const maxMidi = visual.waterfall.keyboard.maxMidiPitch;
    this.ensureKeyGeometry(minMidi, maxMidi);

    this.releaseGlowByPitch.fill(0);
    const decaySec = visual.waterfall.releaseDecaySeconds;
    const releaseLookbackMicros = decaySec > 0 ? Math.ceil(decaySec * 6 * 1_000_000) : 0;
    const recentReleaseNotes = getNotesInWindow(
      timeline,
      compositionMicros - releaseLookbackMicros,
      compositionMicros,
    );
    const activeByPitch = new Map<number, [number, number, number, number]>();
    for (const note of recentReleaseNotes) {
      if (!visibleTracks.has(note.trackId)) continue;
      if (note.startMicros <= compositionMicros && compositionMicros < note.endMicros) {
        const col = trackColorMap.get(note.trackId) ?? [0.22, 0.74, 0.97, 1];
        activeByPitch.set(note.midiPitch, col);
        this.releaseGlowByPitch[note.midiPitch] = 1.0;
      } else if (note.endMicros <= compositionMicros && decaySec > 0) {
        const ageSec = (compositionMicros - note.endMicros) / 1_000_000;
        const glow = Math.exp(-ageSec / decaySec);
        if (glow > (this.releaseGlowByPitch[note.midiPitch] ?? 0)) {
          this.releaseGlowByPitch[note.midiPitch] = glow;
        }
      }
    }

    // 5c. Waterfall note instances (capped so fixed keyboard/pedal slots are never starved)
    const noteStartIdx = rectCount;
    const pxPerSec = visual.waterfall.speedPxPerSecond * uiScale;
    const lookAheadMicros = Math.ceil((waterfallH / Math.max(10 * uiScale, pxPerSec)) * 1_000_000);
    const visibleNotes = visual.layout.waterfall.visible
      ? getNotesInWindow(timeline, compositionMicros - 50_000, compositionMicros + lookAheadMicros)
      : [];

    const noteGap = visual.waterfall.noteGapPx * uiScale;
    const cornerR = visual.waterfall.noteCornerRadiusPx * uiScale;

    for (const note of visibleNotes) {
      if (rectCount >= MAX_DYNAMIC_RECTS) break;
      if (!visibleTracks.has(note.trackId)) continue;
      const key = this.cachedKeyByPitch.get(note.midiPitch);
      if (!key) continue;

      const x = pad + key.xNorm * innerW + noteGap * 0.5;
      const w = Math.max(2 * uiScale, key.wNorm * innerW - noteGap);

      const yBottom =
        waterfallBottom - ((note.startMicros - compositionMicros) / 1_000_000) * pxPerSec;
      const yTop =
        waterfallBottom - ((note.endMicros - compositionMicros) / 1_000_000) * pxPerSec;

      const clampedTop = Math.max(waterfallTop, yTop);
      const clampedBottom = Math.min(waterfallBottom, yBottom);
      const h = clampedBottom - clampedTop;
      if (h <= 0.5) continue;

      const baseCol = trackColorMap.get(note.trackId) ?? [0.22, 0.74, 0.97, 0.95];
      const isStruck = compositionMicros >= note.startMicros && compositionMicros < note.endMicros;
      const strikeAgeSec = Math.max(0, (compositionMicros - note.startMicros) / 1_000_000);
      const hitPulse = isStruck ? Math.exp(-strikeAgeSec * 14) * visual.waterfall.hitPulseIntensity : 0;
      const velScale = visual.waterfall.velocityResponsive ? 0.4 + 0.6 * (note.velocity / 127) : 1.0;
      const emissive = visual.waterfall.emissiveIntensity * velScale + hitPulse;

      const topCol: [number, number, number, number] = visual.waterfall.noteGradientEnabled
        ? [
            Math.min(2, baseCol[0] * 1.25),
            Math.min(2, baseCol[1] * 1.25),
            Math.min(2, baseCol[2] * 1.25),
            baseCol[3],
          ]
        : baseCol;

      this.writeRectInstance(
        rectCount++,
        x,
        clampedTop,
        w,
        h,
        topCol,
        baseCol,
        cornerR,
        emissive,
        6.0 * uiScale,
        isStruck ? 1.0 : 0.45,
      );
    }
    const noteInstanceCount = rectCount - noteStartIdx;

    // 5d. Keyboard instances + sustain pedal bar
    const keyStartIdx = rectCount;
    if (visual.layout.keyboard.visible && kbdH > 2) {
      const whiteBase = parseHexToLinearRgba(visual.waterfall.keyboard.whiteKeyColorHex, 1);
      const blackBase = parseHexToLinearRgba(visual.waterfall.keyboard.blackKeyColorHex, 1);
      const pedalVal = visual.waterfall.keyboard.pedalIndicatorEnabled
        ? getPedalStateAt(timeline, compositionMicros) / 127
        : 0;

      const keyPad = 1 * uiScale;
      for (const passBlack of [false, true]) {
        for (const k of this.cachedKeys) {
          if (k.isBlack !== passBlack) continue;
          const kx = pad + k.xNorm * innerW + (passBlack ? 0 : keyPad);
          const kw = Math.max(2 * uiScale, k.wNorm * innerW - (passBlack ? 0 : keyPad * 2));
          const kh = passBlack ? kbdH * 0.62 : kbdH;
          const activeCol = activeByPitch.get(k.midiPitch);
          const glow = this.releaseGlowByPitch[k.midiPitch] ?? 0;

          let topC = passBlack ? blackBase : whiteBase;
          let botC = passBlack
            ? blackBase
            : ([whiteBase[0] * 0.85, whiteBase[1] * 0.85, whiteBase[2] * 0.85, 1] as [
                number,
                number,
                number,
                number,
              ]);

          let emissive = pedalVal * 0.08;
          if (activeCol || glow > 0.02) {
            const blend = activeCol ? 1.0 : glow * 0.7;
            const hitCol = activeCol ?? [0.22, 0.74, 0.97, 1];
            topC = [
              topC[0] * (1 - blend) + hitCol[0] * blend,
              topC[1] * (1 - blend) + hitCol[1] * blend,
              topC[2] * (1 - blend) + hitCol[2] * blend,
              1,
            ];
            botC = topC;
            emissive += blend * visual.waterfall.keyboard.activeKeyIntensity;
          }

          this.writeRectInstance(
            rectCount++,
            kx,
            kbdTop,
            kw,
            kh,
            topC,
            botC,
            (passBlack ? 3 : 4) * uiScale,
            emissive,
            4.0 * uiScale,
            passBlack ? 0.35 : 0.25,
          );
        }
      }

      if (pedalVal > 0.05) {
        const pedCol = parseHexToLinearRgba(visual.waterfall.hitLine.colorHex, 0.85 * pedalVal);
        const pedH = Math.max(2, 4 * uiScale);
        this.writeRectInstance(
          rectCount++,
          pad + innerW * 0.25,
          kbdTop + kbdH - pedH,
          innerW * 0.5,
          pedH,
          pedCol,
          pedCol,
          2 * uiScale,
          1.2 * pedalVal,
          5.0 * uiScale,
          0.5,
        );
      }
    }
    const keyInstanceCount = rectCount - keyStartIdx;

    if (rectCount > 0) {
      this.device.queue.writeBuffer(
        this.rectStorageBuf,
        0,
        this.rectStaging.buffer,
        0,
        rectCount * RECT_FLOATS_PER_INSTANCE * 4,
      );
    }

    // 6. History-independent deterministic particles (only when waterfall + particles enabled)
    let particleCount = 0;
    if (visual.particles.enabled && visual.layout.waterfall.visible) {
      const maxLifeSec = Math.max(0.05, visual.particles.lifeSeconds[1]);
      const lookbackStart = compositionMicros - Math.ceil(maxLifeSec * 1_000_000);
      const triggerNotes = getNotesInWindow(timeline, lookbackStart, compositionMicros);
      const triggers: TimedParticleTrigger[] = [];

      for (let i = 0; i < triggerNotes.length; i++) {
        const note = triggerNotes[i]!;
        if (note.startMicros < lookbackStart || note.startMicros > compositionMicros) continue;
        if (!visibleTracks.has(note.trackId)) continue;
        const key = this.cachedKeyByPitch.get(note.midiPitch);
        if (!key) continue;

        let seedMix = note.midiPitch * 73856093;
        for (let c = 0; c < note.id.length; c++) {
          seedMix = (Math.imul(seedMix ^ note.id.charCodeAt(c), 16777619) >>> 0);
        }

        triggers.push({
          x: pad + (key.xNorm + key.wNorm * 0.5) * innerW,
          y: waterfallBottom,
          velocity: note.velocity,
          colorIndex: trackIndexMap.get(note.trackId) ?? 0,
          timeSec: note.startMicros / 1_000_000,
          triggerSeed: seedMix,
        });
      }

      const scaledParticleConfig: ParticleSimConfig = {
        ...visual.particles,
        size: [visual.particles.size[0] * uiScale, visual.particles.size[1] * uiScale],
        speed: [visual.particles.speed[0] * uiScale, visual.particles.speed[1] * uiScale],
        gravity: visual.particles.gravity * uiScale,
      };

      const evaluatedParticles = evaluateDeterministicParticlesAt(
        triggers,
        compositionMicros / 1_000_000,
        visual.particles.seed,
        scaledParticleConfig,
      );

      const paletteLinear = (
        visual.particles.palette.length > 0 ? visual.particles.palette : ['#38bdf8', '#c084fc']
      ).map((hex) => parseHexToLinearRgba(hex, 1));

      particleCount = Math.min(MAX_PARTICLE_INSTANCES, evaluatedParticles.length);
      for (let i = 0; i < particleCount; i++) {
        const p = evaluatedParticles[i]!;
        const col = paletteLinear[p.colorIndex % paletteLinear.length]!;
        const o = i * PARTICLE_FLOATS_PER_INSTANCE;
        this.particleStaging[o] = p.x;
        this.particleStaging[o + 1] = p.y;
        this.particleStaging[o + 2] = p.size;
        this.particleStaging[o + 3] = p.alpha;
        this.particleStaging[o + 4] = col[0];
        this.particleStaging[o + 5] = col[1];
        this.particleStaging[o + 6] = col[2];
        this.particleStaging[o + 7] = 1.6;
      }
      if (particleCount > 0) {
        this.device.queue.writeBuffer(
          this.particleStorageBuf,
          0,
          this.particleStaging.buffer,
          0,
          particleCount * PARTICLE_FLOATS_PER_INSTANCE * 4,
        );
      }
    }

    // 7. Hit line uniforms
    this.hitUniformData[0] = W;
    this.hitUniformData[1] = H;
    this.hitUniformData[2] = waterfallBottom;
    this.hitUniformData[3] = Math.max(4 * uiScale, visual.waterfall.hitLine.thicknessPx * 3 * uiScale);
    const hlCol = parseHexToLinearRgba(visual.waterfall.hitLine.colorHex, 1);
    this.hitUniformData.set(hlCol, 4);
    this.hitUniformData[8] =
      visual.layout.waterfall.visible && visual.waterfall.hitLine.enabled
        ? visual.waterfall.hitLine.glowIntensity
        : 0;
    this.device.queue.writeBuffer(this.hitLineUniformBuf, 0, this.hitUniformData);

    // 8. Bloom pass uniforms
    const writeBloomBuf = (idx: number, tw: number, th: number) => {
      this.bloomUniformData[0] = 1 / Math.max(1, tw);
      this.bloomUniformData[1] = 1 / Math.max(1, th);
      this.bloomUniformData[2] = visual.bloom.threshold;
      this.bloomUniformData[3] = visual.bloom.enabled ? visual.bloom.intensity : 0;
      this.bloomUniformData[4] = Math.min(2.0, Math.max(0.0, visual.bloom.radiusPx / 8.0));
      this.device.queue.writeBuffer(this.bloomUniformBufs[idx]!, 0, this.bloomUniformData);
    };
    writeBloomBuf(0, W, H);
    writeBloomBuf(1, this.bloomTextures[0]!.width, this.bloomTextures[0]!.height);
    writeBloomBuf(2, this.bloomTextures[1]!.width, this.bloomTextures[1]!.height);
    writeBloomBuf(3, this.bloomTextures[2]!.width, this.bloomTextures[2]!.height);
    writeBloomBuf(4, this.bloomTextures[3]!.width, this.bloomTextures[3]!.height);
    writeBloomBuf(5, this.bloomTextures[2]!.width, this.bloomTextures[2]!.height);
    writeBloomBuf(6, this.bloomTextures[1]!.width, this.bloomTextures[1]!.height);
    writeBloomBuf(7, W, H);

    // 9. Encode GPU command buffer
    const encoder = this.device.createCommandEncoder();

    const bgPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.bgHdrView,
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    bgPass.setPipeline(this.bgPipeline);
    bgPass.setBindGroup(0, this.bgBindGroup);
    bgPass.draw(3);
    bgPass.end();

    encoder.copyTextureToTexture(
      { texture: this.bgHdrTexture },
      { texture: this.hdrTexture },
      { width: W, height: H },
    );

    const scenePass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.hdrView,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
    });

    if (visual.layout.score.visible && scoreH > 12 * uiScale) {
      scenePass.setPipeline(this.scorePipeline);
      scenePass.setBindGroup(0, this.scoreBindGroup);
      scenePass.draw(6);

      if (scoreHighlightCount > 0) {
        scenePass.setPipeline(this.rectPipeline);
        scenePass.setBindGroup(0, this.sceneBindGroup);
        scenePass.draw(6, scoreHighlightCount, 0, scoreHighlightStartIdx);
      }
    }

    if (noteInstanceCount > 0) {
      scenePass.setPipeline(this.rectPipeline);
      scenePass.setBindGroup(0, this.sceneBindGroup);
      scenePass.draw(6, noteInstanceCount, 0, noteStartIdx);
    }

    if (visual.layout.waterfall.visible && visual.waterfall.hitLine.enabled) {
      scenePass.setPipeline(this.hitLinePipeline);
      scenePass.setBindGroup(0, this.hitLineBindGroup);
      scenePass.draw(6);
    }

    if (visual.particles.enabled && visual.layout.waterfall.visible && particleCount > 0) {
      scenePass.setPipeline(this.particlePipeline);
      scenePass.setBindGroup(0, this.particleBindGroup);
      scenePass.draw(6, particleCount, 0, 0);
    }

    if (keyInstanceCount > 0) {
      scenePass.setPipeline(this.rectPipeline);
      scenePass.setBindGroup(0, this.sceneBindGroup);
      scenePass.draw(6, keyInstanceCount, 0, keyStartIdx);
    }
    scenePass.end();

    if (visual.bloom.enabled) {
      const bpPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: this.bloomViews[0]!,
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      bpPass.setPipeline(this.brightPassPipeline);
      bpPass.setBindGroup(0, this.bloomBindGroups[0]!);
      bpPass.draw(3);
      bpPass.end();

      for (let i = 0; i < 3; i++) {
        const dPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: this.bloomViews[i + 1]!,
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        });
        dPass.setPipeline(this.downsamplePipeline);
        dPass.setBindGroup(0, this.bloomBindGroups[i + 1]!);
        dPass.draw(3);
        dPass.end();
      }

      for (let i = 2; i >= 0; i--) {
        const uPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: this.bloomViews[i]!,
              loadOp: 'load',
              storeOp: 'store',
            },
          ],
        });
        uPass.setPipeline(this.upsamplePipeline);
        uPass.setBindGroup(0, this.bloomBindGroups[4 + (2 - i)]!);
        uPass.draw(3);
        uPass.end();
      }
    }

    const swapView = this.canvasContext.getCurrentTexture().createView();
    const compPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: swapView,
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    compPass.setPipeline(this.compositePipeline);
    compPass.setBindGroup(0, this.bloomBindGroups[7]!);
    compPass.draw(3);
    compPass.end();

    this.device.queue.submit([encoder.finish()]);
  }

  renderColorCalibrationFrame(): void {
    const encoder = this.device.createCommandEncoder();
    const swapView = this.canvasContext.getCurrentTexture().createView();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: swapView,
          clearValue: { r: 0.12, g: 0.45, b: 0.85, a: 1.0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  destroy(): void {
    this.bgHdrTexture.destroy();
    this.hdrTexture.destroy();
    for (const tex of this.bloomTextures) tex.destroy();
    this.dummyTex.destroy();
    this.dummyFloatTex.destroy();
    this.scoreTexture?.destroy();
    this.bgTexture?.destroy();
    this.bgUniformBuf.destroy();
    this.sceneUniformBuf.destroy();
    this.rectStorageBuf.destroy();
    this.hitLineUniformBuf.destroy();
    this.particleStorageBuf.destroy();
    this.scoreUniformBuf.destroy();
    for (const buf of this.bloomUniformBufs) buf.destroy();
  }
}
