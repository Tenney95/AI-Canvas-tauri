"""Closed cinema source in the existing Blender job. No desktop or GPU required."""
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch


JOBS = Path(__file__).resolve().parents[2] / "src-tauri/resources/blender-runtime/v1/jobs"
IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]


def load_script(name):
    spec = importlib.util.spec_from_file_location(name, JOBS / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {"bpy": ModuleType("bpy"), "mathutils": SimpleNamespace(Vector=object)}):
        spec.loader.exec_module(module)
    return module


job = load_script("ai_canvas_director_job_v1")


def snapshot():
    return {
        "version": 1, "frames": 120, "aspectRatio": "2.39:1",
        "environment": {"landscape": "snow", "sky": "dusk", "portal": False, "haze": 1, "seed": 0},
        "geometries": [{"positions": [0, 0, 0, 1, 0, 0, 0, 1, 0], "normals": [0, 0, 1] * 3,
                        "indices": [0, 1, 2]}],
        "objects": [{"actor": 0, "geometry": 0, "matrix": [-1, *IDENTITY[1:]], "color": [0, 1, 0], "finish": "paint"}],
        "actors": [[IDENTITY[:] for _ in range(120)]],
        "camera": [{"matrix": IDENTITY[:], "lens": 32} for _ in range(120)],
    }


def request(raw=b"{}", operation="render-frame", frame=0):
    digest = hashlib.sha256(raw).hexdigest()
    return {
        "jobId": "job-one", "protocol": job.PROTOCOL, "schemaVersion": 1,
        "sceneSource": "cinema-cycles", "sceneId": "cinema-" + digest[:24], "sceneRevision": 1,
        "manifestRevision": 1, "sceneSha256": digest, "operation": operation, "targetFrame": frame,
    }


class CyclesRequest(unittest.TestCase):
    def test_first_frame_and_movie_follow_fixed_operations(self):
        for item in (request(), request(operation="render-video", frame=None)):
            try:
                parsed = job._validate_request(item)
            except job.ProtocolError as error:
                self.fail(f"valid cinema snapshot must reach the fixed render operation: {error}")
            self.assertEqual(parsed["targetFrame"], item["targetFrame"])
            self.assertEqual(parsed["sceneSource"], "cinema-cycles")

    def test_foreign_inputs_and_saved_projects_are_not_allowed(self):
        base = {"stagedFileName": "base.blend", "sha256": "a" * 64, "bytes": 128}
        for fields in ({"operation": "open-editor", "targetFrame": None}, {"sceneRevision": 2},
                       {"manifestRevision": 2}, {"baseBlend": base}, {"targetFrame": None},
                       {"sceneId": "foreign"}, {"sceneSha256": "2" * 64}, {"script": "x.py"}):
            with self.subTest(fields=fields), self.assertRaises(job.ProtocolError):
                job._validate_request({**request(), **fields})

    def test_tampered_snapshot_is_rejected_before_any_scene_work(self):
        with TemporaryDirectory() as folder, patch.object(job, "_cinema_module") as load:
            root = Path(folder)
            (root / "input").mkdir()
            (root / "request.json").write_text(json.dumps(request()), encoding="utf8")
            (root / "input/scene.json").write_text(json.dumps(snapshot()), encoding="utf8")
            with self.assertRaisesRegex(job.ProtocolError, "digest"):
                job._run_job(root)
            load.assert_not_called()
            self.assertFalse((root / "output").exists())

    def test_render_returns_only_the_bound_media_and_no_blend(self):
        for operation, target, output in (("render-frame", 0, "frame.png"),
                                          ("render-video", None, "reference.mp4")):
            with self.subTest(operation=operation), TemporaryDirectory() as folder:
                root = Path(folder)
                raw = json.dumps(snapshot()).encode("utf8")
                req = request(raw, operation, target)
                (root / "input").mkdir()
                (root / "input/scene.json").write_bytes(raw)
                (root / "request.json").write_text(json.dumps(req), encoding="utf8")
                scene = Mock(frame_start=0, frame_end=119)
                bpy = Mock()
                bpy.context.scene = scene
                bpy.app.version_string = "5.3.1"

                def render(**params):
                    self.assertEqual(params, {"animation": True} if target is None else {"write_still": True})
                    Path(scene.render.filepath).write_bytes(b"rendered bytes")
                    return {"FINISHED"}

                bpy.ops.render.render.side_effect = render
                renderer, environment = Mock(), Mock()
                with patch.object(job, "bpy", bpy), patch.object(job, "_clear_scene"), \
                        patch.object(job, "_cinema_module", side_effect=[renderer, environment]):
                    job._run_job(root)
                renderer.validate.assert_called_once_with(snapshot(), target)
                renderer.build.assert_called_once_with(scene, snapshot(), target, environment.build_environment)
                bpy.ops.wm.save_as_mainfile.assert_not_called()
                manifest = json.loads((root / "output/job-result.json").read_text(encoding="utf8"))
                self.assertEqual(manifest["sceneSha256"], req["sceneSha256"])
                self.assertEqual(len(manifest["artifactCandidates"]), 1)
                artifact = manifest["artifactCandidates"][0]
                self.assertEqual(artifact["stagedFileName"], output)
                if target is None:
                    self.assertEqual((artifact["startFrame"], artifact["endFrame"], artifact["fps"]), (0, 119, 24))
                else:
                    self.assertEqual(artifact["frame"], target)


class CyclesSnapshot(unittest.TestCase):
    def setUp(self):
        self.cycles = load_script("ai_canvas_cinema_cycles")

    def test_camera_and_mirror_are_valid(self):
        for frame in (0, 119, None):
            self.cycles.validate(snapshot(), frame)

    def test_no_accelerator_uses_cycles_cpu_without_writing_preferences(self):
        prefs = Mock(devices=[SimpleNamespace(type="CPU", use=True)])
        bpy = Mock()
        bpy.context.preferences.addons = {"cycles": SimpleNamespace(preferences=prefs)}
        with patch.object(self.cycles, "bpy", bpy):
            self.assertEqual(self.cycles._device(), "CPU")
            bpy.ops.wm.save_userpref.assert_not_called()

    def test_wrong_frame_or_matrix_rejected(self):
        for frame in (-1, 120, True):
            with self.subTest(frame=frame), self.assertRaises(ValueError):
                self.cycles.validate(snapshot(), frame)
        for index, value in ((0, 0), (5, -1), (9, 0.5), (11, 1), (14, float("inf"))):
            data = snapshot()
            data["camera"][119]["matrix"][index] = value
            with self.subTest(index=index), self.assertRaises(ValueError):
                self.cycles.validate(data, 119)

    def test_private_protocol_is_closed_and_bounded(self):
        for mutate in (
            lambda d: d.update(path="a.blend"),
            lambda d: d.update(version=True),
            lambda d: d.update(frames=119),
            lambda d: d["environment"].update(device="GPU"),
            lambda d: d["environment"].update(portal=1),
            lambda d: d["camera"][-1].update(lens=500),
            lambda d: d["actors"][0].pop(),
            lambda d: d["geometries"][0].update(indices=[0, 1, 3]),
            lambda d: d["geometries"][0].update(indices=[0, True, 2]),
            lambda d: d["geometries"][0]["normals"].pop(),
            lambda d: d["geometries"][0]["positions"].__setitem__(0, float("nan")),
            lambda d: d["objects"][0].update(finish="external"),
            lambda d: d["objects"][0].update(actor=1),
            lambda d: d["objects"][0].update(geometry=1),
            lambda d: d["objects"].extend(d["objects"] * 512),
        ):
            data = snapshot()
            mutate(data)
            with self.subTest(line=mutate.__code__.co_firstlineno), self.assertRaises(ValueError):
                self.cycles.validate(data, None)
