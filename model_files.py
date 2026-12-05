import os
from pathlib import Path
from urllib.parse import urlencode

import folder_paths


VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.avi']
IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']


CHECKPOINT_PREFIX = "/checkpoints/"


def _model_parts(model_id):
    if not isinstance(model_id, str) or not model_id:
        raise ValueError("Select a model.")
    if model_id.startswith(CHECKPOINT_PREFIX):
        return "checkpoints", model_id[len(CHECKPOINT_PREFIX):].replace("/", os.sep)
    return "diffusion_models", model_id


def _model_file(category, name, resolve_dir=Path.resolve):
    parts = name.replace("\\", "/").split("/")
    if (any(part in ("", ".", "..") for part in parts) or "\x00" in name or
            os.path.splitdrive(name)[0] or (os.name == "nt" and ":" in name)):
        raise ValueError(f"Invalid model name in {category}.")
    extensions = folder_paths.folder_names_and_paths[category][1] or folder_paths.supported_pt_extensions
    if os.path.splitext(name)[1].lower() not in extensions:
        raise ValueError(f"Unsupported file type in {category}.")
    path = folder_paths.get_full_path_or_raise(category, name)
    roots = [resolve_dir(Path(root)) for root in folder_paths.get_folder_paths(category)]
    real_file = Path(path).resolve()
    real_parent = resolve_dir(Path(path).parent)
    if not all(any(target.is_relative_to(root) for root in roots) for target in (real_file, real_parent)):
        raise ValueError(f"File is outside the configured {category} folders.")
    return path


def resolve_model_path(model_id):
    return _model_file(*_model_parts(model_id))


def _preview_asset(model_id, resolve_dir=Path.resolve):
    model_path = _model_file(*_model_parts(model_id), resolve_dir=resolve_dir)
    base = os.path.splitext(model_path)[0]
    custom = model_path + '.cdh-preview.webp'
    if os.path.isfile(custom) and not os.path.islink(custom):
        return custom, "image"
    for ext in [*IMAGE_EXTENSIONS, *VIDEO_EXTENSIONS, *('.preview' + e for e in IMAGE_EXTENSIONS)]:
        path = base + ext
        if os.path.isfile(path) and not os.path.islink(path):
            return path, "video" if ext in VIDEO_EXTENSIONS else "image"
    return None, "none"


def get_ckpt_preview_asset_info(model_id, resolve_dir=Path.resolve):
    try:
        path, media_type = _preview_asset(model_id, resolve_dir)
    except (ValueError, FileNotFoundError):
        return None, "none"
    if not path:
        return None, "none"
    try:
        revision = os.stat(path).st_mtime_ns
    except FileNotFoundError:
        return None, "none"
    return "/localckptgallery/preview?" + urlencode({"ckpt_name": model_id, "v": revision}), media_type
