/** Shared linear HDR pipeline. The editor outline is deliberately the very last operation. */
import * as THREE from 'three';
import type { CinemaScene } from '../../../types/directorCinema';
import environment from './environment.glsl?raw';

const vertex = `
  in vec3 position;
  out vec2 uv;
  void main(){uv=position.xy*.5+.5;gl_Position=vec4(position.xy,0.,1.);}
`;
const downsample = `
  precision highp float;
  uniform sampler2D source;
  uniform vec2 res;
  in vec2 uv;
  out vec4 frag;
  void main(){
    vec3 sum=vec3(0.);
    for(int i=0;i<4;i++)for(int j=0;j<4;j++){
      vec2 at=uv+(vec2(i,j)-1.5)/res;
      sum+=max(textureLod(source,at,0.).rgb-.41,vec3(0.));
    }
    frag=vec4(sum/16.,1.);
  }
`;
const finish = `
  precision highp float;
  uniform sampler2D source,highlights,mask;
  uniform vec2 res;
  uniform bool outline;
  uniform float aperture,frame;
  in vec2 uv;
  out vec4 frag;
  vec3 glow(float lod,vec2 scale){
    vec2 d=scale/res;
    vec3 sum=textureLod(highlights,uv,lod).rgb*4.;
    for(int i=0;i<8;i++){
      float a=float(i)*.785398;
      sum+=textureLod(highlights,uv+vec2(cos(a),sin(a))*d,lod).rgb;
    }
    return sum/12.;
  }
  float grain(vec2 s){return fract(52.982*fract(dot(s,vec2(.06711056,.00583715))));}
  void main(){
    if(abs(uv.y-.5)*res.y>res.x*.5/aperture){frag=vec4(0.,0.,0.,1.);return;}
    vec3 c=textureLod(source,uv,0.).rgb;
    vec2 size=vec2(res.x/1920.);
    c+=glow(0.6,5.4*size)*.19+glow(2.,22.*size)*.20+glow(3.7,61.*size)*.18;
    c+=glow(1.3,vec2(71.,1.6)*size)*.062;
    c*=.83;
    c=sqrt(clamp((c*(2.51*c+.03))/(c*(2.43*c+.59)+.14),0.,1.));
    c+=.015*(grain(gl_FragCoord.xy+frame*7.1)-.5);
    c=(c-.42)*1.055+.406;
    c=c*(247./255.)+5./255.;
    if(outline){
      float p=textureLod(mask,uv,0.).r;
      float edge=0.;
      for(int i=0;i<8;i++){
        float angle=.785398*float(i);
        vec2 at=uv+vec2(cos(angle),sin(angle))*max(1.34,res.x*.00135)/res;
        edge=max(edge,abs(p-textureLod(mask,at,0.).r));
      }
      c=mix(c,vec3(.94,.98,1.),edge*.94);
    }
    frag=vec4(c,1.);
  }
`;

function noiseVolume(seed: number) {
  const data = new Uint8Array(128 ** 3);
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = seed >>> 24;
  }
  const texture = new THREE.Data3DTexture(data, 128, 128, 128);
  texture.format = THREE.RedFormat;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.wrapS = texture.wrapT = texture.wrapR = THREE.RepeatWrapping;
  texture.needsUpdate = true;
  return texture;
}

export function createCinemaPost(renderer: THREE.WebGLRenderer) {
  const floating = renderer.extensions.has('EXT_color_buffer_float');
  const type = floating ? THREE.HalfFloatType : THREE.UnsignedByteType;
  const land = new THREE.WebGLRenderTarget(1, 1, { type, samples: Math.min(4, renderer.capabilities.maxSamples) });
  const layer = new THREE.WebGLRenderTarget(1, 1, { type, depthBuffer: false });
  const highlights = new THREE.WebGLRenderTarget(1, 1, { type, depthBuffer: false, generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter });
  const mask = new THREE.WebGLRenderTarget(1, 1);
  const screen = new THREE.PlaneGeometry(2, 2);
  const fixed = new THREE.Camera();
  const uniforms = {
    res: { value: new THREE.Vector2() }, t: { value: 0 }, frame: { value: 0 },
    eye: { value: new THREE.Vector3() }, forward: { value: new THREE.Vector3() },
    right: { value: new THREE.Vector3() }, up: { value: new THREE.Vector3() },
    ship: { value: new THREE.Vector3() }, lens: { value: 0.77 }, steps: { value: 142 }, normalTaps: { value: 3 },
    landscape: { value: 0 }, skyTone: { value: 0 }, fogAmount: { value: 1 },
    hasPortal: { value: false }, hasJets: { value: false }, outline: { value: false }, aperture: { value: 2.39 },
    texNoise: { value: null as THREE.Data3DTexture | null },
    backdrop: { value: land.texture }, source: { value: layer.texture },
    highlights: { value: highlights.texture }, mask: { value: mask.texture },
  };

  function pass(shader: string, background = false) {
    const material = new THREE.RawShaderMaterial({
      uniforms, vertexShader: vertex, fragmentShader: shader, glslVersion: THREE.GLSL3,
      defines: background ? { LAND_PASS: 1 } : {},
      depthTest: background, depthWrite: background, depthFunc: THREE.AlwaysDepth,
    });
    const quad = new THREE.Mesh(screen, material);
    quad.frustumCulled = false;
    quad.renderOrder = -1;
    const scene = new THREE.Scene();
    scene.add(quad);
    return { scene, material };
  }
  const terrain = pass(environment, true), surface = pass(environment), extract = pass(downsample), grade = pass(finish);
  const passes = [terrain, surface, extract, grade];
  let seed = -1;
  return {
    scene: terrain.scene, mask,
    configure(data: CinemaScene) {
      const world = data.environment;
      if (seed !== world.seed) {
        uniforms.texNoise.value?.dispose();
        uniforms.texNoise.value = noiseVolume(world.seed);
        seed = world.seed;
      }
      uniforms.landscape.value = ['fjord', 'ocean', 'snow', 'space'].indexOf(world.landscape);
      uniforms.skyTone.value = ['dawn', 'noon', 'dusk', 'night'].indexOf(world.sky);
      uniforms.hasPortal.value = world.portal;
      uniforms.hasJets.value = data.actors[0].parts.some((p) => p.pieces.some((piece) => piece.finish === 'jet'));
      uniforms.aperture.value = data.aspectRatio === '2.39:1' ? 2.39 : 16 / 9;
      uniforms.fogAmount.value = world.haze;
    },
    async warmup(camera: THREE.PerspectiveCamera) {
      await Promise.all(passes.map((p) => renderer.compileAsync(p.scene, p === terrain ? camera : fixed)));
    },
    resize(width: number, height: number) {
      if (width === land.width && height === land.height) return;
      for (const target of [land, layer, mask]) target.setSize(width, height);
      highlights.setSize(Math.max(1, Math.floor(width / 4)), Math.max(1, Math.floor(height / 4)));
      uniforms.res.value.set(width, height);
      renderer.setSize(width, height, false);
    },
    draw(camera: THREE.PerspectiveCamera, leader: THREE.Vector3, t: number, frame: number, outline: boolean) {
      const u = uniforms;
      u.t.value = t;
      u.frame.value = frame;
      u.outline.value = outline;
      u.lens.value = camera.projectionMatrix.elements[0] / 2;
      // The landscape was authored with positive Z down the channel. Mesh space is right handed.
      camera.matrixWorld.extractBasis(u.right.value, u.up.value, u.forward.value);
      u.forward.value.negate();
      u.eye.value.copy(camera.position);
      u.ship.value.copy(leader);
      for (const v of [u.eye, u.ship, u.right, u.up, u.forward]) v.value.z *= -1;
      renderer.setRenderTarget(land);
      renderer.render(terrain.scene, camera);
      renderer.setRenderTarget(layer);
      renderer.render(surface.scene, fixed);
      renderer.setRenderTarget(highlights);
      renderer.render(extract.scene, fixed);
      renderer.setRenderTarget(null);
      renderer.render(grade.scene, fixed);
    },
    dispose() {
      for (const p of passes) p.material.dispose();
      for (const target of [land, layer, highlights, mask]) target.dispose();
      uniforms.texNoise.value?.dispose();
      screen.dispose();
    },
  };
}
