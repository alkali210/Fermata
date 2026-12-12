// Stateless ribbons of light. All motion comes from the requested timestamp.
// The soft ribbons need less detail than the foreground stars.
let haze, brushes
export function init({ width, height }) {
  haze = new OffscreenCanvas(400, Math.round(400 * height / width))
  brushes = ['#10c49d', '#3752cd', '#9949c8'].map(tint => {
    const brush = new OffscreenCanvas(1, haze.height)
    const ctx = brush.getContext('2d')
    const gradient = ctx.createLinearGradient(0, 0, 0, haze.height)
    gradient.addColorStop(0, tint + '00')
    gradient.addColorStop(0.45, tint + '00')
    gradient.addColorStop(0.85, tint + '36')
    gradient.addColorStop(1, tint + '00')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, 1, haze.height)
    return brush
  })
}

export function render({ canvas, width, height, time, performanceTime, recentNotes }) {
  const ctx = canvas.getContext('2d')
  const sky = ctx.createLinearGradient(0, 0, 0, height)
  sky.addColorStop(0, '#070e21')
  sky.addColorStop(0.65, '#102445')
  sky.addColorStop(1, '#030812')
  ctx.fillStyle = sky
  ctx.fillRect(0, 0, width, height)
  const scale = Math.min(width, height) / 1080
  ctx.fillStyle = '#bdefff'
  for (let i = 1; i <= 420; i++) {
    ctx.globalAlpha = 0.32 + 0.27 * Math.sin(i * 9 + time * 0.8)
    const s = scale * (1 + i % 3 * 0.5)
    ctx.fillRect(width * (i * 0.618034 % 1), height * (Math.sin(i * 45) * 0.45 + 0.45), s, s)
  }
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'lighter'
  const fog = haze.getContext('2d')
  fog.clearRect(0, 0, haze.width, haze.height)
  fog.globalCompositeOperation = 'lighter'
  brushes.forEach((brush, band) => {
    for (let i = 0; i < haze.width; i++) {
      const x = i / haze.width
      const wave = Math.sin(x * 5 + time * 0.23 + band * 1.7)
      const y = 0.56 + 0.13 * wave + 0.04 * Math.cos(x * 13 - time * 0.31)
      fog.drawImage(brush, i, (y - 0.85) * haze.height)
    }
  })
  ctx.drawImage(haze, 0, 0, width, height)
  for (const n of recentNotes) {
    const age = performanceTime - n.startMicros / 1e6
    const x = width * (n.midiPitch - 21) / 87
    const y = height * (0.69 - age * 0.12)
    const r = (130 + age * 120) * scale
    const light = ctx.createRadialGradient(x, y, 0, x, y, r)
    light.addColorStop(0, '#35eacc')
    light.addColorStop(1, '#35eacc00')
    ctx.globalAlpha = n.velocity / 127 * 0.52 * Math.exp(-age * 2.7)
    ctx.fillStyle = light
    ctx.fillRect(x-r, y-r, 2*r, 2*r)
  }
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
}
