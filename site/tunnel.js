import * as THREE from 'three';

// A repeatable stretch of corridor. Scroll moves individual bays past the
// camera. Both ends of a beam are bent before its local frame is constructed.
const passage = `
  attribute vec3 startPoint, endPoint;
  attribute vec4 details;
  uniform float travel, clock, twist, red, green;
  varying vec3 tint;
  varying float shine, fade;
  varying vec2 vUv;
  varying vec3 face, eye;

  vec3 bend(vec3 p) {
    float a = twist * (p.z * .24 + .26 * sin(p.z * 1.37 - clock * .17));
    vec2 q = p.xy;
    float radius = max(abs(q.x), abs(q.y));
    q = mix(q, q * radius / max(.01,length(q)), twist);
    p.xy = mat2(cos(a),sin(a),-sin(a),cos(a)) * q;
    return p;
  }

  void main() {
    float seed = details.z;
    float z = mod(startPoint.z - travel + 3., 60.) - 3.;
    vec3 a = bend(vec3(startPoint.xy, -z));
    vec3 b = bend(vec3(endPoint.xy, -z + startPoint.z - endPoint.z));
    float side = step(.56, fract(seed * 13.2));
    vec3 cold = vec3(.72,.89,1.);
    vec3 amber = mix(vec3(1.,.103,.026),vec3(.03,1.,.91),side);
    vec3 lime = mix(vec3(.3,.98,.01),vec3(.011,.92,.6),side);
    lime = mix(lime,vec3(.9,1.,.04),smoothstep(.64,.79,seed));
    vec3 pink = mix(vec3(1.,.12,.21),vec3(.83,.26,.65),side);
    pink = mix(pink,vec3(.16,.59,1.),step(.84,fract(seed*21.)));
    tint = mix(mix(mix(cold,amber,red),lime,green),pink,twist);
    float wave = .5+.5*sin(z*1.47 + 92.*seed + clock*1.38);
    shine = .19 + .81 * pow(wave,4.);
    fade = (1.-smoothstep(19.,48.,z)) * smoothstep(-1.,3.2,z);
    vUv = uv;
    #ifdef FLARE
      vec4 mv = modelViewMatrix * vec4(a,1.);
      mv.xy += position.xy * details.x * (1. + .45*twist);
      gl_Position = projectionMatrix * mv;
    #else
      vec3 dir = normalize(b-a);
      vec3 right = normalize(cross(dir,abs(dir.y)>.96 ? vec3(1,0,0) : vec3(0,1,0)));
      vec3 up = cross(right,dir);
      float span = details.w > 1.5 ? twist : 1.;
      vec3 p = mix(a,b,.5 + .5*position.z);
      p += (right * position.x * details.x + up * position.y * details.y) * span;
      face = right * normal.x + up * normal.y + dir * normal.z;
      eye = -p;
      fade *= span * mix(.22,1.,details.w);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.);
    #endif
  }
`;

const mirror = `
  varying vec3 tint, face, eye;
  varying vec2 vUv;
  varying float shine, fade;
  uniform float twist, green, clock;
  void main() {
    vec3 v = normalize(eye);
    vec3 n = normalize(face);
    vec3 r = reflect(-v,n);
    float ray = r.z * 9. + r.y * 21. + r.x * 13. + .4*clock;
    float gleam = pow(abs(sin(ray)),20.);
    float bevel = 1.-smoothstep(.0,.055,min(.5-abs(vUv.x-.5), .5-abs(vUv.y-.5)));
    float edge = 1. - abs(dot(n,v));
    float light = .035 + .11*edge*edge + .41*bevel + 1.6*gleam;
    light *= (.18 + 1.6*shine*shine) * fade;
    vec3 rgb = mix(tint, vec3(1.), .11 + .28*gleam) * light;
    rgb *= .58 + .53*green + .62*twist;
    gl_FragColor = vec4(rgb,1.);
  }
`;

const sparkle = `
  varying vec3 tint;
  varying vec2 vUv;
  varying float shine, fade;
  void main() {
    vec2 q = abs(vUv*2.-1.);
    float d = length(q);
    float spikes = exp(-q.x*5.-q.y*155.) + .58*exp(-q.x*146.-q.y*6.);
    float haze = exp(-d * 6.)*.33 + exp(-d * 23.);
    vec3 color = tint * (haze + .96*spikes) + vec3(2.5*exp(-d * 70.));
    gl_FragColor = vec4(color * fade * shine * shine,1.);
  }
`;

function makePassage(compact = false) {
  const scene = new THREE.Scene();
  const u = {
    travel: { value: 0 }, clock: { value: 0 }, twist: { value: 0 },
    red: { value: 0 }, green: { value: 0 }
  };
  const rail = new THREE.BoxGeometry(2,2,2);
  const lamps = new THREE.PlaneGeometry(2,2);
  /** @type {number[]} */
  const bars = [];
  /** @type {number[]} */
  const flares = [];
  // Generate mirrored hardware at each of the four corners with fixed seeds
  // so the reflection pattern is identical when scrolling in reverse.
  let seed = 228;
  const rnd = () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296);
  for (let i = 0; i < 20; i++) {
    const z = i * 3;
    const cornerSeed = seed;
    for (const sx of [-1,1]) for (const sy of [-1,1]) {
      seed = cornerSeed;
      const x = sx * 3.4, y = sy * 3.4;
      for (const d of [1,1.65,2.3]) {
        bars.push(x*d,y,z, x*d,y,z+3, .026,.033,rnd(),0);
        bars.push(x,y*d,z, x,y*d,z+3, .03,.025,rnd(),0);
        bars.push(x*d,0,z, x*d,y*2.3,z, .018,.021,rnd(),0);
        bars.push(0,y*d,z, x*2.3,y*d,z, .018,.021,rnd(),0);
      }
      for (let j = 0; j < (compact ? 8 : 15); j++) {
        const a = x + (rnd()-.45)*1.22, b = y + (rnd()-.45)*1.22, c = z + rnd()*3;
        const width = .018 + rnd()**3 * .12;
        bars.push(a,b,c, a,b,c+.13+rnd()**3*1.55, width,width*.55,rnd(),rnd()>.27 ? .12 : 1);
        if (j<3) flares.push(a,b,c, a,b,c, .45 + rnd()*1.35,0,rnd(),1);
      }
      // Facets bridge the square framework as it coils into an octagon.
      for (const sign of [-1,1]) {
        const a = sign > 0 ? 0 : x, b = sign > 0 ? y : 0;
        bars.push(x,y,z, a,b,z+3, .037,.054,rnd(),2);
        bars.push(a,b,z, x,y,z+3, .024,.029,rnd(),2);
        bars.push(a,b,z, a,b,z+3, .055,.031,rnd(),2);
      }
    }
  }
  /** @param {THREE.BufferGeometry} base @param {number[]} data */
  function instances(base, data, flare = false) {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(base.index);
    for (const name of ['position','normal','uv']) geometry.setAttribute(name,base.getAttribute(name));
    const buffer = new THREE.InstancedInterleavedBuffer(new Float32Array(data),10);
    geometry.setAttribute('startPoint', new THREE.InterleavedBufferAttribute(buffer,3,0));
    geometry.setAttribute('endPoint', new THREE.InterleavedBufferAttribute(buffer,3,3));
    geometry.setAttribute('details', new THREE.InterleavedBufferAttribute(buffer,4,6));
    geometry.instanceCount = data.length/10;
    const mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      uniforms: u, defines: flare ? { FLARE: 1 } : {},
      vertexShader: passage, fragmentShader: flare ? sparkle : mirror,
      transparent: flare, depthWrite: !flare, depthTest: !flare,
      blending: flare ? THREE.AdditiveBlending : THREE.NoBlending,
      side: THREE.DoubleSide, forceSinglePass: true
    }));
    mesh.frustumCulled = false;
    scene.add(mesh);
  }
  instances(rail,bars);
  instances(lamps,flares,true);
  return { scene, u };
}

// Each row contains left, right, ceiling and floor. The six rows shrink
// with distance, so all 24 clips share one decoder and one texture upload.
const roomEntry = 22.86;
const screenExit = 26.82; // Matches the monitor leaving the frame in createFlight.
const movies = document.createElement('video');
movies.muted = true;
movies.playsInline = true;
movies.loop = true;
movies.preload = 'auto';
let moviesActive = false;

export function syncMovies(t = 0) {
  // Buffer during the approach, without downloading on the landing screen.
  if (!movies.src && t >= 16 && t < screenExit) {
    movies.src = new URL('./assets/flight-reel.mp4', import.meta.url).href;
  }
  const active = !document.hidden && t >= roomEntry && t < screenExit;
  if (active === moviesActive) return;
  moviesActive = active;
  if (active) {
    // If autoplay is blocked, keep the original room until the next entry.
    movies.play().catch(() => {});
  } else {
    movies.pause();
  }
}

function makeRoom() {
  const scene = new THREE.Scene();
  const film = new THREE.VideoTexture(movies);
  const uniforms = {
    frames: { value: /** @type {THREE.VideoTexture | null} */ (null) },
    onAir: { value: false },
    aspect: { value: 1 }
  };
  const room = new THREE.Mesh(new THREE.BoxGeometry(7.2,5.3,106),new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    vertexShader: `
      varying vec3 p;
      varying vec3 n;
      void main() {
        p = position;
        n = normal;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.);
      }`,
    fragmentShader: `
      varying vec3 p;
      varying vec3 n;
      uniform sampler2D frames;
      uniform bool onAir;
      uniform float aspect;

      vec3 cinema(bool side, float depth) {
        // Keep the bezels fixed to the walls as the camera rolls and advances.
        float bay = (33. - p.z) / 6.;
        // The camera stops just inside the nearest bay. Shorten this panel
        // to keep the centre of its shot in view on wide and portrait screens.
        float portrait = min(1.,aspect);
        float crop = side ? min(3.8,3.4/aspect) : 3.*portrait;
        if (bay < 1.) bay = 1. + (bay-1.) * 6. / (6.3-crop);
        float row = mod(floor(bay),6.);
        float along = fract(bay);
        float across = side ? p.y / 5.3 : p.x / 7.2;
        vec2 border = vec2(min(along,1.-along)*6., (.5-abs(across))*(side ? 5.3 : 7.2));
        float edge = min(border.x,border.y);
        float aa = max(.005,fwidth(edge));

        // Compensate for foreshortening in portrait mode without moving the frame.
        if (!side && row == 0.) {
          along /= mix(portrait,1.,along);
          across *= sqrt(portrait);
        }
        vec2 uv = side ? vec2(n.x < 0. ? along : 1.-along, .5+across)
                       : vec2(.5+across, n.y < 0. ? along : 1.-along);

        // Atlas coordinates in pixels, measured from the top left. Inset
        // the samples to avoid bilinear bleed from the neighbouring film.
        float h = row < 1. ? 320. : row < 3. ? 192. : 128.;
        vec2 origin = row < 1. ? vec2(0.) : row < 3. ? vec2(0.,320.+(row-1.)*h)
                                                    : vec2(1152.,320.+(row-3.)*h);
        origin.x += h * (side ? (n.x < 0. ? 0. : 1.) : (n.y > 0. ? 2. : 4.));
        vec2 size = vec2(side ? h : 2.*h,h);
        vec2 pixel = origin + 1.5 + vec2(uv.x,1.-uv.y)*(size-3.);
        vec2 st = pixel / vec2(1920.,704.);
        vec3 picture = sRGBTransferEOTF(texture2D(frames,vec2(st.x,1.-st.y))).rgb;

        vec3 rim = vec3(.12,.42,1.);
        vec3 rgb = mix(vec3(.004,.007,.024),picture,smoothstep(.09-aa,.09+aa,edge));
        rgb += rim * (.34*exp(-abs(edge-.068)*80.) + .065*exp(-edge*7.));
        return mix(rgb,vec3(.018,.037,.14),smoothstep(6.,36.,depth));
      }

      float ring(vec2 q, float radius, float thickness) {
        float d = abs(length(q)-radius) - thickness;
        return 1.-smoothstep(-.01,.01+fwidth(d)*.5,d);
      }
      void main() {
        bool side = abs(n.x)>.5;
        float distanceZ = max(.0,cameraPosition.z - (p.z-48.));
        if (onAir) {
          gl_FragColor = vec4(cinema(side,distanceZ),1.);
          return;
        }
        float z = mod(p.z+3.,6.)-3.;
        vec2 q = vec2(side ? p.y : p.x,z);
        float ao = side ? abs(p.y)/2.65 : abs(p.x)/3.6;
        vec3 blue = vec3(.021,.044,.69);
        float pattern = ring(q+vec2(.37,0.),1.21,.15)
                      + ring(q-vec2(1.96,.89),.62,.63)
                      + ring(q+vec2(1.83,1.83),.44,.28)
                      + ring(q-vec2(2.38,-2.2),1.27,.14);
        vec3 rgb = mix(blue,vec3(.83,.92,1.),min(1.,pattern));
        rgb *= (1.-.63*ao*ao) * (.84-.14*n.y);
        float lamp = exp(-.39*z*z - .27*p.y*p.y);
        if (side) {
          // Recessed arch, diffuse rim light and a central strip light.
          float d = length(vec2(z,max(0.,p.y-.55)))-1.18;
          rgb = mix(rgb,blue*.47,1.-smoothstep(.05,.09,d));
          rgb += vec3(.12,.22,.8)*lamp + vec3(.07,.12,.23)*exp(-abs(d)*15.);
          float slit = length(vec2(z,max(0.,p.y-.67)))-.73;
          slit = max(slit,-p.y-1.64);
          float crescent = ring(vec2(p.y+.39,z),1.03,.26);
          float frame = smoothstep(.71,.8,abs(z));
          rgb += (1.-smoothstep(-.01,.02,slit)) * vec3(.96,1.,1.);
          rgb += crescent * frame * vec3(.53,.66,1.);
        } else {
          rgb += vec3(.12,.21,.64)*ao*ao*exp(-.37*z*z);
        }
        rgb = mix(rgb, vec3(.033,.054,.42),smoothstep(15.,54.,distanceZ));
        gl_FragColor = vec4(rgb,1.);
      }`
  }));
  room.position.z = -48;
  scene.add(room);
  /** @param {number} aspect */
  function update(aspect) {
    const ready = !movies.paused && !movies.error && movies.readyState >= movies.HAVE_CURRENT_DATA;
    uniforms.frames.value = ready ? film : null;
    uniforms.onAir.value = ready;
    uniforms.aspect.value = aspect;
  }
  return { scene, update };
}

// Use mip levels of the actual moving highlights for a soft halo. The
// destination is linear; the screen that samples it handles output encoding.
function makeLens(texture = new THREE.Texture()) {
  const scene = new THREE.Scene();
  const u = { source: { value: texture }, time: { value: 0 }, ratio: { value: 1 } };
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2,2),new THREE.ShaderMaterial({
    uniforms: u, depthTest: false, depthWrite: false,
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv=uv;
        gl_Position=vec4(position.xy,0.,1.);
      }`,
    fragmentShader: `
      varying vec2 vUv;
      uniform sampler2D source;
      uniform float time,ratio;
      void main() {
        vec2 q = vUv - .5;
        float radius = length(q * vec2(ratio,1.));
        vec3 color = texture2D(source,vUv).rgb;
        vec3 fine = textureLod(source,vUv,2.).rgb;
        vec3 halo = textureLod(source,vUv,4.).rgb;
        vec3 fog = textureLod(source,vUv,6.).rgb;
        float crystal = smoothstep(19.7,20.5,time);
        float flash = smoothstep(21.52,22.87,time);
        if (time < 22.86) {
          float green = smoothstep(18.,19.8,time)*(1.-crystal);
          color += (.66*fine + .58*halo + .51*fog) * (.65 + .52*crystal + 1.15*green);
          color *= .83 + .33*smoothstep(17.,19.9,time) + .6*green;
          color += green*vec3(.002,.015,.007);
          float core = exp(-radius*radius*mix(90.,4.,flash));
          color += vec3(1.,.25,.52) * crystal * core * (.32+flash*3.);
          color += vec3(1.,.45,.7) * flash*flash * (halo + .45*fog);
          color = mix(color,vec3(1.),smoothstep(22.54,22.86,time));
        } else {
          float rush = 1. - smoothstep(23.,24.26,time);
          if (rush > .0) {
            vec3 streak = vec3(0.);
            for (int i=0;i<6;i++) {
              streak += textureLod(source,vUv-q*rush*float(i)*.046,1.8).rgb;
            }
            color = mix(color,streak/6.,rush*.92);
          }
          color += .43*max(vec3(.0),fine-.55) + .27*max(vec3(.0),halo-.35);
          color += vec3(.036,.052,.19)*fog;
          color = mix(vec3(1.),color,smoothstep(22.86,23.28,time));
        }
        gl_FragColor = vec4(color,1.);
      }`
  }));
  quad.frustumCulled = false;
  scene.add(quad);
  return { scene,u };
}

export function createTunnel(compact = false) {
  const camera = new THREE.PerspectiveCamera(73,1,.065,100);
  const target = new THREE.WebGLRenderTarget(1,1,{ depthBuffer:false });
  const source = new THREE.WebGLRenderTarget(1,1,{
    generateMipmaps:true, minFilter:THREE.LinearMipmapLinearFilter
  });
  const { scene, u } = makePassage(compact);
  const room = makeRoom();
  const lens = makeLens(source.texture);
  const { smoothstep } = THREE.MathUtils;
  /** @param {THREE.WebGLRenderer} renderer @param {number} t
   *  @param {number} seconds @param {number} aspect */
  function render(renderer, t, seconds, aspect) {
    // Avoid reallocating for every change of the display's projected size.
    const wide = aspect >= 1;
    const width = compact ? 800 : 1408;
    const height = compact ? 480 : 832;
    source.setSize(wide ? width : height,wide ? height : width);
    target.setSize(source.width,source.height);
    camera.aspect = aspect;
    camera.fov = 2 * THREE.MathUtils.radToDeg(Math.atan(.72/Math.min(1,aspect)));
    const inRoom = t >= roomEntry;
    if (!inRoom) {
      u.travel.value = (t-14.)*5.8 + 9.*smoothstep(t,20.5,22.9) + .38*Math.sin(seconds*.45);
      u.clock.value = seconds*.54 + t;
      u.twist.value = smoothstep(t,19.74,20.48);
      u.red.value = smoothstep(t,15.84,16.78);
      u.green.value = smoothstep(t,17.9,18.83);
      camera.rotation.z = -.36*smoothstep(t,18.5,20.1) - 4.45*smoothstep(t,19.9,23.1);
      camera.position.set(.045*Math.sin(t*2.), .065*Math.cos(t*1.3),0);
    } else {
      room.update(aspect);
      const enter = smoothstep(t,roomEntry,25.1);
      const rush = 1.-enter;
      camera.fov += 21*rush;
      camera.rotation.z = 2.59*rush;
      camera.position.set(.23*rush, -.29*rush, -14.7 + 14.7*rush*rush + .04*Math.sin(seconds));
    }
    camera.updateProjectionMatrix();
    lens.u.time.value = t;
    lens.u.ratio.value = aspect;
    renderer.setRenderTarget(source);
    renderer.render(inRoom ? room.scene : scene,camera);
    renderer.setRenderTarget(target);
    renderer.render(lens.scene,camera);
    renderer.setRenderTarget(null);
  }
  return { texture: target.texture,render };
}
