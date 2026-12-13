import { chordGain, keyLightEnvelope } from '@core/model/looks';
import type { PerformanceNoteEvent, TimelineIR } from '@core/model/timeline';
import { getNotesInWindow, getPedalStateAt, measureBoundariesInWindow } from '@core/model/timeline';
import { getNoteGradientColors, resolveTrackNoteGradient, type VisualPreset } from '@core/model/project';
import {
  parseHexToSrgbTriple,
  resolveStageGradientStops,
  sampleStageGradientLinear,
  type SrgbTriple,
} from '@core/model/stageColor';
import { resolveStageLayout } from '@core/model/stageLayout';
import {
  MAX_STARDUST_EMITTERS,
  MAX_STARDUST_PARTICLES,
  packStardustEmitters,
  STARDUST_EMITTER_FLOATS,
  type StardustNoteSource,
} from '@core/model/stardust';
import {
  computeBlackKeyDarkenFactor,
  computeNoteVelocityScale,
  evaluateDeterministicParticlesAt,
  PARTICLE_FLOATS_PER_INSTANCE,
  stageParticleRibbon,
  getParticleMaxLifeSeconds,
  usesStardustEmitters,
  type ParticleSimConfig,
  type ParticleSystemState,
  type TimedParticleTrigger,
} from '@core/model/visualState';
import type { ScoreFollowState } from '@engines/score/scoreFollower';
import type { WebGpuDeviceContext } from './webgpuContext';
import backgroundWgsl from './shaders/background.wgsl?raw';
import bgBlurWgsl from './shaders/bgBlur.wgsl?raw';
import beamLightWgsl from './shaders/beamLight.wgsl?raw';
import glassOpticsWgsl from './shaders/glassOptics.wgsl?raw';
import instancedRectWgsl from './shaders/instancedRect.wgsl?raw';
import keyboardLayerWgsl from './shaders/keyboardLayer.wgsl?raw';
import hitLineWgsl from './shaders/hitLine.wgsl?raw';
import particleWgsl from './shaders/particle.wgsl?raw';
import stardustWgsl from './shaders/stardust.wgsl?raw';
import scoreOverlayWgsl from './shaders/scoreOverlay.wgsl?raw';
import bloomWgsl from './shaders/bloom.wgsl?raw';

const MAX_RECT_INSTANCES = 4096;
const RECT_FLOATS_PER_INSTANCE = 20; // 80 bytes
const MAX_PARTICLE_INSTANCES = 4096;
const BEAM_SAMPLE_COUNT = 256; // Matches beamLight.wgsl.
const BEAM_HEADER_FLOATS = 16;
const BEAM_FALLOFF_EDGE = Math.exp(-4.5);
const BLOOM_MIP_COUNT = 6; // 1/2 .. 1/64 viewport pyramid for wide, velvety HDR halos
const BLOOM_PASS_COUNT = BLOOM_MIP_COUNT * 2; // bright + (N-1) down + (N-1) up + composite

const BLACK_KEY_SEMITONES = new Set([1, 3, 6, 8, 10]);
const CONTACT_PULSE_MICROS = 280_000;
const CONTACT_SHOCKWAVE_MICROS = 420_000;
const NOTE_STYLE_KIND = {
  flat: 0, glossy: 6, neon: 7, outline: 9, opal: 16, acrylic: 17, 'liquid-glass': 18,
  'glass-capsule': 19, crystal: 20,
} satisfies Record<VisualPreset['waterfall']['noteStyle'], number>;
const CONTACT_STYLE_KIND = {
  off: 0, soft: 4, pulse: 10, shockwave: 13, current: 14,
} satisfies Record<VisualPreset['waterfall']['hitLine']['contactStyle'], number>;
const BAND_STYLE_KIND = {
  off: 0, glow: 5, aurora: 11, laser: 12, streamline: 15,
} satisfies Record<VisualPreset['waterfall']['hitLine']['bandStyle'], number>;

interface KeyGeometry {
  midiPitch: number;
  isBlack: boolean;
  xNorm: number; // 0..1 across keyboard width
  wNorm: number;
}

type LinearRgba = [number, number, number, number];

function parseHexToLinearRgba(hex: string, alpha = 1): LinearRgba {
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

function sampleNoteGradient(out: LinearRgba, top: LinearRgba, bottom: LinearRgba, t: number): LinearRgba {
  out[0] = top[0] + (bottom[0] - top[0]) * t;
  out[1] = top[1] + (bottom[1] - top[1]) * t;
  out[2] = top[2] + (bottom[2] - top[2]) * t;
  out[3] = top[3];
  return out;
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
  leadInMicros?: number;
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
  private bgBlurTexture!: GPUTexture;
  private bgBlurView!: GPUTextureView;
  private scoreBlurLayer: {
    texture: GPUTexture;
    view: GPUTextureView;
    blurBindGroupH: GPUBindGroup;
    hdrBlurBindGroupH: GPUBindGroup;
    blurBindGroupV: GPUBindGroup;
    scoreBindGroup: GPUBindGroup;
  } | null = null;
  private hdrTexture!: GPUTexture;
  private hdrView!: GPUTextureView;
  private sceneScratchLayer: {
    texture: GPUTexture;
    view: GPUTextureView;
    keyboardBindGroup: GPUBindGroup;
    glassBindGroup: GPUBindGroup;
    scoreBlurBindGroupH: GPUBindGroup;
  } | null = null;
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
  private readonly bgBlurPipeline: GPURenderPipeline;
  private readonly rectPipeline: GPURenderPipeline;
  private readonly glassNotePipeline: GPURenderPipeline;
  private readonly keyboardLayerPipeline: GPURenderPipeline;
  private readonly layerCopyPipeline: GPURenderPipeline;
  private readonly flarePipeline: GPURenderPipeline;
  private readonly hitLinePipeline: GPURenderPipeline;
  private readonly particlePipeline: GPURenderPipeline;
  private readonly stardustPipeline: GPURenderPipeline;
  private readonly scorePipeline: GPURenderPipeline;
  private readonly brightPassPipeline: GPURenderPipeline;
  private readonly downsamplePipeline: GPURenderPipeline;
  private readonly upsamplePipeline: GPURenderPipeline;
  private readonly compositePipeline: GPURenderPipeline;

  // Uniform & storage buffers (pre-allocated)
  private readonly bgUniformBuf: GPUBuffer;
  private readonly bgBlurUniformBufH: GPUBuffer;
  private readonly bgBlurUniformBufV: GPUBuffer;
  private readonly scoreBlurUniformBufH: GPUBuffer;
  private readonly scoreBlurUniformBufV: GPUBuffer;
  private readonly sceneUniformBuf: GPUBuffer;
  private readonly rectStorageBuf: GPUBuffer;
  private readonly hitLineUniformBuf: GPUBuffer;
  private readonly particleStorageBuf: GPUBuffer;
  private readonly stardustUniformBuf: GPUBuffer;
  private readonly stardustStorageBuf: GPUBuffer;
  private readonly scoreUniformBuf: GPUBuffer;
  private readonly bloomUniformBufs: GPUBuffer[];

  private readonly bgUniformData = new ArrayBuffer(80);
  private readonly bgUniformF32 = new Float32Array(this.bgUniformData);
  private readonly bgUniformU32 = new Uint32Array(this.bgUniformData);

  private readonly bgBlurUniformData = new ArrayBuffer(32);
  private readonly bgBlurUniformF32 = new Float32Array(this.bgBlurUniformData);
  private readonly bgBlurUniformI32 = new Int32Array(this.bgBlurUniformData);

  private readonly sceneUniformData = new Float32Array(8);
  private readonly rectStaging = new Float32Array(MAX_RECT_INSTANCES * RECT_FLOATS_PER_INSTANCE);
  private readonly clippedGradientTop: LinearRgba = [0, 0, 0, 0];
  private readonly clippedGradientBottom: LinearRgba = [0, 0, 0, 0];
  private readonly stageRailColor: LinearRgba = [0, 0, 0, 1];
  private readonly particleStaging = new Float32Array(MAX_PARTICLE_INSTANCES * PARTICLE_FLOATS_PER_INSTANCE);
  private readonly stardustUniformData = new ArrayBuffer(96);
  private readonly stardustUniformF32 = new Float32Array(this.stardustUniformData);
  private readonly stardustUniformU32 = new Uint32Array(this.stardustUniformData);
  private readonly stardustEmitterData = new ArrayBuffer(MAX_STARDUST_EMITTERS * STARDUST_EMITTER_FLOATS * 4);
  private readonly stardustEmitterF32 = new Float32Array(this.stardustEmitterData);
  private readonly stardustEmitterU32 = new Uint32Array(this.stardustEmitterData);

  private readonly hitUniformData = new Float32Array(BEAM_HEADER_FLOATS + BEAM_SAMPLE_COUNT * 4);
  private readonly scoreUniformData = new ArrayBuffer(400);
  private readonly scoreUniformF32 = new Float32Array(this.scoreUniformData);
  private readonly scoreUniformU32 = new Uint32Array(this.scoreUniformData);

  private readonly bloomUniformData = new Float32Array(8);

  // Bind groups
  private readonly bloomBindGroupLayout: GPUBindGroupLayout;
  private readonly sceneBindGroup: GPUBindGroup;
  private glassBackdropBindGroup!: GPUBindGroup;
  private keyboardLayerBindGroup!: GPUBindGroup;
  private hdrCopyBindGroup!: GPUBindGroup;
  private readonly hitLineBindGroup: GPUBindGroup;
  private readonly particleBindGroup: GPUBindGroup;
  private readonly stardustBindGroup: GPUBindGroup;
  private bgBindGroup: GPUBindGroup;
  private bgBlurBindGroupH!: GPUBindGroup;
  private bgBlurBindGroupV!: GPUBindGroup;
  private scoreBindGroup!: GPUBindGroup;
  private bloomBindGroups: GPUBindGroup[] = [];

  private lastMinMidi = -1;
  private lastMaxMidi = -1;
  private cachedKeys: KeyGeometry[] = [];
  private cachedKeyByPitch = new Map<number, KeyGeometry>();
  private readonly activeNoteByPitch = new Array<PerformanceNoteEvent | undefined>(128);
  private readonly releasedNoteByPitch = new Array<PerformanceNoteEvent | undefined>(128);
  private readonly strikeNoteByPitch = new Array<PerformanceNoteEvent | undefined>(128);
  private readonly keyLight = new Float32Array(128);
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
    this.bgBlurUniformBufH = this.createBlurUniformBuffer();
    this.bgBlurUniformBufV = this.createBlurUniformBuffer();
    this.scoreBlurUniformBufH = this.createBlurUniformBuffer();
    this.scoreBlurUniformBufV = this.createBlurUniformBuffer();
    this.sceneUniformBuf = this.device.createBuffer({
      size: this.sceneUniformData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.rectStorageBuf = this.device.createBuffer({
      size: MAX_RECT_INSTANCES * RECT_FLOATS_PER_INSTANCE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.hitLineUniformBuf = this.device.createBuffer({
      size: this.hitUniformData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.particleStorageBuf = this.device.createBuffer({
      size: MAX_PARTICLE_INSTANCES * PARTICLE_FLOATS_PER_INSTANCE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.stardustUniformBuf = this.device.createBuffer({
      size: this.stardustUniformData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.stardustStorageBuf = this.device.createBuffer({
      size: this.stardustEmitterData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.scoreUniformBuf = this.device.createBuffer({
      size: this.scoreUniformData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.bloomUniformBufs = Array.from({ length: BLOOM_PASS_COUNT }, () =>
      this.device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
    );

    const alphaBlend: GPUBlendState = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
    const premultipliedBlend: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    };

    const additiveBlend: GPUBlendState = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
      // Light adds energy, not coverage; the background still shows through.
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    };

    const bgMod = this.device.createShaderModule({ code: backgroundWgsl });
    this.bgPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: bgMod, entryPoint: 'vsMain' },
      fragment: { module: bgMod, entryPoint: 'fsMain', targets: [{ format: this.hdrFormat }] },
      primitive: { topology: 'triangle-list' },
    });

    const bgBlurMod = this.device.createShaderModule({ code: bgBlurWgsl });
    this.bgBlurPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: bgBlurMod, entryPoint: 'vsMain' },
      fragment: { module: bgBlurMod, entryPoint: 'fsGaussianBlur', targets: [{ format: this.hdrFormat }] },
      primitive: { topology: 'triangle-list' },
    });

    const sceneBindGroupLayout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ],
    });
    const scenePipelineLayout = this.device.createPipelineLayout({
      bindGroupLayouts: [sceneBindGroupLayout],
    });

    const rectMod = this.device.createShaderModule({ code: `${glassOpticsWgsl}\n${instancedRectWgsl}` });
    this.rectPipeline = this.device.createRenderPipeline({
      layout: scenePipelineLayout,
      vertex: { module: rectMod, entryPoint: 'vsMain' },
      fragment: {
        module: rectMod,
        entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: alphaBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });
    const glassBackdropLayout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    this.glassNotePipeline = this.device.createRenderPipeline({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [sceneBindGroupLayout, glassBackdropLayout] }),
      vertex: { module: rectMod, entryPoint: 'vsMain' },
      fragment: {
        module: rectMod,
        entryPoint: 'fsGlassNote',
        targets: [{ format: this.hdrFormat, blend: premultipliedBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });

    const keyLayer = this.device.createShaderModule({ code: keyboardLayerWgsl });
    this.keyboardLayerPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: keyLayer, entryPoint: 'vsMain' },
      fragment: {
        module: keyLayer, entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: premultipliedBlend }],
      },
    });
    this.layerCopyPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: keyLayer, entryPoint: 'vsMain' },
      fragment: {
        module: keyLayer, entryPoint: 'fsCopy',
        targets: [{ format: this.hdrFormat, blend: premultipliedBlend }],
      },
    });

    this.flarePipeline = this.device.createRenderPipeline({
      layout: scenePipelineLayout,
      vertex: { module: rectMod, entryPoint: 'vsMain' },
      fragment: {
        module: rectMod,
        entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: additiveBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });

    const hitMod = this.device.createShaderModule({ code: `${beamLightWgsl}\n${hitLineWgsl}` });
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

    const stardustMod = this.device.createShaderModule({ code: stardustWgsl });
    this.stardustPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: stardustMod, entryPoint: 'vsMain' },
      fragment: {
        module: stardustMod,
        entryPoint: 'fsMain',
        targets: [{ format: this.hdrFormat, blend: additiveBlend }],
      },
      primitive: { topology: 'triangle-list' },
    });

    const scoreMod = this.device.createShaderModule({ code: `${glassOpticsWgsl}\n${scoreOverlayWgsl}` });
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
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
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
      layout: sceneBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.sceneUniformBuf } },
        { binding: 1, resource: { buffer: this.rectStorageBuf } },
      ],
    });
    this.hitLineBindGroup = this.device.createBindGroup({
      layout: this.hitLinePipeline.getBindGroupLayout(0),
      entries: [{ binding: 2, resource: { buffer: this.hitLineUniformBuf } }],
    });
    this.particleBindGroup = this.device.createBindGroup({
      layout: this.particlePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.sceneUniformBuf } },
        { binding: 1, resource: { buffer: this.particleStorageBuf } },
      ],
    });
    this.stardustBindGroup = this.device.createBindGroup({
      layout: this.stardustPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.stardustUniformBuf } },
        { binding: 1, resource: { buffer: this.stardustStorageBuf } },
      ],
    });

    this.bgBindGroup = this.createBgBindGroup(this.dummyView);
    this.allocateRenderTargets(this.width, this.height);
  }

  private allocateRenderTargets(width: number, height: number): void {
    this.bgHdrTexture?.destroy();
    this.bgBlurTexture?.destroy();
    this.scoreBlurLayer?.texture.destroy();
    this.scoreBlurLayer = null;
    this.hdrTexture?.destroy();
    this.sceneScratchLayer?.texture.destroy();
    this.sceneScratchLayer = null;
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
    this.glassBackdropBindGroup = this.createGlassBackdropBindGroup(this.bgHdrView);
    this.keyboardLayerBindGroup = this.createKeyboardLayerBindGroup(this.bgHdrView);

    const blurW = Math.max(1, Math.floor(width / 2));
    const blurH = Math.max(1, Math.floor(height / 2));
    this.bgBlurTexture = this.device.createTexture({
      size: { width: blurW, height: blurH },
      format: this.hdrFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.bgBlurView = this.bgBlurTexture.createView();

    this.bgBlurBindGroupH = this.createBlurBindGroup(this.bgHdrView, this.bgBlurUniformBufH);
    this.bgBlurBindGroupV = this.createBlurBindGroup(this.bgBlurView, this.bgBlurUniformBufV);

    this.hdrTexture = this.device.createTexture({
      size: { width, height },
      format: this.hdrFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST,
    });
    this.hdrView = this.hdrTexture.createView();
    this.hdrCopyBindGroup = this.device.createBindGroup({
      layout: this.layerCopyPipeline.getBindGroupLayout(0),
      entries: [{ binding: 1, resource: this.hdrView }],
    });

    this.updateScoreBindGroups();

    this.bloomTextures = [];
    this.bloomViews = [];
    for (let level = 1; level <= BLOOM_MIP_COUNT; level++) {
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

    const compositeIdx = BLOOM_PASS_COUNT - 1;
    const makeBloomBg = (bufIdx: number, mainView: GPUTextureView, bloomView: GPUTextureView) =>
      this.device.createBindGroup({
        layout: this.bloomBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: this.bloomUniformBufs[bufIdx]! } },
          { binding: 1, resource: this.linearSampler },
          { binding: 2, resource: mainView },
          { binding: 3, resource: bloomView },
          { binding: 4, resource: (bufIdx === 0 || bufIdx === compositeIdx) ? this.bgHdrView : this.dummyFloatView },
        ],
      });

    this.bloomBindGroups = [makeBloomBg(0, this.hdrView, this.dummyFloatView)];
    // Downsamples: 0 -> 1, 1 -> 2, ..., (N-2) -> (N-1)
    for (let i = 0; i < BLOOM_MIP_COUNT - 1; i++) {
      this.bloomBindGroups.push(makeBloomBg(1 + i, this.bloomViews[i]!, this.dummyFloatView));
    }
    // Upsamples: (N-1) -> (N-2), ..., 1 -> 0
    for (let step = 0; step < BLOOM_MIP_COUNT - 1; step++) {
      const srcMip = BLOOM_MIP_COUNT - 1 - step;
      this.bloomBindGroups.push(makeBloomBg(BLOOM_MIP_COUNT + step, this.bloomViews[srcMip]!, this.dummyFloatView));
    }
    // Composite: hdrView + bloomViews[0]
    this.bloomBindGroups.push(makeBloomBg(compositeIdx, this.hdrView, this.bloomViews[0]!));
  }

  private createGlassBackdropBindGroup(view: GPUTextureView): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.glassNotePipeline.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: this.linearSampler },
        { binding: 1, resource: view },
      ],
    });
  }

  private drawScore(pass: GPURenderPassEncoder, bindGroup: GPUBindGroup): void {
    pass.setPipeline(this.scorePipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(6);
  }

  private createKeyboardLayerBindGroup(view: GPUTextureView): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.keyboardLayerPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.sceneUniformBuf } },
        { binding: 1, resource: view },
      ],
    });
  }

  private getSceneScratchLayer() {
    // The lens reads the score before the translucent keyboard reuses this target.
    if (!this.sceneScratchLayer) {
      const texture = this.device.createTexture({
        size: { width: this.width, height: this.height },
        format: this.hdrFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
      });
      const view = texture.createView();
      this.sceneScratchLayer = {
        texture, view,
        keyboardBindGroup: this.createKeyboardLayerBindGroup(view),
        glassBindGroup: this.createGlassBackdropBindGroup(view),
        scoreBlurBindGroupH: this.createBlurBindGroup(view, this.scoreBlurUniformBufH),
      };
    }
    return this.sceneScratchLayer;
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

  private createScoreBindGroup(backdropView: GPUTextureView): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.scorePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.scoreUniformBuf } },
        { binding: 1, resource: this.linearSampler },
        { binding: 2, resource: this.scoreView ?? this.dummyView },
        { binding: 3, resource: backdropView },
      ],
    });
  }

  private updateScoreBindGroups(): void {
    this.scoreBindGroup = this.createScoreBindGroup(this.bgHdrView);
    if (this.scoreBlurLayer) {
      this.scoreBlurLayer.scoreBindGroup = this.createScoreBindGroup(this.scoreBlurLayer.view);
    }
  }

  private createBlurUniformBuffer(): GPUBuffer {
    return this.device.createBuffer({
      size: this.bgBlurUniformData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  private createBlurBindGroup(source: GPUTextureView, uniform: GPUBuffer): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.bgBlurPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: this.linearSampler },
        { binding: 2, resource: source },
      ],
    });
  }

  private writeBlurKernel(buffer: GPUBuffer, dx: number, dy: number, sigma: number, step: number, taps: number): void {
    this.bgBlurUniformF32[0] = dx;
    this.bgBlurUniformF32[1] = dy;
    this.bgBlurUniformF32[2] = sigma;
    this.bgBlurUniformF32[3] = step;
    this.bgBlurUniformI32[4] = taps;
    this.device.queue.writeBuffer(buffer, 0, this.bgBlurUniformData);
  }

  private encodeBlurPass(
    encoder: GPUCommandEncoder, target: GPUTextureView, bindGroup: GPUBindGroup,
    scissor?: [x: number, y: number, width: number, height: number],
  ): void {
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: target, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }],
    });
    if (scissor) pass.setScissorRect(...scissor);
    pass.setPipeline(this.bgBlurPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }

  private blurScoreBackdrop(
    encoder: GPUCommandEncoder, sigmaPx: number, left: number, top: number, right: number, bottom: number,
    source: 'bg' | 'hdr' | GPUBindGroup = 'bg',
  ): GPUBindGroup {
    const { width, height } = this.bgBlurTexture;
    if (!this.scoreBlurLayer) {
      const texture = this.device.createTexture({
        size: { width, height },
        format: this.hdrFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      const view = texture.createView();
      this.scoreBlurLayer = {
        texture, view,
        blurBindGroupH: this.createBlurBindGroup(this.bgHdrView, this.scoreBlurUniformBufH),
        hdrBlurBindGroupH: this.createBlurBindGroup(this.hdrView, this.scoreBlurUniformBufH),
        blurBindGroupV: this.createBlurBindGroup(this.bgBlurView, this.scoreBlurUniformBufV),
        scoreBindGroup: this.createScoreBindGroup(view),
      };
    }
    const layer = this.scoreBlurLayer;
    const blurBindGroupH = source === 'bg'
      ? layer.blurBindGroupH
      : source === 'hdr'
        ? layer.hdrBlurBindGroupH
        : source;
    const sx = width / this.width;
    const sy = height / this.height;
    const sigmaX = sigmaPx * sx;
    const sigmaY = sigmaPx * sy;
    const taps = Math.min(96, Math.max(1, Math.ceil(3 * Math.max(sigmaX, sigmaY))));
    this.writeBlurKernel(this.scoreBlurUniformBufH, 1 / width, 0, sigmaX, 1, taps);
    this.writeBlurKernel(this.scoreBlurUniformBufV, 0, 1 / height, sigmaY, 1, taps);

    // Filter consecutive texels in the half-resolution grid, including the region
    // the lens can sample. The horizontal pass also supplies the vertical kernel's rows.
    const x0 = Math.max(0, Math.floor(left * sx) - 1);
    const x1 = Math.min(width, Math.ceil(right * sx) + 1);
    const y0 = Math.max(0, Math.floor(top * sy) - 1);
    const y1 = Math.min(height, Math.ceil(bottom * sy) + 1);
    const h0 = Math.max(0, y0 - taps);
    const h1 = Math.min(height, y1 + taps);
    this.encodeBlurPass(encoder, this.bgBlurView, blurBindGroupH, [x0, h0, x1 - x0, h1 - h0]);
    this.encodeBlurPass(encoder, layer.view, layer.blurBindGroupV, [x0, y0, x1 - x0, y1 - y0]);
    return layer.scoreBindGroup;
  }

  setScoreImageBitmap(bitmap: ImageBitmap | null): void {
    if (!bitmap) {
      this.scoreTexture?.destroy();
      this.scoreTexture = null;
      this.scoreView = null;
      this.scoreImageSize = [1, 1];
      this.updateScoreBindGroups();
      return;
    }

    const canReuse =
      this.scoreTexture !== null &&
      this.scoreImageSize[0] === bitmap.width &&
      this.scoreImageSize[1] === bitmap.height;

    if (!canReuse) {
      this.scoreTexture?.destroy();
      this.scoreTexture = this.device.createTexture({
        size: { width: bitmap.width, height: bitmap.height },
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.scoreView = this.scoreTexture.createView();
      this.updateScoreBindGroups();
    }

    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture: this.scoreTexture!, premultipliedAlpha: false },
      { width: bitmap.width, height: bitmap.height },
    );
    this.scoreImageSize = [bitmap.width, bitmap.height];
  }

  setBackgroundImageBitmap(bitmap: ImageBitmap | null): void {
    this.setBackgroundTexture(bitmap);
  }

  setBackgroundVideoFrame(frame: HTMLCanvasElement | OffscreenCanvas): void {
    this.setBackgroundTexture(frame);
  }

  private setBackgroundTexture(source: ImageBitmap | HTMLCanvasElement | OffscreenCanvas | null): void {
    let texture = this.bgTexture;
    if (!source) {
      if (!texture) return;
      texture.destroy();
      this.bgTexture = null;
      this.bgView = null;
      this.bgImageSize = [1, 1];
      this.bgBindGroup = this.createBgBindGroup(this.dummyView);
      return;
    }

    const { width, height } = source;
    if (!texture || texture.width !== width || texture.height !== height) {
      texture?.destroy();
      texture = this.device.createTexture({
        size: { width, height },
        format: 'rgba8unorm-srgb',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.bgTexture = texture;
      this.bgView = texture.createView();
      this.bgImageSize = [width, height];
      this.bgBindGroup = this.createBgBindGroup(this.bgView);
    }
    this.device.queue.copyExternalImageToTexture({ source }, { texture, colorSpace: 'srgb' }, { width, height });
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
    topRgba: LinearRgba,
    botRgba: LinearRgba,
    cornerRadiusPx: number,
    emissiveBoost: number,
    glowSoftnessPx: number,
    borderHighlight: number,
    styleKind = 0,
    pressAmount = 0,
    aux0 = 0,
    aux1 = 0,
    tintScale = 1,
  ): void {
    if (index >= MAX_RECT_INSTANCES) return;
    const o = index * RECT_FLOATS_PER_INSTANCE;
    const s = this.rectStaging;
    s[o] = x;
    s[o + 1] = y;
    s[o + 2] = w;
    s[o + 3] = h;
    s[o + 4] = topRgba[0] * tintScale;
    s[o + 5] = topRgba[1] * tintScale;
    s[o + 6] = topRgba[2] * tintScale;
    s[o + 7] = topRgba[3];
    s[o + 8] = botRgba[0] * tintScale;
    s[o + 9] = botRgba[1] * tintScale;
    s[o + 10] = botRgba[2] * tintScale;
    s[o + 11] = botRgba[3];
    s[o + 12] = cornerRadiusPx;
    s[o + 13] = emissiveBoost;
    s[o + 14] = glowSoftnessPx;
    s[o + 15] = borderHighlight;
    s[o + 16] = styleKind;
    s[o + 17] = pressAmount;
    s[o + 18] = aux0;
    s[o + 19] = aux1;
  }

  renderFrame(params: RenderFrameParams) {
    const { timeline, compositionMicros, visual, scoreFollowState } = params;
    const perfMicros = compositionMicros - (params.leadInMicros ?? 0);
    const W = this.width;
    const H = this.height;
    const {
      uiScale, scoreLeft, scoreWidth, scoreTop, scoreHeight: scoreH, showScore, waterfallTop,
      keyboardLeft: kbdLeft, keyboardTop: kbdTop, keyboardWidth: kbdW, keyboardHeight: kbdH,
    } = resolveStageLayout(visual.layout, W, H);

    // 1. The shared stage layout also drives automatic lead-in timing.
    const kbdRight = kbdLeft + kbdW;
    const waterfallBottom = kbdTop;
    const waterfallH = waterfallBottom - waterfallTop;
    const waterfallVisible = visual.layout.waterfall.visible;
    const { hitLine, velocityResponsive, velocityResponseAmount, releaseDecaySeconds: decaySec } = visual.waterfall;
    const drawHitLine = waterfallVisible && hitLine.enabled && hitLine.glowIntensity > 0;

    // 2. Background uniforms
    this.bgUniformF32[0] = W;
    this.bgUniformF32[1] = H;
    this.bgUniformF32[2] = this.bgImageSize[0];
    this.bgUniformF32[3] = this.bgImageSize[1];
    const bg = visual.background;
    const mediaBackground = bg.kind === 'image' || bg.kind === 'video' || bg.kind === 'scene';
    const hasMedia = mediaBackground && this.bgView !== null;
    const mediaVisible = hasMedia && bg.opacity > 0;
    if (bg.kind === 'solid') {
      this.bgUniformU32[4] = 0;
      this.bgUniformU32[5] = 0;
      this.bgUniformF32[6] = 0;
      this.bgUniformF32[7] = 0;
      const c = parseHexToLinearRgba(bg.colorHex, 1);
      this.bgUniformF32.set(c, 8);
      this.bgUniformF32.set(c, 12);
    } else if (bg.kind === 'linear-gradient' || bg.kind === 'radial-gradient') {
      this.bgUniformU32[4] = bg.kind === 'linear-gradient' ? 1 : 2;
      this.bgUniformU32[5] = 0;
      this.bgUniformF32[6] = bg.kind === 'linear-gradient' ? (bg.angleDegrees * Math.PI) / 180 : 0;
      this.bgUniformF32[7] = 0;
      const cA = parseHexToLinearRgba(bg.stops[0]?.colorHex ?? '#09090b', 1);
      const cB = parseHexToLinearRgba(bg.stops[bg.stops.length - 1]?.colorHex ?? '#1e1b4b', 1);
      this.bgUniformF32.set(cA, 8);
      this.bgUniformF32.set(cB, 12);
    } else {
      this.bgUniformU32[4] = mediaVisible ? 3 : 0;
      this.bgUniformU32[5] = bg.fit === 'cover' ? 0 : 1;
      this.bgUniformF32[6] = 0;
      this.bgUniformF32[7] = bg.opacity;
      this.bgUniformF32.set(parseHexToLinearRgba(bg.colorHex), 8);
      const media = visual.layout.media;
      // Media uses the second gradient color slot for left/top/right/bottom feather widths.
      const { fadeEdge, fadeRatio } = media;
      const all = fadeEdge === 'all';
      this.bgUniformF32[12] = all || fadeEdge === 'left' ? fadeRatio : 0;
      this.bgUniformF32[13] = all || fadeEdge === 'top' ? fadeRatio : 0;
      this.bgUniformF32[14] = all || fadeEdge === 'right' ? fadeRatio : 0;
      this.bgUniformF32[15] = all || fadeEdge === 'bottom' ? fadeRatio : 0;
      this.bgUniformF32[16] = media.offsetXRatio;
      this.bgUniformF32[17] = media.offsetYRatio;
      this.bgUniformF32[18] = media.widthRatio;
      this.bgUniformF32[19] = media.heightRatio;
    }
    this.device.queue.writeBuffer(this.bgUniformBuf, 0, this.bgUniformData);

    // 3. Scene uniforms
    this.sceneUniformData[0] = W;
    this.sceneUniformData[1] = H;
    this.sceneUniformData[2] = uiScale;
    const kbdOpacity = visual.waterfall.keyboard.opacity;
    this.sceneUniformData[3] = kbdOpacity;
    this.sceneUniformData[4] = kbdLeft;
    this.sceneUniformData[5] = waterfallTop;
    this.sceneUniformData[6] = kbdRight;
    this.sceneUniformData[7] = waterfallBottom;
    this.device.queue.writeBuffer(this.sceneUniformBuf, 0, this.sceneUniformData);

    // 4. Score overlay uniforms — preserve exact single-system bitmap aspect ratio inside panel
    const scoreMargin = visual.score.marginPx * uiScale;
    const scoreRectX = scoreLeft + scoreMargin;
    const scoreRectY = scoreTop + scoreMargin;
    const scoreRectW = Math.max(10, scoreWidth - scoreMargin * 2);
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

    const backplate = visual.score.backplate;
    const useTightCard = backplate.enabled;
    const cardPad = 12 * uiScale;
    const panelX = useTightCard
      ? Math.max(0, drawX - cardPad)
      : Math.max(0, Math.min(scoreRectX, drawX - 4 * uiScale));
    const panelY = useTightCard
      ? Math.max(0, drawY - cardPad)
      : Math.max(0, Math.min(scoreRectY, drawY - 4 * uiScale));
    const panelR = useTightCard
      ? Math.min(W, drawX + drawW + cardPad)
      : Math.min(W, Math.max(scoreRectX + scoreRectW, drawX + drawW + 4 * uiScale));
    const panelB = useTightCard
      ? Math.min(H, drawY + drawH + cardPad)
      : Math.min(H, Math.max(scoreRectY + scoreRectH, drawY + drawH + 4 * uiScale));
    const panelW = Math.max(10, panelR - panelX);
    const panelH = Math.max(10, panelB - panelY);

    const fadeAlpha = scoreFollowState?.systemFadeAlpha ?? 1;
    const curNorm =
      scoreFollowState?.cursorNormalizedX ??
      params.cursorNormalizedX ??
      Math.max(0, Math.min(1, perfMicros / Math.max(1, timeline.durationMicros)));
    const cursorWorldX = Math.max(panelX, Math.min(panelX + panelW, drawX + curNorm * drawW));

    this.scoreUniformF32[0] = W;
    this.scoreUniformF32[1] = H;
    this.scoreUniformF32[2] = scoreFollowState?.cursorVMin ?? 0.06;
    this.scoreUniformF32[3] = scoreFollowState?.cursorVMax ?? 0.94;
    this.scoreUniformF32[4] = panelX;
    this.scoreUniformF32[5] = panelY;
    this.scoreUniformF32[6] = panelW;
    this.scoreUniformF32[7] = panelH;
    const bpCol = backplate.enabled
      ? parseHexToLinearRgba(backplate.colorHex, backplate.opacity)
      : ([0, 0, 0, 0] as [number, number, number, number]);
    this.scoreUniformF32.set(bpCol, 8);
    const curCol = parseHexToLinearRgba(visual.score.cursorColorHex, 0.9 * fadeAlpha);
    this.scoreUniformF32.set(curCol, 12);
    this.scoreUniformF32[16] = (panelX - drawX) / drawW; // uOffset
    this.scoreUniformF32[17] = (panelY - drawY) / drawH; // vOffset
    this.scoreUniformF32[18] = panelW / drawW; // uScale
    this.scoreUniformF32[19] = panelH / drawH; // vScale
    this.scoreUniformF32[20] = backplate.cornerRadiusPx * uiScale;
    this.scoreUniformF32[21] = cursorWorldX;
    this.scoreUniformU32[22] = visual.score.cursorEnabled ? 1 : 0;
    this.scoreUniformU32[23] = this.scoreView ? 1 : 0;
    this.scoreUniformF32[24] = visual.score.opacity * fadeAlpha;
    const liquidBackplate = backplate.style === 'liquid-glass';
    const scoreBlurSigma = (backplate.blurPx * 0.55 + (liquidBackplate ? 2.5 : 0)) * uiScale;
    const scoreUsesBlur = backplate.enabled && (liquidBackplate || scoreBlurSigma > 0.275);
    this.scoreUniformU32[25] = Number(scoreUsesBlur);

    // Upload vector-only notehead highlight regions (max 16) in scoreTexture UV space
    const activeBoxes =
      visual.score.highlightEnabled && fadeAlpha > 0.01 && scoreFollowState
        ? scoreFollowState.activeNoteBoxes
        : [];
    const hlCount = Math.min(16, activeBoxes.length);
    this.scoreUniformU32[26] = hlCount;
    this.scoreUniformU32[27] = visual.score.highlightEnabled && hlCount > 0 ? 1 : 0;
    const scoreHlCol = parseHexToLinearRgba(visual.score.highlightColorHex, fadeAlpha);
    this.scoreUniformF32.set(scoreHlCol, 28);
    const minHighlightHalfV = 0.012 / Math.max(1, visual.score.systemsPerPage);
    for (let i = 0; i < hlCount; i++) {
      const box = activeBoxes[i]!;
      const base = 32 + i * 4;
      this.scoreUniformF32[base] = box.x + box.width * 0.5;
      this.scoreUniformF32[base + 1] = box.y + box.height * 0.5;
      this.scoreUniformF32[base + 2] = Math.max(0.004, box.width * 0.58);
      this.scoreUniformF32[base + 3] = Math.max(minHighlightHalfV, box.height * 0.58);
    }
    this.scoreUniformF32[96] = uiScale;
    this.scoreUniformU32[97] = Number(liquidBackplate);
    this.scoreUniformU32[98] = Number(backplate.borderEnabled);
    this.scoreUniformU32[99] = Number(backplate.enabled);

    this.device.queue.writeBuffer(this.scoreUniformBuf, 0, this.scoreUniformData);

    // 5. Pack rect instances: [waterfallNotes..., keyboardKeys...]
    let rectCount = 0;

    // 5a. Track lookup + stage gradient + keyboard geometry + history-independent release glow
    const { darkenBlackKeyNotes, blackKeyDarkenAmount, noteGradient, noteOpacity, stageColor } = visual.waterfall;
    const useStageGradient = stageColor.mode === 'stage-gradient';
    const stageAngle = stageColor.angleDegrees;
    const stageStopsSrgb: SrgbTriple[] = useStageGradient
      ? resolveStageGradientStops(stageColor).map(parseHexToSrgbTriple)
      : [];
    const resolveRailColor = (trackId: string, keyCenterXNorm: number): LinearRgba => (
      useStageGradient
        ? sampleStageGradientLinear(stageStopsSrgb, keyCenterXNorm, 1, stageAngle, 1, this.stageRailColor)
        : trackColorMap.get(trackId)!
    );
    const trackColorMap = new Map<string, LinearRgba>();
    const trackGradientMap = new Map<string, { top: LinearRgba; bottom: LinearRgba; spanFullNote: boolean }>();
    const trackIndexMap = new Map<string, number>();
    const visibleTracks = new Set<string>();
    timeline.tracks.forEach((tr, idx) => {
      const color = parseHexToLinearRgba(tr.colorHex, noteOpacity);
      trackColorMap.set(tr.id, color);
      trackIndexMap.set(tr.id, idx);
      if (tr.visible) {
        visibleTracks.add(tr.id);
        if (waterfallVisible) {
          const effective = resolveTrackNoteGradient(tr, noteGradient);
          const paletteColors = getNoteGradientColors(effective);
          if (paletteColors) {
            trackGradientMap.set(tr.id, {
              top: parseHexToLinearRgba(paletteColors.topColorHex, noteOpacity),
              bottom: parseHexToLinearRgba(paletteColors.bottomColorHex, noteOpacity),
              spanFullNote: true,
            });
          } else if (effective.style === 'track') {
            trackGradientMap.set(tr.id, {
              top: [color[0] * 1.25, color[1] * 1.25, color[2] * 1.25, noteOpacity],
              bottom: color,
              spanFullNote: false,
            });
          } else {
            trackGradientMap.set(tr.id, { top: color, bottom: color, spanFullNote: false });
          }
        }
      }
    });

    const minMidi = visual.waterfall.keyboard.minMidiPitch;
    const maxMidi = visual.waterfall.keyboard.maxMidiPitch;
    this.ensureKeyGeometry(minMidi, maxMidi);

    const keyboardVisible = visual.layout.keyboard.visible && kbdH > 2;
    const contactCenterY = Math.min(waterfallBottom, H - 0.5);
    const drawKeys = keyboardVisible && kbdOpacity > 0;
    const contactKind =
      waterfallVisible && hitLine.contactIntensity > 0
        ? CONTACT_STYLE_KIND[hitLine.contactStyle]
        : 0;
    const bandKind =
      waterfallVisible && hitLine.bandIntensity > 0
        ? BAND_STYLE_KIND[hitLine.bandStyle]
        : 0;
    const shockwave = contactKind === CONTACT_STYLE_KIND.shockwave;
    const current = contactKind === CONTACT_STYLE_KIND.current;
    const strikeDurationMicros = shockwave ? CONTACT_SHOCKWAVE_MICROS
      : contactKind === CONTACT_STYLE_KIND.pulse ? CONTACT_PULSE_MICROS : 0;
    const needsHeldResponse = drawKeys || drawHitLine || contactKind === CONTACT_STYLE_KIND.soft || current || bandKind !== 0;
    const releaseLookbackMicros =
      needsHeldResponse && decaySec > 0 ? Math.ceil(decaySec * 6 * 1_000_000) : 0;
    const releaseWindowStart = perfMicros - releaseLookbackMicros;
    const strikeWindowStart = perfMicros - strikeDurationMicros;
    const { activeNoteByPitch, releasedNoteByPitch, strikeNoteByPitch, releaseGlowByPitch } = this;
    activeNoteByPitch.fill(undefined);
    releasedNoteByPitch.fill(undefined);
    if (strikeDurationMicros) strikeNoteByPitch.fill(undefined);
    releaseGlowByPitch.fill(0);
    if (needsHeldResponse || strikeDurationMicros) {
      for (const note of getNotesInWindow(timeline, Math.min(releaseWindowStart, strikeWindowStart), perfMicros)) {
        const pitch = note.midiPitch;
        if (!visibleTracks.has(note.trackId) || !this.cachedKeyByPitch.has(pitch)) continue;
        // The window is onset-sorted. The newest strike wins when two notes share a lane.
        if (strikeDurationMicros && note.startMicros > strikeWindowStart) strikeNoteByPitch[pitch] = note;
        if (!needsHeldResponse) continue;
        if (note.endMicros > perfMicros) {
          activeNoteByPitch[pitch] = note;
        } else if (releaseLookbackMicros > 0 && note.endMicros >= releaseWindowStart) {
          const previous = releasedNoteByPitch[pitch];
          if (!previous || note.endMicros >= previous.endMicros) {
            releasedNoteByPitch[pitch] = note;
            releaseGlowByPitch[pitch] = Math.exp(-(perfMicros - note.endMicros) / (decaySec * 1_000_000));
          }
        }
      }
    }

    // Use one response for the rail, soft contact, band and reflected key light.
    // Rebuild it on every seek, including when an older strike is still decaying.
    const keyLight = this.keyLight;
    keyLight.fill(0);
    for (const { midiPitch: pitch } of this.cachedKeys) {
      const note = activeNoteByPitch[pitch] ?? releasedNoteByPitch[pitch];
      if (!note) continue;
      const release = activeNoteByPitch[pitch] ? 1 : releaseGlowByPitch[pitch]!;
      const env = keyLightEnvelope((perfMicros - note.startMicros) / 1e6, release);
      const strength = env * computeNoteVelocityScale(note.velocity, velocityResponsive, velocityResponseAmount);
      keyLight[pitch] = chordGain(activeNoteByPitch, pitch, releaseGlowByPitch) * strength / (1 + 0.55 * Math.max(0, strength - 1));
    }
    // Reserve a body and shadow per key, rail and pedal, plus at most one contact and band per pitch.
    const fixedRectBudget =
      (drawKeys ? 2 * this.cachedKeys.length + 2 : 0) +
      this.cachedKeys.length * (Number(contactKind !== 0) + Number(bandKind !== 0));
    const maxNoteInstances = MAX_RECT_INSTANCES - fixedRectBudget;

    // 5c. Waterfall note instances
    const noteStartIdx = rectCount;
    let spillNoteCount = 0;
    const pxPerSec = Math.max(10, visual.waterfall.speedPxPerSecond) * uiScale;
    const lookAheadMicros = Math.ceil((waterfallH / pxPerSec) * 1_000_000);
    const visibleNotes = waterfallVisible && waterfallH > 0
      ? getNotesInWindow(timeline, perfMicros - 50_000, perfMicros + lookAheadMicros)
      : [];

    const noteGap = visual.waterfall.noteGapPx * uiScale;
    const cornerR = visual.waterfall.noteCornerRadiusPx * uiScale;
    const noteStyleKind = NOTE_STYLE_KIND[visual.waterfall.noteStyle];
    const glossy = noteStyleKind === NOTE_STYLE_KIND.glossy;
    const noteGlowPx = (
      noteStyleKind === NOTE_STYLE_KIND.neon ? 12
        : noteStyleKind === NOTE_STYLE_KIND['glass-capsule'] ? 7.5
          : noteStyleKind === NOTE_STYLE_KIND.crystal ? 8.5
            : 4.2
    ) * uiScale;
    const opal = noteStyleKind === NOTE_STYLE_KIND.opal;
    const acrylic = noteStyleKind === NOTE_STYLE_KIND.acrylic;
    const liquidGlass = noteStyleKind === NOTE_STYLE_KIND['liquid-glass'];
    const crystal = noteStyleKind === NOTE_STYLE_KIND.crystal;
    const samplesBackdrop = acrylic || liquidGlass;
    const scoreBelowNotes = visual.score.layer === 'below-notes';
    const pearlPhase = opal ? (compositionMicros % 6_000_000) * (2 * Math.PI / 6_000_000) : 0;
    const canSampleScore = scoreBelowNotes && samplesBackdrop && showScore
      && (this.scoreView !== null || backplate.enabled || visual.score.cursorEnabled);
    // Account for samples just outside the unwarped note silhouette.
    const noteSampleReach = (liquidGlass ? 38 : 6) * uiScale;
    const heldNoteBoost = 0.2 * visual.waterfall.heldNoteHighlightIntensity;
    const scoreBlurReach = liquidBackplate ? 64 * uiScale : 0;
    let sampleScoreIntoNotes = false;
    let notesBehindScore = false;

    for (const note of visibleNotes) {
      if (rectCount >= maxNoteInstances) break;
      if (!visibleTracks.has(note.trackId)) continue;
      const key = this.cachedKeyByPitch.get(note.midiPitch);
      if (!key) continue;

      const x = kbdLeft + key.xNorm * kbdW + noteGap * 0.5;
      const w = Math.max(2 * uiScale, key.wNorm * kbdW - noteGap);

      const yBottom =
        waterfallBottom - ((note.startMicros - perfMicros) / 1_000_000) * pxPerSec;
      const yTop =
        waterfallBottom - ((note.endMicros - perfMicros) / 1_000_000) * pxPerSec;

      const clampedTop = Math.max(waterfallTop, yTop);
      const clampedBottom = Math.min(waterfallBottom, yBottom);
      const h = clampedBottom - clampedTop;
      if (h <= 0.5) continue;
      if (canSampleScore && !sampleScoreIntoNotes &&
          clampedTop < panelY + panelH + noteSampleReach && clampedBottom > panelY - noteSampleReach &&
          x < panelX + panelW + noteSampleReach && x + w > panelX - noteSampleReach) {
        sampleScoreIntoNotes = true;
      }
      if (!scoreBelowNotes && showScore && scoreUsesBlur && !notesBehindScore &&
          clampedTop < panelY + panelH + scoreBlurReach && clampedBottom > panelY - scoreBlurReach &&
          x < panelX + panelW + scoreBlurReach && x + w > panelX - scoreBlurReach) {
        notesBehindScore = true;
      }
      if (waterfallBottom - clampedBottom < 24 * uiScale) spillNoteCount = rectCount - noteStartIdx + 1;

      const heldBoost = perfMicros >= note.startMicros && perfMicros < note.endMicros ? heldNoteBoost : 0;
      const velScale = computeNoteVelocityScale(note.velocity, velocityResponsive, velocityResponseAmount);

      let topCol: LinearRgba;
      let bottomCol: LinearRgba;
      if (useStageGradient) {
        const keyCenterXNorm = key.xNorm + key.wNorm * 0.5;
        const invWaterfallH = waterfallH > 0 ? 1 / waterfallH : 0;
        const topYNorm = (clampedTop - waterfallTop) * invWaterfallH;
        const botYNorm = (clampedBottom - waterfallTop) * invWaterfallH;
        topCol = sampleStageGradientLinear(
          stageStopsSrgb, keyCenterXNorm, topYNorm, stageAngle, noteOpacity, this.clippedGradientTop,
        );
        bottomCol = sampleStageGradientLinear(
          stageStopsSrgb, keyCenterXNorm, botYNorm, stageAngle, noteOpacity, this.clippedGradientBottom,
        );
      } else {
        const trackGrad = trackGradientMap.get(note.trackId)!;
        if (trackGrad.spanFullNote) {
          // Sample the full note, so clipping at the stage or keys doesn't stretch its colors.
          const height = yBottom - yTop;
          topCol = clampedTop === yTop ? trackGrad.top : sampleNoteGradient(
            this.clippedGradientTop, trackGrad.top, trackGrad.bottom, (clampedTop - yTop) / height,
          );
          bottomCol = clampedBottom === yBottom ? trackGrad.bottom : sampleNoteGradient(
            this.clippedGradientBottom, trackGrad.top, trackGrad.bottom, (clampedBottom - yTop) / height,
          );
        } else {
          topCol = trackGrad.top;
          bottomCol = trackGrad.bottom;
        }
      }

      const blackKeyDarken = computeBlackKeyDarkenFactor(key.isBlack, darkenBlackKeyNotes, blackKeyDarkenAmount);
      this.writeRectInstance(
        rectCount++,
        x,
        clampedTop,
        w,
        h,
        topCol,
        bottomCol,
        cornerR,
        visual.waterfall.emissiveIntensity,
        noteGlowPx,
        opal || acrylic || crystal ? (yBottom - clampedBottom) / uiScale : 0,
        noteStyleKind,
        velScale,
        heldBoost,
        // Glossy shades the body and halo independently of its specular highlights using styleInfo.w.
        opal ? pearlPhase + note.midiPitch * 2.39996 : (glossy ? blackKeyDarken : 0),
        !glossy ? 1 - blackKeyDarken : 1,
      );
    }
    const noteInstanceCount = rectCount - noteStartIdx;

    // 5d. Sculpted 3D keyboard + black-key cast shadows + felt rail + sustain pedal bar
    const keyStartIdx = rectCount;
    if (drawKeys) {
      const whiteBase = parseHexToLinearRgba(visual.waterfall.keyboard.whiteKeyColorHex);
      const blackBase = parseHexToLinearRgba(visual.waterfall.keyboard.blackKeyColorHex);
      const pedalVal = visual.waterfall.keyboard.pedalIndicatorEnabled
        ? getPedalStateAt(timeline, perfMicros) / 127
        : 0;

      // Subtle dark fallboard felt rail at top edge of keyboard
      const railH = Math.max(2, 4 * uiScale);
      this.writeRectInstance(
        rectCount++, kbdLeft, kbdTop - railH * 0.4, kbdW, railH,
        [0.03, 0.008, 0.012, 0.92], [0.01, 0.01, 0.014, 0.96], 0, 0, 1, 0, 3,
      );

      const keyPad = 1 * uiScale;
      // Pass 1: White keys (styleKind = 1)
      for (const k of this.cachedKeys) {
        if (k.isBlack) continue;
        const kx = kbdLeft + k.xNorm * kbdW + keyPad;
        const kw = Math.max(2 * uiScale, k.wNorm * kbdW - keyPad * 2);
        const activeNote = activeNoteByPitch[k.midiPitch];
        const litNote = activeNote ?? releasedNoteByPitch[k.midiPitch];
        const glow = releaseGlowByPitch[k.midiPitch] ?? 0;
        const press = activeNote ? 1 : glow;
        const pressOffsetY = press * 2.0 * uiScale;
        const kh = kbdH - pressOffsetY;

        let topC = whiteBase;
        let botC: [number, number, number, number] = [
          whiteBase[0] * 0.88,
          whiteBase[1] * 0.88,
          whiteBase[2] * 0.89,
          1,
        ];
        let emissive = pedalVal * 0.04;

        if (litNote && (activeNote || glow > 0.02)) {
          const hitCol = resolveRailColor(litNote.trackId, k.xNorm + k.wNorm * 0.5);
          topC = [
            topC[0] * (1 - press * 0.88) + hitCol[0] * press * 0.88,
            topC[1] * (1 - press * 0.88) + hitCol[1] * press * 0.88,
            topC[2] * (1 - press * 0.88) + hitCol[2] * press * 0.88,
            1,
          ];
          botC = [
            botC[0] * (1 - press * 0.48) + hitCol[0] * press * 0.48,
            botC[1] * (1 - press * 0.48) + hitCol[1] * press * 0.48,
            botC[2] * (1 - press * 0.48) + hitCol[2] * press * 0.48,
            1,
          ];
          emissive += keyLight[k.midiPitch]! * visual.waterfall.keyboard.activeKeyIntensity * 0.95;
        }

        this.writeRectInstance(
          rectCount++, kx, kbdTop + pressOffsetY, kw, kh, topC, botC,
          3.5 * uiScale, emissive, 2.0 * uiScale, 0.25, 1, press,
        );
      }

      // Pass 2: Soft cast shadows under black keys (styleKind = 3)
      for (const k of this.cachedKeys) {
        if (!k.isBlack) continue;
        const kx = kbdLeft + k.xNorm * kbdW;
        const kw = Math.max(2 * uiScale, k.wNorm * kbdW);
        const kh = kbdH * 0.62;
        this.writeRectInstance(
          rectCount++, kx + 1.5 * uiScale, kbdTop + uiScale, kw + 2.5 * uiScale, kh + 3.5 * uiScale,
          [0, 0, 0, 0.36], [0, 0, 0, 0.42], 3.5 * uiScale, 0, 3.0 * uiScale, 0, 3,
        );
      }

      // Pass 3: Black keys (styleKind = 2)
      for (const k of this.cachedKeys) {
        if (!k.isBlack) continue;
        const kx = kbdLeft + k.xNorm * kbdW;
        const kw = Math.max(2 * uiScale, k.wNorm * kbdW);
        const activeNote = activeNoteByPitch[k.midiPitch];
        const litNote = activeNote ?? releasedNoteByPitch[k.midiPitch];
        const glow = releaseGlowByPitch[k.midiPitch] ?? 0;
        const press = activeNote ? 1 : glow;
        const pressOffsetY = press * 1.5 * uiScale;
        const kh = kbdH * 0.62;

        let topC = blackBase;
        let botC = blackBase;
        let emissive = pedalVal * 0.04;

        if (litNote && (activeNote || glow > 0.02)) {
          const hitCol = resolveRailColor(litNote.trackId, k.xNorm + k.wNorm * 0.5);
          topC = [
            topC[0] * (1 - press) + hitCol[0] * press,
            topC[1] * (1 - press) + hitCol[1] * press,
            topC[2] * (1 - press) + hitCol[2] * press,
            1,
          ];
          // Let the ebony show through at the front edge, even on a very bright strike.
          botC = [
            blackBase[0] * (1 - press) + hitCol[0] * press * 0.28,
            blackBase[1] * (1 - press) + hitCol[1] * press * 0.28,
            blackBase[2] * (1 - press) + hitCol[2] * press * 0.28,
            1,
          ];
          emissive += keyLight[k.midiPitch]! * visual.waterfall.keyboard.activeKeyIntensity;
        }

        this.writeRectInstance(
          rectCount++, kx, kbdTop + pressOffsetY, kw, kh, topC, botC,
          2.8 * uiScale, emissive, 3.0 * uiScale, 0.35, 2, press,
        );
      }

      if (pedalVal > 0.05) {
        const pedCol = parseHexToLinearRgba(
          visual.waterfall.hitLine.colorHex,
          0.85 * pedalVal,
        );
        const pedH = Math.max(2, 4 * uiScale);
        this.writeRectInstance(
          rectCount++,
          kbdLeft + kbdW * 0.25,
          kbdTop + kbdH - pedH,
          kbdW * 0.5,
          pedH,
          pedCol,
          pedCol,
          2 * uiScale,
          1.2 * pedalVal,
          5.0 * uiScale,
          0,
          3,
        );
      }
    }
    const keyInstanceCount = rectCount - keyStartIdx;

    // 5e. Additive contact and light bands follow note timing, even without a visible keyboard.
    const flareStartIdx = rectCount;
    if (contactKind !== 0 || bandKind !== 0) {
      const maxBandH = Math.min(waterfallH * 0.85, hitLine.bandHeightPx * uiScale);
      for (const key of this.cachedKeys) {
        const pitch = key.midiPitch;
        const heldNote = activeNoteByPitch[pitch];
        const glow = releaseGlowByPitch[pitch] ?? 0;
        const sustainedNote = heldNote ?? (glow > 0.02 ? releasedNoteByPitch[pitch] : undefined);
        const contactNote = strikeDurationMicros ? strikeNoteByPitch[pitch] : sustainedNote;
        if (!contactNote && !sustainedNote) continue;
        const keyCenterXNorm = key.xNorm + key.wNorm * 0.5;
        const cx = kbdLeft + keyCenterXNorm * kbdW;
        const w = Math.max(2 * uiScale, key.wNorm * kbdW - (key.isBlack ? 0 : 2 * uiScale));
        if (contactKind !== 0 && contactNote) {
          const col = resolveRailColor(contactNote.trackId, keyCenterXNorm);
          const ageSec = (perfMicros - contactNote.startMicros) / 1_000_000;
          const progress = strikeDurationMicros
            ? (perfMicros - contactNote.startMicros) / strikeDurationMicros
            : Math.min(1, ageSec * 7.5);
          const gain = strikeDurationMicros
            ? Math.pow(1 - progress, shockwave ? 1.15 : 1.55) * chordGain(activeNoteByPitch, pitch, releaseGlowByPitch) *
              computeNoteVelocityScale(contactNote.velocity, velocityResponsive, velocityResponseAmount)
            : keyLight[pitch]! * 0.72;
          const intensity = gain * hitLine.contactIntensity;
          const flareW = current ? Math.max(170 * uiScale, w * 6.5) : shockwave ? Math.max(190 * uiScale, w * 6.4)
            : strikeDurationMicros ? Math.max(155 * uiScale, w * 5.6) : Math.max(186 * uiScale, w * 6.8);
          const flareH = current ? 25 * uiScale : shockwave ? Math.max(96 * uiScale, w * 2.6)
            : strikeDurationMicros ? Math.max(48 * uiScale, w * 1.8) : Math.max(84 * uiScale, w * 2.8);
          const phase = current ? (ageSec * 12.5 + pitch * 0.73) % (2 * Math.PI) : 0;
          this.writeRectInstance(
            rectCount++, cx - flareW * 0.5, contactCenterY - flareH * 0.5, flareW, flareH,
            col, col, 0, intensity, 1, 0, contactKind, 0, progress, phase,
          );
        }

        if (bandKind !== 0 && sustainedNote) {
          const col = resolveRailColor(sustainedNote.trackId, keyCenterXNorm);
          const playedSec = (Math.min(perfMicros, sustainedNote.endMicros) - sustainedNote.startMicros) / 1_000_000;
          const rise = 1 - 0.75 * Math.exp(-playedSec * 13);
          const bandH = maxBandH * rise * (heldNote ? 1 : 0.7 + glow * 0.3);
          const intensity = 1.12 * Math.pow(keyLight[pitch]!, 0.72) * hitLine.bandIntensity;
          const bandW = bandKind === BAND_STYLE_KIND.streamline ? Math.max(72 * uiScale, w * 3.6)
            : bandKind === BAND_STYLE_KIND.aurora ? Math.max(48 * uiScale, w * 2.85)
              : Math.max(26 * uiScale, w * 2.25);
          const phase = ((perfMicros - sustainedNote.startMicros) * 5.3e-6 + pitch * 0.73) % (2 * Math.PI);
          this.writeRectInstance(
            rectCount++, cx - bandW * 0.5, waterfallBottom - bandH, bandW, bandH,
            col, col, 0, intensity, 1, 0, bandKind, 0, phase,
          );
        }
      }
    }
    const flareInstanceCount = rectCount - flareStartIdx;

    // Guides use spare instances so dense passages always keep their notes.
    const guideStart = rectCount;
    if (waterfallVisible && waterfallH > 0) {
      const { keyGroupLines, measureLines } = visual.layout.waterfall;
      const line = (x: number, y: number, w: number, h: number, opacity: number) => {
        const color: LinearRgba = [0.38, 0.42, 0.5, opacity];
        this.writeRectInstance(rectCount++, x, y, w, h, color, color, 0, 0, 0, 0, 21);
      };
      if (keyGroupLines) {
        for (const key of this.cachedKeys) {
          if (rectCount >= MAX_RECT_INSTANCES) break;
          const pitch = key.midiPitch % 12;
          if (key.xNorm <= 0 || (pitch !== 0 && pitch !== 5)) continue;
          const thickness = (pitch === 0 ? 1.6 : 1) * uiScale;
          line(kbdLeft + key.xNorm * kbdW - thickness / 2, waterfallTop,
            thickness, waterfallH, pitch === 0 ? 0.16 : 0.065);
        }
      }
      if (measureLines) {
        for (const time of measureBoundariesInWindow(timeline.repeatOccurrences, perfMicros, perfMicros + lookAheadMicros)) {
          if (rectCount >= MAX_RECT_INSTANCES) break;
          const y = waterfallBottom - ((time - perfMicros) / 1_000_000) * pxPerSec;
          line(kbdLeft, y - uiScale / 2, kbdW, uiScale, 0.095);
        }
      }
    }
    const guideCount = rectCount - guideStart;

    if (rectCount > 0) {
      this.device.queue.writeBuffer(
        this.rectStorageBuf,
        0,
        this.rectStaging.buffer,
        0,
        rectCount * RECT_FLOATS_PER_INSTANCE * 4,
      );
    }

    // 6. History-independent deterministic SeeMusic-inspired particles (onset burst + held sustain shimmer)
    let particleCount = 0;
    let stardustCount = 0;
    if (visual.particles.enabled && visual.layout.waterfall.visible) {
      const maxLifeSec = getParticleMaxLifeSeconds(visual.particles);
      const lookbackStart = perfMicros - Math.ceil(maxLifeSec * 1_000_000);
      const triggerNotes = getNotesInWindow(timeline, lookbackStart, perfMicros);

      const paletteLinear = (
        visual.particles.palette.length > 0 ? visual.particles.palette : ['#7ADAF5', '#B9A5FF']
      ).map((hex) => parseHexToLinearRgba(hex, 1));

      if (usesStardustEmitters(visual.particles.style)) {
        const starVeil = visual.particles.style === 'star-veil';
        const sources: StardustNoteSource[] = [];
        for (let i = 0; i < triggerNotes.length; i++) {
          const note = triggerNotes[i]!;
          if (note.endMicros < lookbackStart || note.startMicros > perfMicros) continue;
          if (!visibleTracks.has(note.trackId)) continue;
          const key = this.cachedKeyByPitch.get(note.midiPitch);
          if (!key) continue;

          let seedMix = note.midiPitch * 73856093;
          for (let c = 0; c < note.id.length; c++) {
            seedMix = (Math.imul(seedMix ^ note.id.charCodeAt(c), 16777619) >>> 0);
          }

          const keyCenterXNorm = key.xNorm + key.wNorm * 0.5;
          let blendColor: [number, number, number];
          if (useStageGradient) {
            const sc = sampleStageGradientLinear(stageStopsSrgb, keyCenterXNorm, 1, stageAngle, 1, this.stageRailColor);
            blendColor = [sc[0], sc[1], sc[2]];
          } else {
            const trackCol = trackColorMap.get(note.trackId);
            const palCol = paletteLinear[(trackIndexMap.get(note.trackId) ?? 0) % paletteLinear.length]!;
            blendColor = trackCol
              ? [
                  trackCol[0] * 0.78 + palCol[0] * 0.22,
                  trackCol[1] * 0.78 + palCol[1] * 0.22,
                  trackCol[2] * 0.78 + palCol[2] * 0.22,
                ]
              : [palCol[0], palCol[1], palCol[2]];
          }

          sources.push({
            keyCenterX: kbdLeft + (key.xNorm + key.wNorm * 0.5) * kbdW,
            spawnY: waterfallBottom,
            keyWidth: Math.max(4 * uiScale, key.wNorm * kbdW),
            startSec: note.startMicros / 1_000_000,
            endSec: note.endMicros / 1_000_000,
            velocity: note.velocity,
            seed: seedMix,
            color: blendColor,
          });
        }

        const packed = packStardustEmitters(
          sources,
          perfMicros / 1_000_000,
          maxLifeSec,
          visual.particles,
          this.stardustEmitterF32,
          this.stardustEmitterU32,
          MAX_STARDUST_EMITTERS,
          MAX_STARDUST_PARTICLES,
        );
        stardustCount = packed.particleCount;
        if (packed.emitterCount > 0 && stardustCount > 0) {
          this.stardustUniformF32[0] = W;
          this.stardustUniformF32[1] = H;
          this.stardustUniformF32[2] = uiScale;
          this.stardustUniformF32[3] = perfMicros / 1_000_000;
          this.stardustUniformF32[4] = kbdLeft;
          this.stardustUniformF32[5] = waterfallTop;
          this.stardustUniformF32[6] = kbdRight;
          this.stardustUniformF32[7] = waterfallBottom;
          this.stardustUniformF32[8] = visual.particles.lifeSeconds[0];
          this.stardustUniformF32[9] = visual.particles.lifeSeconds[1];
          this.stardustUniformF32[10] = visual.particles.size[0];
          this.stardustUniformF32[11] = visual.particles.size[1];
          this.stardustUniformF32[12] = visual.particles.speed[0];
          this.stardustUniformF32[13] = visual.particles.speed[1];
          this.stardustUniformF32[14] = visual.particles.gravity;
          this.stardustUniformF32[15] = visual.particles.damping;
          this.stardustUniformF32[16] = visual.particles.turbulence ?? 1;
          this.stardustUniformF32[17] = visual.particles.swirlScale ?? 1;
          this.stardustUniformF32[18] = 1;
          this.stardustUniformF32[19] = 0;
          this.stardustUniformU32[20] = packed.emitterCount;
          this.stardustUniformU32[21] = visual.particles.seed >>> 0;
          this.stardustUniformU32[22] = Number(starVeil);
          this.stardustUniformU32[23] = 0;
          this.device.queue.writeBuffer(this.stardustUniformBuf, 0, this.stardustUniformData);
          this.device.queue.writeBuffer(
            this.stardustStorageBuf,
            0,
            this.stardustEmitterData,
            0,
            packed.emitterCount * STARDUST_EMITTER_FLOATS * 4,
          );
        }

        // A few tapered streaks outrun the sheet of grains. Keep them sparse
        // during sustained passages so the folds remain legible.
        if (visual.particles.particlesPerTrigger > 0 && sources.length > 0) {
          const streakSpeed = starVeil ? 1.32 : 1.15;
          const streakWidth = starVeil ? 0.74 : 1;
          const companionConfig: ParticleSimConfig = {
            ...visual.particles,
            style: 'ribbon',
            overlayStyle: 'off',
            maxParticles: Math.min(MAX_PARTICLE_INSTANCES, starVeil ? 32 : 56),
            particlesPerTrigger: Math.min(visual.particles.particlesPerTrigger, starVeil ? 6 : 16),
            size: [visual.particles.size[0] * uiScale * streakWidth, visual.particles.size[1] * uiScale * streakWidth],
            speed: [visual.particles.speed[0] * uiScale * streakSpeed, visual.particles.speed[1] * uiScale * streakSpeed],
            gravity: visual.particles.gravity * uiScale,
            logicalScale: uiScale,
          };
          const companionMaxLifeUs = Math.ceil(getParticleMaxLifeSeconds(companionConfig) * 1_000_000);
          const companionLookback = perfMicros - companionMaxLifeUs;
          const companionTriggers: TimedParticleTrigger[] = [];
          const companionHoldStepUs = 85_000;
          const companionStreamDensity = (starVeil ? 0.19 : 0.34) * visual.particles.streamStrength;
          for (let i = 0; i < sources.length; i++) {
            const src = sources[i]!;
            const startUs = Math.round(src.startSec * 1_000_000);
            const endUs = Math.round(src.endSec * 1_000_000);
            if (endUs < companionLookback || startUs > perfMicros) continue;
            if (startUs >= companionLookback && startUs <= perfMicros) {
              companionTriggers.push({
                x: src.keyCenterX,
                y: src.spawnY,
                velocity: src.velocity,
                colorIndex: 0,
                timeSec: src.startSec,
                triggerSeed: src.seed,
                customColor: src.color,
              });
            }
            if (companionStreamDensity <= 0) continue;
            const firstHoldStep = Math.max(1, Math.ceil((companionLookback - startUs) / companionHoldStepUs));
            for (
              let stepUs = startUs + firstHoldStep * companionHoldStepUs;
              stepUs <= perfMicros && stepUs < endUs;
              stepUs += companionHoldStepUs
            ) {
              const jitterX = ((((src.seed ^ stepUs) & 0xff) / 255) - 0.5) * src.keyWidth * 0.7;
              companionTriggers.push({
                x: src.keyCenterX + jitterX,
                y: src.spawnY,
                velocity: Math.round(src.velocity * 0.82),
                colorIndex: 0,
                timeSec: stepUs / 1_000_000,
                triggerSeed: (src.seed ^ stepUs) >>> 0,
                densityScale: companionStreamDensity,
                customColor: src.color,
              });
            }
          }
          if (companionTriggers.length > 0) {
            const companionRibbons = evaluateDeterministicParticlesAt(
              companionTriggers,
              perfMicros / 1_000_000,
              visual.particles.seed,
              companionConfig,
            );
            const ribbonClip = { left: kbdLeft, top: waterfallTop, right: kbdRight, bottom: H };
            for (const p of companionRibbons) {
              if (particleCount === MAX_PARTICLE_INSTANCES) break;
              if (!p.ribbon) continue;
              const col = p.customColor ?? paletteLinear[p.colorIndex % paletteLinear.length]!;
              particleCount = stageParticleRibbon(
                this.particleStaging, particleCount, MAX_PARTICLE_INSTANCES, p, col, ribbonClip,
              );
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
        }
      } else {
        const triggers: TimedParticleTrigger[] = [];
        const sustainStepUs = 65_000;
        const streamDensity = 0.32 * visual.particles.streamStrength;
        for (let i = 0; i < triggerNotes.length; i++) {
          const note = triggerNotes[i]!;
          if (note.endMicros < lookbackStart || note.startMicros > perfMicros) continue;
          if (!visibleTracks.has(note.trackId)) continue;
          const key = this.cachedKeyByPitch.get(note.midiPitch);
          if (!key) continue;

          let seedMix = note.midiPitch * 73856093;
          for (let c = 0; c < note.id.length; c++) {
            seedMix = (Math.imul(seedMix ^ note.id.charCodeAt(c), 16777619) >>> 0);
          }

          const keyCenterXNorm = key.xNorm + key.wNorm * 0.5;
          let blendColor: [number, number, number];
          if (useStageGradient) {
            const sc = sampleStageGradientLinear(stageStopsSrgb, keyCenterXNorm, 1, stageAngle, 1, this.stageRailColor);
            blendColor = [sc[0], sc[1], sc[2]];
          } else {
            const trackCol = trackColorMap.get(note.trackId);
            const palCol = paletteLinear[(trackIndexMap.get(note.trackId) ?? 0) % paletteLinear.length]!;
            blendColor = trackCol
              ? [
                  trackCol[0] * 0.72 + palCol[0] * 0.28,
                  trackCol[1] * 0.72 + palCol[1] * 0.28,
                  trackCol[2] * 0.72 + palCol[2] * 0.28,
                ]
              : [palCol[0], palCol[1], palCol[2]];
          }

          const keyCenterX = kbdLeft + keyCenterXNorm * kbdW;

          // Primary onset burst
          if (note.startMicros >= lookbackStart && note.startMicros <= perfMicros) {
            triggers.push({
              x: keyCenterX,
              y: waterfallBottom,
              velocity: note.velocity,
              colorIndex: trackIndexMap.get(note.trackId) ?? 0,
              timeSec: note.startMicros / 1_000_000,
              triggerSeed: seedMix,
              customColor: blendColor,
            });
          }

          // Anchor the stream to the onset, so scrubbing the lookback window never shifts existing particles.
          if (streamDensity <= 0) continue;
          const firstHoldStep = Math.max(1, Math.ceil((lookbackStart - note.startMicros) / sustainStepUs));
          for (
            let stepUs = note.startMicros + firstHoldStep * sustainStepUs;
            stepUs <= perfMicros && stepUs < note.endMicros;
            stepUs += sustainStepUs
          ) {
            const jitterX = ((((seedMix ^ stepUs) & 0xff) / 255) - 0.5) * key.wNorm * kbdW * 0.7;
            triggers.push({
              x: keyCenterX + jitterX,
              y: waterfallBottom,
              velocity: Math.round(note.velocity * 0.8),
              colorIndex: trackIndexMap.get(note.trackId) ?? 0,
              timeSec: stepUs / 1_000_000,
              triggerSeed: (seedMix ^ stepUs) >>> 0,
              densityScale: streamDensity,
              customColor: blendColor,
            });
          }
        }

        const scaledParticleConfig: ParticleSimConfig = {
          ...visual.particles,
          maxParticles: Math.min(MAX_PARTICLE_INSTANCES, visual.particles.maxParticles),
          size: [visual.particles.size[0] * uiScale, visual.particles.size[1] * uiScale],
          speed: [visual.particles.speed[0] * uiScale, visual.particles.speed[1] * uiScale],
          gravity: visual.particles.gravity * uiScale,
          logicalScale: uiScale,
        };

        const evaluatedParticles = evaluateDeterministicParticlesAt(
          triggers,
          perfMicros / 1_000_000,
          visual.particles.seed,
          scaledParticleConfig,
        );

        const ribbonClip = visual.particles.style === 'ribbon'
          ? { left: kbdLeft, top: waterfallTop, right: kbdRight, bottom: H }
          : undefined;
        for (const p of evaluatedParticles) {
          if (particleCount === MAX_PARTICLE_INSTANCES) break;
          const col = p.customColor ?? paletteLinear[p.colorIndex % paletteLinear.length]!;
          if (p.ribbon) {
            particleCount = stageParticleRibbon(
              this.particleStaging, particleCount, MAX_PARTICLE_INSTANCES, p, col, ribbonClip,
            );
            continue;
          }
          const o = particleCount++ * PARTICLE_FLOATS_PER_INSTANCE;
          this.particleStaging[o] = p.x;
          this.particleStaging[o + 1] = p.y;
          this.particleStaging[o + 2] = p.size;
          this.particleStaging[o + 3] = p.alpha;
          this.particleStaging[o + 4] = col[0];
          this.particleStaging[o + 5] = col[1];
          this.particleStaging[o + 6] = col[2];
          this.particleStaging[o + 7] = p.emissive ?? 1.35;
          this.particleStaging[o + 8] = p.vx;
          this.particleStaging[o + 9] = p.vy;
          this.particleStaging[o + 10] = p.style ?? 0;
          this.particleStaging[o + 11] = p.twinkle ?? 1;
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
    }

    // 7. One horizontal HDR light field feeds both the edge and the key surfaces.
    if (drawHitLine) {
      const filament = hitLine.beamStyle === 'filament';
      this.hitUniformData[0] = W;
      this.hitUniformData[1] = H;
      this.hitUniformData[2] = contactCenterY;
      this.hitUniformData[3] = Math.max(0.45, hitLine.thicknessPx * uiScale * 0.5);
      this.hitUniformData.set(parseHexToLinearRgba(hitLine.colorHex), 4);
      this.hitUniformData[8] = hitLine.glowIntensity;
      this.hitUniformData[9] = uiScale;
      this.hitUniformData[10] = kbdLeft;
      this.hitUniformData[11] = kbdRight;
      const animated = hitLine.beamStyle !== 'steady';
      this.hitUniformData[12] = filament ? 2 : Number(animated);
      // Filament knots evolve over 16 turns. Bound the clock without resetting them every turn.
      const turns = animated ? (compositionMicros * hitLine.beamSpeed / 4_000_000) % (filament ? 16 : 1) : 0;
      this.hitUniformData[13] = turns * 2 * Math.PI;
      this.hitUniformData[14] = animated ? hitLine.beamLiftPx * uiScale : 0;
      this.hitUniformData[15] = waterfallTop;
      const field = this.hitUniformData;
      field.fill(0, BEAM_HEADER_FLOATS);
      const lastSample = BEAM_SAMPLE_COUNT - 1;
      for (const key of this.cachedKeys) {
        const pitch = key.midiPitch;
        const held = activeNoteByPitch[pitch];
        const note = held ?? releasedNoteByPitch[pitch];
        if (!note) continue;

        const gain = keyLight[pitch]!;
        const keyCenterXNorm = key.xNorm + key.wNorm * 0.5;
        const color = resolveRailColor(note.trackId, keyCenterXNorm);
        const center = keyCenterXNorm * lastSample;
        // Keep adjacent filament strikes distinct, even on the black keys of a chord.
        const sigma = filament ? Math.max(1, key.wNorm * 0.58 * lastSample)
          : Math.max(18 * uiScale / kbdW, key.wNorm * 0.92) * lastSample;
        const from = Math.max(0, Math.ceil(center - sigma * 3));
        const to = Math.min(lastSample, Math.floor(center + sigma * 3));
        for (let sample = from; sample <= to; sample++) {
          const d = (sample - center) / sigma;
          const weight = gain * (Math.exp(-0.5 * d * d) - BEAM_FALLOFF_EDGE);
          const o = BEAM_HEADER_FLOATS + sample * 4;
          field[o] = field[o]! + color[0] * weight;
          field[o + 1] = field[o + 1]! + color[1] * weight;
          field[o + 2] = field[o + 2]! + color[2] * weight;
          field[o + 3] = field[o + 3]! + weight;
        }
      }
      this.device.queue.writeBuffer(this.hitLineUniformBuf, 0, this.hitUniformData);
    }

    // 8. Bloom pass uniforms (6-level Jimenez dual-filter pyramid with energy-balanced wide scatter)
    const radiusNorm = Math.min(1, Math.max(0, (visual.bloom.radiusPx - 2) / 46));
    const filterRadius = 0.78 + Math.pow(radiusNorm, 0.75) * 1.32; // 0.78 .. 2.10
    const scatter = 0.54 + Math.pow(radiusNorm, 0.68) * 0.40;      // 0.54 .. 0.94
    const pyramidSum = (1 - Math.pow(scatter, BLOOM_MIP_COUNT)) / Math.max(0.001, 1 - scatter);
    const compositeBloomGain = visual.bloom.enabled
      ? visual.bloom.intensity * (2.35 / Math.pow(pyramidSum, 0.78))
      : 0;

    const writeBloomBuf = (idx: number, tw: number, th: number, karisPass = 0) => {
      this.bloomUniformData[0] = 1 / Math.max(1, tw);
      this.bloomUniformData[1] = 1 / Math.max(1, th);
      this.bloomUniformData[2] = visual.bloom.threshold;
      this.bloomUniformData[3] = compositeBloomGain;
      this.bloomUniformData[4] = filterRadius;
      this.bloomUniformData[5] = Number(hasMedia);
      this.bloomUniformData[6] = scatter;
      this.bloomUniformData[7] = karisPass;
      this.device.queue.writeBuffer(this.bloomUniformBufs[idx]!, 0, this.bloomUniformData);
    };
    writeBloomBuf(0, W, H, 0);
    for (let i = 0; i < BLOOM_MIP_COUNT - 1; i++) {
      writeBloomBuf(1 + i, this.bloomTextures[i]!.width, this.bloomTextures[i]!.height, i === 0 ? 1 : 0);
    }
    for (let step = 0; step < BLOOM_MIP_COUNT - 1; step++) {
      const srcMip = BLOOM_MIP_COUNT - 1 - step;
      writeBloomBuf(BLOOM_MIP_COUNT + step, this.bloomTextures[srcMip]!.width, this.bloomTextures[srcMip]!.height, 0);
    }
    writeBloomBuf(BLOOM_PASS_COUNT - 1, W, H, 0);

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

    if (mediaVisible && bg.blurPx > 0.25) {
      const sigmaFull = bg.blurPx * uiScale * 0.55;
      const sigmaHalf = Math.max(0.5, sigmaFull * 0.5);
      const taps = Math.min(32, Math.max(2, Math.ceil(sigmaHalf * 2.5)));
      const step = Math.max(1, (sigmaHalf * 2.5) / taps);
      this.writeBlurKernel(this.bgBlurUniformBufH, 1 / W, 0, sigmaFull, 2 * step, taps);
      this.writeBlurKernel(this.bgBlurUniformBufV, 0, 1 / this.bgBlurTexture.height, sigmaHalf, step, taps);
      this.encodeBlurPass(encoder, this.bgBlurView, this.bgBlurBindGroupH);
      this.encodeBlurPass(encoder, this.bgHdrView, this.bgBlurBindGroupV);
    }

    // Keep guides sharp over blurred media and behind both score layers.
    if (guideCount > 0) {
      const pass = encoder.beginRenderPass({ colorAttachments: [{
        view: this.bgHdrView, loadOp: 'load', storeOp: 'store',
      }] });
      pass.setPipeline(this.rectPipeline);
      pass.setBindGroup(0, this.sceneBindGroup);
      pass.draw(6, guideCount, 0, guideStart);
      pass.end();
    }

    // Glass notes (acrylic and liquid glass) need a read-only image of the score and stage when above the score.
    const opticalBackdrop = sampleScoreIntoNotes ? this.getSceneScratchLayer() : null;
    const blurNotesIntoScore = !scoreBelowNotes && showScore && scoreUsesBlur && notesBehindScore && panelX < W && panelY < H;
    let scoreBindGroup = this.scoreBindGroup;
    const hasBackdropDetail = guideCount > 0 || (mediaBackground ? mediaVisible : bg.kind !== 'solid');
    if (!blurNotesIntoScore && showScore && scoreUsesBlur && hasBackdropDetail && panelX < W && panelY < H) {
      // Allow for both the bend and magnification, including just outside the panel.
      scoreBindGroup = this.blurScoreBackdrop(
        encoder, scoreBlurSigma,
        panelX - scoreBlurReach, panelY - scoreBlurReach, panelX + panelW + scoreBlurReach, panelY + panelH + scoreBlurReach,
      );
    }

    if (opticalBackdrop) {
      encoder.copyTextureToTexture(
        { texture: this.bgHdrTexture }, { texture: opticalBackdrop.texture }, { width: W, height: H },
      );
      const pass = encoder.beginRenderPass({ colorAttachments: [{
        view: opticalBackdrop.view, loadOp: 'load', storeOp: 'store',
      }] });
      this.drawScore(pass, scoreBindGroup);
      pass.end();
    }

    if (!hasMedia) {
      encoder.copyTextureToTexture(
        { texture: opticalBackdrop?.texture ?? this.bgHdrTexture },
        { texture: this.hdrTexture },
        { width: W, height: H },
      );
    }

    const sceneDescriptor: GPURenderPassDescriptor = {
      colorAttachments: [
        {
          view: this.hdrView,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
    };
    // Media is SDR. Keep it out of the foreground bloom and composite it after lighting.
    let scenePass = hasMedia
      ? encoder.beginRenderPass({ colorAttachments: [{
          view: this.hdrView, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store',
        }] })
      : encoder.beginRenderPass(sceneDescriptor);
    const railRow = Math.max(0, Math.min(H, Math.ceil(waterfallBottom - 0.5)));
    if (showScore && scoreBelowNotes && (hasMedia || !opticalBackdrop)) {
      this.drawScore(scenePass, scoreBindGroup);
    }

    if (noteInstanceCount > 0) {
      scenePass.setScissorRect(0, 0, W, railRow);
      scenePass.setPipeline(samplesBackdrop ? this.glassNotePipeline : this.rectPipeline);
      scenePass.setBindGroup(0, this.sceneBindGroup);
      if (samplesBackdrop) scenePass.setBindGroup(1, opticalBackdrop?.glassBindGroup ?? this.glassBackdropBindGroup);
      scenePass.draw(6, noteInstanceCount, 0, noteStartIdx);
      scenePass.setScissorRect(0, 0, W, H);
    }

    if (showScore && !scoreBelowNotes) {
      if (blurNotesIntoScore) {
        scenePass.end();
        if (hasMedia) {
          const scratch = this.getSceneScratchLayer();
          encoder.copyTextureToTexture(
            { texture: this.bgHdrTexture }, { texture: scratch.texture }, { width: W, height: H },
          );
          const mergePass = encoder.beginRenderPass({ colorAttachments: [{
            view: scratch.view, loadOp: 'load', storeOp: 'store',
          }] });
          mergePass.setPipeline(this.layerCopyPipeline);
          mergePass.setBindGroup(0, this.hdrCopyBindGroup);
          mergePass.draw(3);
          mergePass.end();
          scoreBindGroup = this.blurScoreBackdrop(
            encoder, scoreBlurSigma,
            panelX - scoreBlurReach, panelY - scoreBlurReach, panelX + panelW + scoreBlurReach, panelY + panelH + scoreBlurReach,
            scratch.scoreBlurBindGroupH,
          );
        } else {
          scoreBindGroup = this.blurScoreBackdrop(
            encoder, scoreBlurSigma,
            panelX - scoreBlurReach, panelY - scoreBlurReach, panelX + panelW + scoreBlurReach, panelY + panelH + scoreBlurReach,
            'hdr',
          );
        }
        scenePass = encoder.beginRenderPass(sceneDescriptor);
      }
      this.drawScore(scenePass, scoreBindGroup);
    }

    if (keyInstanceCount > 0) {
      const translucent = kbdOpacity < 1;
      const mediaLayer = translucent && hasMedia ? this.getSceneScratchLayer() : null;
      if (translucent) {
        // The notes and score are done sampling the background and scratch layer.
        scenePass.end();
        scenePass = encoder.beginRenderPass({ colorAttachments: [{
          view: mediaLayer?.view ?? this.bgHdrView, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store',
        }] });
      }
      scenePass.setPipeline(this.rectPipeline);
      scenePass.setBindGroup(0, this.sceneBindGroup);
      scenePass.draw(6, keyInstanceCount, 0, keyStartIdx);
      if (translucent) {
        scenePass.end();
        scenePass = encoder.beginRenderPass(sceneDescriptor);
        // Include the felt rail above the keys and the pedal's soft edge below them.
        const margin = Math.ceil(8 * uiScale) + 2;
        const from = Math.max(0, Math.min(H, Math.floor(kbdTop) - margin));
        const to = Math.max(from, Math.min(H, Math.ceil(kbdTop + kbdH) + margin));
        scenePass.setScissorRect(0, from, W, to - from);
        scenePass.setPipeline(this.keyboardLayerPipeline);
        scenePass.setBindGroup(0, mediaLayer?.keyboardBindGroup ?? this.keyboardLayerBindGroup);
        scenePass.draw(3);
        scenePass.setScissorRect(0, 0, W, H);
      }
    }

    if (spillNoteCount && railRow < H) {
      scenePass.setScissorRect(0, railRow, W, Math.min(H - railRow, Math.ceil(24 * uiScale)));
      scenePass.setPipeline(this.flarePipeline);
      scenePass.setBindGroup(0, this.sceneBindGroup);
      scenePass.draw(6, spillNoteCount, 0, noteStartIdx);
      scenePass.setScissorRect(0, 0, W, H);
    }

    if (drawHitLine) {
      scenePass.setPipeline(this.hitLinePipeline);
      scenePass.setBindGroup(0, this.hitLineBindGroup);
      scenePass.draw(6);
    }

    if (flareInstanceCount > 0) {
      scenePass.setPipeline(this.flarePipeline);
      scenePass.setBindGroup(0, this.sceneBindGroup);
      scenePass.draw(6, flareInstanceCount, 0, flareStartIdx);
    }

    if (visual.particles.enabled && visual.layout.waterfall.visible) {
      if (stardustCount > 0) {
        scenePass.setPipeline(this.stardustPipeline);
        scenePass.setBindGroup(0, this.stardustBindGroup);
        scenePass.draw(6, stardustCount, 0, 0);
      }
      if (particleCount > 0) {
        scenePass.setPipeline(this.particlePipeline);
        scenePass.setBindGroup(0, this.particleBindGroup);
        scenePass.draw(6, particleCount, 0, 0);
      }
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

      for (let i = 0; i < BLOOM_MIP_COUNT - 1; i++) {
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
        dPass.setBindGroup(0, this.bloomBindGroups[1 + i]!);
        dPass.draw(3);
        dPass.end();
      }

      for (let step = 0; step < BLOOM_MIP_COUNT - 1; step++) {
        const dstMip = BLOOM_MIP_COUNT - 2 - step;
        const uPass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: this.bloomViews[dstMip]!,
              loadOp: 'load',
              storeOp: 'store',
            },
          ],
        });
        uPass.setPipeline(this.upsamplePipeline);
        uPass.setBindGroup(0, this.bloomBindGroups[BLOOM_MIP_COUNT + step]!);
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
    compPass.setBindGroup(0, this.bloomBindGroups[BLOOM_PASS_COUNT - 1]!);
    compPass.draw(3);
    compPass.end();

    this.device.queue.submit([encoder.finish()]);

    // Hit-test the displayed score, including zoom and the optional backplate.
    if (!showScore || !this.scoreView) return null;
    const inset = useTightCard ? cardPad : 0;
    return {
      left: (drawX - inset) / W, top: (drawY - inset) / H,
      right: (drawX + drawW + inset) / W, bottom: (drawY + drawH + inset) / H,
    };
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
    this.bgBlurTexture.destroy();
    this.scoreBlurLayer?.texture.destroy();
    this.hdrTexture.destroy();
    this.sceneScratchLayer?.texture.destroy();
    for (const tex of this.bloomTextures) tex.destroy();
    this.dummyTex.destroy();
    this.dummyFloatTex.destroy();
    this.scoreTexture?.destroy();
    this.bgTexture?.destroy();
    this.bgUniformBuf.destroy();
    this.bgBlurUniformBufH.destroy();
    this.bgBlurUniformBufV.destroy();
    this.scoreBlurUniformBufH.destroy();
    this.scoreBlurUniformBufV.destroy();
    this.sceneUniformBuf.destroy();
    this.rectStorageBuf.destroy();
    this.hitLineUniformBuf.destroy();
    this.particleStorageBuf.destroy();
    this.stardustUniformBuf.destroy();
    this.stardustStorageBuf.destroy();
    this.scoreUniformBuf.destroy();
    for (const buf of this.bloomUniformBufs) buf.destroy();
  }
}
