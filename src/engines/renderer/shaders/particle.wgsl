struct SceneUniforms {
  viewportSize: vec2f,
  _pad: vec2f,
};

struct ParticleGpu {
  posRadius: vec4f, // x, y, radiusPx, alpha
  colorEmissive: vec4f, // r, g, b, emissive
};

@group(0) @binding(0) var<uniform> uScene: SceneUniforms;
@group(0) @binding(1) var<storage, read> particles: array<ParticleGpu>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localUv: vec2f,
  @location(1) colorAlpha: vec4f,
  @location(2) emissive: f32,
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
  let worldPx = p.posRadius.xy + c * p.posRadius.z;
  let ndc = vec2f(
    (worldPx.x / uScene.viewportSize.x) * 2.0 - 1.0,
    1.0 - (worldPx.y / uScene.viewportSize.y) * 2.0
  );

  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  out.localUv = c;
  out.colorAlpha = vec4f(p.colorEmissive.rgb, p.posRadius.w);
  out.emissive = p.colorEmissive.w;
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let r2 = dot(in.localUv, in.localUv);
  if (r2 >= 1.0) {
    discard;
  }
  let falloff = pow(1.0 - r2, 1.8);
  let alpha = falloff * in.colorAlpha.a;
  let rgb = in.colorAlpha.rgb * (1.0 + in.emissive) * falloff;
  return vec4f(rgb, alpha);
}
