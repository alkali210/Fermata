@group(0) @binding(0) var<uniform> sceneHeader: vec4f; // viewport.xy, scale, keyboard opacity
@group(0) @binding(1) var keyboard: texture_2d<f32>;

@vertex
fn vsMain(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((id << 1u) & 2u), f32(id & 2u));
  return vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fsMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // The key faces and shadows already occlude each other in this premultiplied layer.
  return textureLoad(keyboard, vec2i(pos.xy), 0) * sceneHeader.w;
}

@fragment
fn fsCopy(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return textureLoad(keyboard, vec2i(pos.xy), 0);
}
