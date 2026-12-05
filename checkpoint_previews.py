import json
import os
import tempfile
from pathlib import Path

from PIL import Image, ImageOps

from .model_files import CHECKPOINT_PREFIX, IMAGE_EXTENSIONS


def save_thumbnail(source, model_path):
    dest = Path(str(model_path) + ".cdh-preview.webp")
    try:
        formats = ["PNG", "JPEG", "WEBP", "GIF"]
        if ".avif" in Image.registered_extensions():
            formats.append("AVIF")
        with Image.open(source, formats=formats) as image:
            if image.width * image.height > 32_000_000:
                raise ValueError("Choose an image under 32 megapixels.")
            image.thumbnail((768, 768), getattr(Image, "Resampling", Image).LANCZOS)
            mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
            image = ImageOps.exif_transpose(image).convert(mode)
            image.info.clear()
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError("The selected file is not a readable image.") from exc
    path = None
    try:
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
            path = Path(tmp.name)
            image.save(tmp, format="WEBP", quality=88)
        os.replace(path, dest)
    finally:
        if path is not None:
            path.unlink(missing_ok=True)


def _links(values):
    return [v for v in values if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str) and type(v[1]) is int]


def _loader(node):
    kind, inputs = node.get("class_type"), node.get("inputs", {})
    if kind == "CheckpointDiscoveryHub":
        try:
            selection = json.loads(inputs.get("selection_data", ""))
        except (ValueError, TypeError):
            return ""
        return selection.get("ckpt") if isinstance(selection, dict) else ""
    if kind in ("CheckpointLoader", "CheckpointLoaderSimple", "unCLIPCheckpointLoader"):
        name = inputs.get("ckpt_name")
        return CHECKPOINT_PREFIX + name.replace("\\", "/") if isinstance(name, str) else ""
    if kind == "UNETLoader":
        return inputs.get("unet_name")
    return None


def _output_models(graph, output):
    # Start on the saved pixel branch. A loader used only for its VAE, CLIP or filename
    # is not evidence that it generated the image.
    inputs = graph.get(output, {}).get("inputs", {})
    pending = [(node, slot, False) for node, slot in _links(inputs.get(k) for k in ("images", "image"))]
    seen, models = set(), set()
    while pending:
        node_id, slot, following_model = pending.pop()
        key = (node_id, slot, following_model)
        if key in seen:
            continue
        seen.add(key)
        node = graph.get(node_id)
        if not isinstance(node, dict):
            continue
        loader = _loader(node)
        if loader is not None:
            if following_model and slot == 0:
                models.add(loader.replace("\\", "/") if isinstance(loader, str) else "")
            continue
        inputs = node.get("inputs", {})
        if not isinstance(inputs, dict):
            continue
        if not following_model and ("latent_image" in inputs or "sigmas" in inputs) and ("model" in inputs or "guider" in inputs):
            links = _links(inputs.get(k) for k in ("model", "guider"))
            following_model = True
        elif following_model and "model" in inputs:
            links = _links([inputs["model"]])
        else:
            links = _links(v for k, v in inputs.items() if k not in ("vae", "clip", "positive", "negative", "metadata", "conditioning"))
        pending.extend((n, s, following_model) for n, s in links)
    return models


def _matches_png(path, target):
    try:
        with Image.open(path, formats=["PNG"]) as image:
            prompt = image.info.get("prompt")
            if not isinstance(prompt, str):
                return False
            graph = json.loads(prompt)
        if not isinstance(graph, dict) or not all(isinstance(n, dict) and isinstance(n.get("class_type"), str)
                                                  and isinstance(n.get("inputs"), dict) for n in graph.values()):
            return False
        savers = [k for k, n in graph.items() if ("save" in n.get("class_type", "").lower() or "export" in n.get("class_type", "").lower())
                  and ("images" in n["inputs"] or "image" in n["inputs"])]
        return bool(savers) and all(_output_models(graph, k) == {target} for k in savers)
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return False


def latest_output(model_id, output_dir, history, temp_dir=None):
    root = Path(output_dir).resolve()
    temp = Path(temp_dir).resolve() if temp_dir else None
    target = model_id.replace("\\", "/")
    known, previews, candidates = {}, {}, []
    for job in history.values():
        prompt = job.get("prompt", [])
        if len(prompt) < 3 or not isinstance(prompt[2], dict):
            continue
        for node, result in job.get("outputs", {}).items():
            images = result.get("images") if isinstance(result, dict) else None
            if not isinstance(images, list):
                continue
            matches = _output_models(prompt[2], node) == {target}
            for image in images:
                if not isinstance(image, dict) or not isinstance(image.get("filename"), str):
                    continue
                relative = Path(image.get("subfolder") or "") / image["filename"]
                if image.get("type") == "output":
                    path = root / relative
                    known[path] = matches
                elif image.get("type") == "temp" and temp:
                    path = (temp / relative).resolve()
                    if path.is_relative_to(temp) and path.suffix.lower() in IMAGE_EXTENSIONS:
                        previews[path] = matches

    for path, matches in previews.items():
        if matches:
            try:
                candidates.append((path.stat().st_mtime_ns, path, True, temp))
            except FileNotFoundError:
                continue

    for folder, dirs, names in os.walk(root):
        if hasattr(os.path, "isjunction"):
            dirs[:] = [d for d in dirs if not os.path.isjunction(os.path.join(folder, d))]
        for name in names:
            path = Path(folder, name)
            ext = path.suffix.lower()
            confirmed = known.get(path)
            if confirmed is False or (ext != ".png" and not (confirmed and ext in IMAGE_EXTENSIONS)):
                continue
            try:
                candidates.append((path.stat().st_mtime_ns, path, confirmed, root))
            except FileNotFoundError:
                continue
    for _, path, confirmed, directory in sorted(candidates, key=lambda row: (row[0], row[1]), reverse=True):
        if not path.resolve().is_relative_to(directory) or not path.is_file():
            continue
        if confirmed or _matches_png(path, target):
            return path
    return None
