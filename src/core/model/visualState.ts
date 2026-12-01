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
}

export interface ParticleTrigger {
  x: number;
  y: number;
  /** MIDI note velocity in the range 0–127. */
  velocity: number;
  colorIndex: number;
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
