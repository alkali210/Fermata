struct ScoreOverlayUniforms {
  viewportSize: vec2f,
  panelRect: vec4f,      // x, y, w, h in canvas pixels
  backdropColor: vec4f,  // r, g, b, alpha
  cursorColor: vec4f,    // r, g, b, alpha
  uvRect: vec4f,         // uOffset, vOffset, uScale, vScale
  cornerRadiusPx: f32,
  cursorXPx: f32,
  cursorEnabled: u32,
  hasScoreTexture: u32,
  scoreOpacity: f32,
  _pad1: f32,
  _pad2: f32,
  _pad3: f32,
};

@group(0) @binding(0) var<uniform> uScore: ScoreOverlayUniforms;
@group(0) @binding(1) var scoreSampler: sampler;
@group(0) @binding(2) var scoreTexture: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) localPx: vec2f,
  @location(1) uv: vec2f,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var corners = array<vec2f, 6>(
    vec2f(0.0, 0.0),
    vec2f(1.0, 0.0),
    vec2f(0.0, 1.0),
    vec2f(0.0, 1.0),
    vec2f(1.0, 0.0),
    vec2f(1.0, 1.0)
  );
  let c = corners[vid];
  let px = uScore.panelRect.xy + c * uScore.panelRect.zw;
  let ndc = vec2f(
    (px.x / uScore.viewportSize.x) * 2.0 - 1.0,
    1.0 - (px.y / uScore.viewportSize.y) * 2.0
  );

  var out: VsOut;
  out.pos = vec4f(ndc, 0.0, 1.0);
  out.localPx = px - (uScore.panelRect.xy + uScore.panelRect.zw * 0.5);
  out.uv = c;
  return out;
}

fn sdRoundedBox(p: vec2f, b: vec2f, r: f32) -> f32 {
  let q = abs(p) - b + vec2f(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2f(0.0))) - r;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  let halfSize = uScore.panelRect.zw * 0.5;
  let r = min(uScore.cornerRadiusPx, min(halfSize.x, halfSize.y));
  let dist = sdRoundedBox(in.localPx, halfSize, r);
  let panelMask = 1.0 - smoothstep(-0.75, 0.75, dist);
  if (panelMask < 0.002) {
    discard;
  }

  // Subtle top highlight edge on translucent backplate
  let edgeBorder = (1.0 - smoothstep(-1.5, 0.5, dist)) * smoothstep(-2.5, -0.5, dist);
  var accumRgb = uScore.backdropColor.rgb * uScore.backdropColor.a + vec3f(0.18, 0.22, 0.30) * edgeBorder * step(0.01, uScore.backdropColor.a);
  var accumAlpha = uScore.backdropColor.a;

  if (uScore.hasScoreTexture != 0u) {
    let sampleUv = uScore.uvRect.xy + in.uv * uScore.uvRect.zw;
    if (sampleUv.x >= 0.0 && sampleUv.x <= 1.0 && sampleUv.y >= 0.0 && sampleUv.y <= 1.0) {
      let texel = textureSampleLevel(scoreTexture, scoreSampler, sampleUv, 0.0);
      let texAlpha = texel.a * clamp(uScore.scoreOpacity, 0.0, 1.0);
      accumRgb = texel.rgb * texAlpha + accumRgb * (1.0 - texAlpha);
      accumAlpha = texAlpha + accumAlpha * (1.0 - texAlpha);
    }
  }

  if (uScore.cursorEnabled != 0u) {
    let worldX = in.uv.x * uScore.panelRect.zw.x + uScore.panelRect.x;
    let dx = abs(worldX - uScore.cursorXPx);
    let lineMask = exp(-dx * dx * 0.45) * uScore.cursorColor.a;
    accumRgb = mix(accumRgb, uScore.cursorColor.rgb * 1.45, lineMask);
    accumAlpha = max(accumAlpha, lineMask);
  }

  let finalAlpha = accumAlpha * panelMask;
  if (finalAlpha < 0.002) {
    discard;
  }
  return vec4f(accumRgb / max(0.0001, accumAlpha), finalAlpha);
}
