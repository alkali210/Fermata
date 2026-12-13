struct StardustUniforms {
  stage: vec4f,      // viewportW, viewportH, uiScale, nowSec
  clip: vec4f,       // waterfallClip: left, top, right, bottom (canvas px)
  lifeSize: vec4f,   // minLife, maxLife, minSizeLogical, maxSizeLogical
  kinematics: vec4f, // minSpeedLogical, maxSpeedLogical, gravityLogical, damping
  fluid: vec4f,      // turbulence, swirlScale, evolveSpeed, _pad
  counts: vec4u,     // emitterCount, baseSeed, starVeil, _pad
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

fn grainVertex(vid: u32, pos: vec2f, dir: vec2f, radiusLogical: f32, stretch: f32,
  colorAlpha: vec4f, heat: f32, isMist: bool) -> VsOut {
  var out: VsOut;
  let uiScale = max(0.001, uDust.stage.z);
  let ortho = vec2f(-dir.y, dir.x);
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
  );
  let c = corners[vid];
  let worldPx = pos * uiScale + (dir * (c.x * stretch) + ortho * c.y) * (radiusLogical * uiScale);

  out.pos = vec4f(
    (worldPx.x / uDust.stage.x) * 2.0 - 1.0,
    1.0 - (worldPx.y / uDust.stage.y) * 2.0,
    0.0,
    1.0,
  );
  out.localUv = c;
  out.colorAlpha = colorAlpha;
  out.heat = heat;
  out.isMist = select(0.0, 1.0, isMist);
  return out;
}

struct VeilSample {
  pos: vec2f,
  tangent: vec2f,
  stripePhase: f32,
}

// A fluttering sheet of fine sand. Each grain samples a different distance
// along the same folded path. Its phase is shared across adjacent keys, so
// rapid runs leave coherent arcs even after the keys have been released.
fn veilAt(em: StardustEmitter, seed: u32, age: f32, life: f32, onset: bool, scale: f32, t: f32) -> VeilSample {
  let origin = em.geom.xy / scale;
  let velocity = em.motion.y;
  let progress = age / life;
  let drag = max(0.0, uDust.kinematics.w);
  // Use the small-drag limit to avoid cancellation at the beginning of a strike.
  let travel = (1.0 - exp(-drag * age)) / max(0.00001, drag);
  let distanceTime = select(age * (1.0 - 0.5 * drag * age), travel, drag * age > 0.01);
  let gravityTime = select(0.5 * age * age, (age - travel) / max(0.00001, drag), drag * age > 0.01);
  let speed = mix(uDust.kinematics.x, uDust.kinematics.y, rand01(seed, 6u));
  let lift = speed * (0.68 + 0.42 * velocity) * select(0.91, 1.17, onset);
  let rise = lift * (distanceTime + 0.39 * age) - uDust.kinematics.z * gravityTime;
  let waveScale = max(0.25, uDust.fluid.y);
  let turbulence = min(2.5, uDust.fluid.x);
  let phase = origin.x * 0.013 + rand01(uDust.counts.y, 17u) * 6.2831853;
  let wind = sin(phase + (t - 0.48 * age) * 1.34);
  let turn = rise / (36.0 * waveScale) - 3.4 * t + phase;
  let twist = turn * 1.84 + 1.35 * t;
  let amount = turbulence * smoothUnit(age / 0.38);
  let drift = 0.47 * rise * wind + 30.0 * sin(turn) + 10.0 * sin(twist);
  let fold = 15.0 * cos(turn) + 12.0 * cos(twist);
  let center = vec2f(drift * amount, -rise + fold * amount);
  let tangent = normalize(vec2f((30.0 * cos(turn) + 18.4 * cos(twist)) * amount / (36.0 * waveScale)
    + 0.47 * wind * amount, -1.0));
  let side = vec2f(-tangent.y, tangent.x);
  let layer = rand01(seed, 11u);
  let silk = layer < 0.035;
  let flyaway = layer > 0.83;
  let across = rand01(seed, 3u) * 2.0 - 1.0;
  let width = mix(min(12.0, em.geom.z / scale * 0.28), 14.0 + 6.0 * sin(twist), smoothUnit(age / 0.32));
  // Pinch the sheet into a bright seam and fan loose grains out at each bend.
  let seam = sin(twist + 0.72) * width * 0.72;
  let spread = mix(across * width * (1.0 + progress), seam, select(0.12, 0.94, silk))
    + (rand01(seed, 4u) - 0.5) * 6.0;
  let fringe = select(0.0, across * 66.0 * smoothUnit(age / 1.1), flyaway);
  let stripePhase = (rise + spread * 0.82) / (5.4 * waveScale) - t * 16.0 + phase;
  return VeilSample(origin + center + side * (spread + fringe), tangent, stripePhase);
}

fn starVeil(vid: u32, em: StardustEmitter, seed: u32, age: f32, life: f32, onset: bool, scale: f32) -> VsOut {
  let t = uDust.stage.w;
  let sampleNow = veilAt(em, seed, age, life, onset, scale, t);
  let progress = age / life;
  let layer = rand01(seed, 11u);
  let haze = layer < 0.08;
  let silk = layer < 0.035;
  let flyaway = layer > 0.83;
  let sizeRoll = rand01(seed, 8u);
  let size = mix(uDust.lifeSize.z, uDust.lifeSize.w, sizeRoll);
  let grain = max(0.75, size * 0.34);
  let radius = select(grain, select(2.8, 0.69, silk) * size, haze);
  let glimmer = 0.5 + 0.5 * sin(10.0 * age + 6.2831853 * rand01(seed, 9u));
  let light = 0.40 + 0.54 * glimmer;
  let envelope = smoothUnit(age / 0.045) * pow(1.0 - progress, 1.65);
  // Diagonal wavefronts pass across the grains together, leaving islands
  // of light travelling more slowly than the separate aerodynamic streaks.
  let stripe = 0.5 + 0.5 * cos(sampleNow.stripePhase);
  let shimmer = mix(1.0, 0.16 + 2.75 * stripe * stripe, smoothUnit(age / 0.29));
  let opacity = envelope * shimmer * select(0.95 * light, select(0.052, 0.15, silk), haze)
    * select(1.0, 0.48, flyaway);
  let tint = em.color.rgb;
  let peak = max(tint.r, max(tint.g, tint.b));
  let color = max(vec3f(0.0), tint + (tint - vec3f(peak)) * 0.40);
  let heat = select(0.36 + 0.72 * glimmer, 0.0, haze);
  if (haze) {
    return grainVertex(vid, sampleNow.pos, sampleNow.tangent, radius, select(2.35, 6.2, silk),
      vec4f(color, opacity), heat, true);
  }

  // A stable mix of short, fine traces and a softer wake. Sample the moving
  // sheet at shutter open, independent of playback rate, seek order and FPS.
  let trace = rand01(seed, 18u);
  let softness = smoothstep(0.15, 0.78, trace);
  let fine = 1.0 - smoothstep(0.05, 0.17, trace);
  let exposure = min(age, mix(0.052, 0.135, softness) - 0.018 * fine);
  let past = veilAt(em, seed, age - exposure, life, onset, scale, t - exposure);
  let delta = sampleNow.pos - past.pos;
  let distancePx = length(delta);
  let dir = select(sampleNow.tangent, delta / max(distancePx, 0.001), distancePx > 0.001);
  let halfSpan = min(0.5 * distancePx, 32.0);
  let width = radius * (1.0 - 0.4 * fine) + mix(0.75, 3.9, softness) + min(halfSpan * 0.10, 2.5);
  let extent = width + halfSpan;
  let intensity = opacity * radius * radius / (width * extent) * mix(0.74, 1.2, softness) * (1.0 - 0.42 * fine);
  return grainVertex(vid, sampleNow.pos - dir * halfSpan, dir, width, extent / width,
    vec4f(color, intensity), heat, false);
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
  if (uDust.counts.z == 1u) {
    return starVeil(vid, em, pSeed, age, maxLife, isOnset, uiScale);
  }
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
  let stretch = select(
    clamp(1.0 + flowSpeed * select(0.0018, 0.0005, crystal), 1.0, 1.95),
    clamp(1.0 + flowSpeed * 0.0015, 1.0, 1.48),
    isMist,
  );

  // Subtle per-grain tint variation plus hot onset core.
  let tintShift = (rand01(pSeed, 11u) - 0.5) * 0.14;
  let grainTint = max(vec3f(0.0), em.color.rgb * (1.0 + tintShift));
  let peak = max(grainTint.r, max(grainTint.g, grainTint.b));
  let chroma = max(vec3f(0.0), grainTint + (grainTint - vec3f(peak)) * 0.34);
  let heat = (1.0 - smoothUnit(progress / 0.52)) * select(0.55, 0.95, isOnset) + select(0.0, 0.4, !isMist && sizeRoll >= 0.95);

  return grainVertex(vid, pos, dir, radiusLogical, stretch, vec4f(chroma, alpha), heat, isMist);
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

  if (uDust.counts.z == 1u) {
    // A broad, tapered exposure merges overlapping trails without a hard pin at the head.
    let veil = exp(-3.2 * r2) * (1.0 - smoothstep(0.45, 1.0, r2));
    let light = mix(tint, vec3f(1.0), 0.24 * in.heat);
    return vec4f(light * 3.55, in.colorAlpha.a * veil * bottomFade);
  }

  let edge = 1.0 - smoothstep(0.52, 1.0, r2);
  let core = exp(-r2 * 8.8);
  let halo = exp(-r2 * 2.3);
  let shape = (core * 0.62 + halo * 0.38) * edge;

  let color = mix(tint, vec3f(1.0), core * clamp(0.14 + 0.38 * in.heat, 0.0, 0.74));
  let gain = 1.75 + 1.45 * core + 0.55 * in.heat;
  return vec4f(color * gain, in.colorAlpha.a * shape * bottomFade);
}
