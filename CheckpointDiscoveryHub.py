# Developed by Light-x02
# https://github.com/Light-x02/ComfyUI-checkpoint-Discovery-Hub

import asyncio
import io
import json
import logging
import os
import re
import tempfile
from functools import lru_cache, wraps
from pathlib import Path

import aiohttp
import torch
from aiohttp import web

from comfy import sd
import folder_paths
import nodes
import server

from . import civitai
from .checkpoint_previews import latest_output, save_thumbnail
from .model_detection_hub import model_layout, template_recipes
from .civitai import safe_web_url
from .model_files import CHECKPOINT_PREFIX, _model_parts, _model_file, _preview_asset, get_ckpt_preview_asset_info, resolve_model_path


NODE_DIR = Path(__file__).resolve().parent


def _data_path(request, name):
    manager = server.PromptServer.instance.user_manager
    try:
        path = manager.get_request_user_filepath(request, f"checkpoint-discovery-hub/{name}", create_dir=False)
    except KeyError:
        raise web.HTTPForbidden(text="Unknown ComfyUI user.") from None
    if not path:
        raise web.HTTPForbidden(text="Invalid user data directory.")
    return Path(path)


def _atomic_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as temp:
            temp_path = Path(temp.name)
            json.dump(data, temp, indent=2, ensure_ascii=False)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp_path, path)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)


def _read_json_object(path):
    try:
        with path.open(encoding="utf-8-sig") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError("Expected a JSON object")
    except (ValueError, UnicodeError) as exc:
        raise OSError(f"Invalid JSON in {path.name}; the original file has been preserved.") from exc
    return data


def _load_data(request, name):
    path = _data_path(request, name)
    try:
        return _read_json_object(path)
    except FileNotFoundError:
        # The old extension-wide files belong to the default local profile.
        if server.PromptServer.instance.user_manager.get_request_user_id(request) == "default":
            legacy = NODE_DIR / name
            if legacy.is_file():
                data = _read_json_object(legacy)
                _atomic_json(path, data)
                return data
        return {}


def _save_data(request, name, data):
    _atomic_json(_data_path(request, name), data)


def load_metadata(request):
    return _load_data(request, "cdh_metadata.json")


def load_favorites(request):
    return _load_data(request, "cdh_favorites.json")


async def _request_object(request):
    try:
        body = await request.json()
    except (ValueError, UnicodeError):
        raise web.HTTPBadRequest(text="Invalid JSON request.") from None
    if not isinstance(body, dict):
        raise web.HTTPBadRequest(text="Expected a JSON object.")
    return body


def _required_name(data, key="name"):
    value = data.get(key)
    if not isinstance(value, str) or not value.strip():
        raise web.HTTPBadRequest(text=f"Missing {key}.")
    return value if key == "ckpt_name" else value.strip()


def _api_errors(handler):
    @wraps(handler)
    async def run(request):
        try:
            return await handler(request)
        except web.HTTPException as exc:
            return web.json_response({"status": "error", "message": exc.text}, status=exc.status)
        except (aiohttp.ClientError, asyncio.TimeoutError):
            return web.json_response({"status": "error", "message": "Could not contact Civitai. Try again later."}, status=502)
        except OSError:
            logging.exception("[CDH] Local file operation failed")
            return web.json_response({"status": "error", "message": "Could not read or save local data. Check the server log and file permissions."}, status=500)
    return run


# ----- Presets, favorites and new-node defaults -----
@server.PromptServer.instance.routes.get("/localckptgallery/get_presets")
@_api_errors
async def cdh_get_presets(request):
    return web.json_response(_load_data(request, "cdh_presets.json"))


@server.PromptServer.instance.routes.post("/localckptgallery/save_preset")
@_api_errors
async def cdh_save_preset(request):
    data = await _request_object(request)
    name = _required_name(data)
    if not isinstance(data.get("data"), dict):
        raise web.HTTPBadRequest(text="Invalid preset data.")
    presets = _load_data(request, "cdh_presets.json")
    if name in presets and ("replace" not in data or data["replace"] != presets[name]):
        return web.json_response({"status": "error", "message": "A preset with this name already exists.",
                                  "existing": presets[name]}, status=409)
    if "replace" in data and name not in presets:
        raise web.HTTPNotFound(text="The preset was removed. Save it under a new name.")
    presets[name] = data["data"]
    _save_data(request, "cdh_presets.json", presets)
    return web.json_response({"status": "ok", "presets": presets})


@server.PromptServer.instance.routes.post("/localckptgallery/rename_preset")
@_api_errors
async def cdh_rename_preset(request):
    data = await _request_object(request)
    old = _required_name(data)
    new = _required_name(data, "new_name")
    presets = _load_data(request, "cdh_presets.json")
    if old not in presets:
        raise web.HTTPNotFound(text="Preset not found.")
    if new != old:
        if new in presets:
            raise web.HTTPConflict(text="A preset with this name already exists.")
        presets[new] = presets.pop(old)
        _save_data(request, "cdh_presets.json", presets)
    return web.json_response({"status": "ok", "presets": presets})


@server.PromptServer.instance.routes.post("/localckptgallery/delete_preset")
@_api_errors
async def cdh_delete_preset(request):
    data = await _request_object(request)
    name = _required_name(data)
    presets = _load_data(request, "cdh_presets.json")
    if name in presets:
        del presets[name]
        _save_data(request, "cdh_presets.json", presets)
    return web.json_response({"status": "ok", "presets": presets})


@server.PromptServer.instance.routes.post("/localckptgallery/set_ui_state")
@_api_errors
async def cdh_set_ui_state(request):
    data = await _request_object(request)
    if not isinstance(data.get("state"), dict):
        raise web.HTTPBadRequest(text="Invalid state.")
    state = dict(data["state"])
    profiles = _load_data(request, "cdh_ui_state.json").get("model_settings", {})
    name = state.get("selected_ckpt")
    if data.get("remember") is True and isinstance(name, str) and name:
        profiles[name.replace(os.sep, "/")] = {key: state[key] for key in ("weight_dtype", "clip", "vae") if key in state}
    _save_data(request, "cdh_ui_state.json", {**state, "model_settings": profiles})
    return web.json_response({"status": "ok"})


@server.PromptServer.instance.routes.get("/localckptgallery/get_ui_state")
@_api_errors
async def cdh_get_ui_state(request):
    state = _load_data(request, "cdh_ui_state.json")
    state.pop("model_settings", None)
    if state and not state.keys() & {"gallery_on", "folder", "selected_ckpt", "weight_dtype", "clip", "vae", "favorites_only", "active_preset"}:
        # Older releases keyed the saved state by gallery or node ID.
        candidates = [value for value in state.values() if isinstance(value, dict)]
        state = next((v for v in reversed(candidates) if v.keys() & {"gallery_on", "clip", "vae"}), candidates[-1] if candidates else {})
        _save_data(request, "cdh_ui_state.json", state)
    return web.json_response(state or {"gallery_on": True})


@server.PromptServer.instance.routes.get("/localckptgallery/get_favorites")
@_api_errors
async def cdh_get_favorites(request):
    return web.json_response({"favorites": [name for name, enabled in load_favorites(request).items() if enabled]})


@server.PromptServer.instance.routes.post("/localckptgallery/set_favorite")
@_api_errors
async def cdh_set_favorite(request):
    data = await _request_object(request)
    name = _required_name(data, "ckpt_name")
    fav = data.get("fav", True)
    if not isinstance(fav, bool):
        raise web.HTTPBadRequest(text="Invalid favorite value.")
    favorites = load_favorites(request)
    if fav:
        favorites[name] = True
    else:
        favorites.pop(name, None)
    _save_data(request, "cdh_favorites.json", favorites)
    return web.json_response({"status": "ok", "is_favorite": fav})


@server.PromptServer.instance.routes.post("/localckptgallery/update_metadata")
@_api_errors
async def cdh_update_metadata(request):
    data = await _request_object(request)
    name = _required_name(data, "ckpt_name")
    metadata = load_metadata(request)
    entry = metadata.setdefault(name, {})
    if "download_url" in data:
        url = data["download_url"]
        if not isinstance(url, str) or (url.strip() and not safe_web_url(url)):
            raise web.HTTPBadRequest(text="Enter a valid HTTP or HTTPS link.")
        entry["download_url"] = url.strip()
    if "tags" in data:
        if not isinstance(data["tags"], list) or not all(isinstance(t, str) for t in data["tags"]):
            raise web.HTTPBadRequest(text="Invalid tags.")
        entry["tags"] = [t.strip() for t in data["tags"] if t.strip()]
    _save_data(request, "cdh_metadata.json", metadata)
    return web.json_response({"status": "ok"})


# ----- Civitai model lookup and optional sidecar download -----
@server.PromptServer.instance.routes.post("/localckptgallery/sync_civitai")
@_api_errors
async def cdh_sync_civitai(request):
    data = await _request_object(request)
    name = _required_name(data, "ckpt_name")
    try:
        path = resolve_model_path(name)
    except (ValueError, FileNotFoundError):
        raise web.HTTPNotFound(text="Model not found.") from None
    stamp = civitai.file_stamp(path)
    entry = load_metadata(request).get(name, {})
    initial_url = entry.get("download_url")
    keep_image = bool(entry.get("civitai", {}).get("image") and get_ckpt_preview_asset_info(name)[0])
    digest = entry.get("hash")
    if entry.get("hash_file") != stamp or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        digest = await civitai.hash_model(path, stamp)
        metadata = load_metadata(request)
        metadata.setdefault(name, {}).update(hash=digest, hash_file=stamp)
        _save_data(request, "cdh_metadata.json", metadata)

    remote_url, details, warning = await civitai.sync_model(name, path, stamp, digest)
    metadata = load_metadata(request)
    entry = metadata.setdefault(name, {})
    previous = entry.get("civitai") or {}
    if (keep_image or "image" not in details) and previous.get("version_id") == details["version_id"] and previous.get("image"):
        details = {**details, "image": previous["image"]}
    entry["civitai"] = details
    if entry.get("download_url") == initial_url:
        entry["download_url"] = remote_url
    _save_data(request, "cdh_metadata.json", metadata)
    local_url, local_type = get_ckpt_preview_asset_info(name)
    return web.json_response({
        "status": "ok", "warning": warning,
        "metadata": {"preview_url": local_url, "preview_type": local_type, "civitai": details,
                     "download_url": safe_web_url(entry.get("download_url"))},
    })


# ----- SECTION: Checkpoint gallery -----
def _gallery_folder(value, folders):
    if not value or value in folders:
        return value
    # Older workflows stored folders relative to the first configured diffusion root.
    roots = folder_paths.get_folder_paths("diffusion_models")
    for root in roots[1:]:
        try:
            prefix = os.path.relpath(root, roots[0]).replace(os.sep, "/")
        except ValueError:  # Windows roots on different drives have no relative path.
            continue
        if value == prefix or value.startswith(prefix + "/"):
            candidate = value[len(prefix):].lstrip("/") or "."
            if candidate in folders:
                return candidate
    return ""


def _catalogue_page(folder_filter, selected, favorites_only, page, per_page, metadata, favorites, search=""):
    terms = search.casefold().split()
    items = []
    folders = set()
    for category in ("diffusion_models", "checkpoints"):
        for name in folder_paths.get_filename_list(category):
            relative = name.replace(os.sep, "/")
            folder, _, filename = relative.rpartition("/")
            model_id = name
            if category == "checkpoints":
                model_id = CHECKPOINT_PREFIX + relative
                folder = (CHECKPOINT_PREFIX + folder).rstrip("/")
            folder = folder or "."
            folders.add(folder)
            if favorites_only and not favorites.get(model_id):
                continue
            if terms:
                filename = filename.casefold()
                if not all(term in filename for term in terms):
                    continue
            items.append((model_id, name, category, folder))

    folder_filter = _gallery_folder(folder_filter, folders)
    if folder_filter:
        items = [item for item in items if item[3] == folder_filter]
    items.sort(key=lambda item: (item[0] != selected, item[1].casefold(), item[2]))
    pages = max(1, (len(items) + per_page - 1) // per_page)
    page = min(page, pages)
    start = (page - 1) * per_page
    # Each page shares a handful of model directories; requests serving media recheck them.
    resolve_dir = lru_cache(maxsize=256)(Path.resolve)
    cards = []
    for model_id, name, category, folder in items[start:start + per_page]:
        url, media_type = get_ckpt_preview_asset_info(model_id, resolve_dir)
        entry = metadata.get(model_id)
        if not isinstance(entry, dict):
            entry = {}
        try:
            layout = model_layout(category, name)
        except (ValueError, OSError):
            layout = {}
        cards.append({
            "layout": layout, "name": model_id, "model_name": name, "category": category, "folder": folder,
            "preview_url": url or "", "preview_type": media_type,
            "download_url": safe_web_url(entry.get("download_url", "")),
            "civitai": entry.get("civitai", {}),
            "tags": entry.get("tags", []), "is_favorite": bool(favorites.get(model_id)),
        })
    return {"checkpoints": cards, "folders": sorted(folders, key=str.casefold),
            "selected_folder": folder_filter, "total_pages": pages, "current_page": page}


@server.PromptServer.instance.routes.get("/localckptgallery/get_checkpoints")
async def cdh_get_checkpoints(request):
    query = request.query
    try:
        page = int(query.get("page", 1))
        per_page = int(query.get("per_page", 60))
        if page < 1 or per_page < 1:
            raise ValueError
    except ValueError:
        return web.json_response({"status": "error", "message": "Use positive page and per_page values."}, status=400)
    data = await asyncio.to_thread(
        _catalogue_page, query.get("folder", "").replace("\\", "/"), query.get("selected_ckpt", ""),
        query.get("favorites_only", "0").lower() in ("1", "true", "yes"),
        page, min(per_page, 200), load_metadata(request), load_favorites(request), query.get("q", ""),
    )
    profiles = _load_data(request, "cdh_ui_state.json").get("model_settings", {})
    for card in data["checkpoints"]:
        key = card["name"].replace(os.sep, "/")
        if key in profiles:
            card["loader_settings"] = profiles[key]
    return web.json_response(data)


@server.PromptServer.instance.routes.get("/localckptgallery/preview")
async def cdh_preview(request):
    try:
        path, _ = await asyncio.to_thread(_preview_asset, request.query.get("ckpt_name"))
    except (ValueError, FileNotFoundError):
        raise web.HTTPNotFound()
    if not path or request.query.get("filename", os.path.basename(path)) != os.path.basename(path):
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers={"X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'"})


@server.PromptServer.instance.routes.post("/localckptgallery/set_preview")
@_api_errors
async def cdh_set_preview(request):
    name = request.query.get("ckpt_name", "")
    try:
        model_path = resolve_model_path(name)
    except (ValueError, FileNotFoundError):
        raise web.HTTPNotFound(text="Model not found.") from None
    mode = request.query.get("source")
    filename = ""
    if mode == "file":
        source = io.BytesIO()
        async for chunk in request.content.iter_chunked(65536):
            if source.tell() + len(chunk) > civitai._PREVIEW_LIMIT:
                raise web.HTTPBadRequest(text="Choose an image under 32 MiB.")
            source.write(chunk)
        source.seek(0)
    elif mode == "latest":
        history = server.PromptServer.instance.prompt_queue.get_history()
        source = await asyncio.to_thread(latest_output, name, folder_paths.get_output_directory(), history, folder_paths.get_temp_directory())
        if source is None:
            raise web.HTTPNotFound(text="No generated image could be matched to this checkpoint.")
        filename = source.name
    else:
        raise web.HTTPBadRequest(text="Choose a local file or the latest generated image.")
    try:
        await asyncio.to_thread(save_thumbnail, source, model_path)
    except ValueError as exc:
        raise web.HTTPBadRequest(text=str(exc)) from None
    url, kind = get_ckpt_preview_asset_info(name)
    return web.json_response({"preview_url": url, "preview_type": kind, "filename": filename})


# ----- SECTION: Native loader options -----
MULTI_CLIP_LOADERS = {3: ("sd3", "TripleCLIPLoader"), 4: ("hidream", "QuadrupleCLIPLoader")}


def _loader_options():
    single = nodes.CLIPLoader.INPUT_TYPES()
    dual = nodes.DualCLIPLoader.INPUT_TYPES()
    single_types = single["required"]["type"][0]
    dual_types = dual["required"]["type"][0]
    clip_types = list(dict.fromkeys([*dual_types, *single_types]))
    labels = {t: ["CLIP 1", "CLIP 2 (optional)"] if t in dual_types else ["CLIP", "(unused)"] for t in clip_types}
    labels.update({
        "flux": ["clip-l", "t5xxl"], "sd3": ["CLIP / T5 1", "CLIP / T5 2"],
        "sdxl": ["clip-l", "clip-g"], "wan": ["umt5", "(unused)"],
        "hunyuan_image": ["qwen", "byt5 (optional)"],
    })
    return {
        "unet_dtypes": nodes.UNETLoader.INPUT_TYPES()["required"]["weight_dtype"][0],
        "clip_devices": single["optional"]["device"][0], "clip_types": clip_types,
        "clip_files": ["None", *single["required"]["clip_name"][0]],
        "multi_clip_counts": {family: count for count, (family, loader) in MULTI_CLIP_LOADERS.items()
                              if callable(getattr(nodes.NODE_CLASS_MAPPINGS.get(loader), "execute", None))},
        "vae_files": nodes.VAELoader.INPUT_TYPES()["required"]["vae_name"][0], "clip_label_map": labels,
    }


@server.PromptServer.instance.routes.get("/localckptgallery/model_layout")
@_api_errors
async def cdh_model_layout(request):
    try:
        layout = await asyncio.to_thread(model_layout, *_model_parts(request.query.get("ckpt_name")))
    except (ValueError, FileNotFoundError):
        raise web.HTTPNotFound(text="Model not found.") from None
    return web.json_response(layout)


@server.PromptServer.instance.routes.get("/localckptgallery/get_loader_options")
async def cdh_get_loader_options(request):
    options = await asyncio.to_thread(_loader_options)
    options["workflow_recipes"] = await asyncio.to_thread(template_recipes)
    return web.json_response(options)


# ----- SECTION: Node execution -----
def _selection(selection_data):
    try:
        data = json.loads(selection_data)
    except (TypeError, ValueError) as exc:
        raise ValueError("Invalid model selection JSON.") from exc
    if not isinstance(data, dict):
        raise ValueError("Invalid model selection.")
    category, name = _model_parts(data.get("ckpt"))
    layout = model_layout(category, name)
    if layout.get("unsupported"):
        raise ValueError(layout["unsupported"])
    clip = data.get("clip") or {}
    vae = data.get("vae") or {}
    external_clip = isinstance(clip, dict) and clip.get("external") is True
    external_vae = isinstance(vae, dict) and vae.get("external") is True
    legacy_split = (category == "diffusion_models" and not data.get("auto_components") and not (external_clip or external_vae)
                    and isinstance(data.get("clip"), dict) and any(data["clip"].get(f"clip_name_{i}") not in (None, "", "None") for i in range(1, 5))
                    and isinstance(data.get("vae"), dict) and data["vae"].get("vae_name"))
    embedded_clip = layout["clip"] and not (legacy_split or external_clip)
    embedded_vae = layout["vae"] and not (legacy_split or external_vae)
    use_checkpoint = (layout["clip"] or layout["vae"]) and not legacy_split
    if embedded_clip and embedded_vae:
        return category, name, "default", None, None, "default", None, use_checkpoint
    if not isinstance(clip, dict) or not isinstance(vae, dict):
        raise ValueError("Invalid CLIP or VAE selection.")
    encoders = [clip.get(f"clip_name_{i}") for i in range(1, 5)]
    if any(x is not None and not isinstance(x, str) for x in encoders):
        raise ValueError("Invalid CLIP filename.")
    encoders = [x if x and x.casefold() != "none" else None for x in encoders]
    if not embedded_clip and any(encoders[2:]):
        last_slot = 4 if encoders[3] else 3
        for slot, value in enumerate(encoders[:last_slot], start=1):
            if value is None:
                raise ValueError(f"Select CLIP {slot} to use the {last_slot}-encoder configuration.")
    encoders = [x for x in encoders if x]
    if not embedded_clip and not encoders:
        raise ValueError("Select at least one CLIP encoder.")
    vae_name = vae.get("vae_name")
    if not embedded_vae and (not isinstance(vae_name, str) or not vae_name):
        raise ValueError("Select a VAE.")
    clip_type = clip.get("type") or ("" if data.get("auto_components") else "sd3")
    if not embedded_clip and not clip_type:
        raise ValueError("Select a CLIP type for this model.")
    if not isinstance(clip_type, str):
        raise ValueError("Invalid CLIP type.")
    clip_type = clip_type.strip().lower()
    if clip_type in ("flux/sd3", "flux_sd3", "sd3/flux"):
        clip_type = "flux"
    return category, name, data.get("weight_dtype") or "default", None if embedded_clip else encoders, clip_type, clip.get("device") or "default", None if embedded_vae else vae_name, use_checkpoint


def _selected_files(selection):
    category, name, dtype, encoders, clip_type, device, vae_name, _ = selection
    paths = [_model_file(category, name)]
    if encoders is None and vae_name is None:
        return paths
    opts = _loader_options()
    if dtype not in opts["unet_dtypes"] or (encoders and (clip_type not in opts["clip_types"] or device not in opts["clip_devices"])):
        raise ValueError("Select a supported model dtype, CLIP type and device.")
    if encoders and len(encoders) > 2:
        family, loader = MULTI_CLIP_LOADERS[len(encoders)]
        if len(encoders) == 3 and clip_type == "hidream":
            raise ValueError("Select all four HiDream encoders, or use a single or dual HiDream configuration.")
        if clip_type != family or opts["multi_clip_counts"].get(family) != len(encoders):
            raise ValueError(f"{len(encoders)} encoders require {loader} with type {family}.")
        if device != "default":
            raise ValueError(f"{loader} uses ComfyUI's default device.")
    paths.extend(_model_file("text_encoders", encoder) for encoder in (encoders or []))
    if vae_name is None:
        return paths
    if vae_name not in opts["vae_files"]:
        raise ValueError(f"Unknown VAE: {vae_name}")
    if vae_name == "pixel_space":
        return paths
    if not os.path.splitext(vae_name)[1]:
        approx = folder_paths.get_filename_list("vae_approx")
        for part in ("encoder", "decoder"):
            component = next((f for f in approx if f.startswith(f"{vae_name}_{part}.")), None)
            if component is None:
                raise ValueError(f"Missing {part} for VAE {vae_name}.")
            paths.append(_model_file("vae_approx", component))
    else:
        # Native VAELoader can source a named file from either category.
        for source in ("vae", "vae_approx"):
            if vae_name in folder_paths.get_filename_list(source):
                paths.append(_model_file(source, vae_name))
    return paths


class CheckpointDiscoveryHub:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"selection_data": ("STRING", {"default": "{}"})}}

    RETURN_TYPES = ("MODEL", "CLIP", "VAE", "STRING")
    RETURN_NAMES = ("MODÈLE", "CLIP", "VAE", "model_name")
    FUNCTION = "load_assets"
    CATEGORY = "💡Lightx02/Checkpoint"

    @classmethod
    def VALIDATE_INPUTS(cls, selection_data=None):
        if selection_data is None:  # Linked values are resolved at execution time.
            return True
        try:
            _selected_files(_selection(selection_data))
        except (ValueError, OSError) as exc:
            return str(exc)
        return True

    @classmethod
    def IS_CHANGED(cls, selection_data=None, **kwargs):
        if selection_data is None:
            return float("nan")
        files = _selected_files(_selection(selection_data))
        stats = [(path, os.stat(path)) for path in files]
        return selection_data, tuple((path, st.st_mtime_ns, st.st_size, st.st_ino) for path, st in stats)

    def load_assets(self, unique_id=None, selection_data="{}", **kwargs):
        selection = _selection(selection_data)
        paths = _selected_files(selection)
        category, name, dtype, encoders, clip_type, device, vae_name, use_checkpoint = selection
        if category == "checkpoints" and encoders is None and vae_name is None:
            model, clip, vae = nodes.CheckpointLoaderSimple().load_checkpoint(name)
        elif use_checkpoint or category == "checkpoints":
            # The native file-based API also handles diffusion-only files in the checkpoints folder.
            options = {}
            if dtype != "default":
                options["dtype"] = getattr(torch, dtype.removesuffix("_fast").replace("fp8_", "float8_"))
                if dtype.endswith("_fast"):
                    options["fp8_optimizations"] = True
            if use_checkpoint:
                model, clip, vae = sd.load_checkpoint_guess_config(paths[0], output_clip=encoders is None, output_vae=vae_name is None,
                    embedding_directory=folder_paths.get_folder_paths("embeddings"), model_options=options)[:3]
            else:
                model = sd.load_diffusion_model(paths[0], model_options=options)
        else:
            (model,) = nodes.UNETLoader().load_unet(name, dtype)
        if encoders is not None:
            if len(encoders) == 1:
                (clip,) = nodes.CLIPLoader().load_clip(encoders[0], clip_type, device=device)
            elif len(encoders) == 2:
                (clip,) = nodes.DualCLIPLoader().load_clip(*encoders, clip_type, device=device)
            else:
                _, loader = MULTI_CLIP_LOADERS[len(encoders)]
                (clip,) = nodes.NODE_CLASS_MAPPINGS[loader].execute(*encoders).result
        if vae_name is not None:
            (vae,) = nodes.VAELoader().load_vae(vae_name)
        return model, clip, vae, name


# ----- SECTION: Registration -----
NODE_CLASS_MAPPINGS = {
    "CheckpointDiscoveryHub": CheckpointDiscoveryHub,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "CheckpointDiscoveryHub": "🧬 Checkpoint Discovery Hub",
}


