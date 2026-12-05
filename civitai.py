import asyncio
import hashlib
import logging
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import urljoin, urlsplit, urlunsplit

import aiohttp
from aiohttp import web
from PIL import Image

from .model_files import get_ckpt_preview_asset_info


def safe_web_url(value):
    if not isinstance(value, str):
        return ""
    url = value.strip()
    if not url or any(ch.isspace() or ord(ch) < 32 or ch == "\\" for ch in url):
        return ""
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username is not None:
            return ""
        _ = parsed.port
    except ValueError:
        return ""
    return url


_PREVIEW_LIMIT = 32 * 1024 * 1024
_API_HOSTS = {"civitai.com", "www.civitai.com", "civitai.red", "civitai.green", "civitai.work"}
_MEDIA_HOSTS = _API_HOSTS | {"image.civitai.com", "images.civitai.com", "image-b2.civitai.com",
                             "blobs-b2.civitai.com", "image.civitai.red", "image.civitai.green", "image.civitai.work"}
_inflight = {}


def file_stamp(path):
    stat = os.stat(path)
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns]


def calculate_sha256(filepath):
    digest = hashlib.sha256()
    with open(filepath, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def check_stamp(path, stamp):
    try:
        current = file_stamp(path)
    except FileNotFoundError:
        current = None
    if current != stamp:
        raise web.HTTPConflict(text="The model changed during sync. Try again.")


async def _shared_sync_job(key, function, *args):
    task = _inflight.get(key)
    if task is None:
        task = asyncio.create_task(function(*args))
        _inflight[key] = task

        def finished(done):
            _inflight.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)
    return await asyncio.shield(task)


def _trusted_media_url(url):
    if not safe_web_url(url):
        return False
    parts = urlsplit(url)
    return parts.scheme == "https" and parts.hostname in _MEDIA_HOSTS and parts.port in (None, 443)


def _preview_remote_url(media):
    url = media.get("url")
    if not _trusted_media_url(url):
        raise ValueError("Unrecognized Civitai media address.")
    parts = urlsplit(url)
    video = media.get("type") == "video"
    options = "/transcode=true,width=450,optimized=true/" if video else "/width=450/"
    path, changed = re.subn(r"/(?:original=true|width=\d+)/", options, parts.path, count=1)
    if parts.query:
        return url
    if video and changed:
        path = os.path.splitext(path)[0] + ".webm"
    return urlunsplit(parts._replace(path=path))


def _media_extension(path, content_type):
    with path.open("rb") as f:
        header = f.read(4096)
        size = os.fstat(f.fileno()).st_size
    if header.startswith(b"\x1a\x45\xdf\xa3"):
        if b"webm" not in header or b"\x18\x53\x80\x67" not in header:
            raise ValueError("Invalid WebM preview.")
        ext = ".webm"
    elif header[4:8] == b"ftyp" and header[8:12] not in (b"avif", b"avis"):
        box_size = int.from_bytes(header[:4], "big")
        if not 16 <= box_size <= size - 8 or header[8:12] in (b"avif", b"avis", b"heic", b"mif1"):
            raise ValueError("Unsupported preview container.")
        ext = ".mov" if header[8:12] == b"qt  " else ".mp4"
    elif header[:4] == b"RIFF" and header[8:12] == b"AVI ":
        if len(header) < 24 or int.from_bytes(header[4:8], "little") > size - 8:
            raise ValueError("Invalid AVI preview.")
        ext = ".avi"
    else:
        if content_type.startswith("video/"):
            raise ValueError("Invalid video preview.")
        try:
            formats = ["JPEG", "PNG", "GIF", "WEBP"]
            if ".avif" in Image.registered_extensions():
                formats.append("AVIF")
            with Image.open(path, formats=formats) as img:
                ext = "." + ("jpg" if img.format == "JPEG" else img.format.lower())
                if img.width * img.height > 32_000_000:
                    raise ValueError("Preview dimensions exceed the limit.")
                img.verify()
            with Image.open(path, formats=formats) as img:
                img.load()
        except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
            raise ValueError("Invalid image preview.") from exc
        return ext
    if content_type.startswith("image/"):
        raise ValueError("Invalid image preview.")
    return ext


async def _save_preview(session, model_id, model_path, stamp, media):
    url = _preview_remote_url(media)
    retry_original = url != media["url"]
    tmp_path = None
    try:
        for _ in range(4):
            if not _trusted_media_url(url):
                raise ValueError("Unrecognized Civitai media address.")
            async with session.get(url, allow_redirects=False) as response:
                if response.status in (301, 302, 303, 307, 308):
                    location = response.headers.get("Location")
                    if not location:
                        raise ValueError("Invalid media redirect.")
                    url = urljoin(url, location)
                    continue
                if response.status != 200:
                    if retry_original:
                        retry_original = False
                        url = media["url"]
                        continue
                    raise ValueError(f"Preview service returned HTTP {response.status}.")
                if (response.content_length or 0) > _PREVIEW_LIMIT:
                    raise ValueError("Preview exceeds 32 MiB.")
                mime = response.content_type
                if not (mime.startswith(("image/", "video/")) or mime == "application/octet-stream"):
                    raise ValueError("Unexpected preview content type.")
                with tempfile.NamedTemporaryFile(dir=os.path.dirname(model_path), suffix=".tmp", delete=False) as f:
                    tmp_path = Path(f.name)
                    size = 0
                    async for chunk in response.content.iter_chunked(64 * 1024):
                        size += len(chunk)
                        if size > _PREVIEW_LIMIT:
                            raise ValueError("Preview exceeds 32 MiB.")
                        f.write(chunk)
                break
        else:
            raise ValueError("Too many media redirects.")

        ext = await asyncio.to_thread(_media_extension, tmp_path, mime)
        check_stamp(model_path, stamp)
        if get_ckpt_preview_asset_info(model_id)[0]:
            return
        dst = Path(model_path).with_suffix(ext)
        # Publish only a complete new file, including when another writer wins.
        try:
            if os.name == "nt":
                os.rename(tmp_path, dst)
            else:
                os.link(tmp_path, dst)
        except FileExistsError:
            if not get_ckpt_preview_asset_info(model_id)[0]:
                raise ValueError("The preview filename is already in use.") from None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


async def _api_json(session, url):
    for _ in range(4):
        async with session.get(url, allow_redirects=False) as response:
            if response.status in (301, 302, 303, 307, 308):
                url = urljoin(url, response.headers.get("Location", ""))
                if not _trusted_media_url(url) or urlsplit(url).hostname not in _API_HOSTS:
                    raise web.HTTPBadGateway(text="Unrecognized Civitai API redirect.")
                continue
            if response.status == 404:
                raise web.HTTPNotFound(text="Civitai could not find this resource.")
            if response.status in (401, 403):
                raise web.HTTPBadGateway(text=f"Civitai denied access to this resource (HTTP {response.status}).")
            if response.status == 429:
                raise web.HTTPTooManyRequests(text="Civitai is rate limiting requests. Try again later.")
            if response.status != 200:
                raise web.HTTPBadGateway(text=f"Civitai returned HTTP {response.status}.")
            try:
                data = await response.json()
            except (ValueError, aiohttp.ContentTypeError):
                raise web.HTTPBadGateway(text="Invalid Civitai response.") from None
            if isinstance(data, dict):
                return data
            raise web.HTTPBadGateway(text="Invalid Civitai response.")
    raise web.HTTPBadGateway(text="Too many Civitai API redirects.")


async def _image_info(session, image):
    details = {k: image[k] for k in ("id", "width", "height") if type(image.get(k)) is int}
    meta = image.get("meta")
    if not meta and details.get("id"):
        try:
            data = await _api_json(session, f"https://civitai.com/api/v1/images?imageId={details['id']}&withMeta=true&limit=1")
        except (web.HTTPException, aiohttp.ClientError, asyncio.TimeoutError):
            return details
        meta = next((row.get("meta") for row in (data.get("items") or [])
                     if isinstance(row, dict) and row.get("id") == details["id"]), None)
    if isinstance(meta, dict):
        for key in ("prompt", "negativePrompt", "seed", "steps", "sampler", "cfgScale"):
            if isinstance(meta.get(key), (str, float, int)):
                details[key] = str(meta[key])[:4000]
    return details


async def _fetch_civitai(model_id, model_path, stamp, digest):
    base = "https://civitai.com/api/v1"
    timeout = aiohttp.ClientTimeout(total=40, connect=10, sock_read=20)
    async with aiohttp.ClientSession(timeout=timeout, headers={"User-Agent": "ComfyUI-Checkpoint-Discovery-Hub"}) as session:
        try:
            version = await _api_json(session, f"{base}/model-versions/by-hash/{digest}")
        except web.HTTPNotFound:
            raise web.HTTPNotFound(text="Civitai has no published version matching this file.") from None
        model, vid = version.get("modelId"), version.get("id")
        if not all(type(value) is int and value > 0 for value in (model, vid)):
            raise web.HTTPBadGateway(text="Missing model or version ID in Civitai response.")
        parent = version.get("model") or {}
        info = {"model_id": model, "version_id": vid, "model": parent.get("name", "") if isinstance(parent, dict) else "",
                "version": version.get("name", ""), "base_model": version.get("baseModel", ""),
                "trained_words": version.get("trainedWords") or []}
        url = f"https://civitai.com/models/{model}?modelVersionId={vid}"
        has_preview = bool(get_ckpt_preview_asset_info(model_id)[0])
        seen = set()
        last_error = ""
        for gallery in (False, True):
            media = version.get("images")
            if gallery:
                try:
                    media = (await _api_json(session, f"{base}/images?modelVersionId={vid}&limit=6&type=image&withMeta=true")).get("items")
                except (web.HTTPException, aiohttp.ClientError, asyncio.TimeoutError) as exc:
                    last_error = exc.text if isinstance(exc, web.HTTPException) else str(exc) or "The gallery request timed out."
                    break
            candidates = [m for m in (media or []) if isinstance(m, dict) and _trusted_media_url(m.get("url"))]
            for candidate in sorted(candidates, key=lambda m: m.get("type") == "video")[:3]:
                if has_preview:
                    info["image"] = await _image_info(session, candidate)
                    return url, info, ""
                if candidate["url"] in seen:
                    continue
                seen.add(candidate["url"])
                try:
                    await _save_preview(session, model_id, model_path, stamp, candidate)
                except (ValueError, aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
                    last_error = str(exc) or "The preview request timed out."
                    continue
                info["image"] = await _image_info(session, candidate)
                return url, info, ""
        warning = ("Preview unavailable: " + last_error) if last_error else "Civitai has no downloadable preview for this version."
        logging.info("[CDH] %s: %s", model_id, warning)
        return url, info, "Model synced. " + warning


async def hash_model(path, stamp):
    digest = await _shared_sync_job(("hash", path, *stamp), asyncio.to_thread, calculate_sha256, path)
    check_stamp(path, stamp)
    return digest


async def sync_model(name, path, stamp, digest):
    result = await _shared_sync_job(("metadata", path, *stamp), _fetch_civitai, name, path, stamp, digest)
    check_stamp(path, stamp)
    return result
