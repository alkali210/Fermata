struct SceneUniforms {
  viewportSize: vec2f,
  logicalScale: f32,
  _pad: f32,
  waterfallClip: vec4f,
};

struct ParticleGpu {
  posRadius: vec4f,     // sprite x, y, radius, opacity; ribbon start center.xy, side.xy
  colorEmissive: vec4f, // linear RGB, positive sprite gain or negative packed ribbon energies
  velStyle: vec4f,      // sprite vx, vy, styleKind, twinkle; ribbon end center.xy, side.xy
};

@group(0) @binding(0) var<uniform> uScene: SceneUniforms;
@group(0) @binding(1) var<storage, read> particles: array<ParticleGpu>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localUv: vec2f,
  @location(1) colorAlpha: vec4f,
  @location(2) @interpolate(flat) emissive: f32,
  @location(3) @interpolate(flat) styleKind: u32,
  @location(4) @interpolate(flat) twinkle: f32,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  let p = particles[iid];
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
  );
  let c = corners[vid];
  var worldPx: vec2f;
  var out: VsOut;
  out.localUv = c;
  out.twinkle = p.velStyle.w;
  if (p.colorEmissive.w < 0.0) {
    let end = c.x > 0.0;
    let point = select(p.posRadius, p.velStyle, end);
    let packed = u32(-p.colorEmissive.w - 1.0);
    let energy = f32(select(packed >> 12u, packed & 4095u, end)) / 4095.0;
    worldPx = point.xy + c.y * point.zw;
    out.colorAlpha = vec4f(p.colorEmissive.rgb, energy);
    out.emissive = 1.0;
    out.styleKind = 5u;
  } else {
    let kind = u32(p.velStyle.z + 0.5);
    let vel = p.velStyle.xy;
    let speed = length(vel);
    let logicalSpeed = speed / uScene.logicalScale;
    var offset = c;
    if (kind == 0u || kind == 4u) {
      let dir = select(vec2f(0.0, -1.0), vel / max(speed, 0.0001), speed > 0.0001);
      let ortho = vec2f(-dir.y, dir.x);
      let extent = select(clamp(1.5 + logicalSpeed * 0.018, 1.6, 9.0),
                          clamp(4.0 + logicalSpeed * 0.02, 4.0, 10.0), kind == 4u);
      offset = dir * ((c.x - 0.66) * extent) + ortho * (c.y * select(0.92, 1.28, kind == 4u));
    } else if (kind == 6u) {
      let dir = select(vec2f(0.0, -1.0), vel / max(speed, 0.0001), speed > 0.0001);
      let ortho = vec2f(-dir.y, dir.x);
      let extent = clamp(1.25 + logicalSpeed * 0.006, 1.3, 3.1);
      offset = dir * ((c.x - 0.23) * extent) + ortho * c.y;
    } else if (kind == 3u) {
      offset = c * vec2f(3.9, 2.85);
    } else if (kind == 2u) {
      offset = c * 1.65;
    } else if (kind == 7u) {
      offset = c * vec2f(2.4, 1.85);
    } else {
      offset = c * 1.45;
    }
    worldPx = p.posRadius.xy + offset * p.posRadius.z;
    out.colorAlpha = vec4f(p.colorEmissive.rgb, p.posRadius.w);
    out.emissive = p.colorEmissive.w;
    out.styleKind = kind;
  }
  out.pos = vec4f(worldPx / uScene.viewportSize * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0);
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let clip = uScene.waterfallClip;
  if (any(in.pos.xy < clip.xy) || in.pos.x >= clip.z || in.pos.y >= uScene.viewportSize.y - clip.x) {
    discard;
  }

  let kind = in.styleKind;
  let tint = in.colorAlpha.rgb;
  let depth = (in.pos.y - clip.w) / uScene.logicalScale;
  let opacity = in.colorAlpha.a * (1.0 - smoothstep(0.0, 24.0, depth));
  let x = in.localUv.x;
  let y = in.localUv.y;
  if (kind == 5u) {
    let core = exp(-y * y * 16.0);
    let mid = exp(-y * y * 4.4);
    let aura = exp(-y * y * 1.45);
    let edge = 1.0 - smoothstep(0.65, 1.0, abs(y));
    // Energy peaks in the mid-belly and falls off strongly toward both tapered ends.
    let bellyHeat = smoothstep(0.36, 0.92, opacity);
    let hotTint = mix(tint, vec3f(1.0), core * (0.20 + 0.52 * bellyHeat));
    let profile = (core * 0.54 + mid * 0.30 + aura * 0.16) * edge;
    let gain = 1.05 + 2.35 * core * (0.55 + 0.65 * bellyHeat) + 0.55 * mid * bellyHeat;
    return vec4f(hotTint * gain, opacity * profile);
  }

  if (kind == 0u || kind == 4u) {
    let comet = kind == 4u;
    let headX = (x - 0.66) * select(7.5, 9.0, comet);
    let pin = exp(-headX * headX - y * y * 13.0);
    let halo = exp(-headX * headX * 0.33 - y * y * 2.6);
    let along = smoothstep(-1.0, 0.66, x);
    let tailY = y / mix(0.10, select(0.34, 0.47, comet), along);
    let tail = exp(-tailY * tailY) * along * along * (1.0 - smoothstep(0.62, 0.87, x));
    let edge = (1.0 - smoothstep(0.80, 1.0, x)) * (1.0 - smoothstep(0.78, 1.0, abs(y)));
    let shape = min(1.0, 0.64 * pin + 0.30 * halo + select(0.53, 0.65, comet) * tail) * edge;
    let color = mix(tint, vec3f(1.0), pin * select(0.57, 0.43, comet));
    return vec4f(color * ((1.00 + 1.2 * pin) * in.emissive), shape * opacity);
  }

  if (kind == 6u) {
    // Compact angular fragments rather than spark streaks; the hot core cools into the track hue.
    let q = x - 0.23;
    let shard = 1.0 - smoothstep(0.82, 1.08, abs(q) * 2.6 + abs(y + q * 0.22) * 2.1);
    let aura = exp(-q * q * 10.0 - y * y * 4.4) * (1.0 - smoothstep(0.65, 1.0, max(abs(x), abs(y))));
    let heat = in.twinkle;
    let warm = mix(tint, vec3f(1.0, 0.33, 0.065), 0.39);
    let color = mix(tint, mix(warm, vec3f(1.0, 0.91, 0.74), shard * 0.7), heat);
    return vec4f(color * in.emissive, opacity * (shard * 0.78 + aura * 0.22) * (0.31 + 0.69 * heat));
  }

  let r2 = dot(in.localUv, in.localUv);
  if (r2 >= 1.0) {
    discard;
  }
  let edge = 1.0 - smoothstep(0.57, 1.0, r2);
  if (kind == 3u) {
    let plume = exp(-r2 * 3.0);
    return vec4f(tint * in.emissive, opacity * plume * edge * 0.21);
  }
  if (kind == 2u) {
    let ax = abs(x);
    let ay = abs(y);
    let spikes = exp(-ax * 20.0 - ay * 3.5) + exp(-ay * 20.0 - ax * 3.5);
    let pin = exp(-r2 * 18.0);
    let glint = min(1.0, (0.57 * spikes + 0.5 * pin) * in.twinkle);
    return vec4f(mix(tint, vec3f(1.0), pin * 0.50) * in.emissive, opacity * glint * edge);
  }
  if (kind == 7u) {
    let halo = exp(-r2 * 3.6);
    let seed = exp(-x * x * 75.0 - y * y * 39.0);
    let pulse = in.twinkle;
    return vec4f(mix(tint, vec3f(1.0), seed * 0.66) * in.emissive,
                 opacity * pulse * (halo * 0.35 + seed * 0.65) * edge);
  }

  let pin = exp(-r2 * 41.0);
  let orb = exp(-r2 * 8.5);
  let halo = exp(-r2 * 3.2);
  let ember = (pin * 0.48 + orb * 0.32 + halo * 0.20) * in.twinkle;
  return vec4f(mix(tint, vec3f(1.0), pin * 0.34) * ((0.92 + pin * 1.18) * in.emissive), opacity * ember * edge);
}
