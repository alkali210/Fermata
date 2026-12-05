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
  'mixed', 'spark', 'bokeh', 'glint', 'mist', 'comet', 'ribbon', 'cinder', 'firefly', 'stardust',
] as const;
type ParticleStyle = (typeof PARTICLE_STYLES)[number];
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
  { spread: 0.14, speed: [0.78, 1.18], life: 1.35, size: 0.82, sway: [0.13, 0.25], frequency: [3.6, 5.4], gravity: 1, attack: 0.09, emissive: 2.5 }, // Ribbon
  { spread: 0.39, speed: [0.8, 1.72], life: 0.9, size: 0.72, sway: [0.04, 0.15], frequency: [4.4, 7.5], gravity: 0.44, attack: 0.018, emissive: 2.35 }, // Cinder
  { spread: 0.26, speed: [0.24, 0.65], life: 1.42, size: 1.05, sway: [0.17, 0.40], frequency: [2.9, 5.4], gravity: 0.13, attack: 0.16, emissive: 2.1 }, // Firefly
  { spread: 0.14, speed: [0.45, 1.15], life: 1.65, size: 0.42, sway: [0.15, 0.32], frequency: [2.4, 4.2], gravity: 0.65, attack: 0.045, emissive: 1.9 }, // Stardust
];
export const PARTICLE_FLOATS_PER_INSTANCE = 12;
const RIBBON_STRIKE_CAP = 28;
const RIBBON_HOLD_CAP = 8;
const RIBBON_SEGMENTS = 12;

interface ParticleRibbon {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  invDamping: number;
  gravity: number;
  swayAmplitude: number;
  swayFrequency: number;
  swayPhase: number;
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
  /** Curl-noise turbulence strength for fluid stardust (0 = calm rise, 1 = silky folds). */
  turbulence?: number;
  /** Spatial scale multiplier for curl-noise vortices in fluid stardust. */
  swirlScale?: number;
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
  if (!path || path.age <= 0 || particle.alpha <= 0 || instanceCount >= maxInstances) return instanceCount;
  const span = Math.min(path.age, Math.min(0.58, particle.maxLife * 0.48));
  const dt = span / RIBBON_SEGMENTS;
  const radius = particle.size;
  const energyScale = particle.alpha * (particle.emissive ?? 1) * 0.34;
  const oldestAge = path.age - span;
  const d = path.invDamping;
  let lastX = 0;
  let lastY = 0;
  let lastSideX = 0;
  let lastSideY = 0;
  let lastEnergy = 0;
  for (let i = 0; i <= RIBBON_SEGMENTS; ++i) {
    const age = oldestAge + i * dt;
    const drag = d ? Math.exp(-age / d) : 1;
    const travel = d ? -Math.expm1(-age / d) * d : age;
    const drop = d ? path.gravity * d * (age - travel) : 0.5 * path.gravity * age * age;
    const x = path.x + path.vx * travel +
      ribbonSway(age, path.swayAmplitude, path.swayFrequency, path.swayPhase);
    const y = path.y + path.vy * travel + drop;
    const vx = path.vx * drag + ribbonSwayVelocity(age, path.swayAmplitude, path.swayFrequency, path.swayPhase);
    const vy = path.vy * drag + path.gravity * travel;
    const speed = Math.hypot(vx, vy);
    const along = i / RIBBON_SEGMENTS;
    const taper = smoothUnit(along / 0.55);
    const tip = smoothUnit((1 - along) / 0.16);
    const width = Math.min(radius * 1.65, span * speed * 0.18) * Math.sqrt(taper) * (0.28 + 0.72 * tip);
    const sideX = speed > 0 ? -vy / speed * width : 0;
    const sideY = speed > 0 ? vx / speed * width : 0;
    const shimmer = 0.86 + 0.14 * Math.cos(age * 27 + path.swayPhase);
    const energy = Math.round(4095 * Math.min(1, energyScale * taper * tip * shimmer));
    if (i > 0 && (lastEnergy || energy) && (x !== lastX || y !== lastY) && (!clip || !(
      Math.max(lastX + Math.abs(lastSideX), x + Math.abs(sideX)) <= clip.left ||
      Math.min(lastX - Math.abs(lastSideX), x - Math.abs(sideX)) >= clip.right ||
      Math.max(lastY + Math.abs(lastSideY), y + Math.abs(sideY)) <= clip.top ||
      Math.min(lastY - Math.abs(lastSideY), y - Math.abs(sideY)) >= clip.bottom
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
      staging[o + 8] = x;
      staging[o + 9] = y;
      staging[o + 10] = sideX;
      staging[o + 11] = sideY;
      if (instanceCount >= maxInstances) break;
    }
    lastX = x;
    lastY = y;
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

  const ordered = [...triggers].sort(
    (a, b) => a.timeSec - b.timeSec || a.triggerSeed - b.triggerSeed,
  );
  const particles: ParticleInstance[] = [];
  const damping = Math.max(0, config.damping);
  const invDamping = damping > 1e-5 ? 1 / damping : 0;
  const gravity = config.gravity;
  const selectedStyle = PARTICLE_STYLES.indexOf(config.style) - 1;
  const maxAge = getParticleMaxLifeSeconds(config);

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
      // proportional to stream strength, rather than growing a wall of ribbons.
      if (held && (seedForStrike & 0xffff) / 65536 >= density * (0.13 + velocityScale * 0.23)) continue;
      count = Math.min(remaining, capacity - particles.length, held ? 1 : velocityScale > 0.8 && count >= 12 ? 2 : 1);
    }
    if (count === 0) continue;

    const rng = createSeededRng(seedForStrike);
    const drag = invDamping ? Math.exp(-damping * age) : 1;
    const travel = invDamping ? -Math.expm1(-damping * age) * invDamping : age;
    const impact = 0.46 + 0.54 * Math.pow(velocityScale, 1.25);

    for (let i = 0; i < count; i++) {
      const styleRoll = rng.nextFloat();
      const style = selectedStyle < 0
        ? (styleRoll < 0.38 ? 0 : styleRoll < 0.7 ? 1 : styleRoll < 0.85 ? 2 : 3)
        : selectedStyle;
      const profile = PROFILES[style]!;
      const angle = rng.nextRange(-Math.PI * (0.5 + profile.spread), -Math.PI * (0.5 - profile.spread));
      const speedMul = rng.nextRange(...profile.speed);
      const speed = rng.nextRange(...config.speed) * speedMul * impact;
      const maxLife = rng.nextRange(...config.lifeSeconds) * profile.life;
      const size = rng.nextRange(...config.size) * (0.46 + impact * 0.54) * profile.size;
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
      const y = trigger.y + vy0 * travel +
        (invDamping ? lift * invDamping * (age - travel) : 0.5 * lift * age * age);
      const vy = vy0 * drag + lift * travel;
      const x = trigger.x + vx0 * travel + ribbonSway(age, swayAmp, swayFreq, swayPhase);
      const vx = vx0 * drag + ribbonSwayVelocity(age, swayAmp, swayFreq, swayPhase);

      const life = maxLife - age;
      const progress = age / maxLife;
      const envelope = style === 0
        ? smoothUnit((1 - progress) / 0.82) * Math.exp(-progress * 2.2)
        : smoothUnit((1 - progress) / (style === 5 ? 0.58 : 0.75));
      const attack = smoothUnit(age / Math.min(maxLife * 0.35, profile.attack));
      let twinkle = 1;
      if (style === 1 || style === 2) {
        twinkle = 0.66 + 0.34 * Math.sin(age * twinkleFreq + swayPhase);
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

      particles.push({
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
        ...(style === 5 ? { ribbon: {
          x: trigger.x, y: trigger.y, vx: vx0, vy: vy0, age, invDamping, gravity: lift,
          swayAmplitude: swayAmp, swayFrequency: swayFreq, swayPhase,
        } } : {}),
      });
    }
  }

  if (particles.length > capacity) {
    return particles.slice(particles.length - capacity);
  }
  return particles;
}
