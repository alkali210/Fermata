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
  style?: number;
  twinkle?: number;
  customColor?: readonly [number, number, number];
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

export interface ParticleSimConfig {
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
  const k = Math.max(0, config.damping);
  const g = config.gravity;

  for (const trigger of ordered) {
    const age = currentTimeSec - trigger.timeSec;
    if (!Number.isFinite(age) || age < 0 || age > config.lifeSeconds[1] + 1e-6) {
      continue;
    }

    const rng = createSeededRng(hashTriggerSeed(seed, trigger));
    const velocityScale = config.velocityResponsive
      ? Math.min(127, Math.max(0, trigger.velocity)) / 127
      : 1;
    const density = trigger.densityScale ?? 1;
    const count = Math.max(0, Math.round(config.particlesPerTrigger * velocityScale * density));

    for (let i = 0; i < count; i++) {
      const styleRoll = rng.nextFloat();
      const style = styleRoll < 0.38 ? 0 : styleRoll < 0.7 ? 1 : styleRoll < 0.85 ? 2 : 3;
      const angle =
        style === 0
          ? rng.nextRange(-Math.PI * 0.86, -Math.PI * 0.14)
          : rng.nextRange(-Math.PI * 0.76, -Math.PI * 0.24);
      const speedMul =
        style === 0
          ? rng.nextRange(1.15, 1.55)
          : style === 3
            ? rng.nextRange(0.45, 0.75)
            : rng.nextRange(0.75, 1.15);
      const speed = rng.nextRange(...config.speed) * speedMul;
      const lifeMul = style === 3 ? 1.2 : style === 0 ? 0.82 : 1.0;
      const maxLife = rng.nextRange(...config.lifeSeconds) * lifeMul;
      const size = rng.nextRange(...config.size);
      const swayAmp =
        style === 3 ? rng.nextRange(14, 38) : style === 0 ? rng.nextRange(5, 16) : rng.nextRange(10, 30);
      const swayFreq = rng.nextRange(2.2, 5.8);
      const swayPhase = rng.nextRange(0, Math.PI * 2);
      const twinkleFreq = rng.nextRange(4.5, 11.0);

      if (age >= maxLife) {
        continue;
      }

      const vx0 = Math.cos(angle) * speed;
      const vy0 = Math.sin(angle) * speed;

      let x: number;
      let y: number;
      let vx: number;
      let vy: number;

      if (k > 1e-5) {
        const expDamp = Math.exp(-k * age);
        const invK = 1 / k;
        const vTerm = g * invK;
        vx = vx0 * expDamp;
        vy = vTerm + (vy0 - vTerm) * expDamp;
        x = trigger.x + vx0 * (1 - expDamp) * invK;
        y = trigger.y + vTerm * age + (vy0 - vTerm) * (1 - expDamp) * invK;
      } else {
        vx = vx0;
        vy = vy0 + g * age;
        x = trigger.x + vx0 * age;
        y = trigger.y + vy0 * age + 0.5 * g * age * age;
      }

      // Multi-harmonic curl sway while rising
      const swayEnv = Math.min(1, age * 2.5);
      const disp =
        (Math.sin(age * swayFreq + swayPhase) +
          0.4 * Math.sin(age * swayFreq * 1.9 + swayPhase * 1.7)) *
        swayAmp *
        swayEnv;
      const swayDeriv =
        (swayFreq * Math.cos(age * swayFreq + swayPhase) +
          0.4 * swayFreq * 1.9 * Math.cos(age * swayFreq * 1.9 + swayPhase * 1.7)) *
        swayAmp *
        swayEnv;
      x += disp;
      vx += swayDeriv * 0.35;

      const life = maxLife - age;
      const lifeRatio = Math.max(0, Math.min(1, life / Math.max(1e-5, maxLife)));
      const fadeIn = Math.min(1, age / 0.03);
      const fadeOut = lifeRatio * lifeRatio * (3 - 2 * lifeRatio);
      const twinkle = style === 0 || style === 3 ? 1 : 0.6 + 0.4 * Math.sin(age * twinkleFreq + swayPhase);

      particles.push({
        x,
        y,
        vx,
        vy,
        life,
        maxLife,
        size,
        colorIndex: trigger.colorIndex,
        alpha: Math.max(0, Math.min(1, fadeIn * fadeOut)),
        style,
        twinkle,
        ...(trigger.customColor ? { customColor: trigger.customColor } : {}),
      });
    }
  }

  if (particles.length > capacity) {
    return particles.slice(particles.length - capacity);
  }
  return particles;
}
