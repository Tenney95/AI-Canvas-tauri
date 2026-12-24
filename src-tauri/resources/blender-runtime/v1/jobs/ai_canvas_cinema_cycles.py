"""Render a bounded, immutable snapshot of the cinema viewport in a background Cycles job."""

import math

import bpy


class CyclesUnavailable(RuntimeError):
    pass


def _require(condition):
    if not condition:
        raise ValueError("invalid cinema field")


def _record(value, keys):
    _require(type(value) is dict and value.keys() == set(keys))


def _integer(value, low, high):
    _require(type(value) is int and low <= value <= high)
    return value


def _list(value, low, high):
    _require(type(value) is list and low <= len(value) <= high)
    return value


def _numbers(values, count, low, high):
    _list(values, count, count)
    _require(all(type(n) in (int, float) and low <= n <= high for n in values))


def _matrix(m, *, actor=False, local=False):
    # Column-major affine transform. Reject shear and collapsed bases before Blender decomposes it.
    limit = 1024 if local else 4000
    _numbers(m, 16, -limit, limit)
    _require(m[3::4] == [0, 0, 0, 1])
    x, y, z = m[:3], m[4:7], m[8:11]
    scale = math.hypot(*x) if actor else 1.0
    _require(0.0499 <= scale <= 12.0001)
    _require(all(abs(math.hypot(*v) - scale) < 0.0001 for v in (x, y, z)))
    for u, v in ((x, y), (y, z), (x, z)):
        _require(abs(sum(a * b for a, b in zip(u, v))) < 0.0001 * scale * scale)
    if not local:  # Mirroring belongs to a mesh instance only.
        _require(
            x[0] * (y[1] * z[2] - y[2] * z[1])
            + x[1] * (y[2] * z[0] - y[0] * z[2])
            + x[2] * (y[0] * z[1] - y[1] * z[0]) > 0
        )


def _decode_mesh(geometry, vertices, faces):
    # Only decode the fixed numeric layout. Never use a GLB importer, project path or script here.
    import base64
    import zlib
    import numpy as np

    size = vertices * 24 + faces * 12
    payload = geometry["deflate"]
    _require(type(payload) is str and 0 < len(payload) <= 24 * 1024 * 1024)
    stream = zlib.decompressobj()
    try:
        raw = stream.decompress(base64.b64decode(payload, validate=True), size + 1)
    except (ValueError, zlib.error) as error:
        raise ValueError("invalid mesh data") from error
    _require(len(raw) == size and stream.eof and not stream.unused_data and not stream.unconsumed_tail)

    def unpack(offset, length, dtype):
        planes = np.frombuffer(raw, dtype=np.uint8, count=length * 4, offset=offset)
        return planes.reshape(4, length).T.copy().view(dtype).ravel()

    positions = unpack(0, vertices * 3, "<f4")
    normals = unpack(vertices * 12, vertices * 3, "<f4")
    delta = unpack(vertices * 24, faces * 3, "<u4")
    indices = np.cumsum(delta, dtype=np.uint32)
    _require(np.max(np.abs(positions)) <= 1024 and np.max(np.abs(normals)) <= 1.0001)
    _require(np.max(indices) < vertices)
    return {"positions": positions, "normals": normals, "indices": indices.view(np.int32)}


def validate(data, target_frame):
    """Check exclusive keys, index bounds and total work before allocating any scene data."""
    _record(data, ("version", "frames", "aspectRatio", "environment", "geometries", "objects", "actors", "camera"))
    _integer(data["version"], 1, 1)
    frames = _integer(data["frames"], 120, 360)
    if target_frame is not None:
        _integer(target_frame, 0, frames - 1)
    _require(data["aspectRatio"] in ("16:9", "2.39:1"))
    env = data["environment"]
    _record(env, ("landscape", "sky", "portal", "haze", "seed"))
    _require(env["landscape"] in ("fjord", "snow", "ocean", "space"))
    _require(env["sky"] in ("dawn", "dusk", "noon", "night"))
    _require(type(env["portal"]) is bool)
    _numbers([env["haze"]], 1, 0, 2)
    _integer(env["seed"], 0, 2147483647)

    actors = _list(data["actors"], 1, 8)
    for poses in actors:
        for pose in _list(poses, frames, frames):
            _matrix(pose, actor=True)
    for pose in _list(data["camera"], frames, frames):
        _record(pose, ("matrix", "lens"))
        _matrix(pose["matrix"])
        _numbers([pose["lens"]], 1, 12, 160)

    geometries = _list(data["geometries"], 1, 512)
    packed = type(geometries[0]) is dict and "deflate" in geometries[0]
    _require(packed or len(geometries) <= 224)
    vertices = faces = expanded = 0
    for index, geometry in enumerate(geometries):
        if packed:
            _record(geometry, ("vertices", "triangles", "deflate"))
            points = _integer(geometry["vertices"], 3, 1800000)
            triangles = _integer(geometry["triangles"], 1, 2000000)
            vertices += points
            faces += triangles
            _require(vertices <= 1800000 and faces <= 2000000)
            geometries[index] = _decode_mesh(geometry, points, triangles)
            continue
        _record(geometry, ("positions", "normals", "indices"))
        positions = _list(geometry["positions"], 9, 900000)
        indices = _list(geometry["indices"], 3, 1200000)
        _require(len(positions) % 3 == 0 and len(indices) % 3 == 0)
        count = len(positions) // 3
        vertices += count
        faces += len(indices) // 3
        _require(vertices <= 300000 and faces <= 400000)
        _numbers(positions, len(positions), -1024, 1024)
        _numbers(geometry["normals"], len(positions), -1.0001, 1.0001)
        _require(all(type(i) is int and 0 <= i < count for i in indices))

    for obj in _list(data["objects"], 1, 512):
        fields = ("actor", "geometry", "matrix", "color", "finish")
        if packed and type(obj) is dict and obj.get("doubleSided") is True:
            fields += ("doubleSided",)
        _record(obj, fields)
        _integer(obj["actor"], 0, len(actors) - 1)
        index = _integer(obj["geometry"], 0, len(geometries) - 1)
        _matrix(obj["matrix"], local=True)
        _numbers(obj["color"], 3, 0, 1)
        _require(obj["finish"] in ("alloy", "paint", "rubber", "light", "jet", "glass"))
        expanded += len(geometries[index]["indices"]) // 3
        _require(expanded <= 2000000)


def _device():
    addon = bpy.context.preferences.addons.get("cycles")
    if addon:
        prefs = addon.preferences
        # The host starts an isolated factory profile. Never save changes to user preferences.
        for backend in ("OPTIX", "METAL", "CUDA", "HIP", "ONEAPI"):
            try:
                prefs.compute_device_type = backend
                prefs.refresh_devices()
                if any(device.type == backend for device in prefs.devices):
                    for device in prefs.devices:
                        device.use = device.type == backend
                    return backend
            except (AttributeError, TypeError, ValueError, RuntimeError):
                continue
    return "CPU"


def _configure(scene, data):
    render = scene.render
    try:
        render.engine = "CYCLES"
        cycles = scene.cycles
    except (TypeError, ValueError, AttributeError) as error:
        raise CyclesUnavailable() from error
    backend = _device()
    cycles.device = "CPU" if backend == "CPU" else "GPU"
    cycles.samples = 24
    cycles.use_adaptive_sampling = True
    cycles.adaptive_threshold = 0.05
    cycles.adaptive_min_samples = 6
    cycles.use_denoising = True
    if backend == "OPTIX":
        cycles.denoiser = "OPTIX"
    cycles.max_bounces = 5
    cycles.diffuse_bounces = 2
    cycles.glossy_bounces = 3
    cycles.volume_bounces = 1
    cycles.sample_clamp_indirect = 6
    cycles.seed = data["environment"]["seed"] % 1048576
    print("AI_CANVAS_CYCLES", backend, cycles.samples, flush=True)
    scene.frame_start = 0
    scene.frame_end = data["frames"] - 1
    scene.frame_step = 1
    scene.timeline_markers.clear()
    render.resolution_x, render.resolution_y = 1920, 1080
    render.resolution_percentage = 100
    render.pixel_aspect_x = render.pixel_aspect_y = 1
    render.fps, render.fps_base = 24, 1
    render.use_border = False
    render.film_transparent = False
    render.use_sequencer = False
    render.use_motion_blur = True
    render.motion_blur_position = "CENTER"
    render.motion_blur_shutter = 0.41
    render.use_persistent_data = True
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.view_settings.exposure = 0
    scene.view_settings.gamma = 1


def _panelling(tree, coords, color, shader):
    # The viewport shader places narrow panel seals on a local three-axis grid.
    # Use those same metre spacings in the diffuse finish and its relief.
    def vector(operation, source, *constants):
        node = tree.nodes.new("ShaderNodeVectorMath")
        node.operation = operation
        tree.links.new(source, node.inputs[0])
        for i, value in enumerate(constants):
            node.inputs[i + 1].default_value = value
        return node.outputs[0]

    def maximum(a, b):
        node = tree.nodes.new("ShaderNodeMath")
        node.operation = "MAXIMUM"
        tree.links.new(a, node.inputs[0])
        tree.links.new(b, node.inputs[1])
        return node.outputs[0]

    grid = vector("MULTIPLY_ADD", coords, (1.81, 1.05, 1.21), (0.04,) * 3)
    distance = vector("ABSOLUTE", vector("SUBTRACT", vector("FRACTION", grid), (0.5,) * 3))
    axes = tree.nodes.new("ShaderNodeSeparateXYZ")
    tree.links.new(distance, axes.inputs[0])
    x, y, z = axes.outputs
    seam = tree.nodes.new("ShaderNodeMapRange")
    seam.interpolation_type = "SMOOTHSTEP"
    seam.inputs["From Min"].default_value = 0.477
    seam.inputs["From Max"].default_value = 0.5
    seam.inputs["To Min"].default_value = 1
    seam.inputs["To Max"].default_value = 0.77
    tree.links.new(maximum(maximum(x, y), z), seam.inputs["Value"])
    pigment = vector("MULTIPLY", seam.outputs[0], color)
    tree.links.new(pigment, shader["Base Color"])
    bump = tree.nodes.new("ShaderNodeBump")
    bump.inputs["Distance"].default_value = 0.002
    bump.inputs["Strength"].default_value = 0.32
    tree.links.new(seam.outputs[0], bump.inputs["Height"])
    tree.links.new(bump.outputs["Normal"], shader["Normal"])


def _material(finish, color, front_only):
    mat = bpy.data.materials.new("Cinema " + finish)
    mat.use_nodes = True
    shader = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    inputs = shader.inputs
    inputs["Base Color"].default_value = (*color, 1)
    if finish in ("jet", "light"):
        inputs["Emission Color"].default_value = (*color, 1)
        inputs["Emission Strength"].default_value = 12 if finish == "jet" else 4
    elif finish == "glass":
        # A tinted reflective canopy. Exterior-only preview models do not include interiors.
        inputs["Coat Weight"].default_value = 1.0
        inputs["Coat Roughness"].default_value = 0.06
        inputs["Metallic"].default_value = 0.64
        inputs["Roughness"].default_value = 0.11
    elif finish == "rubber":
        inputs["Roughness"].default_value = 0.78
    else:
        inputs["Metallic"].default_value = 0.86 if finish == "alloy" else 0.18
        inputs["Coat Weight"].default_value = 0.16 if finish == "alloy" else 0.38
        inputs["Coat Roughness"].default_value = 0.23
        # Fine, object-space grain keeps reflected highlights stable as the subject moves.
        tree = mat.node_tree
        coord = tree.nodes.new("ShaderNodeTexCoord")
        _panelling(tree, coord.outputs["Object"], color, inputs)
        noise = tree.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 34
        noise.inputs["Detail"].default_value = 2
        value = tree.nodes.new("ShaderNodeMapRange")
        value.inputs["To Min"].default_value = 0.18 if finish == "alloy" else 0.24
        value.inputs["To Max"].default_value = 0.43
        tree.links.new(coord.outputs["Object"], noise.inputs["Vector"])
        tree.links.new(noise.outputs["Fac"], value.inputs["Value"])
        tree.links.new(value.outputs[0], inputs["Roughness"])
    if front_only:
        # Match Three.FrontSide for the camera, even when its near plane cuts
        # through a closed mesh. Keep shadow and reflection rays physical.
        tree = mat.node_tree
        link = tree.links.new
        back = tree.nodes.new("ShaderNodeNewGeometry").outputs["Backfacing"]
        camera = tree.nodes.new("ShaderNodeLightPath").outputs["Is Camera Ray"]
        mask = tree.nodes.new("ShaderNodeMath")
        mask.operation = "MULTIPLY"
        link(camera, mask.inputs[0])
        link(back, mask.inputs[1])
        mix = tree.nodes.new("ShaderNodeMixShader")
        link(mask.outputs[0], mix.inputs[0])
        link(shader.outputs[0], mix.inputs[1])
        link(tree.nodes.new("ShaderNodeBsdfTransparent").outputs[0], mix.inputs[2])
        output = next(n for n in tree.nodes if n.type == "OUTPUT_MATERIAL")
        link(mix.outputs[0], output.inputs["Surface"])
    return mat


def _triples(values):
    items = iter(values)
    return list(zip(items, items, items))


def _mesh(geometry):
    mesh = bpy.data.meshes.new("Cinema geometry")
    if type(geometry["positions"]) is list:
        mesh.from_pydata(_triples(geometry["positions"]), [], _triples(geometry["indices"]))
    else:
        import numpy as np
        coordinates, indices = geometry["positions"], geometry["indices"]
        mesh.vertices.add(len(coordinates) // 3)
        mesh.vertices.foreach_set("co", coordinates)
        mesh.loops.add(len(indices))
        mesh.loops.foreach_set("vertex_index", indices)
        mesh.polygons.add(len(indices) // 3)
        mesh.polygons.foreach_set("loop_start", np.arange(0, len(indices), 3, dtype=np.int32))
        mesh.update(calc_edges=True)
    mesh.validate()
    mesh.update()
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.normals_split_custom_set_from_vertices(_triples(geometry["normals"]))
    return mesh


def _matrix4(values):
    from mathutils import Matrix
    return Matrix([values[i:i + 4] for i in range(0, 16, 4)]).transposed()


def _animate(obj, poses, *, camera=False):
    from mathutils import Matrix
    # Three is +Y up, Blender is +Z up. Both cameras look along their local -Z.
    convert = Matrix.Rotation(math.pi / 2, 4, "X")
    obj.rotation_mode = "QUATERNION"
    previous = None
    for frame, pose in enumerate(poses):
        matrix = convert @ _matrix4(pose["matrix"] if camera else pose)
        location, rotation, scale = matrix.decompose()
        if previous is not None and previous.dot(rotation) < 0:
            rotation.negate()
        previous = rotation
        obj.location, obj.rotation_quaternion = location, rotation
        obj.keyframe_insert(data_path="location", frame=frame)
        obj.keyframe_insert(data_path="rotation_quaternion", frame=frame)
        if camera:
            obj.data.lens = pose["lens"]
            obj.data.keyframe_insert(data_path="lens", frame=frame)
        else:
            obj.scale = scale
            obj.keyframe_insert(data_path="scale", frame=frame)


def _subjects(scene, data):
    def link(name, asset=None):
        obj = bpy.data.objects.new(name, asset)
        scene.collection.objects.link(obj)
        return obj

    camera = link("Cinema camera", bpy.data.cameras.new("Cinema camera"))
    camera.data.sensor_fit = "HORIZONTAL"
    camera.data.sensor_width = 36
    camera.data.clip_start = 0.08
    camera.data.clip_end = 4000
    _animate(camera, data["camera"], camera=True)
    scene.camera = camera
    actors = []
    for poses in data["actors"]:
        parent = link("Cinema actor")
        _animate(parent, poses)
        actors.append(parent)

    meshes = [_mesh(g) for g in data["geometries"]]
    materials = {}
    for item in data["objects"]:
        mesh = meshes[item["geometry"]]
        obj = link("Cinema part", mesh)
        obj.parent = actors[item["actor"]]
        obj.matrix_basis = _matrix4(item["matrix"])
        front_only = type(data["geometries"][0]["positions"]) is not list and not item.get("doubleSided")
        key = (item["finish"], tuple(item["color"]), front_only)
        if key not in materials:
            materials[key] = _material(*key)
        if not mesh.materials:
            mesh.materials.append(materials[key])
        obj.material_slots[0].link = "OBJECT"
        obj.material_slots[0].material = materials[key]


def _composite(scene, wide):
    scene.render.use_compositing = True
    if hasattr(scene, "compositing_node_group"):
        tree = bpy.data.node_groups.new("Cinema finish", "CompositorNodeTree")
        tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        scene.compositing_node_group = tree
        final = tree.nodes.new("NodeGroupOutput")
    else:
        scene.use_nodes = True
        tree = scene.node_tree
        tree.nodes.clear()
        final = tree.nodes.new("CompositorNodeComposite")
    nodes, link = tree.nodes, tree.links.new
    render = nodes.new("CompositorNodeRLayers")
    bloom = nodes.new("CompositorNodeGlare")
    if "Type" in bloom.inputs:
        bloom.inputs["Type"].default_value = "Fog Glow"
    else:
        bloom.glare_type = "FOG_GLOW"
    bloom.inputs["Threshold"].default_value = 1.3
    bloom.inputs["Strength"].default_value = 0.28
    bloom.inputs["Size"].default_value = 0.48
    link(render.outputs["Image"], bloom.inputs["Image"])
    image = bloom.outputs["Image"]
    if wide:
        # Composite a pixel-exact matte after bloom. A render border would alter
        # both resolution and projection, and different compositor versions use
        # different size conventions for procedural box masks.
        from array import array
        width, height = scene.render.resolution_x, scene.render.resolution_y
        band = round((height - width / 2.39) / 2)
        matte = bpy.data.images.new("Cinema matte", width=width, height=height, alpha=True)
        pixels = array("f", [0]) * (width * height * 4)
        strip = array("f", [1]) * (width * band)
        pixels[3:len(strip) * 4:4] = strip
        pixels[-len(strip) * 4 + 3::4] = strip
        matte.pixels.foreach_set(pixels)
        matte.update()
        bars = nodes.new("CompositorNodeImage")
        bars.image = matte
        mix = nodes.new("CompositorNodeAlphaOver")
        background = mix.inputs.get("Background") or mix.inputs[1]
        foreground = mix.inputs.get("Foreground") or mix.inputs[2]
        link(image, background)
        link(bars.outputs[0], foreground)
        image = mix.outputs[0]
    link(image, final.inputs["Image"])


def _has_stage_floor(data):
    """Recognize a static set slab covering both guide rails in a library shot."""
    if data["environment"]["landscape"] != "snow" or type(data["geometries"][0]["positions"]) is list:
        return False
    import numpy as np
    for item in data["objects"]:
        poses = data["actors"][item["actor"]]
        points = data["geometries"][item["geometry"]]["positions"]
        if len(points) > 3 * 1024 or any(p != poses[0] for p in poses[1:]):
            continue
        transform = np.asarray(_matrix4(poses[0]) @ _matrix4(item["matrix"]))
        world = points.reshape(-1, 3) @ transform[:3, :3].T + transform[:3, 3]
        low, high = world.min(axis=0), world.max(axis=0)
        if (low[0] < -3 and high[0] > 3 and low[2] <= 0 <= high[2] and high[2] - low[2] >= 8
                and 0.01 < high[1] - low[1] < 0.8 and -0.03 <= high[1] <= 0.16):
            return True
    return False


def _light_stage(scene, data):
    """Use the authored ground and two broad practical lights inside a roofed set."""
    from mathutils import Vector
    for name in ("Snowdrifts", "Ballast", "Rail ties", "Guide rails"):
        obj = scene.objects.get(name)
        if obj is not None:
            obj.hide_render = True
    strength = {"night": 0.28, "dawn": 0.64, "dusk": 0.82}.get(data["environment"]["sky"], 1.0)
    for name, position, color, power, size in (
        ("Set softbox", (3.8, -2.7, 4.8), (0.82, 0.91, 1.0), 1100, (6.8, 3.7)),
        ("Set rim", (-3.9, 2.3, 4.1), (1.0, 0.83, 0.64), 900, (4.8, 2.0)),
    ):
        light = bpy.data.lights.new(name, "AREA")
        light.energy, light.color = power * strength, color
        light.shape = "RECTANGLE"
        light.size, light.size_y = size
        panel = bpy.data.objects.new(name, light)
        scene.collection.objects.link(panel)
        panel.rotation_euler = (Vector((0, 0, 1.0)) - Vector(position)).to_track_quat("-Z", "Y").to_euler()
        # Travel with the subject on the ground plane, never inherit wheel rotation.
        for frame, pose in enumerate(data["actors"][0]):
            panel.location = (position[0] + pose[12], position[1] - pose[14], position[2])
            panel.keyframe_insert(data_path="location", frame=frame)


def build(scene, data, target_frame, build_environment):
    _configure(scene, data)
    _subjects(scene, data)
    build_environment(scene, data)
    if _has_stage_floor(data):
        _light_stage(scene, data)
    _composite(scene, data["aspectRatio"] == "2.39:1")
    scene.frame_set(target_frame if target_frame is not None else 0)
