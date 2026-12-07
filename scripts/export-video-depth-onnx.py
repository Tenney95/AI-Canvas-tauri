"""Export an ONNX graph for one Video Depth Anything Small input profile."""

import argparse
import hashlib
from importlib.metadata import version
from pathlib import Path
import tempfile
from unittest.mock import patch


MODEL_BYTES = 116_440_756
MODEL_SHA256 = "13379300b739e659f076a59d52e9801bd8d38c541a7e71f73bbca4dcfb013609"
WINDOW_FRAMES = 32
PATCH_SIZE = 14


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def export_attention(attention, query, key, value, attention_mask=None):
    if attention.upcast_attention:
        query, key = query.float(), key.float()

    # The original baddbmm uses beta=0. Express the same product directly so
    # the exporter does not materialize its unused bias as a giant zero tensor.
    scores = query.bmm(key.transpose(-1, -2)) * attention.scale
    if attention_mask is not None:
        scores = scores + attention_mask
    if attention.upcast_softmax:
        scores = scores.float()
    probabilities = scores.softmax(dim=-1).to(value.dtype)
    return attention.reshape_batch_dim_to_heads(probabilities.bmm(value))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoint", type=Path, help="Verified official Small .pth checkpoint")
    parser.add_argument("output", type=Path, help="New .onnx path in an existing directory")
    parser.add_argument("--height", type=int, default=364)
    parser.add_argument("--width", type=int, default=644)
    args = parser.parse_args()

    if any(size < PATCH_SIZE or size % PATCH_SIZE for size in (args.height, args.width)):
        parser.error("height and width must be positive multiples of 14")
    if not args.output.parent.is_dir() or args.output.suffix != ".onnx" or args.output.exists():
        parser.error("output must be a new .onnx file in an existing directory")
    if (not args.checkpoint.is_file() or args.checkpoint.stat().st_size != MODEL_BYTES
            or sha256(args.checkpoint) != MODEL_SHA256):
        parser.error("checkpoint does not match the pinned official Small weights")
    if version("reshot") != "0.5.0":
        parser.error("export requires ReShot 0.5.0")

    import onnx
    import torch
    from reshot.third_party.video_depth_anything.motion_module.attention import CrossAttention
    from reshot.third_party.video_depth_anything.video_depth import VideoDepthAnything

    torch.set_num_threads(4)
    model = VideoDepthAnything(encoder="vits", features=64, out_channels=[48, 96, 192, 384])
    model.load_state_dict(torch.load(args.checkpoint, map_location="cpu", weights_only=True), strict=True)
    model.eval()
    shape = (1, WINDOW_FRAMES, 3, args.height, args.width)
    example = torch.zeros(shape, dtype=torch.float32)
    print(f"EXPORT_INPUT={shape} OPSET=17 TORCH={torch.__version__}", flush=True)
    with tempfile.NamedTemporaryFile(dir=args.output.parent, suffix=".onnx", delete=False) as temporary:
        temporary_path = Path(temporary.name)
    try:
        with torch.no_grad(), patch.object(CrossAttention, "_attention", export_attention):
            torch.onnx.export(
                model, (example,), str(temporary_path), dynamo=False, opset_version=17,
                input_names=["frames"], output_names=["depth"], external_data=False,
            )
        onnx.checker.check_model(str(temporary_path))
        temporary_path.rename(args.output)
    finally:
        temporary_path.unlink(missing_ok=True)
    print(f"ONNX_OK bytes={args.output.stat().st_size} sha256={sha256(args.output)}", flush=True)


if __name__ == "__main__":
    main()
