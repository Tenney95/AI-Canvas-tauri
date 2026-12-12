import * as THREE from 'three';

/**
 * The trial shares its bounds with the live DOM button. A travelling bend connects
 * the small left-hand preview and the expanded canvas without stretching the iframe.
 * @param {THREE.WebGLRenderer} renderer
 * @param {HTMLElement} host
 */
export function createReel(renderer, host) {
  const shot = /** @type {HTMLElement} */ (host.querySelector('#shot'));
  const img = /** @type {HTMLImageElement} */ (shot.querySelector('img'));
  const scene = new THREE.Scene();
  const camera = new THREE.Camera();
  const texture = new THREE.Texture(img);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 4);
  const uniforms = {
    art: { value: texture }, viewport: { value: new THREE.Vector2() },
    bounds: { value: new THREE.Vector4() }, pointer: { value: new THREE.Vector2() },
    progress: { value: 0 }, clock: { value: 0 }
  };
  const material = new THREE.ShaderMaterial({
    uniforms, side: THREE.DoubleSide, transparent: true,
    vertexShader: `
      uniform vec2 viewport, pointer;
      uniform vec4 bounds;
      uniform float progress, clock;
      varying vec2 st;
      varying float shine;
      void main() {
        st = uv;
        vec2 a = uv - .5;
        float wave = sin(3.14159 * smoothstep(.02, .995, progress));
        float phase = 5.9 * uv.x + 1.35 * a.y - 5.4 * progress;
        float curl = sin(phase);
        float lift = wave * (.66 * curl + .46 * a.x);
        float skew = wave * a.y * (uv.x+.32);
        vec2 bend = vec2(.104 * skew + wave * .028 * cos(4.2 * uv.y - uv.x),
                         .035 * lift + wave * (a.x * (-.01 + .38 * a.y) + .04));
        float z = wave * (.071 * curl + .19*a.x*a.y) + dot(a,pointer)*.035;
        vec2 center = bounds.xy / viewport * 2. - 1.;
        vec2 offset = (a + bend) * (bounds.zw / viewport) * 2.;
        gl_Position = vec4(center * (1. - z) + offset, 0., 1. - z);
        shine = wave * (.57 + .43 * sin(phase + 1.57));
      }`,
    fragmentShader: `
      uniform sampler2D art;
      uniform vec4 bounds;
      uniform vec2 pointer;
      uniform float progress, clock;
      varying vec2 st;
      varying float shine;
      void main(){
        vec2 h = bounds.zw;
        float r = min(24., .032*h.x);
        vec2 d = abs((st-.5)*h)-.5*h+r;
        float edge = length(max(d,0.))+min(0.,max(d.x,d.y))-r;
        if(edge>1.) discard;
        // Fly back from a detail of the storyboard, revealing the other nodes.
        float detail = 1. - smoothstep(.04,.96,progress);
        vec2 uv = (st-.5) * (.978-.43*detail) + .5 + pointer*.008;
        uv += detail * vec2(.118 + sin(clock*.42)*.076, .035*cos(clock*.37));
        vec3 rgb = texture2D(art,uv).rgb;
        vec2 p = (st-.5)*vec2(1.57,1.) + vec2(.09,.04);
        p += .036 * sin(8.*p.yx + clock*.37);
        float arc = length(p) + .049 * sin(6.*atan(p.y,p.x)+clock*.73+length(p)*7.);
        float beam = .5+.5*cos(24.*arc+clock);
        vec3 cobalt = vec3(.012,.032,.75) * (.42+.18*beam+.67*shine);
        rgb = mix(rgb, rgb*vec3(.68,.83,1.4)+cobalt, detail*.87);
        rgb += .29*detail * vec3(.43,.53,1.) * exp(-abs(arc-.4)*16.);
        rgb += .09*shine;
        gl_FragColor = vec4(rgb,1.-smoothstep(-1.,1.,edge));
        #include <colorspace_fragment>
      }`
  });
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(1, 1, 72, 40), material);
  surface.frustumCulled = false;
  scene.add(surface);
  let loaded = false;
  /** @param {number} time @param {number} progress @param {THREE.Vector2} mouse */
  return (time, progress, mouse) => {
    if (!loaded) {
      if (!img.naturalWidth) return;
      texture.needsUpdate = true;
      loaded = true;
      host.classList.add('has-preview');
    }
    const box = shot.getBoundingClientRect();
    const parent = host.getBoundingClientRect();
    uniforms.viewport.value.set(parent.width,parent.height);
    uniforms.bounds.value.set(box.left - parent.left + box.width*.5,
      parent.bottom - box.bottom + box.height*.5, box.width, box.height);
    uniforms.pointer.value.lerp(Math.abs(mouse.x) > 1 ? cameraHome : mouse, .09);
    uniforms.progress.value = progress;
    uniforms.clock.value = time;
    renderer.render(scene, camera);
  };
}

const cameraHome = new THREE.Vector2();
