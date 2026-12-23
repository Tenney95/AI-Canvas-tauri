"""Deterministic sets for cinema jobs. Units are metres, altitude Z, channel heading +Y."""
from math import cos, exp, pi, sin, sqrt, tau
from random import Random

import bpy
from mathutils import Vector, noise


def _smooth(a, b, value):
    t = max(0, min(1, (value - a) / (b - a)))
    return t * t * (3 - 2 * t)


def _mesh(scene, name, material, vertices, faces, *, smooth=False):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.materials.append(material)
    if smooth:
        mesh.polygons.foreach_set("use_smooth", [True] * len(faces))
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    return obj


def _grid(scene, name, material, nx, ny, position, *, smooth=False):
    vertices = [position(x / nx, y / ny) for y in range(ny + 1) for x in range(nx + 1)]
    faces = [(i, i + 1, i + nx + 2, i + nx + 1)
             for i in range((nx + 1) * ny) if i % (nx + 1) != nx]
    return _mesh(scene, name, material, vertices, faces, smooth=smooth)


class _Surface:
    """Fixed shader graphs. Only connect sockets, never interpret snapshot values as node types."""

    def __init__(self, name, *, world=False):
        self.owner = bpy.data.worlds.new(name) if world else bpy.data.materials.new(name)
        if self.owner.node_tree is None:
            self.owner.use_nodes = True
        self.tree = self.owner.node_tree
        self.tree.nodes.clear()
        self.output = self.node("OutputWorld" if world else "OutputMaterial")
        if not world:
            # Distant scenery and the gate are not sampled as thousands of separate lights.
            self.owner.cycles.emission_sampling = "NONE"

    def put(self, socket, value):
        if isinstance(value, bpy.types.NodeSocket):
            self.tree.links.new(value, socket)
        else:
            socket.default_value = value

    def node(self, kind, *values, **params):
        node = self.tree.nodes.new("ShaderNode" + kind)
        for key, value in params.items():
            setattr(node, key, value)
        for i, value in enumerate(values):
            self.put(node.inputs[i], value)
        return node

    def math(self, op, *values):
        return self.node("Math", *values, operation=op).outputs[0]

    def vec(self, op, *values):
        n = self.node("VectorMath", *values, operation=op)
        return n.outputs[1 if op in {"LENGTH", "DOT_PRODUCT", "DISTANCE"} else 0]

    def noise(self, point, scale, detail=4, roughness=0.58):
        n = self.node("TexNoise", point)
        n.inputs["Scale"].default_value = scale
        n.inputs["Detail"].default_value = detail
        n.inputs["Roughness"].default_value = roughness
        return n.outputs["Fac"]

    def mix(self, t, a, b):
        return self.node("MixRGB", t, a, b).outputs[0]

    def range(self, value, low, high, a=0, b=1):
        return self.node("MapRange", value, low, high, a, b).outputs[0]

    def mat(self, shader):
        self.put(self.output.inputs["Surface"], shader.outputs[0])
        return self.owner

    def opaque(self, color, rough=0.7, metal=0, bump=None, haze=0, mist=(0.37, 0.5, 0.64, 1)):
        p = self.node("BsdfPrincipled")
        p.inputs["Roughness"].default_value = rough
        p.inputs["Metallic"].default_value = metal
        if bump:
            n = self.node("Bump")
            self.put(n.inputs["Height"], bump[0])
            n.inputs["Distance"].default_value = bump[1]
            self.put(p.inputs["Normal"], n.outputs["Normal"])
        if haze:
            # Exponential aerial perspective on the visible set, without a kilometre-sized volume.
            d = self.node("CameraData").outputs["View Distance"]
            z = self.node("SeparateXYZ", self.node("NewGeometry").outputs["Position"]).outputs[2]
            density = self.range(z, 0, 54, -2.1 * haze, -0.61 * haze)
            extinction = self.math("EXPONENT", self.math("MULTIPLY", d, density))
            amount = self.math("MULTIPLY", self.node("LightPath").outputs["Is Camera Ray"],
                               self.math("SUBTRACT", 1, extinction))
            color = self.mix(amount, color, (0, 0, 0, 1))
            self.put(p.inputs["Emission Color"], mist)
            self.put(p.inputs["Emission Strength"], amount)
        self.put(p.inputs["Base Color"], color)
        return self.mat(p)


def _sun(scene, name, direction, strength, color, diameter):
    light = bpy.data.lights.new(name, "SUN")
    light.energy = strength
    light.color = color
    light.angle = diameter
    sun = bpy.data.objects.new(name, light)
    scene.collection.objects.link(sun)
    sun.rotation_euler = (-Vector(direction)).to_track_quat("-Z", "Y").to_euler()


def _stars(g, direction, seed, scale):
    p = g.vec("ADD", direction, seed)
    cell = g.node("TexVoronoi", p)
    cell.inputs["Scale"].default_value = scale
    brightness = g.range(cell.outputs["Distance"], 0.023, 0.128, 1, 0)
    power = g.math("POWER", brightness, 3)
    cloud = g.noise(p, 4.2, 6)
    nebula = g.mix(g.range(cloud, 0.41, 0.69), (0.002, 0.004, 0.013, 1), (0.063, 0.09, 0.16, 1))
    return g.vec("ADD", nebula, g.vec("MULTIPLY", power, (2.4, 3.1, 4.1)))


def _orbit(g, direction, seed):
    # Same ray/sphere intersection as the editor. The globe cannot slide into a moving camera.
    centre = Vector((-0.335, 0.024, -0.942)).normalized()
    light = Vector((-0.148, 0.973, -0.18)).normalized()
    plane = g.vec("DOT_PRODUCT", direction, centre)
    near = g.math("SUBTRACT", plane, g.math("SQRT", g.math("MULTIPLY_ADD", plane, plane, -0.252**2)))
    normal = g.vec("NORMALIZE", g.vec("SUBTRACT", g.vec("MULTIPLY", direction, near), centre))
    point = g.vec("ADD", normal, seed)
    clouds = g.range(g.noise(point, 145, 5), 0.46, 0.64)
    ground = g.mix(g.range(g.noise(point, 17, 7), 0.47, 0.57), (0.002, 0.044, 0.128, 1), (0.11, 0.17, 0.16, 1))
    daylight = g.range(g.vec("DOT_PRODUCT", normal, light), -0.3, 0.4, 0.056, 0.86)
    globe = g.vec("MULTIPLY", g.mix(clouds, ground, (0.74, 0.86, 1, 1)), daylight)
    color = g.mix(g.range(plane, 0.251, 0.253), _stars(g, direction, seed, 133), globe)
    edge = g.math("ABSOLUTE", g.math("SUBTRACT", plane, 0.252))
    intensity = g.math("EXPONENT", g.math("MULTIPLY", edge, -72))
    sunrise = g.math("POWER", g.math("MAXIMUM", 0, g.vec("DOT_PRODUCT", direction, light)), 32)
    rim = g.vec("ADD", (0.07, 0.41, 1.1), g.vec("MULTIPLY", sunrise, (5.1, 3.1, 1.6)))
    return g.vec("ADD", color, g.vec("MULTIPLY", rim, intensity))


def _sky(scene, env, seed):
    snow = env["landscape"] == "snow"
    space = env["landscape"] == "space"
    night = env["sky"] == "night"
    noon = env["sky"] == "noon"
    g = _Surface("Cinema sky", world=True)
    ray = g.node("TexCoord").outputs["Generated"]
    if space:
        color = _orbit(g, ray, seed)
        _sun(scene, "Orbital sunlight", (-0.148, 0.973, -0.18), 6.5, (1, 0.8, 0.54), 0.06)
    else:
        sun = Vector((-0.16, -1, 0.118) if snow else (0.17, 1, 0.165))
        if noon:
            sun.z = 0.83
        sun.normalize()
        _sun(scene, "Key", sun, 0.76 if night else 5.3 if noon else 4.6,
             (0.45, 0.66, 1) if night else (1, 0.92, 0.84) if noon else (1, 0.63, 0.32), 0.043)
        altitude = g.node("SeparateXYZ", ray).outputs[2]
        horizon = (0.068, 0.104, 0.21, 1) if night else (0.92, 1.04, 1.23, 1) if noon else (0.69, 0.54, 0.37, 1)
        zenith = (0.002, 0.004, 0.019, 1) if night else (0.084, 0.24, 0.55, 1) if noon else (0.015, 0.051, 0.119, 1)
        color = g.mix(g.range(altitude, 0, 0.65 if noon else 0.39), horizon, zenith)
        p = g.vec("ADD", seed, g.vec("MULTIPLY", ray, (1.6, 1.5, 6.4)))
        density = g.range(g.noise(p, 3.9, 6), 0.35, 0.58)
        clouds = g.mix(density, (0.032, 0.061, 0.11, 1) if night else (0.069, 0.072, 0.094, 1),
                       (0.011, 0.027, 0.068, 1) if night else (1.3, 1.3, 1.3, 1) if noon else (0.62, 0.32, 0.21, 1))
        cover = g.math("MULTIPLY", g.range(altitude, 0.018, 0.25), g.range(density, 0.1, 0.5))
        color = g.mix(cover, color, clouds)
        if night:
            color = g.vec("ADD", color, _stars(g, ray, seed, 157))
        d = g.vec("DISTANCE", ray, sun)
        halo = g.math("EXPONENT", g.math("MULTIPLY", d, -11.5))
        disc = g.range(d, 0.008, 0.021, 1, 0)
        power = g.math("MULTIPLY_ADD", disc, 1.9 if env["portal"] else 13.5, g.math("MULTIPLY", halo, 6))
        color = g.vec("ADD", color, g.vec("MULTIPLY", power, (0.18, 0.25, 0.42) if night else (1, 0.42, 0.13)))
    scene.world = g.mat(g.node("Background", color))
    _sun(scene, "Cool bounce", (0.25, -0.84, 0.66), 2.7 if space else 0.44 if night else 2.18, (0.57, 0.76, 1), 0.45)
    if not night:
        _sun(scene, "Rim", (-0.93, 0.32, 0.38), 1.34, (1, 0.54, 0.31), 0.29)
    return (0.042, 0.075, 0.14, 1) if night else (0.38, 0.54, 0.78, 1) if noon else (0.146, 0.236, 0.314, 1)

def _rock(snow, haze, mist):
    g = _Surface("Snow crests" if snow else "Basalt")
    geo = g.node("NewGeometry")
    p = geo.outputs["Position"]
    strata = g.vec("MULTIPLY", p, (1, 1, 0.46))
    n = g.noise(strata, 0.29, 4)
    c = g.mix(g.range(n, 0.31, 0.68), (0.016, 0.025, 0.029, 1), (0.17, 0.18, 0.19, 1))
    slope = g.node("SeparateXYZ", geo.outputs["Normal"]).outputs[2]
    altitude = g.node("SeparateXYZ", p).outputs[2]
    cap = g.math("ADD", slope, g.range(altitude, 30, 165, 0, 0.59))
    mass = g.math("ADD", cap, g.noise(strata, 0.069, 4))
    cover = g.range(mass, 1.48 if snow else 1.74, 1.82 if snow else 2.08)
    c = g.mix(cover, c, (0.78, 0.83, 0.94, 1))
    return g.opaque(c, rough=0.56, bump=(n, 0.5), haze=0.00087 * haze, mist=mist)


def _ranges(scene, material, seed):
    # Both ridges are closed around the horizon, including the reverse tracking view.
    for r, peak in [(760, 149), (1150, 297)]:
        def vertex(u, v):
            a = tau * u
            x, y = cos(a), sin(a)
            p = Vector((x * 7.5, y * 7.5, 2 * v)) + seed
            slope = sum((0.35 - abs(noise.noise(p * (2**octave)))) / (1.79**octave) for octave in range(6))
            ridge = (0.86 + 0.22 * sin(8 * a + peak) + slope * 0.7) * peak
            ridge *= (1 - 0.71 * exp(-((x + 0.15) / 0.20)**2)) if y < 0 else (1 - 0.78 * exp(-(x / 0.198)**2))
            distance = r - (1 - v) * 330 + 80 * slope
            return (x * distance, 174 + y * distance, -31 + v * ridge)

        _grid(scene, "Distant alpine ridge", material, 912, 34, vertex)


def _fjord(scene, material, seed):
    # Match the channel on which motion.ts bakes chase and flight keyframes.
    for side in (-1, 1):
        def bank(u, v):
            y = -70 + 600 * u
            centre = -53 + 56 * _smooth(19, 151, y) + 6 * sin(y * 0.041 - 1.9) * (1 - _smooth(97, 172, y))
            width = (16 + 3.6 * sin(y * 0.082) + 3.8 * sin(y * 0.164 + 0.8)
                     + 14 * _smooth(92, 132, y) + 125 * _smooth(103, 219, y) + 140 * _smooth(215, 400, y))
            k = 1 - v if side < 0 else v
            h = 57 + 26 * sin(y * 0.053 + side * 1.35) + noise.noise((y / 12, seed.y, side)) * 17
            z = k * (h + 9) - 8
            p = seed + Vector((0.08 * (y + z * 0.15), 0.026 * z, side))
            relief = sum(noise.noise(p * (2**i)) * (7.8 / 2**i) for i in range(4))
            return (centre + side * (width + z * 0.14 + max(-3, relief) + 4 + 19 * k**8), y, z + 2 * sin(y * 1.8))

        _grid(scene, "Cliff", material, 528, 54, bank)

    for x, y, radius, height, lean in (
        (-45, 208, 11, 37, 0.14), (-30, 218, 6, 16, -0.03), (-58, 202, 17, 26, -0.02),
        (69, 284, 13, 38, -0.07), (53, 272, 8, 21, -0.15), (87, 291, 22, 25, -0.03),
        (-94, 422, 24, 41, -0.21), (-65, 429, 8, 11, -0.04), (131, 509, 32, 26, 0.07),
        (-109, 409, 9, 57, -0.09), (122, 491, 11, 24, -0.1), (97, 479, 6, 12, 0),
    ):
        def column(u, v):
            a = tau * u
            p = Vector((cos(a), sin(a), v)) * 3 + seed
            radius_at = radius * (1 - 0.32 * v - 0.26 * sqrt(v)) * (1 + 0.28 * noise.noise(p))
            radius_at *= 1 - _smooth(0.84, 1, v)
            z = height * v + 2 * noise.noise(p) - 2 + v * radius_at * (0.42 * sin(a) + 0.26 * cos(a))
            return (x - z * lean + radius_at * cos(a), y + z * 0.087 + radius_at * sin(a), z)

        _grid(scene, "Sea stack", material, 32, 22, column)


def _sea(scene, data, seed, mist):
    g = _Surface("Wind on water")
    position = g.node("NewGeometry").outputs["Position"]
    drift = g.node("VectorMath", position, seed, operation="ADD")
    offset = drift.inputs[1]
    offset.keyframe_insert(data_path="default_value", frame=0)
    offset.default_value = seed + Vector((2, 7, 0))
    offset.keyframe_insert(data_path="default_value", frame=data["frames"])
    p = g.vec("MULTIPLY", drift.outputs[0], (0.43, 1.2, 1))
    wave = g.noise(p, 0.56, 5, 0.49)
    mat = g.opaque((0.014, 0.062, 0.082, 1), 0.218, 0.36, (wave, 0.176),
                   haze=data["environment"]["haze"] * 0.00104, mist=mist)

    def swell(u, v):
        x, y = 2 * u - 1, 2 * v - 1
        x = 235 * x + 1260 * x**5
        y = 152 + 398 * y + 1080 * y**5
        return (x, y, 0.09 * sin(0.31 * x + 0.72 * y) + 0.06 * cos(0.48 * x - 0.33 * y))

    _grid(scene, "Sea", mat, 186, 284, swell, smooth=True)


def _boxes(scene, name, material, boxes):
    points, faces = [], []
    for x, y, z, width, depth, height in boxes:
        k = len(points)
        points.extend((x + i * width / 2, y + j * depth / 2, z + h * height / 2)
                      for h in (-1, 1) for i, j in ((-1, -1), (1, -1), (1, 1), (-1, 1)))
        faces.extend(((k, k + 3, k + 2, k + 1), (k + 4, k + 5, k + 6, k + 7)))
        for i in range(4):
            a, b = k + i, k + (i + 1) % 4
            faces.append((a, b, b + 4, a + 4))
    _mesh(scene, name, material, points, faces)


def _snow(scene, haze, seed, mist):
    g = _Surface("Wind swept snow")
    pos = g.node("NewGeometry").outputs["Position"]
    point = g.vec("MULTIPLY", pos, (1, 0.27, 1))
    furrow = g.noise(point, 0.64)
    tone = g.mix(g.range(furrow, 0.18, 0.81), (0.41, 0.55, 0.71, 1), (0.91, 0.94, 0.97, 1))
    mat = g.opaque(tone, bump=(furrow, 0.036), haze=haze * 0.004, mist=mist)

    def field(u, v):
        t = 2 * u - 1
        x, y = 18 * t + 66 * t**3 + 1400 * t**11, 185 + 865 * (2 * v - 1)
        drift = noise.noise(seed + Vector((x * 0.08, y * 0.025, 0)))
        depth = _smooth(1.52, 2.9, abs(x)) * (0.46 + 0.47 * drift)
        return (x, y, -0.31 + depth + _smooth(22, 275, abs(x)) * drift * 23)

    _grid(scene, "Snowdrifts", mat, 212, 242, field, smooth=True)
    bed = _Surface("Ballast").opaque((0.052, 0.076, 0.105, 1), haze=haze * 0.003, mist=mist)
    ties = _Surface("Sleepers").opaque((0.15, 0.185, 0.21, 1), haze=haze * 0.003, mist=mist)
    metal = _Surface("Steel").opaque((0.44, 0.56, 0.65, 1), 0.2, 0.81, haze=haze * 0.003, mist=mist)
    _boxes(scene, "Ballast", bed, [(0, 185, -0.2, 3.96, 1320, 0.29)])
    _boxes(scene, "Rail ties", ties, [(0, i / 1.11, -0.033, 2.88, 0.23, 0.081) for i in range(-506, 930)])
    _boxes(scene, "Guide rails", metal, [(x, 185, 0.05, 0.13, 1320, 0.108) for x in (-1.02, 1.02)])


def _gate(scene, count, seed):
    rotation = Vector((-0.236, -1, 0.067)).to_track_quat("Z", "Y").to_euler()

    def animate(socket, keys):
        for t, value in keys:
            socket.default_value = value
            socket.keyframe_insert(data_path="default_value", frame=round(count * t / 12))

    def ring(name, material, inner, outer, depth, thickness, segments=1, gap=0):
        points, faces = [], []
        steps = max(2, 324 // segments)
        for i in range(segments):
            for j in range(steps + 1):
                a = tau * (i + gap + j * (1 - 2 * gap) / steps) / segments
                k = len(points)
                points.extend((r * cos(a), r * sin(a), z) for r, z in (
                    (inner, depth), (outer, depth), (outer, depth - thickness), (inner, depth - thickness)))
                if j:
                    for h in range(4):
                        u, v = k + h, k + (h + 1) % 4
                        faces.append((u - 4, v - 4, v, u))
                elif gap:
                    faces.append((k, k + 3, k + 2, k + 1))
                if j == steps and gap:
                    faces.append((k, k + 1, k + 2, k + 3))
        obj = _mesh(scene, name, material, points, faces)
        obj.location = (17, 689, 84)
        obj.rotation_euler = rotation

    shell = _Surface("Tarnished alloy").opaque((0.102, 0.071, 0.064, 1), 0.33, 0.68)
    armor = _Surface("Vanadium").opaque((0.27, 0.29, 0.34, 1), 0.43, 0.56)
    ring("Gate", shell, 66, 76, 0, 6)
    ring("Armour", armor, 69, 78, 1, 2, 54, 0.04)
    ring("Keystones", shell, 72, 79, 2.6, 4, 12, 0.37)
    g = _Surface("Ignition")
    light = g.node("Emission", (1, 0.208, 0.028, 1))
    animate(light.inputs["Strength"], [(0, 0.23), (5.45, 0.34), (7.5, 5.1), (8.65, 52), (9.5, 8), (12, 5)])
    amber = g.mat(light)
    ring("Core", amber, 66.3, 68, 0.71, 3)
    ring("Filaments", amber, 74.4, 74.92, 1.3, 0.42, 54, 0.12)
    ring("Relays", amber, 72.3, 73.4, 2.88, 0.38, 12, 0.41)

    ring("Outer plates", armor, 80, 81.2, -1, 0.98, 18, 0.092)
    ring("Spokes", shell, 76, 82, -1.13, 1.31, 81, 0.39)
    ring("Inlay", amber, 69.8, 70.29, 1.33, 0.46, 108, 0.16)

    # A second atmosphere appears only inside the aperture, after the ignition wave.
    g = _Surface("Far side")
    point = g.node("TexCoord").outputs["Object"]
    distance = g.vec("DISTANCE", point, (-54, -96, 0))
    field = _stars(g, point, seed, 0.48)
    clouds = g.range(g.noise(point, 0.162, 6), 0.37, 0.66)
    ground = g.mix(clouds, (0.002, 0.011, 0.036, 1), (0.16, 0.26, 0.34, 1))
    ground = g.vec("MULTIPLY", ground, g.range(distance, 88, 117, 0.097, 1))
    planet = g.mix(g.range(distance, 116.5, 117.5), ground, field)
    edge = g.math("ABSOLUTE", g.math("SUBTRACT", distance, 117))
    rim = g.math("POWER", g.range(edge, 0, 8, 1, 0), 4)
    space = g.vec("ADD", planet, g.vec("MULTIPLY", rim, (0.69, 2.1, 4.3)))
    flash = g.node("MixRGB", 1, space, (10, 4.8, 1.32, 1))
    animate(flash.inputs[0], [(8.62, 1), (9.53, 0)])
    plate = g.mat(g.node("Emission", flash.outputs[0]))
    vertices = [(66.4 * cos(tau * j / 256), 66.4 * sin(tau * j / 256), 0) for j in range(256)]
    obj = _mesh(scene, "Through the gate", plate, vertices, [tuple(range(256))])
    obj.location = (17, 689, 84)
    obj.rotation_euler = rotation
    for t, scale in [(8.46, 0.0001), (8.83, 1)]:
        obj.scale = (scale,) * 3
        obj.keyframe_insert(data_path="scale", frame=round(count * t / 12))


def build_environment(scene, data):
    """Create one reusable set for a validated film snapshot, without touching its camera."""
    env = data["environment"]
    rng = Random(env["seed"])
    seed = Vector(tuple(rng.uniform(-21, 21) for _ in range(3)))
    mist = _sky(scene, env, seed)
    landscape = env["landscape"]
    if landscape != "space":
        material = _rock(landscape == "snow", env["haze"], mist)
        if landscape != "ocean":
            _ranges(scene, material, seed)
        if landscape == "snow":
            _snow(scene, env["haze"], seed, mist)
        else:
            _sea(scene, data, seed, mist)
            if landscape == "fjord":
                _fjord(scene, material, seed)
    if env["portal"]:
        _gate(scene, data["frames"], seed)
