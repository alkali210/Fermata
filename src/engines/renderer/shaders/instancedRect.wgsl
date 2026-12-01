struct SceneUniforms {
  viewportSize: vec2f,
  _pad: vec2f,
};

struct RectInstance {
  rect: vec4f,         // x, y, width, height (pixels)
  colorTop: vec4f,     // linear RGBA
  colorBottom: vec4f,  // linear RGBA
  params: vec4f,       // cornerRadiusPx, emissiveBoost, glowSoftnessPx, borderHighlight
};

@group(0) @binding(0) var<uniform> uScene: SceneUniforms;
@group(0) @binding(1) var<storage, read> instances: array<RectInstance>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localPx: vec2f,
  @location(1) halfSize: vec2f,
  @location(2) colorTop: vec4f,
  @location(3) colorBottom: vec4f,
  @location(4) params: vec4f,
};

@vertex
fn vsMain(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32
) -> VsOut {
  let inst = instances[iid];
  let glow = max(1.0, inst.params.z);

  var corners = array<vec2f, 6>(
    vec2f(0.0, 0.0),
    vec2f(1.0, 0.0),
    vec2f(0.0, 1.0),
    vec2f(0.0, 1.0),
    vec2f(1.0, 0.0),
    vec2f(1.0, 1.0)
  );
  let c = corners[vid];

  // Expand quad slightly by glow padding for crisp AA + soft emissive halo
  let expandedPos = inst.rect.xy - vec2f(glow) + c * (inst.rect.zw + vec2f(glow * 2.0));
  let ndc = vec2f(
    (expandedPos.x / uScene.viewportSize.x) * 2.0 - 1.0,
    1.0 - (expandedPos.y / uScene.viewportSize.y) * 2.0
  );

  let halfSize = inst.rect.zw * 0.5;
  let center = inst.rect.xy + halfSize;

  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  out.localPx = expandedPos - center;
  out.halfSize = halfSize;
  out.colorTop = inst.colorTop;
  out.colorBottom = inst.colorBottom;
  out.params = inst.params;
  return out;
}

fn sdRoundedBox(p: vec2f, b: vec2f, r: f32) -> f32 {
  let q = abs(p) - b + vec2f(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - r;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let r = min(in.params.x, min(in.halfSize.x, in.halfSize.y));
  let dist = sdRoundedBox(in.localPx, in.halfSize, r);

  // Smooth anti-aliased interior mask
  let fillAlpha = 1.0 - smoothstep(-0.75, 0.75, dist);
  let glowWidth = max(1.0, in.params.z);
  let glowMask = exp(-max(0.0, dist) / (glowWidth * 0.45)) * step(0.0, dist + 0.75);

  let vT = clamp((in.localPx.y + in.halfSize.y) / max(1.0, in.halfSize.y * 2.0), 0.0, 1.0);
  let baseCol = mix(in.colorTop, in.colorBottom, vT);

  // Crisp subtle top/inner edge highlight
  let edgeMask = (1.0 - smoothstep(-2.2, 0.2, dist)) * smoothstep(-3.0, -0.5, dist) * in.params.w;

  let emissive = in.params.y;
  let bodyRgb = baseCol.rgb * (1.0 + emissive) + vec3f(edgeMask * 0.45);
  let haloRgb = baseCol.rgb * (0.55 + emissive * 0.85);

  let finalAlpha = max(fillAlpha * baseCol.a, glowMask * baseCol.a * min(1.0, emissive * 0.55));
  if (finalAlpha < 0.002) {
    discard;
  }
  let finalRgb = mix(haloRgb, bodyRgb, fillAlpha);
  return vec4f(finalRgb, finalAlpha);
}
