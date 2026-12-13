struct BackgroundUniforms {
  viewportSize: vec2f,
  imageSize: vec2f,
  bgType: u32,       // 0 = solid, 1 = linear gradient, 2 = radial gradient, 3 = image
  fitMode: u32,      // 0 = cover, 1 = contain
  angleRad: f32,
  mediaOpacity: f32,
  colorA: vec4f,
  colorB: vec4f,
  mediaRect: vec4f, // normalized origin and size
};

@group(0) @binding(0) var<uniform> uBg: BackgroundUniforms;
@group(0) @binding(1) var bgSampler: sampler;
@group(0) @binding(2) var bgTexture: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0)
  );
  let p = positions[vid];
  var out: VsOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = vec2f(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  return out;
}

@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  var color = uBg.colorA;

  if (uBg.bgType == 1u) {
    let dir = vec2f(cos(uBg.angleRad), sin(uBg.angleRad));
    let centered = in.uv - vec2f(0.5, 0.5);
    let t = clamp(dot(centered, dir) + 0.5, 0.0, 1.0);
    color = mix(uBg.colorA, uBg.colorB, t);
  } else if (uBg.bgType == 2u) {
    let dist = length((in.uv - vec2f(0.5, 0.5)) * vec2f(uBg.viewportSize.x / max(1.0, uBg.viewportSize.y), 1.0));
    let t = clamp(dist * 1.4142, 0.0, 1.0);
    color = mix(uBg.colorA, uBg.colorB, t);
  } else if (uBg.bgType == 3u) {
    let uv = (in.uv - uBg.mediaRect.xy) / uBg.mediaRect.zw;
    if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) {
      return vec4f(color.rgb, 1.0);
    }
    let size = uBg.viewportSize * uBg.mediaRect.zw;
    let viewAspect = size.x / max(1.0, size.y);
    let imgAspect = uBg.imageSize.x / max(1.0, uBg.imageSize.y);
    var scale = vec2f(1.0, 1.0);
    if (uBg.fitMode == 0u) {
      // Cover
      if (viewAspect > imgAspect) {
        scale.y = imgAspect / viewAspect;
      } else {
        scale.x = viewAspect / imgAspect;
      }
    } else {
      // Contain
      if (viewAspect > imgAspect) {
        scale.x = viewAspect / imgAspect;
      } else {
        scale.y = imgAspect / viewAspect;
      }
    }
    let imgUv = (uv - vec2f(0.5, 0.5)) * scale + vec2f(0.5, 0.5);
    if (all(imgUv >= vec2f(0.0)) && all(imgUv <= vec2f(1.0))) {
      // The media texture's sRGB view decodes to linear light when sampled.
      let media = textureSampleLevel(bgTexture, bgSampler, imgUv, 0.0);
      // Contain may add letterboxing. Fade from the visible image edge in either fit mode.
      let widths = uBg.colorB;
      var opacity = media.a * uBg.mediaOpacity;
      if (any(widths > vec4f(0.0))) {
        let p = select(uv, imgUv, uBg.fitMode == 1u);
        let distances = vec4f(p, vec2f(1.0) - p);
        let ramps = smoothstep(vec4f(0.0), max(widths, vec4f(0.0001)), distances);
        let mask = select(vec4f(1.0), ramps, widths > vec4f(0.0));
        let fade = mask.x * mask.y * mask.z * mask.w;
        // Blend in linear light with a gentle start over dark backgrounds.
        opacity *= fade * fade;
      }
      color = vec4f(mix(color.rgb, media.rgb, opacity), 1.0);
    }
  }

  return vec4f(color.rgb, 1.0);
}
