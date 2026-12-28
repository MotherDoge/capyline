// The Capyline mark: a C, and a line that leaves it to reach someone else.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
export { THREE };
export const COLOR = { blue: '#1d43cf', red: '#e2512f', yellow: '#ffd43b', white: '#ffffff', ink: '#13161d' };
export const clay = (c, o = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.42, metalness: 0, envMapIntensity: 0.55, ...o });
export function mark({ c = COLOR.blue, line = COLOR.yellow, ball = COLOR.red } = {}) {
  const g = new THREE.Group(), R = 1, r = 0.27, gap = 0.62; // half the opening, in radians
  const mc = clay(c), ml = clay(line), mb = clay(ball);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(R, r, 48, 160, Math.PI * 2 - gap * 2), mc); ring.rotation.z = gap; g.add(ring);
  for (const a of [gap, -gap]) { const s = new THREE.Mesh(new THREE.SphereGeometry(r, 40, 32), mc); s.position.set(Math.cos(a) * R, Math.sin(a) * R, 0); g.add(s); }
  const rod = new THREE.Group(), len = 1.62, bar = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 1, 40), ml), cap = new THREE.Mesh(new THREE.SphereGeometry(0.15, 32, 24), ml);
  bar.rotation.z = Math.PI / 2; rod.add(bar, cap); g.add(rod);
  const end = new THREE.Mesh(new THREE.SphereGeometry(0.34, 56, 40), mb); g.add(end);
  g.userData = { ring, end, rod, mc, ml, mb, /** 0: the line is still inside the C. 1: it has arrived. */ reach(k) { const L = Math.max(0.001, len * k); bar.scale.y = L; bar.position.x = L / 2; end.position.x = L + 0.12 * k; } };
  g.userData.reach(1);
  return g;
}
export function stage(renderer, scene) {
  const pm = new THREE.PMREMGenerator(renderer); scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
  const key = new THREE.DirectionalLight('#ffffff', 1.25); key.position.set(-3, 5, 6); scene.add(key);
  const rim = new THREE.DirectionalLight('#dfe6ff', 0.45); rim.position.set(5, -2, 3); scene.add(rim);
}
