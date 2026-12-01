struct SceneUniforms {
  viewportSize: vec2f,
  _pad: vec2f,
};

struct ParticleGpu {
  posRadius: vec4f,     // x, y, radiusPx, alpha
  colorEmissive: vec4f, // r, g, b, emissive
  velStyle: vec4f,      // vx, vy, styleKind (0=sparkStreak, 1=emberOrb, 2=starGlint, 3=mistPuff), twinkle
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
    // High-speed velocity-aligned incandescent spark streak
    let dir = vel / speed;
    let ortho = vec2f(-dir.y, dir.x);
    let lengthScale = clamp(1.3 + speed * 0.01, 1.4, 3.6);
    let widthScale = 0.34;
    offsetPx = (dir * (c.x * lengthScale) + ortho * (c.y * widthScale)) * p.posRadius.z;
  } else if (styleKind > 2.5) {
    // Soft ethereal Gaussian mist/plasma puff
    offsetPx = c * (p.posRadius.z * 3.2);
  } else if (styleKind > 1.5) {
    // 4-point diamond starlight glint
    offsetPx = c * (p.posRadius.z * 1.55);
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

  // Style 3: Soft Gaussian rising mist / plasma haze
  if (styleKind == 3u) {
    let cloud = exp(-r2 * 3.4);
    let alpha = clamp(cloud * 0.16 * in.colorAlpha.a, 0.0, 1.0);
    if (alpha < 0.002) {
      discard;
    }
    let rgb = in.colorAlpha.rgb * (0.65 + in.emissive * 0.45) * cloud * 0.16;
    return vec4f(rgb, alpha);
  }

  // Style 0: Incandescent spark needle with white-hot core and saturated trail
  if (styleKind == 0u) {
    let r = sqrt(r2);
    let core = exp(-r2 * 6.5);
    let halo = pow(max(0.0, 1.0 - r), 1.85);
    let alpha = halo * in.colorAlpha.a;
    let rgb = mix(in.colorAlpha.rgb, vec3f(1.0, 1.0, 1.0), core * 0.8) * (1.1 + in.emissive * 1.35) * halo;
    return vec4f(rgb, alpha);
  }

  // Style 2: Razor-sharp 4-point diamond glint
  if (styleKind == 2u) {
    let ax = abs(in.localUv.x);
    let ay = abs(in.localUv.y);
    let crossSpike = exp(-ax * 8.5) * exp(-ay * 2.2) + exp(-ay * 8.5) * exp(-ax * 2.2);
    let centerOrb = exp(-r2 * 9.5);
    let shape = clamp((crossSpike * 0.72 + centerOrb) * twinkle, 0.0, 1.6);
    let alpha = clamp(shape * in.colorAlpha.a, 0.0, 1.0);
    if (alpha < 0.002) {
      discard;
    }
    let rgb = mix(in.colorAlpha.rgb, vec3f(1.0, 1.0, 1.0), clamp(centerOrb, 0.0, 0.85)) * (1.05 + in.emissive) * shape;
    return vec4f(rgb, alpha);
  }

  // Style 1: Glowing firefly ember orb with hot pinhead core
  let dist = sqrt(r2);
  let pinCore = exp(-r2 * 10.0) * 0.8;
  let softFill = smoothstep(1.0, 0.12, dist) * 0.55;
  let energy = (pinCore + softFill) * twinkle;
  let alpha = clamp(energy * in.colorAlpha.a, 0.0, 1.0);
  let rgb = mix(in.colorAlpha.rgb, vec3f(1.0, 1.0, 1.0), pinCore * 0.65) * (0.95 + in.emissive) * energy;
  return vec4f(rgb, alpha);
}
