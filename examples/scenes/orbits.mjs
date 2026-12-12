// Bundle with Three.js before importing. See docs/web-scenes.md.
import * as THREE from 'three'

let renderer, scene, camera, rings
export function init({canvas, width, height}) {
  renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: false})
  renderer.setSize(width, height, false)
  scene = new THREE.Scene()
  scene.background = new THREE.Color(0x060b19)
  camera = new THREE.PerspectiveCamera(46, width / height, 0.1, 50)
  camera.position.z = 7
  const geometry = new THREE.TorusGeometry(1, 0.004, 6, 192)
  rings = Array.from({length: 64}, (_, i) => {
    const material = new THREE.MeshBasicMaterial({
      color: new THREE.Color().setHSL(0.49 + i * 0.0038, 0.75, 0.45),
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    })
    const mesh = new THREE.Mesh(geometry, material)
    scene.add(mesh)
    return mesh
  })
}

export function render({time, performanceTime, recentNotes}) {
  const pulse = recentNotes.reduce((sum, n) =>
    sum + Math.exp(-4 * (performanceTime - n.startMicros / 1e6)) * n.velocity / 127, 0)
  rings.forEach((mesh, i) => {
    const t = i * 0.065 + time * 0.31
    mesh.rotation.set(0.98 + 0.38 * Math.cos(t), 0.32 * Math.sin(t), t)
    mesh.position.set(0.72 * Math.sin(t), -0.58 + 0.15 * Math.cos(t), 0)
    mesh.scale.setScalar(1.25 + i * 0.036 + Math.min(0.25, pulse * 0.06))
    mesh.material.opacity = (0.16 + Math.min(0.22, pulse * 0.08)) * Math.sin(Math.PI * i / 64)
  })
  renderer.render(scene, camera)
}
