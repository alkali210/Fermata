struct SceneUniforms {
  viewportSize: vec2f,
  _pad: vec2f,
};

struct ParticleGpu {
  posRadius: vec4f,     // x, y, radiusPx, alpha
  colorEmissive: vec4f, // r, g, b, emissive
  velStyle: vec4f,      // vx, vy, styleKind (0=sparkStreak, 1=bokehOrb, 2=starGlint), twinkle
};

@group(0) @binding(0) var<uniform> uScene: SceneUniforms;
@group(0) @binding(1) var<storage, read> particles: array<ParticleGpu>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localUv: vec2f,
  @location(1) colorAlpha: vec4f,
  @location(2) emissive: f32,
  @location(3) styleMeta: vec2f,
};

@vertex
fn vsMain(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> VsOut {
  let p = particles[iid];
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0),
    vec2f(1.0, -1.0),
    vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0),
    vec2f(1.0, -1.0),
    vec2f(1.0, 1.0)
  );
  let c = corners[vid];

  let vel = p.velStyle.xy;
  let speed = length(vel);
  let styleKind = p.velStyle.z;
  let twinkle = p.velStyle.w;

  var offsetPx = c * p.posRadius.z;
  if (styleKind < 0.5 && speed > 4.0) {
    // Orient velocity-aligned spark streaks along travel direction
    let dir = vel / speed;
    let ortho = vec2f(-dir.y, dir.x);
    let lengthScale = clamp(1.0 + speed * 0.0085, 1.2, 3.0);
    let widthScale = 0.42;
    offsetPx = (dir * (c.x * lengthScale) + ortho * (c.y * widthScale)) * p.posRadius.z;
  } else if (styleKind > 1.5) {
    // Star glint slightly larger canvas
    offsetPx = c * (p.posRadius.z * 1.45);
  }

  let worldPx = p.posRadius.xy + offsetPx;
  let ndc = vec2f(
    (worldPx.x / uScene.viewportSize.x) * 2.0 - 1.0,
    1.0 - (worldPx.y / uScene.viewportSize.y) * 2.0
  );

  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  out.localUv = c;
  out.colorAlpha = vec4f(p.colorEmissive.rgb, p.posRadius.w);
  out.emissive = p.colorEmissive.w;
  out.styleMeta = vec2f(styleKind, twinkle);
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let r2 = dot(in.localUv, in.localUv);
  if (r2 >= 1.0) {
    discard;
  }
  let styleKind = u32(in.styleMeta.x + 0.5);
  let twinkle = in.styleMeta.y;

  if (styleKind == 0u) {
    // Incandescent spark with crisp bright head and soft tapered glow
    let r = sqrt(r2);
    let core = exp(-r2 * 5.5);
    let halo = pow(max(0.0, 1.0 - r), 1.9);
    let alpha = halo * in.colorAlpha.a;
    let rgb = mix(in.colorAlpha.rgb, vec3f(1.0, 1.0, 1.0), core * 0.72) * (1.0 + in.emissive * 1.15) * halo;
    return vec4f(rgb, alpha);
  }

  if (styleKind == 2u) {
    // Crisp 4-point diamond star glint
    let ax = abs(in.localUv.x);
    let ay = abs(in.localUv.y);
    let crossSpike = exp(-ax * 7.5) * exp(-ay * 2.4) + exp(-ay * 7.5) * exp(-ax * 2.4);
    let centerOrb = exp(-r2 * 9.0);
    let shape = clamp((crossSpike * 0.65 + centerOrb) * twinkle, 0.0, 1.5);
    let alpha = clamp(shape * in.colorAlpha.a, 0.0, 1.0);
    if (alpha < 0.002) {
      discard;
    }
    let rgb = mix(in.colorAlpha.rgb, vec3f(1.0, 1.0, 1.0), clamp(centerOrb, 0.0, 0.8)) * (1.0 + in.emissive) * shape;
    return vec4f(rgb, alpha);
  }

  // Style 1: Soft translucent bokeh ember orb
  let dist = sqrt(r2);
  let softFill = smoothstep(1.0, 0.15, dist) * 0.55;
  let bokehRing = exp(-pow((dist - 0.66) * 5.2, 2.0)) * 0.45;
  let energy = (softFill + bokehRing) * twinkle;
  let alpha = clamp(energy * in.colorAlpha.a, 0.0, 1.0);
  let rgb = in.colorAlpha.rgb * (0.95 + in.emissive * 0.8) * energy;
  return vec4f(rgb, alpha);
}
