struct StardustUniforms {
  stage: vec4f,      // viewportW, viewportH, uiScale, nowSec
  clip: vec4f,       // waterfallClip: left, top, right, bottom (canvas px)
  lifeSize: vec4f,   // minLife, maxLife, minSizeLogical, maxSizeLogical
  kinematics: vec4f, // minSpeedLogical, maxSpeedLogical, gravityLogical, damping
  fluid: vec4f,      // turbulence, swirlScale, evolveSpeed, _pad
  counts: vec4u,     // emitterCount, baseSeed, _pad0, _pad1
};

struct StardustEmitter {
  geom: vec4f,       // keyCenterX, spawnY, keyWidth, startSec (canvas px / sec)
  motion: vec4f,     // holdSpacingSec, velocityGain, endSec, holdIndexStartF
  color: vec4f,      // linear r, g, b, onsetBurstSpanSec
  span: vec4u,       // firstInstance, instanceCount, onsetCount, seed
};

@group(0) @binding(0) var<uniform> uDust: StardustUniforms;
@group(0) @binding(1) var<storage, read> emitters: array<StardustEmitter>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localUv: vec2f,
  @location(1) colorAlpha: vec4f,
  @location(2) @interpolate(flat) heat: f32,
  @location(3) @interpolate(flat) isMist: f32,
};

fn hashU32(x: u32) -> u32 {
  var h = x;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

fn rand01(seed: u32, channel: u32) -> f32 {
  let h = hashU32(seed ^ (channel * 0x9e3779b9u + 0x243f6a88u));
  return f32(h >> 8u) * (1.0 / 16777216.0);
}

fn cellHash(ix: i32, iy: i32, it: i32, baseSeed: u32) -> f32 {
  let ux = bitcast<u32>(ix);
  let uy = bitcast<u32>(iy);
  let ut = bitcast<u32>(it);
  let h = hashU32(ux * 374761393u + uy * 668265263u + ut * 2147483647u + baseSeed * 1597334677u);
  return f32(h >> 8u) * (1.0 / 16777216.0) - 0.5;
}

// Analytical C2-continuous 2D quintic value noise derivative in grid coordinates: (dPsi/dx, dPsi/dy).
fn noiseGradSlice(p: vec2f, slice: i32, baseSeed: u32) -> vec2f {
  let i = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let du = 30.0 * f * f * (f * (f - 2.0) + 1.0);

  let a = cellHash(i.x, i.y, slice, baseSeed);
  let b = cellHash(i.x + 1, i.y, slice, baseSeed);
  let c = cellHash(i.x, i.y + 1, slice, baseSeed);
  let d = cellHash(i.x + 1, i.y + 1, slice, baseSeed);

  let k1 = b - a;
  let k2 = c - a;
  let k3 = a - b - c + d;
  return vec2f(
    du.x * (k1 + k3 * u.y),
    du.y * (k2 + k3 * u.x),
  );
}

fn noiseGrad2D(p: vec2f, t: f32, baseSeed: u32) -> vec2f {
  let ti = i32(floor(t));
  let ft = fract(t);
  let wt = ft * ft * ft * (ft * (ft * 6.0 - 15.0) + 10.0);
  let g0 = noiseGradSlice(p, ti, baseSeed);
  let g1 = noiseGradSlice(p, ti + 1, baseSeed);
  return mix(g0, g1, wt);
}

// Divergence-free 2D curl velocity field built from two octaves of evolving C2 noise.
fn curlField(posLogical: vec2f, simTime: f32, swirlScale: f32, baseSeed: u32) -> vec2f {
  let invPeriod = 1.0 / max(36.0, 145.0 * swirlScale);
  let p1 = posLogical * invPeriod + vec2f(0.0, simTime * 0.28);
  let g1 = noiseGrad2D(p1, simTime * 0.38, baseSeed);

  let p2 = posLogical * (invPeriod * 2.25) + vec2f(simTime * 0.21 + 13.7, simTime * 0.42 - 7.3);
  let g2 = noiseGrad2D(p2, simTime * 0.62 + 11.0, baseSeed ^ 0x517cc1b7u);

  let g = g1 + g2 * 0.48;
  return vec2f(g.y, -g.x);
}

fn smoothUnit(x: f32) -> f32 {
  let u = clamp(x, 0.0, 1.0);
  return u * u * (3.0 - 2.0 * u);
}

@vertex
fn vsMain(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  var out: VsOut;
  out.pos = vec4f(2.0, 2.0, 0.0, 1.0);
  out.localUv = vec2f(0.0);
  out.colorAlpha = vec4f(0.0);
  out.heat = 0.0;
  out.isMist = 0.0;

  if (uDust.counts.x == 0u) {
    return out;
  }

  // Binary search the active emitter span containing `iid`.
  var lo = 0u;
  var hi = uDust.counts.x - 1u;
  while (lo < hi) {
    let mid = (lo + hi + 1u) >> 1u;
    if (emitters[mid].span.x <= iid) {
      lo = mid;
    } else {
      hi = mid - 1u;
    }
  }
  let em = emitters[lo];
  let localId = iid - em.span.x;
  if (localId >= em.span.y) {
    return out;
  }

  let isOnset = localId < em.span.z;
  let k = select(u32(em.motion.w) + (localId - em.span.z), localId, isOnset);
  let baseSeed = uDust.counts.y;
  let pSeed = hashU32(em.span.w ^ (k * 0x9e3779b9u) ^ (baseSeed * 0x85ebca6bu) ^ select(0u, 0x80000000u, isOnset));

  var spawnTime: f32;
  if (isOnset) {
    spawnTime = em.geom.w + rand01(pSeed, 0u) * em.color.w;
  } else {
    spawnTime = min(em.motion.z, em.geom.w + (f32(k) + rand01(pSeed, 0u)) * em.motion.x);
  }

  let age = uDust.stage.w - spawnTime;
  let lifeMul = select(1.48, 1.65, isOnset);
  let maxLife = mix(uDust.lifeSize.x, uDust.lifeSize.y, 0.35 + 0.65 * rand01(pSeed, 1u)) * lifeMul;
  if (age < 0.0 || age >= maxLife || maxLife <= 0.001) {
    return out;
  }

  let uiScale = max(0.001, uDust.stage.z);
  let keyWidthLogical = em.geom.z / uiScale;
  // A small fraction of instances form a subtle volumetric mist halo enveloping the curl plume.
  // Keep onset mist sparse so rapid key strikes create an ethereal haze instead of a bright white orb.
  let isMist = rand01(pSeed, 13u) < select(0.068, 0.024, isOnset);
  // Most grains form a coherent silk sheet across the key width; a smaller fraction scatters as dust.
  let isScatter = !isMist && (rand01(pSeed, 12u) > 0.72);
  // Two fine branches peel away from a denser spine. Shared phase keeps
  // neighbouring grains together while different notes open at different angles.
  let phase = rand01(em.span.w ^ baseSeed, 17u) * 6.2831853;
  let fork = rand01(pSeed, 14u);
  let branch = select(select(-1.0, 1.0, fork > 0.5), 0.0, abs(fork - 0.5) < 0.26);
  let turbulence = max(0.0, uDust.fluid.x);
  let bend = min(turbulence, 1.5) * (0.31 + 0.16 * sin(phase + 6.0 * (spawnTime - em.geom.w)));
  // Slow embers at the root outlast the leading burst without emitting after note-off.
  let drift = select(1.0, mix(0.16, 0.84, rand01(pSeed, 15u)), isScatter);
  let rxUniform = rand01(pSeed, 2u) - 0.5;
  let rxTri = (rand01(pSeed, 3u) + rand01(pSeed, 4u)) * 0.5 - 0.5;
  let spawnOffsetX = select(
    mix(rxUniform, rxTri, select(0.22, 0.10, isScatter)) * keyWidthLogical * select(0.88, 1.42, isScatter),
    rxTri * keyWidthLogical * 1.65,
    isMist,
  );
  let spawnOffsetY = -rand01(pSeed, 5u) * select(3.5, 8.0, isMist);

  var pos = vec2f(em.geom.x / uiScale + spawnOffsetX, em.geom.y / uiScale + spawnOffsetY);

  let velGain = em.motion.y;
  let meanSpeed = mix(uDust.kinematics.x, uDust.kinematics.y, 0.62);
  let speedJitter = select(
    select(mix(0.86, 1.14, rand01(pSeed, 6u)), mix(0.55, 1.45, rand01(pSeed, 6u)), isScatter),
    mix(0.72, 1.06, rand01(pSeed, 6u)),
    isMist,
  );
  let launchSpeed = meanSpeed * speedJitter * (0.58 + 0.42 * velGain) * select(0.84, 1.18, isOnset);
  let spreadAngle = branch * bend + (rand01(pSeed, 7u) - 0.5) * select(0.13, 1.6, isScatter);
  var vel = vec2f(sin(spreadAngle), -cos(spreadAngle)) * launchSpeed * vec2f(sqrt(drift), drift);

  // Sustained buoyant rise keeps the silk plume climbing high up the stage even under damping.
  let steadyRise = -meanSpeed * 0.57 * (0.65 + 0.35 * velGain) * drift;
  let gravity = uDust.kinematics.z * drift;
  let damping = max(0.0, uDust.kinematics.w);
  let turbulenceSpeed = 222.0 * turbulence * sqrt(drift) * select(1.0, 0.75, isMist);
  let swirlScale = max(0.2, uDust.fluid.y);

  // Fixed-step advection in logical 1080p space guarantees C1 trajectories and preview/export parity.
  let fixedDt = 0.075;
  let fullSteps = min(44u, u32(floor(age / fixedDt)));
  let remDt = max(0.0, age - f32(fullSteps) * fixedDt);
  let stepDrag = exp(-damping * fixedDt);

  var tCur = 0.0;
  var flowVel = vel;
  for (var step = 0u; step < 44u; step = step + 1u) {
    if (step >= fullSteps) {
      break;
    }
    let simTime = spawnTime + tCur;
    let curlRamp = smoothUnit(tCur / 0.23);
    let swirl = curlField(pos, simTime, swirlScale, baseSeed) * (turbulenceSpeed * curlRamp);
    vel = vel * stepDrag + vec2f(0.0, gravity) * fixedDt;
    flowVel = vel + vec2f(0.0, steadyRise) + swirl;
    pos += flowVel * fixedDt;
    tCur += fixedDt;
  }

  if (remDt > 0.0001) {
    let simTime = spawnTime + tCur;
    let curlRamp = smoothUnit(tCur / 0.23);
    let swirl = curlField(pos, simTime, swirlScale, baseSeed) * (turbulenceSpeed * curlRamp);
    let remDrag = exp(-damping * remDt);
    vel = vel * remDrag + vec2f(0.0, gravity) * remDt;
    flowVel = vel + vec2f(0.0, steadyRise) + swirl;
    pos += flowVel * remDt;
  }

  // Grain size hierarchy: fine glowing stardust sand + brighter sparkle motes, or soft expanding mist puffs.
  let progress = age / maxLife;
  let sizeRoll = rand01(pSeed, 8u);
  let sizeTier = select(
    select(mix(0.62, 1.05, sizeRoll / 0.72), mix(1.05, 1.55, (sizeRoll - 0.72) / 0.23), sizeRoll >= 0.72),
    mix(1.65, 2.35, (sizeRoll - 0.95) / 0.05),
    sizeRoll >= 0.95,
  );
  let crystal = !isMist && sizeRoll >= 0.95;
  let grainSize = mix(uDust.lifeSize.z, uDust.lifeSize.w, 0.56 + 0.44 * sizeRoll);
  let grainRadius = clamp(grainSize * 0.32, 0.85, 4.2) * sizeTier * (0.76 + 0.24 * velGain);
  let mistRadius = mix(26.0, 64.0, smoothUnit(progress)) * mix(0.75, 1.35, sizeRoll) * (0.78 + 0.22 * velGain);
  let radiusLogical = select(grainRadius, mistRadius, isMist);

  let attack = smoothUnit(age / select(select(0.05, 0.02, isOnset), select(0.22, 0.24, isOnset), isMist));
  let fade = pow(max(0.0, 1.0 - progress), select(1.35, 1.42, isMist));
  let twinkleFreq = mix(5.0, 12.0, rand01(pSeed, 9u));
  let twinklePhase = rand01(pSeed, 10u) * 6.2831853;
  let pulse = 0.5 + 0.5 * sin(age * twinkleFreq + twinklePhase);
  let glint = pulse * pulse * pulse;
  let twinkle = select(0.53 + 0.47 * pulse, 1.0, isMist);
  let sparkleBoost = select(1.0, 0.72 + 2.25 * glint * glint, crystal);
  // Loud strikes already emit more grains. Compress the additional radiance
  // near their common origin, leaving the dispersed highlights intact.
  let crowded = smoothstep(0.56, 1.0, velGain) * (1.0 - smoothstep(0.10, 0.6, age));
  let grainBaseAlpha = select(0.46, 0.42, isOnset) * (0.5 + 0.5 * velGain)
    * sparkleBoost * select(1.0, 0.84, isScatter) * (1.0 - 0.55 * crowded);
  let mistBaseAlpha = select(0.022, 0.009, isOnset) * (0.45 + 0.55 * velGain);
  let alpha = attack * fade * twinkle * select(grainBaseAlpha, mistBaseAlpha, isMist);
  if (alpha < 0.001) {
    return out;
  }

  let flowSpeed = length(flowVel);
  let dir = select(vec2f(0.0, -1.0), flowVel / max(flowSpeed, 0.0001), flowSpeed > 0.001);
  let ortho = vec2f(-dir.y, dir.x);
  let stretch = select(
    clamp(1.0 + flowSpeed * select(0.0018, 0.0005, crystal), 1.0, 1.95),
    clamp(1.0 + flowSpeed * 0.0015, 1.0, 1.48),
    isMist,
  );

  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
  );
  let c = corners[vid];
  let worldPx = pos * uiScale + (dir * (c.x * stretch) + ortho * c.y) * (radiusLogical * uiScale);

  // Subtle per-grain tint variation plus hot onset core.
  let tintShift = (rand01(pSeed, 11u) - 0.5) * 0.14;
  let grainTint = max(vec3f(0.0), em.color.rgb * (1.0 + tintShift));
  let peak = max(grainTint.r, max(grainTint.g, grainTint.b));
  let chroma = max(vec3f(0.0), grainTint + (grainTint - vec3f(peak)) * 0.34);
  let heat = (1.0 - smoothUnit(progress / 0.52)) * select(0.55, 0.95, isOnset) + select(0.0, 0.4, !isMist && sizeRoll >= 0.95);

  out.pos = vec4f(
    (worldPx.x / uDust.stage.x) * 2.0 - 1.0,
    1.0 - (worldPx.y / uDust.stage.y) * 2.0,
    0.0,
    1.0,
  );
  out.localUv = c;
  out.colorAlpha = vec4f(chroma, alpha);
  out.heat = heat;
  out.isMist = select(0.0, 1.0, isMist);
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let clip = uDust.clip;
  if (any(in.pos.xy < clip.xy) || in.pos.x >= clip.z) {
    discard;
  }
  let r2 = dot(in.localUv, in.localUv);
  if (r2 >= 1.0) {
    discard;
  }

  let depth = (in.pos.y - clip.w) / max(0.001, uDust.stage.z);
  let bottomFade = 1.0 - smoothstep(0.0, 22.0, depth);
  if (bottomFade <= 0.001) {
    discard;
  }

  let tint = in.colorAlpha.rgb;
  if (in.isMist > 0.5) {
    let edge = 1.0 - smoothstep(0.24, 1.0, r2);
    let cloud = exp(-r2 * 2.3) * edge;
    return vec4f(tint * (0.82 + 0.14 * clamp(in.heat, 0.0, 1.0)), in.colorAlpha.a * cloud * bottomFade);
  }

  let edge = 1.0 - smoothstep(0.52, 1.0, r2);
  let core = exp(-r2 * 8.8);
  let halo = exp(-r2 * 2.3);
  let shape = (core * 0.62 + halo * 0.38) * edge;

  let color = mix(tint, vec3f(1.0), core * clamp(0.14 + 0.38 * in.heat, 0.0, 0.74));
  let gain = 1.75 + 1.45 * core + 0.55 * in.heat;
  return vec4f(color * gain, in.colorAlpha.a * shape * bottomFade);
}
