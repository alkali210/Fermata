struct ScoreOverlayUniforms {
  viewportSize: vec2f,
  cursorVRange: vec2f,   // minV, maxV in scoreTexture UV space
  panelRect: vec4f,      // x, y, w, h in canvas pixels
  backdropColor: vec4f,  // r, g, b, alpha
  cursorColor: vec4f,    // r, g, b, alpha
  uvRect: vec4f,         // uOffset, vOffset, uScale, vScale
  cornerRadiusPx: f32,
  cursorXPx: f32,
  cursorEnabled: u32,
  hasScoreTexture: u32,
  scoreOpacity: f32,
  backplateBlurPx: f32,
  highlightCount: u32,
  highlightEnabled: u32,
  highlightColor: vec4f, // linear r, g, b, a
  highlightRects: array<vec4f, 16>, // centerU, centerV, halfW, halfH in scoreTexture UV
};

@group(0) @binding(0) var<uniform> uScore: ScoreOverlayUniforms;
@group(0) @binding(1) var scoreSampler: sampler;
@group(0) @binding(2) var scoreTexture: texture_2d<f32>;
@group(0) @binding(3) var bgHdrTexture: texture_2d<f32>;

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

  // Subtle top highlight edge on translucent / frosted backplate
  let edgeBorder = (1.0 - smoothstep(-1.5, 0.5, dist)) * smoothstep(-2.5, -0.5, dist);
  var accumRgb = uScore.backdropColor.rgb * uScore.backdropColor.a + vec3f(0.18, 0.22, 0.30) * edgeBorder * step(0.01, uScore.backdropColor.a);
  var accumAlpha = uScore.backdropColor.a;

  if (uScore.backdropColor.a > 0.005 && uScore.backplateBlurPx > 0.5) {
    let screenUv = clamp(in.pos.xy / max(vec2f(1.0, 1.0), uScore.viewportSize), vec2f(0.0), vec2f(1.0));
    let blurStep = (uScore.backplateBlurPx / max(vec2f(1.0, 1.0), uScore.viewportSize)) * 0.65;
    var blurred = textureSampleLevel(bgHdrTexture, scoreSampler, screenUv, 0.0).rgb * 0.22;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(blurStep.x, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.12;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(-blurStep.x, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.12;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(0.0, blurStep.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.12;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(0.0, -blurStep.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.12;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(blurStep.x, blurStep.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.075;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(-blurStep.x, blurStep.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.075;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(blurStep.x, -blurStep.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.075;
    blurred += textureSampleLevel(bgHdrTexture, scoreSampler, clamp(screenUv + vec2f(-blurStep.x, -blurStep.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb * 0.075;
    accumRgb = mix(blurred, uScore.backdropColor.rgb, uScore.backdropColor.a) + vec3f(0.18, 0.22, 0.30) * edgeBorder;
    accumAlpha = 1.0;
  }

  let sampleUv = uScore.uvRect.xy + in.uv * uScore.uvRect.zw;
  if (uScore.hasScoreTexture != 0u) {
    if (sampleUv.x >= 0.0 && sampleUv.x <= 1.0 && sampleUv.y >= 0.0 && sampleUv.y <= 1.0) {
      let texel = textureSampleLevel(scoreTexture, scoreSampler, sampleUv, 0.0);
      var inkRgb = texel.rgb;
      if (uScore.highlightEnabled != 0u && uScore.highlightCount > 0u && texel.a > 0.05) {
        var hit = false;
        let count = min(uScore.highlightCount, 16u);
        for (var i = 0u; i < count; i = i + 1u) {
          let hr = uScore.highlightRects[i];
          let d = (sampleUv - hr.xy) / max(hr.zw, vec2f(0.0005, 0.0005));
          if (dot(d, d) <= 1.15) {
            hit = true;
            break;
          }
        }
        if (hit) {
          inkRgb = uScore.highlightColor.rgb * 1.25;
        }
      }
      let texAlpha = texel.a * clamp(uScore.scoreOpacity, 0.0, 1.0);
      accumRgb = inkRgb * texAlpha + accumRgb * (1.0 - texAlpha);
      accumAlpha = texAlpha + accumAlpha * (1.0 - texAlpha);
    }
  }

  if (uScore.cursorEnabled != 0u && sampleUv.y >= uScore.cursorVRange.x && sampleUv.y <= uScore.cursorVRange.y) {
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
