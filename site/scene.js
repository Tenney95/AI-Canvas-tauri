import * as THREE from 'three';
import { createPuff } from './mascot.js';
import { createTunnel } from './tunnel.js';
import { createReel } from './reel.js';
import { createPilot } from './astronaut.js';

const { smoothstep, lerp, degToRad } = THREE.MathUtils;

/** @param {HTMLElement} host */
function trackPointer(host) {
  const point = new THREE.Vector2(4, 4);
  /** @param {PointerEvent} event */
  function move(event) {
    const box = host.getBoundingClientRect();
    point.set((event.clientX - box.left) / box.width * 2 - 1, 1 - (event.clientY - box.top) / box.height * 2);
  }
  host.addEventListener('pointerdown', move);
  host.addEventListener('pointermove', move);
  host.addEventListener('pointerleave', () => point.set(4, 4));
  host.addEventListener('pointercancel', () => point.set(4, 4));
  return point;
}

function studio() {
  const scene = new THREE.Scene();
  const main = new THREE.DirectionalLight(0xfffbf5, 2.25);
  const edge = new THREE.DirectionalLight(0x799eff, 2);
  main.position.set(-4, 6, 4);
  edge.position.set(5, 2, -4);
  scene.add(main, edge, new THREE.HemisphereLight(0xffffff, 0x8b99c8, 1.8));
  return scene;
}

// Rounded four-point star with reflected strips of light.
function createStar() {
  const geometry = new THREE.SphereGeometry(1, 80, 40);
  const pos = geometry.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    pos.setXYZ(i, x * (1 - .78 * Math.sqrt(y*y + .003)), y * (1 - .78 * Math.sqrt(x*x + .003)), pos.getZ(i) * .28);
  }
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, new THREE.ShaderMaterial({
    vertexShader: `
      varying vec3 ray;
      void main(){
        vec4 mv = modelViewMatrix * vec4(position,1.);
        ray = reflect(normalize(mv.xyz),normalize(normalMatrix * normal));
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      varying vec3 ray;
      void main(){
        vec3 r = normalize(ray);
        float y = r.y + .26*r.x + .18*sin(r.z*6.);
        vec3 c = mix(vec3(.03,.06,.18), vec3(.88,.92,1.), smoothstep(-.8,.5,y));
        c += .8*exp(-32.*abs(y+.16)) + .4*exp(-10.*abs(y-.7));
        c = mix(c, vec3(.05,.17,1.), 1.-smoothstep(.0,.36,abs(y+.63)));
        c *= 1. - .83*smoothstep(.9,.97,sin(8.*y+2.*r.z));
        gl_FragColor = vec4(c,1.);
      }`
  }));
}

/** @param {THREE.WebGLRenderer} renderer @param {HTMLElement} host */
function createSwarm(renderer, host) {
  const scene = studio();
  const camera = new THREE.PerspectiveCamera(22, 1, .1, 20);
  const distance = 1 / Math.tan(degToRad(camera.fov / 2));
  camera.position.z = distance;
  const pointer = trackPointer(host.parentElement || host);
  const gaze = new THREE.Vector2();
  const compact = host.clientWidth < 800;
  const bodies = Array.from(host.querySelectorAll('i'), (el, i) => {
    const star = el.classList.contains('silver');
    const color = el.classList.contains('blue') ? 0x153dff : el.classList.contains('dark') ? 0x171925 : 0xffffff;
    const hairs = compact ? (i === 6 || i === 7 ? 8500 : 5200) :
      el.offsetWidth > 365 ? 26000 : el.offsetWidth > 225 ? 14000 : 6500;
    const model = star ? createStar() : createPuff(color, 1, hairs);
    scene.add(model);
    return {
      el, model, star, radius: 0, angle: 0, anchor: new THREE.Vector3(),
      velocity: new THREE.Vector3(), offset: new THREE.Vector3(), phase: i * 2.57
    };
  });
  let width = 0, height = 0, last = 0;
  function layout() {
    width = host.clientWidth;
    height = host.clientHeight;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    bodies.forEach((b, i) => {
      const style = getComputedStyle(b.el);
      const z = b.star ? .94 : i >= 6 && i !== 8 ? .4 : i === 8 ? -1.1 : -.32 + i * .085;
      const k = 1 - z / distance;
      b.anchor.set((parseFloat(style.left) * 2 - width) / height * k, (1 - parseFloat(style.top) * 2 / height) * k, z);
      b.radius = b.el.offsetWidth / height * k;
      b.model.visible = b.radius > 0;
      b.model.scale.setScalar(b.radius);
      b.angle = -degToRad(parseFloat(style.getPropertyValue('--angle')));
      b.offset.setScalar(0);
      b.velocity.setScalar(0);
    });
  }
  const delta = new THREE.Vector3();
  const ray = new THREE.Vector3();
  /** @param {number} seconds @param {number} progress */
  return (seconds, progress) => {
    if (width !== host.clientWidth || height !== host.clientHeight) layout();
    const dt = Math.min(.04, Math.max(0, seconds - last));
    last = seconds;
    const active = pointer.x < 2;
    gaze.x = lerp(gaze.x, active ? pointer.x : 0, 1 - Math.exp(-7 * dt));
    gaze.y = lerp(gaze.y, active ? pointer.y : 0, 1 - Math.exp(-7 * dt));
    ray.set(pointer.x * camera.aspect, pointer.y, -distance).normalize();
    for (const b of bodies) {
      const a = seconds * .63 + b.phase;
      const pos = b.model.position.copy(b.anchor).add(b.offset);
      pos.x += Math.cos(a) * .046;
      pos.y += Math.sin(a * 1.13) * .06;
      pos.z += Math.sin(a) * .1;
      b.velocity.addScaledVector(b.offset, -24 * dt);
      if (active) {
        // Distance to the pointer ray, measured on this body's own depth plane.
        delta.copy(pos).sub(camera.position);
        delta.addScaledVector(ray, -delta.dot(ray));
        const push = b.radius + .22 - delta.length();
        if (push > 0) b.velocity.addScaledVector(delta.normalize(), 46 * dt * push);
      }
    }
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      for (let j = i + 1; j < bodies.length; j++) {
        const other = bodies[j];
        delta.subVectors(b.model.position, other.model.position);
        const overlap = (b.radius + other.radius) * .94 - delta.length();
        if (overlap <= 0 || !b.radius || !other.radius) continue;
        delta.normalize();
        b.velocity.addScaledVector(delta, overlap * 32 * dt);
        other.velocity.addScaledVector(delta, -overlap * 32 * dt);
      }
      b.velocity.multiplyScalar(Math.exp(-5.2 * dt));
      b.offset.addScaledVector(b.velocity, dt).clampLength(0, Math.min(.26, camera.aspect * .19));
      const t = b.phase + seconds * .78;
      const obj = b.model;
      obj.rotation.set(-gaze.y * .3 + Math.sin(t) * .14 + obj.position.y * .19,
        gaze.x * .36 + Math.cos(t) * .15 - obj.position.x * .25,
        b.angle + Math.sin(t) * .17 + progress * .42 * Math.cos(b.phase), 'YXZ');
      if (b.star) obj.rotation.y += seconds * .42;
      else obj.userData.tick(seconds);
    }
    camera.position.z = distance - progress * .85;
    camera.rotation.z = progress * .08;
    renderer.render(scene, camera);
  };
}

function createGlass() {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([-.85,-.44,0, .24,.66,.08, .95,-.18,0], 3));
  geometry.setAttribute('bary', new THREE.Float32BufferAttribute([1,0,0, 0,1,0, 0,0,1], 3));
  const material = new THREE.ShaderMaterial({
    side: THREE.DoubleSide, transparent: true, depthWrite: false,
    vertexShader: `
      attribute vec3 bary;
      varying vec3 edges, tint, reflection;
      void main(){
        vec4 view = modelViewMatrix * instanceMatrix * vec4(position,1.);
        vec3 n = normalize(normalMatrix * instanceMatrix[2].xyz);
        reflection = reflect(normalize(view.xyz), n);
        tint = instanceColor;
        edges = bary;
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      varying vec3 edges, tint, reflection;
      void main(){
        vec3 r = normalize(reflection);
        float bevel = 1. - smoothstep(.002,.024,min(edges.x,min(edges.y,edges.z)));
        float flash = pow(max(0., dot(r,normalize(vec3(.26,.66,.78)))), 12.);
        float bar = smoothstep(.93,1.,cos(12.*r.y + 3.*r.z));
        vec3 c = tint * (.48+.38*r.y) + vec3(.45,.81,1.) * (flash + .45*bar + .32*bevel);
        c += .23*tint * smoothstep(.1,.92,sin(17.*r.x + 6.*r.z));
        gl_FragColor = vec4(c, min(.95,.46 + .45*flash + .22*bevel));
        #include <colorspace_fragment>
      }`
  });
  const mesh = new THREE.InstancedMesh(geometry, material, 520);
  mesh.frustumCulled = false;
  const transform = new THREE.Object3D();
  const fragments = Array.from({ length: mesh.count }, (_, i) => {
    const angle = i * 2.4;
    mesh.setColorAt(i, new THREE.Color([0xd1f7ff, 0x4257fb, 0x77aaff, 0x9896ff][i % 4]));
    return {
      x: Math.cos(angle), y: Math.sin(angle), spin: Math.random() * 12 - 6,
      radius: .09 + Math.random() * .62, speed: .36 + Math.random() * 1.4,
      size: .014 + Math.random() ** 5 * .31
    };
  });
  /** @param {number} t */
  function update(t) {
    mesh.visible = t > 0;
    if (!mesh.visible) return;
    fragments.forEach((p, i) => {
      const travel = Math.max(0, t - p.radius * .085);
      const r = p.radius + p.speed * travel;
      transform.position.set(p.x * r * 1.38, p.y * r - .6 * travel * travel, .2 + travel * p.speed);
      transform.rotation.set(p.spin * travel, p.y * travel * 9, p.x + travel * p.spin);
      transform.scale.setScalar(p.size * smoothstep(travel, 0, .084) * (1-smoothstep(t,.8,1)));
      transform.updateMatrix();
      mesh.setMatrixAt(i, transform.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  }
  return { mesh, update };
}

/** @param {THREE.WebGLRenderer} renderer @param {HTMLElement} host */
function createFlight(renderer, host) {
  const scene = new THREE.Scene();
  scene.environment = softboxes();
  scene.environmentIntensity = .41;
  const sun = new THREE.DirectionalLight(0xfff4e5, 2.45);
  const rim = new THREE.DirectionalLight(0xa2c8ff,3.2);
  const bounce = new THREE.HemisphereLight(0xd9e1ff,0x88aaff,1.18);
  rim.position.set(2,3,-3);
  scene.add(sun,sun.target,rim,bounce);
  renderer.shadowMap.enabled = true;
  sun.castShadow = true;
  const resolution = host.clientWidth < 820 ? 512 : 1024;
  sun.shadow.mapSize.set(resolution,resolution);
  sun.shadow.bias = -.00032;
  sun.shadow.radius = 1.6;
  const sunDirection = new THREE.Vector3(-4,5,4).normalize();
  const camera = new THREE.PerspectiveCamera(35, 1, .02, 100);
  const depth = 1 / Math.tan(degToRad(camera.fov * .5));
  camera.position.z = depth;
  const pilot = createPilot(softBox);
  const glass = createGlass();
  const tunnel = createTunnel(host.clientWidth < 820);
  const orbit = new THREE.TextureLoader().load(new URL('./assets/orbit.webp', import.meta.url).href);
  orbit.colorSpace = THREE.SRGBColorSpace;
  const u = {
    earth: { value: orbit }, corridor: { value: tunnel.texture },
    t: { value: 0 }, size: { value: new THREE.Vector2() }
  };
  // Keep the same screen surface as its borders pass the camera. The corridor
  // is a second scene rendered from inside the moving tunnel.
  const portal = new THREE.ShaderMaterial({
    uniforms: u, depthWrite: false,
    vertexShader: `varying vec2 vUv;
      void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `
      varying vec2 vUv;
      uniform sampler2D earth,corridor;
      uniform float t;
      uniform vec2 size;
      // Offset each wedge at impact before the instanced shards detach.
      vec3 crack(vec2 p) {
        float radius = length(p);
        float sector = (atan(p.y,p.x)+3.14159) * 4.29718 + .09*sin(38.*radius);
        vec2 cell = vec2(sector, radius*7. + .4*sin(sector*1.7));
        vec2 line = abs(fract(cell-.5)-.5);
        vec2 light = 1. - smoothstep(vec2(0.),fwidth(cell)*1.1,line);
        float key = dot(floor(cell),vec2(27.6,115.));
        float spread = smoothstep(25.06,25.23,t-.2*radius)*(1.-smoothstep(25.37,26.13,t-.28*radius));
        return vec3(.031*vec2(sin(key),cos(key)), .46*light.x+.15*light.y)*spread;
      }
      void main(){
        vec2 q = (vUv-.5) * size;
        float shortSide = min(size.x,size.y);
        vec2 d = abs(q) - size*.5 + .06*shortSide;
        float edge = (length(max(d,0.)) + min(max(d.x,d.y),0.))/shortSide;
        if(edge > .06) discard;
        vec2 uv = .5 + q/(size - .08*shortSide);
        vec2 earthUV = uv;
        earthUV.x = .5 + (uv.x-.5)*min(1.,size.x/size.y*.61);
        float leave = smoothstep(7.72,9.2,t);
        earthUV.y += leave*.42;
        vec3 c = texture2D(earth,earthUV).rgb * (1.-smoothstep(8.2,9.5,t));
        if(t>13.4) {
          vec3 split = t>25.06 && t<26.46 ? crack(q/shortSide) : vec3(0.);
          c = mix(c,texture2D(corridor,uv+split.xy).rgb,smoothstep(13.4,14.26,t));
          c += split.z * vec3(.55,.85,1.);
        }
        float ring = length(q)*.76;
        vec3 spectrum = .72+.28*cos(61.*ring+vec3(0.,2.,4.));
        c += vec3(.033,.044,.05)*spectrum*exp(-19.*abs(ring-1.))*
          smoothstep(8.7,11.7,t)*(1.-smoothstep(16.,20.,t));
        if(edge > .021) c=vec3(.003+.009*pow(vUv.y,3.)+.14*smoothstep(.054,.06,edge));
        gl_FragColor=vec4(c,1.);
        #include <colorspace_fragment>
      }`
  });
  const monitor = new THREE.Mesh(new THREE.PlaneGeometry(),portal);
  // Clip the first approach to the tilted display. Release it for the later breakout.
  monitor.renderOrder = -1;
  portal.stencilRef = 1;
  portal.stencilZPass = THREE.ReplaceStencilOp;
  /** @type {Set<THREE.Material>} */
  const suitMaterials = new Set();
  pilot.group.traverse(child => {
    if (child instanceof THREE.Mesh) {
      child.material.stencilRef = 1;
      child.material.stencilFunc = THREE.EqualStencilFunc;
      suitMaterials.add(child.material);
    }
  });
  const stand = new THREE.Mesh(new THREE.BoxGeometry(.46,.53,.05),
    new THREE.MeshStandardMaterial({color:0x828492, metalness:.35}));
  const frame = new THREE.Group();
  frame.add(monitor,stand);
  scene.add(frame,pilot.group,glass.mesh);
  const pointer = trackPointer(host);
  const layout = /** @type {HTMLElement} */ (host.querySelector('.monitor'));
  const tilt = new THREE.Vector2();
  const halo = new THREE.Mesh(new THREE.PlaneGeometry(.49,.49), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { power: { value: 0 } },
    vertexShader: `varying vec2 st;
      void main(){st=uv-.5;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
    fragmentShader: `varying vec2 st;
      uniform float power;
      void main(){
        float d=length(st);
        float v=exp(-22.*d) + .64*(exp(-220.*abs(st.y))+exp(-310.*abs(st.x)))*exp(-6.*d);
        gl_FragColor=vec4(.82,.91,1.,v*power);
      }`
  }));
  scene.add(halo);
  /** @param {number} seconds @param {number} p */
  return (seconds,p) => {
    // Keyframes in reference seconds rather than frame counts, reversible at any scroll speed.
    const t = p*21 + 7.5;
    /** @param {number} a @param {number} b */
    const ramp = (a,b) => smoothstep(t,a,b);
    const w = host.clientWidth, h = host.clientHeight, aspect = w/h;
    const portrait = 1-smoothstep(aspect,.46,1.18);
    const push = ramp(7.56,8.87);
    const focus = ramp(8.24,9.9);
    const run = ramp(10.75,13.84);
    const tumble = ramp(13.2,22.92);
    const hide = ramp(19.6,21.1);
    const back = ramp(23.12,24.69);
    const pull = ramp(24.74,25.4);
    const jump = ramp(25.33,26.31);
    const drop = ramp(26.21,26.81);
    const swing = ramp(26.12,26.48)-ramp(26.48,26.9);
    const width = layout.offsetWidth/h;
    const x = ((2*layout.offsetLeft+layout.offsetWidth)/h-aspect)*(1-push);
    const y = (1-(2*layout.offsetTop+layout.offsetHeight)/h)*(1-push);
    const fullW = 2.22*aspect;
    const fullH = 2.22;
    const finalW = Math.min(1.58*aspect + portrait*.25,2.84);
    const mw = lerp(lerp(2*width,fullW,push),finalW,pull);
    const mh = lerp(lerp(width*1.44,fullH,push),finalW*.57,pull);
    camera.aspect=aspect;
    camera.updateProjectionMatrix();
    tilt.x=lerp(tilt.x,pointer.x>1?0:pointer.x,.08);
    tilt.y=lerp(tilt.y,pointer.y>1?0:pointer.y,.08);
    frame.rotation.set(.06*tilt.y*(1-push),(.08+.07*tilt.x)*(1-push),
      -.14*Math.sin(push*Math.PI) - .04*(1-push) + .08*Math.sin(pull*Math.PI));
    frame.position.set(x,y+.04*pull+2.32*drop,0);
    monitor.scale.set(mw,mh,1);
    stand.visible = t>24.93;
    stand.position.set(0,-mh*.5 + .27 - .52*pull,-.08);
    stand.scale.x = Math.min(1,aspect);
    u.size.value.set(mw,mh);
    u.t.value=t;
    frame.visible=t<26.82;
    portal.stencilWrite = t<8.9;
    for (const material of suitMaterials) material.stencilWrite = portal.stencilWrite;
    if (t>13.4 && frame.visible) tunnel.render(renderer,t,seconds,mw/mh);

    // The pilot is independent of the screen. Move it away from the camera
    // through the type and return in front of the monitor at the impact.
    const initial = Math.min(.385,width*.52);
    const mid = lerp(initial,Math.min(.895,aspect*.94),push);
    const recede = lerp(mid,.116,run);
    const far = recede*(1-.89*hide);
    const emerge = lerp(far,.56-.12*portrait,back);
    const landing = aspect > 1 ? .875-.3*portrait : Math.min(.51,aspect*1.035);
    const height = lerp(lerp(emerge,.875-.3*portrait,jump) + .052*swing, landing, drop);
    const z = .32 + focus*.48 - run*4.1 + back*3.56 + jump*.84;
    const k = 1-z/depth;
    const duet = (aspect > 1 ? .39*aspect : .03)*ramp(26.8,27.61);
    const floating = 1-ramp(26.18,26.6);
    const drift = .085*Math.sin(2*t)*run*(1-back) + duet;
    const py = y - (1-push)*initial*.24 - (.449-.18*portrait)*push*(1-run)
      + .096*jump - .26*swing - (.31-.02*portrait)*drop + Math.sin(seconds*1.34)*.018*floating;
    pilot.group.visible = t < 21 || t>23.11;
    pilot.group.position.set((x+drift+.018*Math.sin(seconds)*floating)*k,py*k,z);
    pilot.group.scale.setScalar(height*k/1.88);
    pilot.group.rotation.set(.056*Math.sin(seconds)*floating + Math.PI*2*tumble,
      (1-push)*.33 + .17*tilt.x*floating + Math.PI*ramp(10.86,11.94) + Math.PI*ramp(16.8,23.5)
      - .21*ramp(26.68,27.68)*(1-portrait),
      .046*Math.sin(seconds*.9)*floating + Math.PI*2*smoothstep(t,14.1,23.94) + .19*swing);
    pilot.pose(seconds,t);
    // Follow the suit with a tight shadow frustum, including during the long pull-back.
    const scale = pilot.group.scale.x;
    sun.target.position.copy(pilot.group.position);
    sun.position.copy(sun.target.position).addScaledVector(sunDirection,5*scale);
    sun.castShadow = height>.22 && pilot.group.visible;
    if (sun.castShadow) {
      const span = 2.34*scale;
      Object.assign(sun.shadow.camera,{left:-span,right:span,top:span,bottom:-span,near:scale,far:9*scale});
      sun.shadow.camera.updateProjectionMatrix();
      sun.shadow.normalBias = .012*scale;
    }
    const cabin = ramp(22,24.7)*(1-ramp(26,26.86));
    rim.color.setRGB(.36-.23*cabin,.58-.29*cabin,1);
    rim.intensity = 3.1+2.6*cabin;
    sun.intensity = 2.25-.64*cabin;
    sun.color.setRGB(1-.47*cabin,.897-.29*cabin,.84+.16*cabin);
    bounce.groundColor.setRGB(.31-.22*cabin,.42-.26*cabin,.82);
    halo.visible = t<11.5;
    if(halo.visible) {
      pilot.glint.getWorldPosition(halo.position);
      halo.scale.setScalar(height*1.62);
      halo.material.uniforms.power.value = (.77+.23*Math.sin(seconds*2.2))*(1-ramp(10.36,11.3));
    }
    glass.update(ramp(25.03,26.95));
    glass.mesh.visible = t>25.12 && t<26.95;
    glass.mesh.scale.set(Math.min(aspect*.68,1),1,1);
    renderer.render(scene,camera);
  };
}

/** @param {THREE.WebGLRenderer} renderer */
function createCast(renderer) {
  const scene = studio();
  const camera = new THREE.PerspectiveCamera(32, 1.55, 0.1, 30);
  camera.position.z = 12;
  const album = new THREE.Group();
  scene.add(album);

  const border = new THREE.Shape();
  border.moveTo(-1.56, -2.05);
  border.lineTo(1.56, -2.05);
  border.quadraticCurveTo(1.69, -2.05, 1.69, -1.92);
  border.lineTo(1.69, 1.92);
  border.quadraticCurveTo(1.69, 2.05, 1.56, 2.05);
  border.lineTo(-1.56, 2.05);
  border.quadraticCurveTo(-1.69, 2.05, -1.69, 1.92);
  border.lineTo(-1.69, -1.92);
  border.quadraticCurveTo(-1.69, -2.05, -1.56, -2.05);
  const paper = new THREE.ExtrudeGeometry(border, {
    depth: 0.052, bevelSize: 0.026, bevelThickness: 0.026, bevelSegments: 3
  });
  const matte = new THREE.MeshStandardMaterial({ color: 0xf9faff, roughness: 0.46 });
  const front = new THREE.PlaneGeometry(3.35, 4.07);
  const quadUV = `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
    }`;
  const shadowPlane = new THREE.PlaneGeometry(5.5, 6.2);
  const shade = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, vertexShader: quadUV,
    fragmentShader: `
      varying vec2 vUv;
      void main() {
        vec2 d = max(abs(vUv - .5) * vec2(5.5,6.2) - vec2(1.39,1.75), 0.);
        gl_FragColor = vec4(.002,.004,.08,.54 * exp(-4.2 * dot(d,d)));
        #include <colorspace_fragment>
      }`
  });
  const cards = [
    { side: -1, color: 0x193df4, bg: 0x94eafa },
    { side: 1, color: 0x171925, bg: 0xffb7dc },
    { side: 0, color: 0xffffff, bg: 0x252956 }
  ].map(({ side, color, bg }) => {
    const card = new THREE.Group();
    const shadow = new THREE.Mesh(shadowPlane, shade);
    shadow.position.set(0.14, -0.31, -0.11);
    const print = new THREE.Mesh(front, new THREE.ShaderMaterial({
      uniforms: { tint: { value: new THREE.Color(bg) } },
      vertexShader: quadUV,
      fragmentShader: `
        varying vec2 vUv;
        uniform vec3 tint;
        float rounded(vec2 p, vec2 b, float r) {
          vec2 a = abs(p) - b + r;
          float d = length(max(a,0.)) + min(max(a.x,a.y),0.) - r;
          return 1. - smoothstep(-.008, .008, d);
        }
        void main() {
          vec2 p = (vUv - .5) * vec2(3.35,4.07);
          vec2 uv = p - vec2(0.,.24);
          vec3 ink = vec3(.98, .98, 1.) * (.87 + .11 * vUv.y - .05 * vUv.x);
          vec3 printColor = tint * (.94 + .24 * vUv.y - .17 * vUv.x);
          vec2 delta = uv - vec2(.13, -.27);
          printColor *= 1. - .77 * exp(-dot(delta,delta));
          ink = mix(ink, printColor, rounded(uv,vec2(1.48,1.58),.065));
          ink = mix(ink,vec3(.012,.015,.03),rounded(p+vec2(1.04,1.68),vec2(.425,.067),.063));
          ink = mix(ink,vec3(.53,.56,.65),rounded(p-vec2(1.11,-1.68),vec2(.358,.067),.063));
          gl_FragColor = vec4(ink, 1.);
          #include <colorspace_fragment>
        }`
    }));
    print.position.z = 0.081;
    const puff = createPuff(color, 1, 6000);
    card.add(shadow, new THREE.Mesh(paper, matte), print, puff);
    album.add(card);
    return { side, card, puff };
  });

  const focus = new THREE.Vector2();
  let hover = 0, last = 0;
  /** @param {number} time @param {number} scroll @param {THREE.Vector2} pointer */
  return (time, scroll, pointer) => {
    const active = Math.abs(pointer.x) <= 1 && Math.abs(pointer.y) <= 1;
    const dt = Math.min(0.06, Math.max(0, time - last));
    last = time;
    const ease = 1 - Math.exp(-8.5 * dt);
    hover += (Number(active) - hover) * ease;
    focus.x += ((active ? pointer.x : 0) - focus.x) * ease;
    focus.y += ((active ? pointer.y : 0) - focus.y) * ease;
    const enter = 1 - THREE.MathUtils.smoothstep(scroll, 0, 0.37);
    album.rotation.set(-focus.y * 0.18, focus.x * 0.24, (scroll - 0.5) * 0.13);
    album.position.y = -1.5 * enter;
    for (const { side, card, puff } of cards) {
      const wave = Math.sin(time * 1.45 + side * 1.94);
      const selected = hover * Math.max(0, 1 - Math.abs(focus.x * 1.58 - side));
      card.position.set(side * (2.75 + hover * 0.24 - enter * 1.44),
        0.087 * wave + selected * 0.26 - Math.abs(side) * 0.16,
        (side ? -0.87 : 0.89) + selected * 0.47);
      card.rotation.set(0.045 * wave + enter * 0.65, -side * (0.14 + hover * 0.18),
        -side * (0.25 + hover * 0.16 - 0.21 * enter) + 0.048 * wave + (side ? 0 : 0.059));
      puff.position.set(side * 0.074, 0.25 + 0.06 * wave + 0.27 * selected, 0.35 + 0.83 * selected);
      puff.rotation.set(-focus.y * 0.21 + 0.04 * wave, focus.x * 0.29 - side * 0.035, -0.091 * wave);
      puff.scale.setScalar(1.29 + 0.135 * selected);
      puff.userData.tick(time);
    }
    renderer.render(scene, camera);
  };
}

/** @param {THREE.WebGLRenderer} renderer */
function createFilm(renderer) {
  const scene = studio();
  const camera = new THREE.PerspectiveCamera(32, 1.55, 0.1, 34);
  camera.position.z = 12;
  const orbit = new THREE.TextureLoader().load('assets/orbit.webp');
  orbit.colorSpace = THREE.SRGBColorSpace;
  orbit.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  const phase = { value: 0 };
  const wind = { value: 0 };
  const feed = { value: 0 };

  // A twisted strip with moving sprocket holes and separate exposures of the same orbit.
  const strip = new THREE.PlaneGeometry(20, 3.66, 240, 16);
  const film = new THREE.Mesh(strip, new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: { orbit: { value: orbit }, phase, wind, feed },
    vertexShader: `
      uniform float phase, wind;
      varying vec2 vFilm;
      varying vec3 vView;
      void main() {
        float x = position.x;
        float twist = .42 * sin(.68*x + phase) + wind;
        float y = .44 * sin(.74*x + phase - .3) + position.y * cos(twist);
        float z = 1.06 * cos(.74*x + phase) + position.y * sin(twist);
        vec4 view = modelViewMatrix * vec4(x,y,z,1.);
        vView = view.xyz;
        vFilm = vec2(x / 4.81, uv.y);
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      uniform sampler2D orbit;
      uniform float feed;
      varying vec2 vFilm;
      varying vec3 vView;
      void main() {
        vec2 filmUV = vec2(vFilm.x + feed, vFilm.y);
        float frame = floor(filmUV.x + .5);
        vec2 p = vec2(fract(filmUV.x + .5), filmUV.y);
        float y = abs(p.y - .5);
        float side = abs(p.x - .5);
        vec2 hole = vec2(abs(fract(p.x * 11.) - .5), abs(y - .435));
        vec2 corner = max(hole - vec2(.18, .016), 0.) * vec2(.12,1.);
        float edge = length(corner);
        if (edge < .013) discard;

        // Compute the actual surface normal before projecting a broad studio softbox.
        vec3 n = normalize(cross(dFdx(vView), dFdy(vView)));
        vec3 r = reflect(normalize(vView),n);
        float glaze = pow(max(0.,dot(r,normalize(vec3(-.5,.67,.57)))),16.);
        float rim = pow(1. - abs(dot(n,normalize(vView))),2.);
        vec3 spectrum = .55 + .45 * cos(vec3(.1,2.3,4.7) + 7.7*r.x + 4.*r.y);
        vec3 color = vec3(.022,.028,.058) + spectrum * (.041 + .24*rim);
        color += vec3(.48,.65,1.) * (1.-smoothstep(.014,.021,edge));
        color += vec3(.24,.40,.67) * smoothstep(.492,.5,y);

        // Dolly in and tilt through consecutive frames. Green, red and blue travel
        // through slightly different paths at oblique angles of the film base.
        float i = mod(frame + 1.,3.) - 1.;
        vec2 cell = (p - .5) * vec2(1.05,1.375);
        float a = .21*i;
        vec2 q = mat2(cos(a),-sin(a),sin(a),cos(a)) * cell;
        q = q * (.59 - i*.11) + vec2(.428 - i*.12,.30 - i*.052);
        vec2 dispersion = (.0021 + .007*rim) * r.xy;
        vec3 image = vec3(texture2D(orbit,q + dispersion).r,
                          texture2D(orbit,q).g,
                          texture2D(orbit,q - dispersion).b);
        image = image * vec3(1.21,1.24,1.34) + vec3(.001,.005,.025);
        image += (.014 + .016 * p.y) * spectrum;
        float frameArea = 1.-smoothstep(-.002,.002,max(side-.479, y-.361));
        color = mix(color,image,frameArea);
        color += (.15 + .32*spectrum) * glaze * (1.-.53*frameArea);
        color += .14 * spectrum * pow(max(0.,1.-abs(r.x-.12)),14.);
        gl_FragColor = vec4(color,1.);
        #include <colorspace_fragment>
      }`
  }));
  scene.add(film);
  let last = 0, hover = 0, x = 0, y = 0;
  /** @param {number} time @param {number} scroll @param {THREE.Vector2} pointer */
  return (time, scroll, pointer) => {
    const active = Math.abs(pointer.x) <= 1 && Math.abs(pointer.y) <= 1;
    const ease = 1 - Math.exp(-7.7 * Math.min(0.06, Math.max(0, time - last)));
    last = time;
    hover += (Number(active) - hover) * ease;
    x += ((active ? pointer.x : 0) - x) * ease;
    y += ((active ? pointer.y : 0) - y) * ease;
    const enter = 1 - THREE.MathUtils.smoothstep(scroll, 0, 0.39);
    film.rotation.set(-0.15 * y + 0.48 * enter, 0.21 * x, .295 - .14 * hover + .155 * y);
    film.position.z = .27 + 1.18 * hover - 2 * enter;
    phase.value = .39 * Math.sin(time * .73) + 1.14 * x + (scroll - .5);
    wind.value = -.26 * y + .1 * Math.sin(time * .91);
    feed.value = (time * .064) % 3 + (scroll - .5) * .74 - x * .42 + .25 * hover;
    renderer.render(scene, camera);
  };
}

/**
 * Separate velocity, light curtain and perspective dust passes.
 * @param {THREE.WebGLRenderer} renderer
 */
function createAurora(renderer) {
  const compact = matchMedia('(max-width: 760px)').matches || navigator.hardwareConcurrency <= 4;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(25, 1, 0.05, 12);
  const size = new THREE.Vector2();
  const field = new THREE.Scene();
  const quad = new THREE.PlaneGeometry(2, 2);
  const cells = compact ? 96 : 180;
  let read = new THREE.WebGLRenderTarget(cells, 96, { depthBuffer: false });
  let write = read.clone();
  const u = {
    flow: { value: read.texture }, brush: { value: new THREE.Vector2() },
    last: { value: new THREE.Vector2(4, 4) }, dt: { value: 0 },
    clock: { value: 0 }, ratio: { value: 1 }, pixel: { value: 1 },
    anchor: { value: new THREE.Vector2() }, zoom: { value: 1 },
  };
  const common = `
    uniform sampler2D flow;
    uniform vec2 anchor;
    uniform float ratio, clock, zoom;
    vec2 velocity(vec2 uv) {
      vec4 f = texture2D(flow, uv);
      return f.xy - f.zw;
    }
    float exposureAt(vec2 uv) {
      return ratio < 1.1 ? smoothstep(.37,.74,uv.y) : .11 + .89 * smoothstep(.25,.61,uv.x);
    }
    float fold(float x, float y) {
      return x + .048 * sin(10.*x + y*4. + clock*.39)
               + .021 * sin(21.*x - 7.*y + clock*.28) + .011 * sin(23.*y + clock*.6);
    }
  `;
  const vertexShader = `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }
  `;
  // Store +/- velocity separately in RG/BA so zero has an exact RGBA8
  // representation, without requiring float render targets on mobile GPUs.
  const advect = new THREE.ShaderMaterial({
    uniforms: u, vertexShader, depthTest: false, depthWrite: false,
    fragmentShader: common + `
      varying vec2 vUv;
      uniform vec2 brush, last;
      uniform float dt;
      void main() {
        if (dt < 0.) { gl_FragColor = vec4(0.); return; }
        vec2 aspect = vec2(ratio, 1.);
        vec2 v = velocity(vUv);
        v = velocity(vUv - .32 * dt * v / aspect) * exp(-3.6 * dt);
        vec2 drag = (brush - last) * aspect;
        vec2 delta = (vUv - last) * aspect;
        vec2 d = delta - drag * clamp(dot(delta,drag) / max(.00001,dot(drag,drag)), 0., 1.);
        float influence = exp(-dot(d,d) * 94.);
        v += influence * (drag * 3. + d * dt * 56.);
        v /= max(1.,length(v));
        gl_FragColor = max(vec4(v,-v) - .002, 0.);
      }
    `,
  });
  field.add(new THREE.Mesh(quad, advect));

  const curtain = new THREE.ShaderMaterial({
    uniforms: u, vertexShader, depthTest: false, depthWrite: false,
    fragmentShader: common + `
      varying vec2 vUv;
      void main() {
        vec2 q = ((vUv - anchor) * vec2(ratio,1.) - .115 * velocity(vUv)) / zoom;
        float y = q.y;
        float x = fold(q.x / (1. + .72 * abs(y)), y);
        float beam = .5 + .5 * sin(29.*x + 1.6*sin(14.*x + .65*clock) - .38*clock);
        float veil = .5 + .5 * sin(57.*x + sin(33.*x) + clock*.25);
        float glow = exp(-x*x*5.4 - pow(abs(y-.31),2.)*4.2) * smoothstep(-.08,.13,y);
        vec3 rgb = mix(vec3(.008,.02,.072), vec3(.08,.19,.36), 1. - vUv.y);
        vec3 light = mix(vec3(.09,.16,.57),vec3(.84,.49,.77),beam);
        rgb += glow * light * (.23 + .56*beam + .16*veil);
        rgb += vec3(.19,.23,.48) * exp(-dot(q,q)*2.1);
        float floorGlow = exp(-abs(y + .019*sin(9.*x+clock*.31))*15. - x*x*2.6);
        rgb += vec3(.34,.21,.36) * floorGlow * (.36 + .64*veil);
        float grain = fract(52.982 * fract(dot(gl_FragCoord.xy,vec2(.06711,.00584))));
        gl_FragColor = vec4(rgb * (.35+.65*exposureAt(vUv)) + (grain-.5)*.028, 1.);
      }
    `,
  });
  scene.add(new THREE.Mesh(quad, curtain));

  const count = compact ? 54000 : 172000;
  const dust = new THREE.BufferGeometry();
  const positions = new Float32Array(count * 3);
  const seeds = new Float32Array(count);
  const random = Math.random;
  for (let i = 0; i < count; i++) {
    const floor = i < count * 0.47;
    const angle = random() * Math.PI * 2;
    const y = floor ? (random() - .5) * .048 : random() * 1.12;
    const radius = floor ? .08 + random() * 1.66 : (.21 + y*.52) * (.7 + random() ** 2 * 1.8);
    positions[i * 3] = Math.cos(angle) * radius;
    positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = Math.sin(angle) * radius;
    seeds[i] = random();
  }
  dust.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  dust.setAttribute('seed', new THREE.BufferAttribute(seeds, 1));
  const stars = new THREE.ShaderMaterial({
    uniforms: u, transparent: true, blending: THREE.AdditiveBlending,
    depthTest: false, depthWrite: false,
    vertexShader: common + `
      uniform float pixel;
      attribute float seed;
      varying vec3 hue;
      void main() {
        vec3 p = position;
        float air = smoothstep(.024, .19, p.y);
        p.x = mix(p.x, fold(p.x, p.y), air);
        p.y += .036 * sin(7.*p.x + 3.*p.z + .47*clock) + .02*sin(11.*p.z-clock*.27);
        p.y += air * .066 * sin(9.*p.x + seed*2. + clock*.36);
        vec4 mv = modelViewMatrix * vec4(p,1.);
        vec4 clip = projectionMatrix * mv;
        clip.xy = clip.xy * zoom + (anchor*2. - 1.) * clip.w;
        vec2 uv = .5 + .5 * clip.xy / clip.w;
        clip.xy += .38 * velocity(uv) / vec2(ratio,1.) * clip.w;
        gl_Position = clip;
        float bright = pow(seed, 10.);
        gl_PointSize = clamp(pixel * (1.1 + 2.45*bright) * 2.2 / -mv.z, 1., 5.);
        hue = mix(vec3(.16,.37,1.),vec3(.99,.35,.82),fract(seed*137.));
        hue = mix(hue,vec3(.88,.92,1.),bright);
        float twinkle = .74 + .26*sin(63.*seed + 1.28*clock);
        hue *= (.28 + .72*bright) * twinkle * exposureAt(uv);
      }
    `,
    fragmentShader: `
      varying vec3 hue;
      void main() {
        vec2 p = 2. * gl_PointCoord - 1.;
        gl_FragColor = vec4(hue, 1. - smoothstep(.1, 1., dot(p,p)));
      }
    `,
  });
  const cloud = new THREE.Points(dust, stars);
  cloud.frustumCulled = false;
  scene.add(cloud);
  let previous = -1;
  /** @param {number} seconds @param {number} scroll @param {THREE.Vector2} pointer */
  function render(seconds, scroll, pointer) {
    renderer.getDrawingBufferSize(size);
    const aspect = size.x / Math.max(1, size.y);
    if (camera.aspect !== aspect) {
      camera.aspect = aspect;
      camera.updateProjectionMatrix();
    }
    const narrow = aspect < 1.1;
    u.anchor.value.set(narrow ? .53 : .68, (narrow ? .62 : .31) + .09 * (scroll-.5));
    u.ratio.value = aspect;
    u.zoom.value = narrow ? .54 : 1;
    u.pixel.value = Math.min(1.6, size.y / 940);
    u.clock.value = seconds + scroll * 2;
    u.dt.value = previous < 0 ? -1 : Math.min(.08, Math.max(0, seconds - previous));
    u.brush.value.copy(pointer).multiplyScalar(.5).addScalar(.5);
    if (previous < 0 || u.last.value.x > 1 || u.brush.value.x > 1) u.last.value.copy(u.brush.value);
    renderer.setRenderTarget(write);
    renderer.render(field, camera);
    renderer.setRenderTarget(null);
    u.flow.value = write.texture;
    [read, write] = [write, read];
    u.last.value.copy(u.brush.value);
    previous = seconds;
    camera.position.set((scroll-.5)*.42, .43 + .27*scroll, 2.61 - scroll*.52);
    camera.lookAt(0, 0, 0);
    cloud.rotation.y = seconds * .048 + scroll * .48;
    renderer.render(scene, camera);
  }
  return Object.assign(render, { dispose() {
    for (const item of [read, write, quad, dust, advect, curtain, stars]) item.dispose();
  } });
}

// Round every edge of a cuboid without a second geometry dependency.
/** @param {number} w @param {number} h @param {number} d @param {number} r */
function softBox(w,h,d,r) {
  const box = new THREE.BoxGeometry(2,2,2,7,7,7);
  const {position,normal} = box.attributes;
  const n = new THREE.Vector3();
  const radius = Math.min(w/2,h/2,d/2,r);
  /** @param {number} v */
  const bevel = v => Math.sign(v) * Math.max(0,Math.abs(v) - .143);
  for (let i=0;i<position.count;i++) {
    const x=position.getX(i), y=position.getY(i), z=position.getZ(i);
    n.set(bevel(x),bevel(y),bevel(z)).normalize();
    normal.setXYZ(i,n.x,n.y,n.z);
    position.setXYZ(i,Math.sign(x)*(w/2-radius)+n.x*radius,
      Math.sign(y)*(h/2-radius)+n.y*radius, Math.sign(z)*(d/2-radius)+n.z*radius);
  }
  return box;
}

// A tiny studio panorama gives the lenses, lacquer and brushed metal common reflections.
function softboxes() {
  const c = document.createElement('canvas');
  c.width=512; c.height=256;
  const g= /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
  const grad=g.createLinearGradient(0,0,0,256);
  grad.addColorStop(0,'#eceeff');
  grad.addColorStop(.47,'#3a426c');
  grad.addColorStop(.53,'#070a20');
  grad.addColorStop(1,'#9a9fc4');
  g.fillStyle=grad;
  g.fillRect(0,0,512,256);
  g.fillStyle='#ffffff';
  for (const [x,y,w,h] of [[10,55,70,65],[86,55,5,65],[160,80,14,95],[217,25,127,44],[342,96,26,82],[400,140,90,15]]) {
    g.fillRect(x,y,w,h);
  }
  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.mapping = THREE.EquirectangularReflectionMapping;
  return map;
}

function nodeWorkshop() {
  /** @param {number} color */
  const enamel = (color,metalness=.14,roughness=.235) => new THREE.MeshStandardMaterial({color,metalness,roughness});
  const porcelain=enamel(0xf9faff), coal=enamel(0x151628,.28), silver=enamel(0xe1e8ff,.93,.16);
  const blue=enamel(0x1429ef), sky=enamel(0x54d8ff), coral=enamel(0xff5043);
  const yellow=enamel(0xffbf13,.34), mint=enamel(0x42f2af), ink=enamel(0x08091b,.4,.12);
  const ball=new THREE.SphereGeometry(1,36,22);
  /** @type {Map<string,THREE.BufferGeometry>} */
  const cache=new Map();
  /** @template {THREE.Material} M
   * @param {THREE.Object3D} parent @param {THREE.BufferGeometry} geometry @param {M} material */
  function part(parent,geometry,material,x=0,y=0,z=0) {
    const mesh=new THREE.Mesh(geometry,material);
    mesh.position.set(x,y,z);
    parent.add(mesh);
    return mesh;
  }
  /** @param {THREE.Object3D} parent */
  function group(parent,x=0,y=0,z=0) {
    const result=new THREE.Group();
    result.position.set(x,y,z);
    parent.add(result);
    return result;
  }
  /** @param {THREE.Object3D} parent @param {THREE.Material} mat @param {number} w @param {number} h @param {number} d */
  function box(parent,mat,w,h,d,x=0,y=0,z=0,r=.09) {
    const id=[w,h,d,r].join(':');
    let geometry=cache.get(id);
    if (!geometry) {
      geometry=softBox(w,h,d,r);
      cache.set(id,geometry);
    }
    return part(parent,geometry,mat,x,y,z);
  }
  /** @param {THREE.Object3D} parent @param {THREE.Material} mat @param {number} radius */
  function orb(parent,mat,radius,x=0,y=0,z=0) {
    const mesh=part(parent,ball,mat,x,y,z);
    mesh.scale.setScalar(radius);
    return mesh;
  }
  /** @param {THREE.Object3D} parent @param {THREE.Material} mat @param {number} radius @param {number} depth */
  function disc(parent,mat,radius,depth,x=0,y=0,z=0) {
    const mesh=part(parent,new THREE.CylinderGeometry(radius,radius,depth,48),mat,x,y,z);
    mesh.rotation.x=Math.PI/2;
    return mesh;
  }
  /** @param {THREE.Object3D} parent @param {THREE.Material} mat @param {number} radius @param {number} thickness */
  function rim(parent,mat,radius,thickness,x=0,y=0,z=0) {
    return part(parent,new THREE.TorusGeometry(radius,thickness,12,60),mat,x,y,z);
  }
  /** @param {THREE.Object3D} parent @param {string} text @param {number} z */
  function legend(parent,text,z,size=1) {
    const c=document.createElement('canvas');
    c.width=c.height=192;
    const g= /** @type {CanvasRenderingContext2D} */ (c.getContext('2d'));
    g.font='bold 132px Arial';
    g.textAlign='center';
    g.textBaseline='middle';
    g.fillStyle='#ffffff';
    if (text==='↓') {
      g.lineWidth=16;
      g.strokeStyle=g.fillStyle;
      g.beginPath();
      g.moveTo(96,37);
      g.lineTo(96,151);
      g.moveTo(46,96);
      g.lineTo(96,146);
      g.lineTo(146,96);
      g.stroke();
    } else g.fillText(text,96,104,178);
    const map=new THREE.CanvasTexture(c);
    map.colorSpace=THREE.SRGBColorSpace;
    return part(parent,new THREE.PlaneGeometry(size,size),
      new THREE.MeshBasicMaterial({map,transparent:true,depthWrite:false}),0,0,z);
  }

  /** @param {number} id */
  function model(id) {
    const object=new THREE.Group();
    const body=group(object);
    /** @type {((t:number, hover:number)=>void) | undefined} */
    let play;
    if (id===0 || id===8) {
      // Typeset keycaps with a stepped profile and an independent key press.
      const markdown=id===8;
      const keys=(markdown?['M','↓']:['A','a']).map((glyph,i)=>{
        const key=group(body,(i-.5)*1.95,i?-.28:.28,i?-.14:0);
        key.rotation.set(.3,i?-.22:.18,i?-.19:.08);
        const base=markdown?coal:i?blue:porcelain;
        box(key,markdown?ink:i?blue:silver,1.9,1.94,.48,0,0,-.28,.19);
        box(key,base,1.77,1.81,.54,0,0,.07,.18);
        box(key,base,1.62,1.65,.17,0,0,.29,.085);
        const print=legend(key,glyph,.38,1.86);
        if (!markdown && !i) print.material.color.set(0x1725a1);
        if (markdown && i) print.material.color.set(0xcaff3a);
        return key;
      });
      body.rotation.set(.24,-.24,-.06);
      play=(t,a)=>keys.forEach((key,i)=>{
        key.position.y=(i?-.28:.28)+.09*Math.sin(t*1.8+i*3.1);
        key.position.z=(i?-.14:0)-.26*a*Math.max(0,Math.sin(t*7+i*Math.PI));
      });
    } else if (id===1) {
      // Little layered photograph, with the mascot emerging through the mount.
      const mount=group(body);
      box(body,blue,2.97,2.41,.19,-.26,.13,-.39).rotation.z=.25;
      box(body,coral,2.97,2.41,.19,.18,.04,-.18).rotation.z=-.22;
      box(mount,porcelain,3.04,2.5,.18);
      box(mount,sky,2.72,1.94,.06,0,.1,.11);
      disc(mount,yellow,.29,.055,-.85,.59,.16);
      box(mount,blue,2.72,.33,.09,0,-.72,.15);
      const puff=createPuff(0xffffff,1,4800);
      puff.scale.setScalar(.89);
      mount.add(puff);
      body.rotation.set(.16,.34,-.11);
      play=(t,a)=>{
        puff.position.set(.24,.06+.08*Math.sin(t*2),.28+a*.34);
        puff.rotation.y=-.36+.16*Math.sin(t);
        puff.userData.tick(t);
        mount.rotation.z=.21*a;
      };
    } else if (id===2) {
      // Clapperboard hinge and contrasting diagonal inserts.
      box(body,coal,3.27,2.09,.42,0,-.39,0,.15);
      const hinge=group(body,-1.61,.86);
      const lower=group(body,-1.61,.44);
      for (const beam of [hinge,lower]) {
        box(beam,ink,3.24,.42,.46,1.62,0,0,.055);
        const stripe=softBox(.38,.4,.025,.012);
        stripe.applyMatrix4(new THREE.Matrix4().makeShear(0,0,beam===hinge?.52:-.52,0,0,0));
        for(let i=0;i<4;i++) part(beam,stripe,porcelain,.53+i*.74,0,.23);
      }
      disc(body,silver,.19,.08,-1.42,.65,.275);
      const playMark=new THREE.Shape();
      playMark.moveTo(-.28,-.46); playMark.lineTo(.5,0); playMark.lineTo(-.28,.46); playMark.closePath();
      part(body,new THREE.ExtrudeGeometry(playMark,{depth:.08,bevelThickness:.06,bevelSize:.055,bevelSegments:4}),porcelain,0,-.55,.23);
      body.rotation.set(.16,-.36,-.06);
      play=(t,a)=>{hinge.rotation.z=(.075+a*.064)*(1+Math.sin(t*2.2+a*3));};
    } else if (id===3) {
      const arch=new THREE.TorusGeometry(1.33,.14,16,64,Math.PI);
      part(body,arch,coal,0,.08);
      part(body,arch,silver,0,.14,-.06);
      for (const s of [-1,1]) {
        const cup=group(body,s*1.29,-.53);
        cup.rotation.set(0,s*.25,-s*.14);
        box(cup,silver,.18,.84,.2,0,.47);
        box(cup,coal,.65,1.58,1.23,0,-.12,0,.31);
        box(cup,blue,.44,1.47,1.26,-s*.25,-.12,0,.21);
        box(cup,silver,.26,1.39,1.03,s*.26,-.12,0,.12);
        box(cup,ink,.14,.68,.56,s*.36,-.09);
      }
      const bars=Array.from({length:7},(_,i)=>box(body,porcelain,.105,.67,.11,(i-3)*.205,-.46,0,.05));
      body.rotation.set(.24,-.41,-.18);
      play=(t,a)=>bars.forEach((bar,i)=>{bar.scale.y=.37+(.61+a*.48)*(1+Math.sin(t*5+i*1.5));});
    } else if (id===4) {
      const frames=Array.from({length:5},(_,i)=>{
        const frame=group(body,(i-2)*.87,0,(i-2)*.32);
        box(frame,[blue,sky,mint,yellow,coral][i],1.41,2.25,.17);
        box(frame,ink,1.17,1.73,.045,0,0,.09);
        const dot=orb(frame,porcelain,.32,0,0,.15);
        frame.rotation.y=-.36;
        return {frame,dot};
      });
      body.rotation.set(.19,-.17,.11);
      play=(t,a)=>frames.forEach(({frame,dot},i)=>{
        dot.position.y=.91*Math.abs(Math.sin(t*1.8-i*.54))-.49;
        frame.position.x=(i-2)*(.87+.22*a);
      });
    } else if (id===5) {
      const panels=Array.from({length:4},(_,i)=>{
        const piece=group(body,i%2?.95:-.95,i<2?.68:-.68);
        box(piece,porcelain,1.79,1.27,.19);
        box(piece,[sky,coal,blue,coral][i],1.61,1.08,.06,0,0,.116);
        disc(piece,i%2?porcelain:yellow,.18,.05,i%2?.39:-.4,.235,.167);
        for (const s of [-1,1]) {
          const hill=orb(piece,s>0?blue:mint,.53,.29*s,-.29,.165);
          hill.scale.set(.5,s>0?.25:.19,.12);
        }
        return piece;
      });
      body.rotation.set(.31,.36,-.13);
      play=(t,a)=>panels.forEach((panel,i)=>{
        panel.position.z=(.085+.38*a)*Math.sin(2.3*t-i*1.7);
      });
    } else if (id===6) {
      const globe=group(body);
      orb(globe,blue,1.23);
      for(let i=0;i<6;i++) rim(globe,silver,1.235,.017).rotation.y=i*Math.PI/6;
      for(let i=-2;i<=2;i++) rim(globe,silver,Math.sqrt(1.53-.16*i*i),.017,0,.4*i).rotation.x=Math.PI/2;
      const orbit=group(body);
      rim(orbit,porcelain,2.05,.065);
      orb(orbit,coral,.21,2.05);
      body.rotation.z=.29;
      orbit.rotation.x=1.21;
      play=(t,a)=>{ globe.rotation.y=t*.31+a; orbit.rotation.z=t*.82+a; };
    } else if (id===7) {
      box(body,blue,2.44,1.65,1.36,-.18,-.45,0,.23);
      box(body,ink,.54,.9,1.05,-1.38,-.46);
      const lens=group(body,1.04,-.45);
      lens.rotation.y=Math.PI/2;
      disc(lens,coal,.69,.74,0,0,.27);
      disc(lens,silver,.74,.19,0,0,.65);
      disc(lens,ink,.58,.09,0,0,.76);
      orb(lens,blue,.38,0,0,.75).scale.z=.094;
      orb(lens,porcelain,.07,-.1,.15,.84);
      const reels=[-1,1].map(s=>{
        const wheel=group(body,-.16+s*.73,.87,.16);
        disc(wheel,coal,.704,.59);
        rim(wheel,silver,.65,.06,0,0,.28);
        disc(wheel,silver,.107,.12,0,0,.31);
        for (let j=0;j<6;j++) disc(wheel,ink,.148,.02,.388*Math.sin(j*Math.PI/3),.388*Math.cos(j*Math.PI/3),.3);
        return wheel;
      });
      orb(body,coral,.107,-.94,-.13,.68);
      body.rotation.set(.27,-.61,-.05);
      play=(t,a)=>reels.forEach(reel=>{reel.rotation.z=t*.43+a*1.5;});
    } else if (id===9) {
      const star=createStar();
      star.scale.setScalar(1.41);
      body.add(star);
      const small=createStar();
      small.scale.setScalar(.54);
      small.position.set(1.38,.68,.3);
      body.add(small);
      const satellite=orb(body,sky,.24);
      play=(t,a)=>{
        star.rotation.set(.17,Math.sin(t*1.1)*.41+a,.12*t);
        satellite.position.set(-1.6,.61*Math.sin(t*2),.34);
        small.rotation.z=-t*.58;
      };
    } else if (id===10) {
      box(body,blue,3.53,2.14,.29,0,-.12,-.42,.13);
      box(body,blue,1.55,.59,.29,-.99,.93,-.42,.12);
      const paper=group(body);
      box(paper,porcelain,2.93,2.09,.125);
      for(let i=0;i<3;i++) box(paper,blue,i===2?1.3:2,.088,.04,i===2?-.44:-.09,.69-i*.31,.065,.02);
      box(body,sky,3.55,1.83,.23,0,-.47,.19,.11).rotation.x=.32;
      body.rotation.set(.18,.42,-.1);
      play=(t,a)=>{
        paper.position.y=.24+.084*Math.sin(t*2)+.5*a;
        paper.rotation.z=.03+.17*a;
      };
    } else if (id===11) {
      // Anchor the pencil at its graphite tip so that the stroke follows it exactly.
      const tip=group(body);
      const pencil=group(tip,0,1.86);
      part(pencil,new THREE.CylinderGeometry(.264,.264,2.46,8),yellow);
      part(pencil,new THREE.CylinderGeometry(.277,.277,.33,24),silver,0,1.24);
      part(pencil,new THREE.CylinderGeometry(.255,.255,.32,24),coral,0,1.56);
      part(pencil,new THREE.CylinderGeometry(.256,.026,.61,8),porcelain,0,-1.51);
      part(pencil,new THREE.CylinderGeometry(.1,.016,.24,8),ink,0,-1.74);
      const stroke=new THREE.CatmullRomCurve3([[-2.61,.22],[-2.05,.68],[-1.57,.45],[-2.21,-.92],[-1.37,-.49],[-.9,-1.1]].map(([x,y])=>new THREE.Vector3(x,y,.2)));
      const squiggle=part(body,new THREE.TubeGeometry(stroke,48,.079,10,false),blue);
      body.position.x=.31;
      play=(t,a)=>{
        const f=1-a*.5*(1+Math.cos(t*2.9));
        stroke.getPoint(f,tip.position);
        tip.rotation.z=-Math.acos((1.33-tip.position.y+.07*Math.sin(t*3))/3.58);
        squiggle.geometry.setDrawRange(0,60*Math.round(48*f));
      };
    } else {
      /** @type {Array<{cube:THREE.Mesh,x:number,y:number,z:number}>} */
      const cubes=[];
      for(const x of [-1,1]) for(const y of [-1,1]) for(const z of [-1,1]) {
        const cube=box(body,[blue,porcelain,silver,coral,mint,blue,yellow,porcelain][cubes.length],1.04,1.04,1.04,0,0,0,.135);
        cubes.push({cube,x,y,z});
      }
      play=(t,a)=>{
        body.rotation.set(.48,t*.27,-.12);
        const r=.546+.032*Math.sin(t*2)+.135*a;
        for (const {cube,x,y,z} of cubes) cube.position.set(r*x,r*y,r*z);
      };
    }
    return {object,play};
  }
  return model;
}

/** @param {THREE.WebGLRenderer} renderer @param {HTMLElement} host */
function createNodeGallery(renderer,host) {
  // One shared transparent layer. Each visible art panel gets a scissored viewport.
  const scene=studio();
  scene.environment=softboxes();
  scene.environmentIntensity=1.26;
  const build=nodeWorkshop();
  const camera=new THREE.PerspectiveCamera(29,1,.1,32);
  camera.position.z=8;
  const tiles=Array.from(host.querySelectorAll('.node-card'),(el,index)=>{
    const card= /** @type {HTMLElement} */ (el);
    const art= /** @type {HTMLElement} */ (card.querySelector('.node-art'));
    const pointer=trackPointer(card);
    return {card,art,index,pointer,hover:0,x:0,y:0,model: /** @type {ReturnType<typeof build> | undefined} */ (undefined)};
  });
  // The header can be visible before the first tile is drawn.
  renderer.setClearColor(0,0);
  renderer.autoClear=false;
  let last=0;
  /** @param {number} time */
  return time=>{
    const bounds=host.getBoundingClientRect();
    const dx=renderer.domElement.width/bounds.width;
    const dy=renderer.domElement.height/bounds.height;
    const ease=1-Math.exp(-9*Math.min(.1,time-last));
    last=time;
    renderer.clear();
    renderer.setScissorTest(true);
    for (const tile of tiles) {
      const {art,card,index,pointer}=tile;
      const rect=art.getBoundingClientRect();
      if (rect.right<0 || rect.left>innerWidth || rect.top>innerHeight || rect.bottom<0 ||
          card.classList.contains('awaiting-entry')) continue;
      const entry=card.classList.contains('arriving') ? Number(getComputedStyle(art).opacity) : 1;
      if (entry<.01) continue;
      const {object,play}=tile.model ??= build(index);
      const active=Math.abs(pointer.x)<=1 && Math.abs(pointer.y)<=1;
      tile.hover+=(Number(active || card.matches(':focus-visible'))-tile.hover)*ease;
      tile.x+=((active?pointer.x:0)-tile.x)*ease;
      tile.y+=((active?pointer.y:0)-tile.y)*ease;
      const t=time+index*1.94;
      const lift=Math.sin(t*1.54);
      object.rotation.set(-tile.y*.32+.06*lift-(1-entry),tile.x*.47+.09*Math.sin(t),.035*lift);
      object.position.y=.062*lift+tile.hover*.07-(1-entry)*.3;
      // The last model fills a portrait panel on narrow screens.
      const fitWidth=Math.min(1,rect.width/rect.height);
      object.scale.setScalar(entry*fitWidth*(.96+.075*tile.hover));
      play?.(t,tile.hover);
      const x=Math.round((rect.left-bounds.left)*dx);
      const y=Math.round((bounds.bottom-rect.bottom)*dy);
      const w=Math.round(rect.width*dx), h=Math.round(rect.height*dy);
      camera.aspect=w/h;
      camera.updateProjectionMatrix();
      renderer.setViewport(x,y,w,h);
      renderer.setScissor(x,y,w,h);
      scene.add(object);
      renderer.render(scene,camera);
      scene.remove(object);
    }
    renderer.setScissorTest(false);
  };
}

/** @param {HTMLCanvasElement} canvas */
function makeRenderer(canvas, stencil = false) {
  const context = canvas.getContext('webgl2', { antialias: true, alpha: true, stencil });
  if (!context) return null;
  const renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: true, stencil });
  canvas.setAttribute('aria-hidden', 'true');
  canvas.addEventListener('webglcontextlost', () => canvas.parentElement?.classList.remove('is-3d'));
  return renderer;
}

/** @param {THREE.WebGLRenderer} renderer @param {HTMLElement} host */
function fit(renderer, host) {
  const canvas = renderer.domElement;
  if (canvas.parentElement !== host) {
    canvas.parentElement?.classList.remove('is-3d');
    host.append(canvas);
  }
  const w = host.clientWidth, h = host.clientHeight;
  const ratio = Math.min(devicePixelRatio, 1.5, 1900 / Math.max(w,h));
  const width = Math.max(1, Math.round(w * ratio)), height = Math.max(1, Math.round(h * ratio));
  if (canvas.width !== width || canvas.height !== height) renderer.setSize(width, height, false);
}

/**
 * 首屏与导演台相隔超过一个视口，共用 WebGL 上下文。其他场景进入视口才分配缓冲区。
 * @param {HTMLElement} crew @param {HTMLElement} stage @param {HTMLElement} agent
 * @param {HTMLElement[]} cards
 */
export function createScenes(crew, stage, agent, cards) {
  const shared = makeRenderer(document.createElement('canvas'), true);
  if (!shared) return null;
  const swarm = createSwarm(shared, crew);
  /** @type {ReturnType<typeof createFlight> | undefined} */
  let flight;
  /** @type {Map<HTMLElement, {renderer:THREE.WebGLRenderer, draw:(time:number,p:number,mouse:THREE.Vector2)=>void, pointer:THREE.Vector2}>} */
  const layers = new Map();
  const unavailable = new Set();
  /** @param {HTMLElement} host @param {number} time @param {number} p */
  function paint(host, time, p) {
    if (!shared || unavailable.has(host)) return;
    if (host === crew || host === stage) {
      fit(shared, host);
      if (shared.getContext().isContextLost()) return;
      if (host === crew) swarm(time, p);
      else {
        flight ??= createFlight(shared, stage);
        flight(time, p);
      }
    } else {
      let layer = layers.get(host);
      if (!layer) {
        const renderer = makeRenderer(document.createElement('canvas'));
        if (!renderer) {
          unavailable.add(host);
          return;
        }
        const init = host === agent ? createAurora : host === cards[0] ? createCast : createFilm;
        const draw = host === agent || cards.includes(host) ? init(renderer)
          : host.classList.contains('reel-pin') ? createReel(renderer, host) : createNodeGallery(renderer, host);
        layer = { renderer, draw, pointer: trackPointer(host) };
        layers.set(host, layer);
      }
      if (layer.renderer.getContext().isContextLost()) return;
      fit(layer.renderer, host);
      layer.draw(time, p, layer.pointer);
    }
    if (!host.classList.contains('is-3d')) host.classList.add('is-3d');
  }
  return paint;
}
