export interface SeededRng {
  nextFloat(): number;
  nextRange(min: number, max: number): number;
  nextInt(minInclusive: number, maxExclusive: number): number;
}

export function createSeededRng(seed: number): SeededRng {
  let state = seed >>> 0;

  function nextFloat(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x100000000;
  }

  return {
    nextFloat,
    nextRange(min, max) {
      return min + nextFloat() * (max - min);
    },
    nextInt(minInclusive, maxExclusive) {
      return minInclusive + Math.floor(nextFloat() * (maxExclusive - minInclusive));
    },
  };
}

export interface ParticleInstance {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  colorIndex: number;
  alpha: number;
  emissive?: number;
  style?: number;
  twinkle?: number;
  customColor?: readonly [number, number, number];
  ribbon?: ParticleRibbon;
}

export interface ParticleTrigger {
  x: number;
  y: number;
  /** MIDI note velocity in the range 0–127. */
  velocity: number;
  colorIndex: number;
}

export interface TimedParticleTrigger extends ParticleTrigger {
  /** Onset time in composition seconds. */
  timeSec: number;
  /** Deterministic seed identifier unique to this note strike. */
  triggerSeed: number;
  /** Optional quantity multiplier (e.g. smaller gentle stream along held notes). */
  densityScale?: number;
  /** Optional pre-resolved linear RGB accent from the note's track. */
  customColor?: readonly [number, number, number];
}

// The non-mixed entries are ordered to match the particle shader's style IDs.
export const PARTICLE_STYLES = [
  'mixed', 'spark', 'bokeh', 'glint', 'mist', 'comet', 'ribbon', 'cinder', 'firefly', 'stardust', 'star-veil',
] as const;
export const OVERLAY_STYLES = ['off', 'spark', 'glint', 'mist', 'firefly'] as const;
type ParticleStyle = (typeof PARTICLE_STYLES)[number];
export function usesStardustEmitters(style: ParticleStyle): boolean {
  return style === 'stardust' || style === 'star-veil';
}

interface ParticleProfile {
  spread: number;
  speed: readonly [number, number];
  life: number;
  size: number;
  sway: readonly [number, number];
  frequency: readonly [number, number];
  gravity: number;
  attack: number;
  emissive: number;
}

const PROFILES: readonly ParticleProfile[] = [
  { spread: 0.31, speed: [1.45, 2.05], life: 0.82, size: 0.68, sway: [0.02, 0.075], frequency: [2.2, 4.3], gravity: 1, attack: 0.032, emissive: 2.2 }, // Spark
  { spread: 0.29, speed: [0.33, 0.8], life: 1, size: 1, sway: [0.02, 0.075], frequency: [2.2, 4.3], gravity: 0.28, attack: 0.032, emissive: 1.85 }, // Bokeh
  { spread: 0.29, speed: [0.78, 1.18], life: 1, size: 1, sway: [0.02, 0.075], frequency: [2.2, 4.3], gravity: 1, attack: 0.032, emissive: 1.85 }, // Glint
  { spread: 0.29, speed: [0.16, 0.38], life: 1.2, size: 1.2, sway: [0.19, 0.36], frequency: [2.2, 4.3], gravity: 0.1, attack: 0.22, emissive: 1.15 }, // Mist
  { spread: 0.22, speed: [1.2, 1.65], life: 1.1, size: 1, sway: [0.02, 0.075], frequency: [2.2, 4.3], gravity: 1, attack: 0.032, emissive: 1.85 }, // Comet
  { spread: 0.25, speed: [2.35, 3.65], life: 0.65, size: 1.42, sway: [0.06, 0.14], frequency: [2.4, 3.8], gravity: 1, attack: 0.018, emissive: 2.75 }, // Ribbon
  { spread: 0.39, speed: [0.8, 1.72], life: 0.9, size: 0.72, sway: [0.04, 0.15], frequency: [4.4, 7.5], gravity: 0.44, attack: 0.018, emissive: 2.35 }, // Cinder
  { spread: 0.26, speed: [0.24, 0.65], life: 1.42, size: 1.05, sway: [0.17, 0.40], frequency: [2.9, 5.4], gravity: 0.13, attack: 0.16, emissive: 2.1 }, // Firefly
  { spread: 0.14, speed: [0.45, 1.15], life: 1.65, size: 0.42, sway: [0.15, 0.32], frequency: [2.4, 4.2], gravity: 0.65, attack: 0.045, emissive: 1.9 }, // Stardust
  { spread: 0.1, speed: [0.5, 1.2], life: 1.65, size: 0.38, sway: [0.22, 0.36], frequency: [2.2, 3.8], gravity: 0.6, attack: 0.03, emissive: 2.1 }, // Star veil
];
export const PARTICLE_FLOATS_PER_INSTANCE = 12;
const RIBBON_STRIKE_CAP = 72;
const RIBBON_HOLD_CAP = 24;
const RIBBON_SEGMENTS = 12;
const RIBBON_STEP_DT = 0.02;

interface RibbonSample {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

interface ParticleRibbon {
  age: number;
  phase: number;
  points: readonly RibbonSample[];
}

function hashU32(x: number): number {
  let h = x >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h;
}

function cellHash(ix: number, iy: number, it: number, baseSeed: number): number {
  const h = hashU32(
    (Math.imul(ix | 0, 374761393) +
      Math.imul(iy | 0, 668265263) +
      Math.imul(it | 0, 2147483647) +
      Math.imul(baseSeed >>> 0, 1597334677)) >>> 0,
  );
  return (h >>> 8) * (1 / 16777216) - 0.5;
}

function noiseGradSlice(px: number, py: number, slice: number, baseSeed: number): [number, number] {
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const dux = 30 * fx * fx * (fx * (fx - 2) + 1);
  const duy = 30 * fy * fy * (fy * (fy - 2) + 1);

  const a = cellHash(ix, iy, slice, baseSeed);
  const b = cellHash(ix + 1, iy, slice, baseSeed);
  const c = cellHash(ix, iy + 1, slice, baseSeed);
  const d = cellHash(ix + 1, iy + 1, slice, baseSeed);

  const k1 = b - a;
  const k2 = c - a;
  const k3 = a - b - c + d;
  return [dux * (k1 + k3 * uy), duy * (k2 + k3 * ux)];
}

function noiseGrad2D(px: number, py: number, t: number, baseSeed: number): [number, number] {
  const ti = Math.floor(t);
  const ft = t - ti;
  const wt = ft * ft * ft * (ft * (ft * 6 - 15) + 10);
  const [g0x, g0y] = noiseGradSlice(px, py, ti, baseSeed);
  const [g1x, g1y] = noiseGradSlice(px, py, ti + 1, baseSeed);
  return [g0x + (g1x - g0x) * wt, g0y + (g1y - g0y) * wt];
}

// Divergence-free 2D curl velocity field matching stardust.wgsl in 1080p logical coordinates.
function sampleCurlField(
  posLogicalX: number,
  posLogicalY: number,
  simTime: number,
  swirlScale: number,
  baseSeed: number,
): [number, number] {
  const invPeriod = 1 / Math.max(36, 145 * swirlScale);
  const [g1x, g1y] = noiseGrad2D(
    posLogicalX * invPeriod,
    posLogicalY * invPeriod + simTime * 0.28,
    simTime * 0.38,
    baseSeed,
  );
  const [g2x, g2y] = noiseGrad2D(
    posLogicalX * invPeriod * 2.25 + simTime * 0.21 + 13.7,
    posLogicalY * invPeriod * 2.25 + simTime * 0.42 - 7.3,
    simTime * 0.62 + 11,
    (baseSeed ^ 0x517cc1b7) >>> 0,
  );
  const gx = g1x + g2x * 0.48;
  const gy = g1y + g2y * 0.48;
  return [gy, -gx];
}

function integrateAerodynamicRibbon(
  x0: number,
  y0: number,
  vx0: number,
  vy0: number,
  spawnTime: number,
  age: number,
  maxLife: number,
  damping: number,
  gravity: number,
  turbulence: number,
  swirlScale: number,
  logicalScale: number,
  baseSeed: number,
): RibbonSample[] {
  const span = Math.min(age, Math.min(0.32, maxLife * 0.44));
  const oldestAge = Math.max(0, age - span);
  const airDrag = damping > 1e-5 ? damping * 1.18 : 0;

  if (airDrag <= 0 || age <= 1e-5) {
    const samples: RibbonSample[] = [];
    const dt = span / RIBBON_SEGMENTS;
    for (let i = 0; i <= RIBBON_SEGMENTS; ++i) {
      const t = oldestAge + i * dt;
      samples.push({
        x: x0 + vx0 * t,
        y: y0 + vy0 * t + 0.5 * gravity * t * t,
        vx: vx0,
        vy: vy0 + gravity * t,
      });
    }
    return samples;
  }

  const invScale = 1 / Math.max(0.001, logicalScale);
  const windGain = 520 * Math.max(0, turbulence) * logicalScale;
  const thermalLift = -165 * logicalScale;
  const historyT: number[] = [0];
  const history: RibbonSample[] = [{ x: x0, y: y0, vx: vx0, vy: vy0 }];

  let x = x0;
  let y = y0;
  let vx = vx0;
  let vy = vy0;
  let t = 0;

  const advance = (dt: number) => {
    const curlRamp = smoothUnit(t / 0.05);
    const [wx, wy] = sampleCurlField(x * invScale, y * invScale, spawnTime + t, swirlScale, baseSeed);
    const ux = wx * windGain * curlRamp;
    const uy = wy * windGain * curlRamp + thermalLift * curlRamp;
    const vTargetX = ux;
    const vTargetY = uy + gravity / airDrag;
    const decay = Math.exp(-airDrag * dt);
    const avgStep = -Math.expm1(-airDrag * dt) / airDrag;
    x += vTargetX * dt + (vx - vTargetX) * avgStep;
    y += vTargetY * dt + (vy - vTargetY) * avgStep;
    vx = vTargetX + (vx - vTargetX) * decay;
    vy = vTargetY + (vy - vTargetY) * decay;
    t += dt;
  };

  const fullSteps = Math.min(80, Math.floor(age / RIBBON_STEP_DT));
  for (let s = 0; s < fullSteps; ++s) {
    advance(RIBBON_STEP_DT);
    if (t >= oldestAge - RIBBON_STEP_DT * 1.5) {
      historyT.push(t);
      history.push({ x, y, vx, vy });
    }
  }
  const remDt = age - t;
  if (remDt > 1e-6) {
    advance(remDt);
    historyT.push(age);
    history.push({ x, y, vx, vy });
  }

  const samples: RibbonSample[] = [];
  const sampleDt = span / RIBBON_SEGMENTS;
  let cursor = 0;
  for (let i = 0; i <= RIBBON_SEGMENTS; ++i) {
    if (i === RIBBON_SEGMENTS) {
      samples.push({ x, y, vx, vy });
      break;
    }
    const targetT = oldestAge + i * sampleDt;
    while (cursor + 1 < historyT.length - 1 && historyT[cursor + 1]! < targetT) {
      cursor += 1;
    }
    const t0 = historyT[cursor]!;
    const t1 = historyT[cursor + 1] ?? t0;
    const s0 = history[cursor]!;
    const s1 = history[cursor + 1] ?? s0;
    const f = t1 > t0 + 1e-7 ? Math.min(1, Math.max(0, (targetT - t0) / (t1 - t0))) : 0;
    samples.push({
      x: s0.x + (s1.x - s0.x) * f,
      y: s0.y + (s1.y - s0.y) * f,
      vx: s0.vx + (s1.vx - s0.vx) * f,
      vy: s0.vy + (s1.vy - s0.vy) * f,
    });
  }
  return samples;
}

function smoothUnit(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return u * u * (3 - 2 * u);
}

function ribbonSway(age: number, amplitude: number, frequency: number, phase: number): number {
  const wave = age * frequency;
  return amplitude * (Math.sin(wave + phase) - Math.sin(phase) +
    0.19 * (Math.sin(wave * 2.6 - phase) + Math.sin(phase))) * smoothUnit(age / 0.26);
}

export interface ParticleSimConfig {
  style: ParticleStyle;
  overlayStyle?: typeof OVERLAY_STYLES[number];
  maxParticles: number;
  particlesPerTrigger: number;
  velocityResponsive: boolean;
  lifeSeconds: readonly [min: number, max: number];
  size: readonly [min: number, max: number];
  speed: readonly [min: number, max: number];
  /** Vertical acceleration in canvas units per second squared. */
  gravity: number;
  /** Exponential drag coefficient per second. */
  damping: number;
  /** Curl-noise turbulence strength for fluid stardust & streamlines (0 = calm rise, 1 = silky folds). */
  turbulence?: number;
  /** Spatial scale multiplier for curl-noise vortices in fluid stardust & streamlines. */
  swirlScale?: number;
  /** Internal canvas-to-1080p scale factor so curl fields remain resolution-independent. */
  logicalScale?: number;
}

export interface ParticleSystemState {
  readonly rng: SeededRng;
  readonly particles: ParticleInstance[];
}

export function createParticleSystemState(seed: number): ParticleSystemState {
  return { rng: createSeededRng(seed), particles: [] };
}

export function stepParticles(
  state: ParticleSystemState,
  dtSeconds: number,
  triggers: readonly ParticleTrigger[],
  config: ParticleSimConfig,
): void {
  if (!Number.isFinite(dtSeconds) || dtSeconds < 0) {
    throw new RangeError('Particle time steps must be finite and nonnegative');
  }

  const { particles, rng } = state;
  const drag = Math.exp(-config.damping * dtSeconds);
  const gravityStep = config.gravity * dtSeconds;
  let aliveCount = 0;
  for (const particle of particles) {
    particle.life -= dtSeconds;
    if (particle.life <= 0) continue;

    particle.vx *= drag;
    particle.vy = particle.vy * drag + gravityStep;
    particle.x += particle.vx * dtSeconds;
    particle.y += particle.vy * dtSeconds;
    particle.alpha = particle.life / particle.maxLife;
    particles[aliveCount] = particle;
    aliveCount += 1;
  }
  particles.length = aliveCount;

  const capacity = Math.max(0, Math.floor(config.maxParticles));
  for (const trigger of triggers) {
    const velocityScale = config.velocityResponsive ? Math.min(127, Math.max(0, trigger.velocity)) / 127 : 1;
    const count = Math.min(capacity - particles.length, Math.round(config.particlesPerTrigger * velocityScale));

    // Triggers belong to the current timestamp, so new particles start at full life.
    for (let index = 0; index < count; index += 1) {
      const angle = rng.nextRange(-Math.PI, 0);
      const speed = rng.nextRange(...config.speed);
      const life = rng.nextRange(...config.lifeSeconds);
      particles.push({
        x: trigger.x,
        y: trigger.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life,
        maxLife: life,
        size: rng.nextRange(...config.size),
        colorIndex: trigger.colorIndex,
        alpha: 1,
      });
    }
  }
}

function hashTriggerSeed(baseSeed: number, trigger: TimedParticleTrigger): number {
  let h = (baseSeed ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (trigger.triggerSeed >>> 0), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (Math.round(trigger.timeSec * 1000) >>> 0), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export function getParticleMaxLifeSeconds(config: ParticleSimConfig): number {
  if (config.overlayStyle && config.overlayStyle !== 'off' && !usesStardustEmitters(config.style)) {
    const single = { ...config, overlayStyle: 'off' as const };
    return Math.max(getParticleMaxLifeSeconds(single), getParticleMaxLifeSeconds({ ...single, style: config.overlayStyle }));
  }
  const index = PARTICLE_STYLES.indexOf(config.style) - 1;
  // Mist is the longest-lived particle in the original mixed effect.
  return config.lifeSeconds[1] * PROFILES[index < 0 ? 3 : index]!.life;
}

/**
 * Writes adjacent tapered strip quads with shared endpoint normals. Ribbon instances
 * reuse the sprite's 12 floats: start center/side, RGB/negative packed energy,
 * end center/side. The two 12-bit energies fit exactly in an f32.
 */
export function stageParticleRibbon(
  staging: Float32Array,
  instanceCount: number,
  maxInstances: number,
  particle: ParticleInstance,
  color: readonly [number, number, number, number?],
  clip?: { left: number; top: number; right: number; bottom: number },
): number {
  const path = particle.ribbon;
  if (!path || path.age <= 0 || particle.alpha <= 0 || path.points.length < 2 || instanceCount >= maxInstances) {
    return instanceCount;
  }
  const radius = particle.size;
  const energyScale = particle.alpha * (particle.emissive ?? 1) * 0.68;
  const segments = path.points.length - 1;
  let arcLength = 0;
  for (let i = 1; i <= segments; ++i) {
    const a = path.points[i - 1]!;
    const b = path.points[i]!;
    arcLength += Math.hypot(b.x - a.x, b.y - a.y);
  }
  const maxAspectWidth = arcLength * 0.072;
  let lastX = 0;
  let lastY = 0;
  let lastSideX = 0;
  let lastSideY = 0;
  let lastEnergy = 0;
  for (let i = 0; i <= segments; ++i) {
    const pt = path.points[i]!;
    const prev = path.points[Math.max(0, i - 1)]!;
    const next = path.points[Math.min(segments, i + 1)]!;
    let tx = next.x - prev.x;
    let ty = next.y - prev.y;
    let tLen = Math.hypot(tx, ty);
    if (tLen <= 1e-5) {
      tx = pt.vx;
      ty = pt.vy;
      tLen = Math.hypot(tx, ty);
    }
    const speed = Math.hypot(pt.vx, pt.vy);
    const along = i / segments;
    // Double-tapered aerodynamic spindle: thickest and brightest in the mid-belly (~0.54),
    // pinching to a razor-sharp leading needle and a long, dramatically fading trailing wake.
    const peak = 0.54;
    let widthEnv: number;
    let energyEnv: number;
    if (along <= peak) {
      const u = along / peak;
      widthEnv = Math.pow(u, 1.15);
      energyEnv = Math.pow(u, 2.15);
    } else {
      const v = (1 - along) / (1 - peak);
      widthEnv = Math.pow(v, 1.25);
      energyEnv = Math.pow(v, 1.65);
    }
    const speedFactor = Math.min(1, speed / Math.max(1, radius * 16));
    const rawWidth = radius * (0.10 + 1.22 * widthEnv) * (0.72 + 0.28 * speedFactor);
    const width = Math.min(rawWidth, maxAspectWidth * (0.12 + 0.88 * widthEnv));
    const sideX = tLen > 1e-5 ? (-ty / tLen) * width : 0;
    const sideY = tLen > 1e-5 ? (tx / tLen) * width : 0;
    const shimmer = 0.90 + 0.10 * Math.cos(path.age * 22 + path.phase + along * 4.5);
    const energy = Math.round(4095 * Math.min(1, energyScale * energyEnv * shimmer));
    if (i > 0 && (lastEnergy || energy) && (pt.x !== lastX || pt.y !== lastY) && (!clip || !(
      Math.max(lastX + Math.abs(lastSideX), pt.x + Math.abs(sideX)) <= clip.left ||
      Math.min(lastX - Math.abs(lastSideX), pt.x - Math.abs(sideX)) >= clip.right ||
      Math.max(lastY + Math.abs(lastSideY), pt.y + Math.abs(sideY)) <= clip.top ||
      Math.min(lastY - Math.abs(lastSideY), pt.y - Math.abs(sideY)) >= clip.bottom
    ))) {
      const o = instanceCount++ * PARTICLE_FLOATS_PER_INSTANCE;
      staging[o] = lastX;
      staging[o + 1] = lastY;
      staging[o + 2] = lastSideX;
      staging[o + 3] = lastSideY;
      staging[o + 4] = color[0];
      staging[o + 5] = color[1];
      staging[o + 6] = color[2];
      staging[o + 7] = -(1 + lastEnergy * 4096 + energy);
      staging[o + 8] = pt.x;
      staging[o + 9] = pt.y;
      staging[o + 10] = sideX;
      staging[o + 11] = sideY;
      if (instanceCount >= maxInstances) break;
    }
    lastX = pt.x;
    lastY = pt.y;
    lastSideX = sideX;
    lastSideY = sideY;
    lastEnergy = energy;
  }
  return instanceCount;
}

function ribbonSwayVelocity(age: number, amplitude: number, frequency: number, phase: number): number {
  const u = Math.min(1, age / 0.26);
  const wave = age * frequency;
  const displacement = Math.sin(wave + phase) - Math.sin(phase) +
    0.19 * (Math.sin(wave * 2.6 - phase) + Math.sin(phase));
  const slope = frequency * (Math.cos(wave + phase) + 0.494 * Math.cos(wave * 2.6 - phase));
  return amplitude * (slope * smoothUnit(u) + displacement * 6 * u * (1 - u) / 0.26);
}

/**
 * Evaluates all living particles at `currentTimeSec` purely from timed note
 * triggers, making seek, continuous playback, and offline export bit-identical (VIS-06).
 */
export function evaluateDeterministicParticlesAt(
  triggers: readonly TimedParticleTrigger[],
  currentTimeSec: number,
  seed: number,
  config: ParticleSimConfig,
): ParticleInstance[] {
  const capacity = Math.max(0, Math.floor(config.maxParticles));
  if (capacity === 0 || triggers.length === 0) {
    return [];
  }

  if (config.overlayStyle && config.overlayStyle !== 'off' && !usesStardustEmitters(config.style) && capacity > 1) {
    // Stage the accent first so long ribbon meshes cannot crowd it out.
    const budget = Math.max(1, Math.floor(capacity / 3));
    const accent = evaluateDeterministicParticlesAt(triggers, currentTimeSec, seed ^ 0x6d2b79f5, {
      ...config, style: config.overlayStyle, overlayStyle: 'off', maxParticles: budget,
      particlesPerTrigger: config.particlesPerTrigger / 3,
    });
    const main = evaluateDeterministicParticlesAt(triggers, currentTimeSec, seed, {
      ...config, overlayStyle: 'off', maxParticles: capacity - accent.length,
    });
    return accent.concat(main);
  }
  const ordered = [...triggers].sort(
    (a, b) => a.timeSec - b.timeSec || a.triggerSeed - b.triggerSeed,
  );
  const particles: ParticleInstance[] = [];
  const damping = Math.max(0, config.damping);
  const invDamping = damping > 1e-5 ? 1 / damping : 0;
  const gravity = config.gravity;
  const selectedStyle = PARTICLE_STYLES.indexOf(config.style) - 1;
  const maxAge = getParticleMaxLifeSeconds(config);

  // Retain the most recent living particles without allocating an unbounded array for chords.
  let nextSlot = 0;
  let ribbonStrikes = 0;
  let ribbonHolds = 0;
  for (let j = 0; j < ordered.length; ++j) {
    // Give new strikes room to show even when a sustained chord has a full wake.
    const trigger = ordered[selectedStyle === 5 ? ordered.length - 1 - j : j]!;
    const age = currentTimeSec - trigger.timeSec;
    if (!Number.isFinite(age) || age < 0 || age >= maxAge) {
      continue;
    }

    const velocityScale = config.velocityResponsive
      ? Math.min(127, Math.max(0, trigger.velocity)) / 127
      : 1;
    const density = trigger.densityScale ?? 1;
    const held = trigger.densityScale !== undefined;
    const seedForStrike = hashTriggerSeed(seed, trigger);
    let count = Math.max(0, Math.round(config.particlesPerTrigger * (0.21 + velocityScale * 0.79) * density));
    if (selectedStyle === 5) {
      if (particles.length >= capacity || (ribbonStrikes >= RIBBON_STRIKE_CAP && ribbonHolds >= RIBBON_HOLD_CAP)) break;
      const remaining = held ? RIBBON_HOLD_CAP - ribbonHolds : RIBBON_STRIKE_CAP - ribbonStrikes;
      if (remaining <= 0 || config.particlesPerTrigger <= 0 || density <= 0) continue;
      // Held ticks are much more frequent than onsets. Take a seeded subset,
      // proportional to stream strength, rather than growing a wall of streamlines.
      if (held && (seedForStrike & 0xffff) / 65536 >= density * (0.24 + velocityScale * 0.34)) continue;
      const strikeWanted = config.particlesPerTrigger <= 1
        ? 1
        : Math.max(1, Math.min(4, Math.round((0.7 + count * 0.13) * (0.65 + 0.55 * velocityScale))));
      count = Math.min(remaining, capacity - particles.length, held ? 1 : strikeWanted);
    }
    if (count === 0) continue;

    const rng = createSeededRng(seedForStrike);
    const drag = invDamping ? Math.exp(-damping * age) : 1;
    const travel = invDamping ? -Math.expm1(-damping * age) * invDamping : age;
    const impact = 0.46 + 0.54 * Math.pow(velocityScale, 1.25);
    const logicalScale = Math.max(0.001, config.logicalScale ?? 1);
    const turbulence = config.turbulence ?? 1;
    const swirlScale = config.swirlScale ?? 1;

    for (let i = 0; i < count; i++) {
      const styleRoll = rng.nextFloat();
      const style = selectedStyle < 0
        ? (styleRoll < 0.38 ? 0 : styleRoll < 0.7 ? 1 : styleRoll < 0.85 ? 2 : 3)
        : selectedStyle;
      const profile = PROFILES[style]!;
      // In the mixed effect the initial sparks fan out, then the held stream
      // narrows to slower grains. Keep the same RNG draws at every timestamp.
      const stream = selectedStyle < 0 && held;
      const spread = profile.spread * (stream ? 0.52 : 1);
      const angle = rng.nextRange(-Math.PI * (0.5 + spread), -Math.PI * (0.5 - spread));
      const speedMul = rng.nextRange(...profile.speed);
      const speed = rng.nextRange(...config.speed) * speedMul * impact * (stream ? 0.64 : 1);
      const maxLife = rng.nextRange(...config.lifeSeconds) * profile.life;
      const size = rng.nextRange(...config.size) * (0.46 + impact * 0.54) * profile.size * (stream && style !== 3 ? 0.72 : 1);
      const swayAmp = speed * rng.nextRange(...profile.sway);
      const swayFreq = rng.nextRange(...profile.frequency);
      const swayPhase = rng.nextRange(0, Math.PI * 2);
      const twinkleFreq = rng.nextRange(5.5, 13.0);

      if (age >= maxLife) {
        continue;
      }

      const vx0 = Math.cos(angle) * speed;
      const vy0 = Math.sin(angle) * speed;
      const lift = gravity * profile.gravity;
      let x: number;
      let y: number;
      let vx: number;
      let vy: number;
      let ribbonData: ParticleRibbon | undefined;
      if (style === 5) {
        const startOffsetX = i === 0 ? 0 : (rng.nextFloat() - 0.5) * 14 * logicalScale;
        const points = integrateAerodynamicRibbon(
          trigger.x + startOffsetX,
          trigger.y,
          vx0,
          vy0,
          trigger.timeSec,
          age,
          maxLife,
          damping,
          lift,
          turbulence,
          swirlScale,
          logicalScale,
          seed,
        );
        const head = points[points.length - 1]!;
        x = head.x;
        y = head.y;
        vx = head.vx;
        vy = head.vy;
        ribbonData = { age, phase: swayPhase, points };
      } else {
        y = trigger.y + vy0 * travel +
          (invDamping ? lift * invDamping * (age - travel) : 0.5 * lift * age * age);
        vy = vy0 * drag + lift * travel;
        x = trigger.x + vx0 * travel + ribbonSway(age, swayAmp, swayFreq, swayPhase);
        vx = vx0 * drag + ribbonSwayVelocity(age, swayAmp, swayFreq, swayPhase);
      }

      const life = maxLife - age;
      const progress = age / maxLife;
      const envelope = style === 0
        ? smoothUnit((1 - progress) / 0.82) * Math.exp(-progress * 2.2)
        : style === 5
          ? Math.pow(Math.max(0, 1 - progress), 1.6)
          : smoothUnit((1 - progress) / 0.75);
      const attack = smoothUnit(age / Math.min(maxLife * 0.35, profile.attack));
      let twinkle = 1;
      if (style === 1 || style === 2) {
        const pulse = 0.5 + 0.5 * Math.sin(age * twinkleFreq + swayPhase);
        twinkle = style === 2 ? 0.28 + 1.35 * pulse ** 4 : 0.32 + 0.68 * pulse;
      } else if (style === 6) {
        twinkle = (1 - progress) * (0.83 + 0.17 * Math.sin(age * twinkleFreq * 2 + swayPhase));
      } else if (style === 7) {
        // Each mote lights up at its own phase, without a shared flash across a chord.
        twinkle = 0.08 + 0.92 * Math.pow(0.5 + 0.5 * Math.sin(age * twinkleFreq * 0.65 + swayPhase), 3);
      }
      if (style === 5) {
        if (held) ++ribbonHolds;
        else ++ribbonStrikes;
      }

      particles[nextSlot] = {
        x,
        y,
        vx,
        vy,
        life,
        maxLife,
        size: style === 3 ? size * (0.65 + 0.8 * smoothUnit(progress)) : size,
        colorIndex: trigger.colorIndex,
        alpha: attack * envelope * (0.25 + 0.75 * Math.pow(velocityScale, 1.4)) * (held ? 0.68 : 1),
        emissive: profile.emissive * (0.52 + 0.48 * velocityScale),
        style,
        twinkle,
        ...(trigger.customColor ? { customColor: trigger.customColor } : {}),
        ...(ribbonData ? { ribbon: ribbonData } : {}),
      };
      nextSlot = (nextSlot + 1) % capacity;
    }
  }
  return particles.length === capacity && nextSlot > 0
    ? particles.slice(nextSlot).concat(particles.slice(0, nextSlot))
    : particles;
}

/**
 * Computes linear light modulation from MIDI note velocity.
 * At `amount = 1`, matches the reference `0.16 + 1.96 * v^1.65` curve;
 * `amount < 1` softens contrast toward 1.0 and `amount > 1` amplifies dynamic contrast
 * while staying strictly positive across all velocities.
 */
export function computeNoteVelocityScale(
  velocity: number,
  responsive: boolean,
  amount = 1,
): number {
  const clampedAmount = Math.max(0, Math.min(2, Number.isFinite(amount) ? amount : 1));
  if (!responsive || clampedAmount <= 0) return 1;
  const v = Math.max(0, Math.min(127, velocity)) / 127;
  const baseScale = 0.16 + 1.96 * Math.pow(v, 1.65);
  return clampedAmount === 1 ? baseScale : Math.pow(baseScale, clampedAmount);
}

/**
 * Returns the black-key darkening factor in `[0, 0.85]` (`0` = no darkening, `0.22` = default 22% darker).
 */
export function computeBlackKeyDarkenFactor(
  isBlack: boolean,
  darkenEnabled: boolean,
  darkenAmount: number,
): number {
  if (!isBlack || !darkenEnabled) return 0;
  return Math.max(0, Math.min(0.85, Number.isFinite(darkenAmount) ? darkenAmount : 0.22));
}
