import * as THREE from 'three';
import { createPuff } from './mascot.js';

/** Articulated EVA suit. Batch the fabric and hardware of each moving part.
 * @param {(w:number,h:number,d:number,r:number) => THREE.BufferGeometry} rounded */
export function createPilot(rounded) {
  const group = new THREE.Group();
  const cloth = 0xd7dfe9, white = 0xfafcff, seam = 0x9bacc2, silver = 0x7685a1;
  const blue = 0x1949ec, navy = 0x0d192d, sole = 0x454f68;
  const suit = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .87, metalness: .035 });
  const metal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .27, metalness: .52 });
  // A very fine woven texture in joint space. It stays attached as the arms bend.
  suit.onBeforeCompile = shader => {
    shader.vertexShader = 'varying vec3 vCloth;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>', '#include <begin_vertex>\nvCloth = position;');
    shader.fragmentShader = 'varying vec3 vCloth;\n' + shader.fragmentShader.replace(
      '#include <color_fragment>', `#include <color_fragment>
      vec2 weave = (vCloth.xy + vec2(.59,-.72)*vCloth.z) * 365.;
      float detail = 1. - smoothstep(1.3, 4.5, length(fwidth(weave)));
      diffuseColor.rgb *= 1. - detail*(.046+.047*sin(weave.x)*sin(weave.y));`);
  };
  const ball = new THREE.SphereGeometry(1, 24, 16);
  const drum = new THREE.CylinderGeometry(1, 1, 1, 40);
  const box = new THREE.BoxGeometry();

  /** @param {THREE.Group} parent */
  function joint(parent, x = 0, y = 0, z = 0) {
    const pivot = new THREE.Group();
    pivot.position.set(x, y, z);
    parent.add(pivot);
    return pivot;
  }

  /** @param {THREE.Group} pivot */
  function part(pivot, material = suit) {
    /** @type {number[]} */
    const positions = [];
    /** @type {number[]} */
    const normals = [];
    /** @type {number[]} */
    const colors = [];
    /** @type {number[]} */
    const indices = [];
    const v = new THREE.Vector3();
    const tint = new THREE.Color();
    const frame = new THREE.Object3D();
    const normalMatrix = new THREE.Matrix3();

    /** @param {THREE.BufferGeometry} shape @param {number} color */
    function add(shape, color, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, rz = 0, rx = 0, ry = 0) {
      frame.position.set(x, y, z);
      frame.rotation.set(rx, ry, rz);
      frame.scale.set(sx, sy, sz);
      frame.updateMatrix();
      normalMatrix.getNormalMatrix(frame.matrix);
      tint.setHex(color);
      const offset = positions.length / 3;
      const { position, normal, occlusion } = shape.attributes;
      for (let k = 0; k < position.count; k++) {
        v.fromBufferAttribute(position, k).applyMatrix4(frame.matrix);
        positions.push(v.x, v.y, v.z);
        v.fromBufferAttribute(normal, k).applyNormalMatrix(normalMatrix);
        normals.push(v.x, v.y, v.z);
        const light = occlusion ? occlusion.getX(k) : 1;
        colors.push(tint.r * light, tint.g * light, tint.b * light);
      }
      const index = shape.index;
      for (let k = 0; k < (index ? index.count : position.count); k++) {
        indices.push(offset + (index ? index.getX(k) : k));
      }
    }
    function finish() {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geo.setIndex(indices);
      const surface = new THREE.Mesh(geo, material);
      surface.castShadow = surface.receiveShadow = true;
      pivot.add(surface);
    }
    return { add, finish };
  }

  // Tapered pressure fabric with oblique folds, more compressed on the inside of each joint.
  function bellows(length = 0.5, width = 0.2, end = 0.85, folds = 5) {
    const geo = new THREE.CylinderGeometry(1, 1, length, 40, folds * 12, true);
    const p = geo.attributes.position;
    const occlusion = new Float32Array(p.count);
    for (let i = 0; i < p.count; i++) {
      const t = 0.5 - p.getY(i) / length;
      const x = p.getX(i), z = p.getZ(i);
      const phase = Math.PI * 2 * t * folds + 2.7*x + 2.8*z*Math.cos(8*t) + 1.3*Math.sin(17*t+z*3);
      const hem = Math.pow(Math.abs(x), 70);
      const stress = .32 + .68 * Math.pow(Math.cos(t*3.14 + z*.43),2);
      const crease = Math.pow(.5 + .5*Math.sin(phase),3) * stress;
      const pucker = Math.sin(15*x+4*t) * Math.sin(z*14-7*t) * .018;
      const r = width * (1 + (end-1)*t + .043*Math.sin(Math.PI*t) - .077*crease + .023*hem + pucker);
      occlusion[i] = 1 - .27*crease - .09*hem - .26*Math.pow(Math.abs(2*t-1),4);
      p.setXYZ(i, x * r, -length * t, z * r);
    }
    geo.setAttribute('occlusion', new THREE.BufferAttribute(occlusion, 1));
    geo.computeVertexNormals();
    return geo;
  }

  // The spine pivots at the belt, independently of the leg chains.
  const pelvis = joint(group, 0, -.46);
  const spine = joint(pelvis);
  const body = joint(spine, 0, .99);
  const torso = joint(body);
  torso.scale.y = 1.2;
  const chest = part(torso);
  const fittings = part(torso, metal);
  const orange = 0xfc6727;

  // Soft, squarish cross sections from the collar to the seat. Gathers collect
  // along the armpits and above the waist, leaving the sternum fairly flat.
  const profile = new THREE.CatmullRomCurve3([
    [.404, .005, .326], [.486, -.102, .364], [.514, -.23, .388],
    [.489, -.4, .376], [.447, -.54, .337], [.424, -.634, .314],
    [.434, -.73, .318], [.441, -.818, .32], [.397, -.906, .291],
    [.235, -.976, .219], [.038, -.997, .056]
  ].map(([x,y,z]) => new THREE.Vector3(x,y,z)));
  const jacket = new THREE.CylinderGeometry(1, 1, 1, 64, 64, true, Math.PI);
  const vertices = jacket.attributes.position;
  const shading = new Float32Array(vertices.count);
  const section = new THREE.Vector3();
  for (let i = 0; i < vertices.count; i++) {
    profile.getPoint(.5 - vertices.getY(i), section);
    const x = vertices.getX(i), z = vertices.getZ(i), y = section.y;
    const phase = 58*y + 1.1*Math.sin(23*y + 5*x) + 4*x*z;
    const fold = (.21 + .79*x*x) * Math.pow(.5 + .5*Math.sin(phase), 3);
    const pinch = Math.exp(-Math.pow(30*(y + .612), 2));
    const seamShade = Math.exp(-Math.pow(11*(Math.abs(x) - .7), 2));
    const r = (1 - .042*fold - .04*pinch) / Math.pow(Math.abs(x)**2.8 + Math.abs(z)**2.8, 1/2.8);
    vertices.setXYZ(i, section.x*x*r, y, section.z*z*r);
    shading[i] = 1 - .16*fold - .17*seamShade - .18*pinch - .34*Math.exp(-38*(.005-y));
  }
  jacket.setAttribute('occlusion', new THREE.BufferAttribute(shading, 1));
  jacket.computeVertexNormals();
  chest.add(jacket, cloth);

  // The backpack is contoured to expose the cylinders and rear heat exchanger.
  chest.add(rounded(.954,.974,.405,.108), seam, 0,-.343,-.398);
  chest.add(rounded(.814,.921,.294,.083), white, 0,-.328,-.56);
  fittings.add(rounded(.72,.824,.07,.033), silver, 0,-.321,-.692);
  chest.add(rounded(.679,.791,.066,.031), cloth, 0,-.321,-.711);
  chest.add(rounded(.57,.255,.05,.024), navy, 0,-.154,-.735);
  for (let i=0;i<7;i++) {
    fittings.add(box, silver, 0,-.058-.032*i,-.76,.513,.014,.018,0,-.32);
  }
  chest.add(rounded(.562,.223,.076,.035), white, 0,-.479,-.74);
  chest.add(box, blue, 0,-.47,-.781,.307,.024,.009);
  chest.add(box, seam, 0,-.51,-.781,.307,.012,.009);

  // Waist webbing and the zip beneath the chest patch.
  chest.add(rounded(.878,.51,.672,.192), seam, 0,-.627,0,1,.25,1);
  chest.add(rounded(.887,.51,.687,.192), white, 0,-.626,0,1,.175,1);
  fittings.add(rounded(.175,.095,.052,.016), navy, 0,-.626,.354);
  fittings.add(box, silver, 0,-.626,.383,.111,.052,.024);
  fittings.add(box, orange, 0,-.626,.398,.043,.015,.009);
  chest.add(rounded(.061,.39,.082,.024), seam, 0,-.464,.324);
  for (let i=0;i<9;i++) {
    chest.add(box, white, 0,-.425-.018*i,.366,.037,.008,.012);
  }
  chest.add(rounded(.227,.197,.073,.034), seam, 0,-.318,.379);
  chest.add(rounded(.207,.177,.052,.022), white, 0,-.318,.402);

  for (const s of [-1,1]) {
    const tankX = s*.457;
    chest.add(new THREE.CapsuleGeometry(.112,.536,5,24), white, tankX,-.34,-.445);
    for (const y of [-.146,-.527]) {
      fittings.add(drum, silver, tankX,y,-.445,.116,.065,.116);
      chest.add(drum, blue, tankX,y,-.445,.118,.037,.118);
    }
    fittings.add(drum, navy, tankX,-.735,-.445,.062,.086,.062);

    // The harness follows the rib cage. Two fine welt seams bound each strap.
    const web = new THREE.CatmullRomCurve3([
      [.405,-.07,-.177], [.384,-.107,.192], [.344,-.203,.36],
      [.316,-.307,.374], [.326,-.481,.331], [.284,-.628,.295]
    ].map(([x,y,z]) => new THREE.Vector3(s*x,y,z)));
    const strap = new THREE.TubeGeometry(web, 22, .016, 10);
    const p = strap.attributes.position;
    for (let i=0;i<p.count;i++) {
      web.getPointAt(Math.floor(i/11)/22,section);
      p.setX(i,section.x+3.15*(p.getX(i)-section.x));
    }
    strap.computeVertexNormals();
    chest.add(strap, white);
    for (const edge of [-.043,.043]) {
      chest.add(new THREE.TubeGeometry(web,22,.006,5), seam, edge,0,.005);
    }
    fittings.add(rounded(.121,.1,.045,.012), navy, s*.318,-.282,.386,1,1,1,-s*.097);
    fittings.add(box, silver, s*.317,-.282,.411,.083,.033,.012,-s*.097);
    chest.add(box, white, s*.318,-.344,.389,.076,.04,.014,-s*.097);

    // Padded pockets with a separate flap, piping and a pull tab.
    const px = s*.171;
    chest.add(rounded(.25,.146,.109,.038), seam, px,-.508,.332);
    chest.add(rounded(.237,.134,.103,.035), white, px,-.51,.348);
    chest.add(rounded(.245,.056,.051,.02), cloth, px,-.466,.387);
    chest.add(box, seam, px,-.496,.402,.205,.008,.011);
    chest.add(box, white, px+s*.049,-.493,.412,.043,.05,.012);
    fittings.add(box, silver, px+s*.049,-.503,.419,.026,.012,.005);
    const portX = s*.218;
    fittings.add(drum, silver, portX,-.762,.298,.09,.077,.09,0,Math.PI/2);
    fittings.add(drum, navy, portX,-.762,.347,.073,.034,.073,0,Math.PI/2);
    fittings.add(drum, s<0 ? blue : orange, portX,-.762,.372,.054,.021,.054,0,Math.PI/2);
    fittings.add(drum, silver, portX,-.762,.398,.041,.052,.041,0,Math.PI/2);

    // A ribbed pressure line returns to the corresponding regulator at the back.
    const hose = new THREE.CatmullRomCurve3([
      [.218,-.762,.414], [.276,-.786,.482], [.443,-.812,.392],
      [.539,-.774,.151], [.551,-.733,-.253], [.483,-.798,-.416], [.457,-.764,-.445]
    ].map(([x,y,z])=>new THREE.Vector3(s*x,y,z)));
    const conduit = new THREE.TubeGeometry(hose, 120, .032, 8);
    const path = conduit.attributes.position, normal = conduit.attributes.normal;
    for (let i=0;i<path.count;i++) {
      const ridge = .0036*Math.cos(Math.floor(i/9)*Math.PI/2);
      path.setXYZ(i, path.getX(i)+normal.getX(i)*ridge, path.getY(i)+normal.getY(i)*ridge, path.getZ(i)+normal.getZ(i)*ridge);
    }
    conduit.computeVertexNormals();
    chest.add(conduit, cloth);
  }
  fittings.finish();
  const star = new THREE.Shape();
  star.moveTo(0, 1);
  star.quadraticCurveTo(0.13, 0.14, 1, 0);
  star.quadraticCurveTo(0.13, -0.14, 0, -1);
  star.quadraticCurveTo(-0.13, -0.14, -1, 0);
  star.quadraticCurveTo(-0.13, 0.14, 0, 1);
  const patch = new THREE.ExtrudeGeometry(star, { depth: 0.025, bevelThickness: 0.025, bevelSize: 0.038, bevelSegments: 2 });
  chest.add(patch, blue, 0, -.318, .431, .093, .077, .13);
  chest.finish();

  const head = joint(body, 0, .51, .01);
  head.scale.setScalar(.588);
  const face = createPuff(0xfafcff, .68, 14500);
  face.position.set(0,-.023,.162);
  head.add(face);

  const collar = part(body, metal);
  collar.add(drum, navy, 0,-.044,0,.425,.16,.406);
  collar.add(drum, silver, 0,-.014,0,.449,.056,.423);
  collar.add(drum, white, 0,.038,0,.455,.052,.437);
  collar.add(drum, navy, 0,.074,0,.431,.026,.409);
  collar.add(drum, seam, 0,.095,0,.416,.022,.405);
  const latch = rounded(.088,.055,.043,.012);
  for (let i=0;i<16;i++) {
    const a = Math.PI*i/8;
    collar.add(latch,i===0?orange:sole,.435*Math.sin(a),-.009,.42*Math.cos(a),1,1,1,0,0,-a);
  }
  collar.finish();

  // Sweep the pressure shell and visor on the same cut line. The brow and
  // chin come forward while the opening wraps around both temples.
  const paint = new THREE.MeshStandardMaterial({vertexColors:true,roughness:.32,metalness:.085});
  const shell = part(head,paint);
  const helmet = part(head,metal);
  function canopy(from=0, to=0, inner=1, outer=1, rows=2, glass=false, rear=false) {
    const mesh = new THREE.PlaneGeometry(1,1,96,rows);
    const {position,normal} = mesh.attributes;
    for (let i=0;i<position.count;i++) {
      const u = (i%97)/96*Math.PI*2, v = Math.floor(i/97)/rows;
      const x=Math.cos(u), y=Math.sin(u);
      const edge = 1.219 - .473*Math.pow(y,4) + .048*y;
      const theta = THREE.MathUtils.lerp(glass?0:edge+from,rear?Math.PI:edge+to,v);
      const r = THREE.MathUtils.lerp(inner,outer,v);
      const sn = Math.sin(theta), cs = Math.cos(theta);
      position.setXYZ(i,x*sn*r,y*sn*r*.99,cs*r*1.062);
      normal.setXYZ(i,x*sn,y*sn/.99,cs/1.062);
    }
    if (!glass && !rear) mesh.computeVertexNormals();
    return mesh;
  }
  shell.add(canopy(.137,0,1.012,1.012,44,false,true),white);
  // Layered rubber seal, bevelled metal pressure ring, enamel and outer seam.
  helmet.add(canopy(-.023,.014,.945,.979),navy);
  helmet.add(canopy(.014,.023,.979,.989),silver);
  helmet.add(canopy(.023,.049,.989,.992),sole);
  helmet.add(canopy(.049,.067,.992,1.023),seam);
  shell.add(canopy(.067,.107,1.023,1.025),white);
  helmet.add(canopy(.107,.12,1.025,1.007),silver);
  helmet.add(canopy(.12,.138,1.007,1.013),navy);
  shell.add(rounded(.385,.146,.092,.039),cloth,0,-.743,.713,1,1,1,0,.772);
  for (let i=-3;i<=3;i++) {
    helmet.add(box,sole,i*.038,-.772,.749,.022,.062,.013,0,.772);
  }
  for (const s of [-1,1]) {
    const side = Math.PI/2;
    helmet.add(drum,navy,s*.959,-.051,-.041,.307,.13,.307,side);
    helmet.add(drum,silver,s*1.019,-.051,-.041,.283,.074,.283,side);
    shell.add(drum,white,s*1.065,-.051,-.041,.257,.072,.257,side);
    helmet.add(drum,blue,s*1.108,-.051,-.041,.166,.013,.166,side);
    shell.add(drum,white,s*1.119,-.051,-.041,.145,.026,.145,side);
    helmet.add(drum,seam,s*1.135,-.051,-.041,.065,.015,.065,side);
    for (let i=0;i<6;i++) {
      const angle=i*Math.PI/3;
      helmet.add(drum,sole,s*1.104,-.051+.218*Math.sin(angle),-.041+.218*Math.cos(angle),.018,.014,.018,side);
    }
    shell.add(rounded(.145,.205,.24,.044),white,s*.941,.266,.186,1,1,1,s*.259);
    helmet.add(rounded(.1,.124,.072,.025),navy,s*.941,.266,.302,1,1,1,s*.259);
    helmet.add(drum,seam,s*.941,.266,.338,.037,.021,.037,0,side);
    shell.add(ball,white,s*.941,.266,.353,.029,.029,.01);
    helmet.add(box,blue,s*.936,-.293,.211,.048,.033,.119,-s*.277);
  }
  helmet.finish();
  shell.finish();

  // A dark lining is visible between the fur and the pressure seal.
  const lining = new THREE.Mesh(canopy(-.04,0,.92,.92,28,false,true),
    new THREE.MeshStandardMaterial({color:0x060c1d,roughness:.94,side:THREE.BackSide}));
  head.add(lining);
  const glassUniforms = {cabin:{value:0}};
  const dome = new THREE.Mesh(canopy(0,.003,.966,.965,28,true), new THREE.ShaderMaterial({
    uniforms: glassUniforms, transparent:true, depthWrite:false,
    vertexShader: `
      varying vec3 vNormalView, vEye;
      void main() {
        vec4 view = modelViewMatrix * vec4(position, 1.);
        vNormalView = normalMatrix * normal;
        vEye = -view.xyz;
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      varying vec3 vNormalView, vEye;
      uniform float cabin;
      void main() {
        vec3 n = normalize(vNormalView);
        vec3 v = normalize(vEye);
        vec3 r = reflect(-v, n);
        float f = pow(1. - max(0., dot(n,v)), 2.2);
        float aperture = smoothstep(.35,.91,length(n.xy));
        float sunset = r.y+.78+.24*r.x*r.x-.135*r.x;
        float glow = exp(-10.*abs(sunset));
        float limb = exp(-104.*abs(sunset)) * smoothstep(-.16,.32,r.z);
        float panel = (1.-smoothstep(.012,.025,abs(r.y-.69-.19*r.x))) *
                      smoothstep(.08,.5,abs(r.x)) * smoothstep(-.1,.6,r.z);
        float glint = max(0.,dot(r,normalize(vec3(-.81,.5,-.21))));
        vec3 tint = mix(vec3(.004,.012,.037),vec3(.008,.031,.19),cabin);
        vec3 color = tint + vec3(.14,.39,.93)*glow*.32 + vec3(.54,.88,1.)*limb*.46;
        color += vec3(.23,.54,1.)*f + vec3(.71,.87,1.)*panel*.8;
        color += vec3(1.,.95,.82)*(pow(glint,19.)*.36+pow(glint,330.)*1.4);
        float alpha = .19 + aperture*.49 + f*.31 + .4*panel + pow(glint,43.) + .38*limb;
        gl_FragColor = vec4(color, min(1.,alpha));
        #include <colorspace_fragment>
      }`
  }));
  head.add(dome);
  const glint = joint(head,-.62,.39,.672);

  const sleeve = bellows(.60, .21, .9, 6);
  const forearm = bellows(.495, .18, .85, 5);
  const trouser = bellows(.657, .228, .91, 6);
  const shin = bellows(.56, .195, .9, 6);
  const stitch = new THREE.TorusGeometry(1, .022, 5, 32);
  const knuckle = new THREE.CapsuleGeometry(.035, .048, 3, 10);
  const grip = new THREE.CapsuleGeometry(.025, .031, 3, 8);
  const emblem = new THREE.CylinderGeometry(1, 1, 1, 24);
  const palm = rounded(.278, .215, .152, .069);
  const pocket = rounded(.118, .283, .238, .04);
  const kneePad = rounded(.302, .289, .127, .062);

  // Elliptical sections from the heel to the toe. The upper rises over the instep,
  // while both layers of the sole follow the same footprint and toe rocker.
  const bootProfile = [
    [-.189, .003, -.064], [-.17, .117, .035], [-.119, .16, .107],
    [-.053, .177, .145], [.036, .18, .156], [.107, .178, .13],
    [.176, .174, .063], [.231, .182, .032], [.309, .18, .02],
    [.362, .142, -.002], [.39, .082, -.028], [.4, .003, -.07]
  ];
  function footwear(bottom = 0, thickness = 0) {
    const geo = new THREE.CylinderGeometry(1, 1, 1, 24, bootProfile.length - 1, true);
    const p = geo.attributes.position;
    const bevel = (/** @type {number} */ n) => Math.sign(n) * Math.pow(Math.abs(n), .6);
    for (let i = 0; i < p.count; i++) {
      const [z, width, height] = bootProfile[Math.floor(i / 25)];
      const rise = Math.max(0, z - .31) * .34;
      const low = (thickness ? bottom : -.153) + rise;
      const high = thickness ? low + thickness : height;
      const x = bevel(p.getX(i)) * width * (thickness ? 1.044 : 1);
      p.setXYZ(i, x, low + (high - low) * (.5 + .5 * bevel(p.getZ(i))), z);
    }
    geo.computeVertexNormals();
    return geo;
  }
  const upper = footwear();
  const welt = footwear(-.168, .056);
  const tread = footwear(-.2, .05);

  const sides = [-1, 1].map(s => {
    const shoulder = joint(body, s * .468, -.298, -.005);
    const elbow = joint(shoulder, 0, -.60);
    const wrist = joint(elbow, 0, -.495);
    const arm = part(shoulder);
    arm.add(ball, cloth, 0, -.008, 0, .222, .201, .219);
    arm.add(sleeve, cloth);
    arm.add(drum, seam, 0, -.119, 0, .223, .055, .223);
    arm.add(drum, white, 0, -.118, 0, .225, .039, .225);
    arm.add(stitch, white, 0, -.164, 0, .219, .219, .219, 0, Math.PI / 2);
    // Embroidered orbital patch on the front of the upper sleeve.
    arm.add(emblem, white, 0, -.284, .203, .102, .027, .102, 0, Math.PI / 2);
    arm.add(emblem, navy, 0, -.284, .218, .088, .013, .088, 0, Math.PI / 2);
    arm.add(emblem, blue, 0, -.284, .226, .057, .008, .057, 0, Math.PI / 2);
    arm.add(stitch, white, 0, -.284, .233, .078, .026, .157, .51);
    arm.add(emblem, orange, -.053, -.266, .238, .012, .008, .012, 0, Math.PI / 2);
    arm.finish();

    const lower = part(elbow);
    lower.add(ball, cloth, 0, 0, 0, .189, .166, .19);
    lower.add(forearm, white);
    lower.add(stitch, seam, 0, -.338, 0, .166, .166, .166, 0, Math.PI / 2);
    lower.add(drum, seam, 0, -.395, 0, .176, .072, .176);
    lower.add(drum, white, 0, -.389, 0, .18, .046, .18);
    lower.finish();
    const cuff = part(elbow, metal);
    cuff.add(drum, navy, 0, -.454, 0, .172, .062, .172);
    cuff.add(drum, silver, 0, -.427, 0, .178, .018, .178);
    cuff.add(drum, white, 0, -.482, 0, .168, .024, .168);
    cuff.add(box, silver, 0, -.451, .17, .116, .073, .033);
    cuff.add(box, orange, 0, -.451, .19, .063, .032, .013);
    cuff.finish();

    // Palm faces +Z, fingers point down along -Y: the thumb is on the arm's outer side.
    const glove = part(wrist);
    glove.add(palm, white, 0, -.086, .002);
    glove.add(ball, cloth, 0, -.008, 0, .135, .082, .102);
    glove.add(ball, seam, .033 * s, -.113, .062, .088, .071, .024, .37 * s);
    glove.add(ball, seam, -.083 * s, -.12, .054, .045, .066, .026);
    glove.add(ball, white, .095 * s, -.104, .051, .065, .074, .046);
    glove.finish();

    // Keep the padded fingertips and their grip panels attached during each curl.
    const fingers = [.96, 1.05, .96, .78].map((length, i) => {
      const u = (1.5 - i) * s;
      const root = joint(wrist, .066 * u, -.18 + .01 * u * u, .003);
      root.rotation.z = .093 * u;
      root.scale.y = length;
      const digit = part(root);
      digit.add(knuckle, cloth, 0, -.034);
      digit.add(knuckle, seam, 0, -.09, .006, .92, .59, .92, 0, -.18);
      digit.add(knuckle, white, 0, -.133, .018, .98, .97, .96, 0, -.28);
      digit.add(grip, seam, 0, -.137, .034, .88, .97, .97, 0, -.28);
      digit.finish();
      return root;
    });
    const thumb = joint(wrist, .111 * s, -.089, .046);
    thumb.rotation.z = .88 * s;
    const digit = part(thumb);
    digit.add(knuckle, cloth, 0, -.027, 0, 1.33, 1.1, 1.23);
    digit.add(knuckle, white, 0, -.097, .019, 1.11, .94, 1.1, 0, -.38);
    digit.add(grip, seam, 0, -.102, .04, 1, 1, 1, 0, -.38);
    digit.finish();

    const hip = joint(pelvis, s * .221);
    const knee = joint(hip, 0, -.657);
    const ankle = joint(knee, 0, -.56);
    const thigh = part(hip);
    thigh.add(ball, cloth, 0, 0, 0, .224, .214, .223);
    thigh.add(trouser, cloth);
    thigh.add(drum, seam, 0, -.306, 0, .232, .061, .232);
    thigh.add(drum, white, 0, -.305, 0, .234, .043, .234);
    thigh.add(pocket, seam, s * .211, -.285, .063);
    thigh.add(pocket, white, s * .22, -.289, .067, .98, .96, .955);
    thigh.add(pocket, cloth, s * .232, -.202, .068, 1, .33, 1);
    thigh.add(box, silver, s * .282, -.246, .066, .022, .041, .073);
    thigh.add(stitch, seam, 0, -.439, 0, .223, .223, .223, 0, Math.PI / 2);
    thigh.finish();
    const calf = part(knee);
    calf.add(ball, cloth, 0, 0, 0, .204, .195, .198);
    calf.add(shin, cloth);
    calf.add(kneePad, seam, 0, -.039, .158);
    calf.add(kneePad, white, 0, -.039, .17, .94, .93, .99);
    for (let i = -1; i <= 1; i++) calf.add(box, cloth, 0, -.043 + .04 * i, .233, .172, .012, .009);
    calf.add(drum, seam, 0, -.447, 0, .196, .066, .196);
    calf.add(drum, white, 0, -.447, 0, .199, .042, .199);
    calf.add(drum, navy, 0, -.518, 0, .182, .028, .182);
    calf.finish();
    const boot = part(ankle);
    boot.add(upper, white);
    boot.add(welt, seam);
    boot.add(tread, sole);
    boot.add(drum, cloth, 0, .029, 0, .184, .078, .176);
    boot.add(box, silver, s * .179, .031, .026, .039, .07, .085);
    for (let i = -3; i <= 3; i++) {
      for (const j of [-1, 1]) {
        boot.add(box, silver, j * .078, -.2, .089 + i * .072, .13, .022, .033);
      }
    }
    boot.finish();
    return { s, shoulder, elbow, wrist, fingers, thumb, hip, knee, ankle };
  });

  // Scroll time in seconds, torso pitch, upper arm spread, forward reach,
  // elbow flexion, thigh lift, knee flexion, finger curl. Units are radians.
  const keys = [
    [7,     .06, 1.31, .31, .79, .18, .33, .18],
    [8.4,  -.03, 1.49, .23, .61, .12, .24, .06],
    [9.75,  .03, 1.42, .39, .74, .18, .31, .17],
    [10.6,  .11, 1.53, .48, .44, .29, .46, .09],
    [11.3,  .27,  .84, .91, .58, .47, .68, .34],
    [12,    .13, 1.03, .59, .78, .26, .53, .48],
    [13.1,  .04, 1.34, .28, .42, .15, .29, .21],
    [14.1,  .42,  .47, .74, .92, 1.2, 1.6, .48],
    [15.6,  .08, 1.58, .23, .26, .23, .45, .12],
    [17.5,  .48,  .46, .68, .94, 1.2, 1.5, .44],
    [19.5,  .11, 1.19, .46, .36, .45, .85, .19],
    [22,    .28,  .58, .69, .72, 1.1, 1.4, .46],
    [24.5,  .38,  .52, .72, .62, .89, 1.3, .38],
    [24.86, .27,  .89, .51, .51, .59, .92, .26],
    [25.1,  .11, 1.48, .28, .34, .31, .42, .13],
    [25.34,-.03, 1.77, .48, .48, .16, .28, .06],
    [25.74,-.06, 1.86, .36, .36, .28, .45, .12],
    [26.08, .02, 1.76, .28, .32, .42, .68, .09],
    [26.33, .13, 1.63, .09, .19, .51, .68, .08],
    [26.53, .22, 1.27, .09, .22, .34, .43, .12],
    [26.74, .84,  .16, .32, .39, .84, 1.6, .35],
    [26.90, .38,  .22, .24, .22, .49, .94, .25],
    [27.10,-.05,  .18,-.08, .14, .07, .13, .18],
    [27.29, .04,  .21, .03, .19, .12, .22, .28],
    [27.6,  .01,  .18, .01, .14, .09, .16, .23],
    [28.5,  .02,  .20, .02, .13, .09, .16, .23],
  ];
  // Shape-preserving cubic tracks. Carry velocity through intermediate keys
  // without overshooting at an extreme, including when scrolling backwards.
  const slopes = keys.map((row, i) => row.map((value, channel) => {
    const prev = keys[i - 1], next = keys[i + 1];
    if (!prev || !next) return 0;
    const a = (value - prev[channel]) / (row[0] - prev[0]);
    const b = (next[channel] - value) / (next[0] - row[0]);
    return a * b > 0 ? 2 * a * b / (a + b) : 0;
  }));
  /** @param {number} t @param {number} channel */
  function sample(t, channel) {
    let i = 0;
    while (i < keys.length - 2 && t > keys[i + 1][0]) i++;
    const a = keys[i], b = keys[i + 1], dt = b[0] - a[0];
    const u = THREE.MathUtils.clamp((t - a[0]) / dt, 0, 1);
    const v = 1 - u;
    return a[channel] * v * v * (1 + 2 * u) + b[channel] * u * u * (1 + 2 * v)
      + dt * u * v * (v * slopes[i][channel] - u * slopes[i + 1][channel]);
  }
  const { smoothstep: ease, lerp } = THREE.MathUtils;
  /** @param {number} time Idle clock. @param {number} t Scroll position in reel seconds. */
  function pose(time, t) {
    glassUniforms.cabin.value = ease(t,22,24.6) - ease(t,26,26.87);
    const reachOut = 1 - ease(t, 10.45, 11.48);
    const turn = ease(t, 10.18, 11.38) - ease(t, 11.38, 12.47);
    const spin = ease(t, 11, 13.7) - ease(t, 24.38, 25.05);
    const block = ease(t, 25.01, 25.38) - ease(t, 25.85, 26.26);
    const jump = ease(t, 25.5, 26.21) - ease(t, 26.26, 26.69);
    const brace = ease(t, 26.4, 26.73) - ease(t, 26.73, 27.05);
    const landed = ease(t, 26.55, 26.7);
    const greet = ease(t, 27.19, 27.66);
    const breath = Math.sin(time * 1.76);
    const drift = Math.sin(time * .99 + t * .81);
    const lean = sample(t, 1);
    face.userData.tick(time);
    face.rotation.set(.056*Math.cos(time*1.14)-.15*jump, .17*turn+.08*Math.sin(time*1.31)+.22*greet, .026*drift);
    face.position.y = -.023+.018*breath-.053*brace;
    pelvis.position.x = .048 * greet - .075 * jump;
    pelvis.rotation.y = -.12 * jump + .07 * greet;
    spine.rotation.set(lean + .017 * breath, .26 * turn + .15 * jump - .13 * greet + .046 * drift,
      .035 * drift + .08 * jump + .083 * greet);
    // Look into the turn before the chest follows, then nod through the landing.
    head.rotation.set(.035 * Math.sin(1.76 * time - .5) - .27 * lean + .22 * brace - .09 * jump,
      .36 * (ease(t, 9.94, 11.03) - ease(t, 11.03, 12)) - .14 * greet + .079 * Math.sin(time * .87),
      -.064 + .056 * Math.sin(time * 1.28 - .44) + .08 * greet);

    let legHeight = 0;
    for (const { s, shoulder, elbow, wrist, fingers, thumb, hip, knee, ankle } of sides) {
      // Opposite limbs trail on the float. The catching hand leads the impact.
      const beat = t - s * (.12 * reachOut + .19 * spin + .034 * block);
      const air = s * Math.sin(t * 2.41 + .53) * spin;
      const sway = Math.sin(time * 1.33 + s * 1.8 + t);
      const lift = s < 0 ? greet : 0;
      const follow = s < 0 ? ease(t, 27.28, 27.74) : 0;
      const phase = time * 5.75 + 2.2 * t;
      const wave = Math.sin(phase) * (.78 + .22 * Math.cos(time * 1.93));
      const spread = sample(beat, 2) + .14 * air + s * (.08 * reachOut - .15 * jump) + .044 * sway;
      const reach = sample(beat, 3) + .18 * air + .067 * sway;
      const bend = sample(beat - .056, 4);
      const opening = (.62 + .18 * s) * reachOut + .91 * block + (.25-.11*s) * jump;
      shoulder.rotation.set(-lerp(reach + .15*jump, .21, lift), s * (-.06 + .13 * air),
        s * lerp(spread, 1.89 + .09 * wave, lift), 'ZXY');
      elbow.rotation.set(-lerp(bend, .15, follow), s * (.06 * sway - .21 * block),
        s * lerp(opening + .16 * bend - .24 * brace, 1.01 + .20 * wave, follow), 'ZXY');
      // Palms face the glass during the impact, roll down in flight, then relax at the hips.
      const relax = (1-follow) * landed;
      wrist.rotation.set(.65 * bend * reachOut + .42 * block + .063 * sway - .08 * relax,
        s * (.12 * sway - .35 * reachOut + .14 * follow - .34 * relax - .69 * jump + .21 * spin),
        s * (.29 * reachOut + .17 * block + .12 * drift + follow * (.26 + .35 * Math.sin(phase - .58))));
      const curl = sample(beat - .091, 7) * (1 - follow) + .18 * relax;
      fingers.forEach((digit, j) => {
        digit.rotation.x = -curl * (.83 + .115 * j) - .049 * (1 + Math.sin(time * 2.45 - j * .43 + s));
      });
      thumb.rotation.x = -.52 * curl - .05 * follow;

      const drive = s > 0 ? .56 : -.37;
      const thigh = sample(t - .033, 5) + drive * jump + .26 * air + .058 * sway * (1 - landed);
      const flex = sample(t - .041, 6) + (s < 0 ? .61 : -.18) * jump + .25 * air;
      hip.rotation.set(-thigh, s * (.08 + .09 * spin), s * (.105 + .11 * spin + .105 * jump + .12 * brace), 'ZXY');
      knee.rotation.x = flex;
      ankle.rotation.x = lerp(-.37 * flex - .27 * jump + .096 * sway, thigh - flex, landed);
      // Measure each leg's projected length so both soles stay planted during compression.
      legHeight += (.657 * Math.cos(thigh) + .56 * Math.cos(flex - thigh)) * Math.cos(hip.rotation.z);
    }
    pelvis.position.y = -.46 + landed * (legHeight * .5 - 1.207);
  }
  pose(0, 0);
  return { group, pose, glint };
}
