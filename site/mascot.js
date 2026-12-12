import * as THREE from 'three';

// Each strand is a curved, tapering strip. The root and comb direction are
// shared between puffs of the same detail level; only wind and blink vary.
/** @type {Map<number, THREE.InstancedBufferGeometry>} */
const coats = new Map();

/** @param {number} count */
function puffCoat(count) {
  const cached = coats.get(count);
  if (cached) return cached;
  const geometry = new THREE.InstancedBufferGeometry();
  const roots = new Float32Array(count * 4);
  const locks = new Float32Array(count * 4);
  const normal = new THREE.Vector3();
  const comb = new THREE.Vector3();
  let seed = count;
  const jitter = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296 - 0.5;
  };
  const spacing = 2.5 / Math.sqrt(count);

  for (let i = 0; i < count; i++) {
    // Jitter a Fibonacci sphere to avoid visible rows at the silhouette.
    const y = (i + 0.5) * 2 / count - 1;
    const r = Math.sqrt(1 - y * y);
    const angle = i * 2.39996323;
    normal.set(r * Math.cos(angle) + spacing * jitter(), y + spacing * jitter(),
      r * Math.sin(angle) + spacing * jitter()).normalize();
    const { x, y: v, z } = normal;
    // Low frequency swirls bend neighbouring strands together into locks.
    const sweep = Math.sin(10 * v + 4 * z + Math.sin(11 * x));
    const wave = Math.cos(12 * x + 5 * v - 3 * z);
    comb.set(0.7 * x + 0.55 * sweep, 0.8 * v - 0.52 + 0.48 * wave, -0.45)
      .projectOnPlane(normal).normalize().multiplyScalar(0.18 + 0.07 * jitter());
    const length = 0.165 + 0.028 * sweep * wave + 0.073 * jitter();
    const offset = i * 4;
    normal.toArray(roots, offset);
    roots[offset + 3] = length;
    comb.x += jitter() * 0.085;
    comb.y += jitter() * 0.085;
    comb.z += jitter() * 0.085;
    comb.toArray(locks, offset);
    locks[offset + 3] = jitter();
  }
  const positions = [];
  const indices = [];
  for (let i = 0; i <= 3; i++) {
    positions.push(-1, i / 3, 0, 1, i / 3, 0);
    const j = 2 * i;
    if (i < 3) indices.push(j, j + 1, j + 2, j + 2, j + 1, j + 3);
  }
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('root', new THREE.InstancedBufferAttribute(roots, 4));
  geometry.setAttribute('lock', new THREE.InstancedBufferAttribute(locks, 4));
  geometry.setIndex(indices);
  geometry.instanceCount = count;
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.15);
  coats.set(count, geometry);
  geometry.addEventListener('dispose', () => coats.delete(count));
  return geometry;
}

/**
 * @param {number} color sRGB hex
 * @param {number} radius Outer radius, including fur
 * @param {number} hairCount Number of instanced strands
 */
export function createPuff(color, radius, hairCount) {
  const group = new THREE.Group();
  const head = new THREE.Group();
  head.scale.setScalar(radius);
  group.add(head);
  const core = new THREE.MeshStandardMaterial({ color, roughness: 1 });
  core.color.multiplyScalar(0.64);
  head.add(new THREE.Mesh(new THREE.SphereGeometry(0.812, 36, 24), core));

  const coat = new THREE.ShaderMaterial({
    lights: true,
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.lights, {
      tint: { value: new THREE.Color(color) },
      width: { value: 0.0055 * Math.sqrt(26000 / hairCount) },
      seconds: { value: 0 },
      blink: { value: 1 },
    }]),
    vertexShader: `
      #include <common>
      #include <lights_pars_begin>
      uniform vec3 tint;
      uniform float width, seconds, blink;
      attribute vec4 root, lock;
      varying vec3 fiber;
      void main() {
        float t = position.y;
        vec3 n = root.xyz;
        float phase = seconds * 1.8 + dot(n, vec3(3., 6., 2.));
        vec3 drift = 0.023 * vec3(sin(phase), cos(1.4 * phase), 0.);
        vec3 bend = lock.xyz + drift;
        vec3 curl = cross(n, bend) * (lock.w + 0.25 * sin(phase));
        vec3 tip = root.w * n;
        vec3 p = 0.81 * n + tip * t * (1.5 - 0.5 * t)
          + bend * t * t + curl * t * (1. - t);

        // Recess the fur at each capsule, so even an oblique view has a
        // soft contact shadow and no long strands crossing the eyes.
        vec2 gap = vec2(abs(p.x) - 0.193, max(0., abs(p.y - 0.014) - 0.081 * blink));
        float socket = step(0.68, p.z) * (1. - smoothstep(0.068, 0.148, length(gap)));
        p.z = mix(p.z, min(p.z, 0.894), socket);
        vec3 tangent = tip * (1.5 - t) + 2. * bend * t + curl * (1. - 2. * t);
        vec4 mv = modelViewMatrix * vec4(p, 1.);
        vec2 d = (normalMatrix * tangent).xy;
        vec2 side = normalize(vec2(d.y, -d.x) + vec2(1.e-7));
        float scale = length(modelViewMatrix[0].xyz);
        mv.xy += side * position.x * width * (1. - 0.94 * t) * scale;
        gl_Position = projectionMatrix * mv;

        vec3 N = normalize(normalMatrix * (n + 0.8 * bend));
        vec3 V = isOrthographic ? vec3(0., 0., 1.) : normalize(-mv.xyz);
        vec3 light = ambientLightColor;
        vec3 sheen = vec3(0.);
        #if NUM_HEMI_LIGHTS > 0
          for (int i = 0; i < NUM_HEMI_LIGHTS; i++)
            light += getHemisphereLightIrradiance(hemisphereLights[i], N);
        #endif
        #if NUM_DIR_LIGHTS > 0
          for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
            vec3 L = directionalLights[i].direction;
            vec3 power = directionalLights[i].color;
            light += power * max(0., 0.82 * dot(N, L) + 0.18);
            float glint = max(0., dot(N, normalize(L + V)));
            sheen += power * (0.035 * pow(glint, 26.)
              + 0.052 * pow(1. - abs(dot(N, V)), 3.) * max(0., dot(N, L)));
          }
        #endif
        float shade = (0.59 + 0.65 * t + lock.w * 0.36) * (1. - 0.62 * socket);
        fiber = (tint * light * RECIPROCAL_PI + sheen) * shade;
      }
    `,
    fragmentShader: `
      varying vec3 fiber;
      void main() {
        gl_FragColor = vec4(fiber, 1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  head.add(new THREE.Mesh(puffCoat(hairCount), coat));

  const eyes = new THREE.Group();
  const capsule = new THREE.CapsuleGeometry(0.064, 0.162, 8, 16);
  const enamel = new THREE.MeshStandardMaterial({
    color: color === 0x171925 ? 0xffffff : 0x080910, roughness: 0.24,
  });
  const catchlight = new THREE.SphereGeometry(0.011, 8, 6);
  const sparkle = new THREE.MeshBasicMaterial({ color: 0xffffff });
  for (const sign of [-1, 1]) {
    const eye = new THREE.Mesh(capsule, enamel);
    eye.position.set(0.193 * sign, 0, 0);
    eye.rotation.y = 0.18 * sign;
    const fleck = new THREE.Mesh(catchlight, sparkle);
    fleck.position.set(-0.02, 0.104, 0.053);
    eye.add(fleck);
    eyes.add(eye);
  }
  eyes.position.set(0, 0.014, 0.937);
  head.add(eyes);
  const phase = (group.id * 0.618034) % 1;
  /** @param {number} time */
  group.userData.tick = (time) => {
    const age = time + phase * 3;
    const beat = age % (3.8 + phase * 2.7);
    eyes.scale.y = 0.11 + 0.89 * THREE.MathUtils.smoothstep(Math.abs(beat - 3.3), 0, 0.117);
    coat.uniforms.seconds.value = age;
    coat.uniforms.blink.value = eyes.scale.y;
  };
  return group;
}
