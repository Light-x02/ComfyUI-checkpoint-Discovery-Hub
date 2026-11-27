"""Identify native ComfyUI checkpoints without loading weights into RAM or VRAM."""
import json
import os
import re
import struct
from functools import lru_cache
from importlib.util import find_spec
from pathlib import Path

from comfy import model_detection, supported_models, utils

from .model_files import _model_file


class TensorLayout:
    __slots__ = ("shape", "ndim")

    def __init__(self, shape):
        self.shape = shape
        self.ndim = len(shape)


def model_layout(category, name):
    path = _model_file(category, name)
    if Path(path).suffix.lower() in (".safetensors", ".sft"):
        stat = os.stat(path)
        detected = _inspect(path, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        if detected:
            return detected
    # Older checkpoint formats have no safely inspectable tensor header.
    return {"family": "", "clip": category == "checkpoints", "vae": category == "checkpoints"}


@lru_cache(maxsize=512)
def _inspect(path, size, mtime, ctime):
    try:
        header = utils.safetensors_header(path)
        if not header:
            return None
        header = json.loads(header)
        metadata = header.pop("__metadata__", {})
        shapes = {key: TensorLayout(tensor["shape"]) for key, tensor in header.items()}
        if not shapes:
            return None
    except (ValueError, KeyError, TypeError, AttributeError, struct.error):
        return None
    if "denoiser.conv_in.weight" in shapes and "vae.vae_model.decoder.conv_in.weight" in shapes:
        return {"family": "", "clip": False, "vae": False, "unsupported": "Use the dedicated LBM loader for this file."}
    if any(key.startswith(("controlnet_blocks.", "controlnet_down_blocks.", "control_model.zero_convs.")) for key in shapes):
        return {"family": "", "clip": False, "vae": False, "unsupported": "Use the ControlNet loader for this file."}
    if any(key.startswith(("lora_unet_", "lora_te_")) or ".lora_down.weight" in key or ".lora_A.weight" in key for key in shapes):
        return {"family": "", "clip": False, "vae": False, "unsupported": "Use the LoRA loader for this file."}

    prefix = model_detection.unet_prefix_from_state_dict(shapes)
    if not any(key.startswith(prefix) for key in shapes):
        prefix = ""
    try:
        config = model_detection.detect_unet_config(shapes, prefix, metadata=metadata)
        if not config:
            config = model_detection.unet_config_from_diffusers_unet(shapes)
        cls = next((m for m in supported_models.models if config and m.matches(config, shapes, prefix)), None)
    except (KeyError, IndexError, ValueError, TypeError, AttributeError):
        # Some architectures need tensor values for detection. Keep filename/workflow hints available.
        cls = None
    if cls is None:
        if ("transformer_blocks.0.attn.add_q_proj.weight" in shapes and "single_transformer_blocks.0.attn.to_q.weight" in shapes
                and "time_text_embed.text_embedder.linear_1.weight" in shapes):
            return {"family": "Flux", "clip": False, "vae": False}
        # An intact header can still identify separate components for an unfamiliar architecture.
        return {"family": "", "clip": any(key.startswith(("text_encoders.", "cond_stage_model.", "conditioner.embedders."))
                                         and key.endswith("weight") for key in shapes),
                "vae": any(key.startswith(("vae.", "first_stage_model.")) and key.endswith("weight") for key in shapes)}
    family = cls.__name__
    if family == "Flux2":
        family = {7680: "Flux2Klein4B", 12288: "Flux2Klein9B", 15360: "Flux2Dev"}.get(config.get("context_in_dim"), family)
    if family.startswith("WAN"):
        family = "Wan22" if cls.latent_format.__name__ == "Wan22" else "Wan21"
    if family == "QwenImage" and config.get("use_additional_t_cond"):
        family = "QwenImageLayered"
    if issubclass(cls, supported_models.SDXL):
        clip = all(any(key.startswith(prefix) and key.endswith("weight") for key in shapes)
                   for prefix in ("conditioner.embedders.0.transformer.text_model.", "conditioner.embedders.1.model."))
    elif family in ("Flux", "FluxInpaint", "FluxSchnell"):
        clip = all(any(key.startswith(prefix) and key.endswith("weight") for key in shapes)
                   for prefix in ("text_encoders.clip_l.", "text_encoders.t5xxl."))
    else:
        text_prefixes = tuple(cls.text_encoder_key_prefix) + ("conditioner.embedders.",)
        clip = any(key.startswith(text_prefixes) and key.endswith("weight") for key in shapes)
    vae = any(key.startswith(tuple(cls.vae_key_prefix)) and key.endswith("weight") for key in shapes)
    return {"family": family, "clip": clip, "vae": vae}


def _template_recipe(graph):
    nodes = graph.get("nodes", [])
    models = [n["widgets_values"][0] for n in nodes if n.get("type") == "UNETLoader" and n.get("widgets_values")]
    if not models:
        return
    vaes = {n["widgets_values"][0] for n in nodes if n.get("type") == "VAELoader" and n.get("widgets_values")}
    if len(vaes) != 1:
        return
    # Prompt enhancers have their own CLIP output and must never be used for diffusion conditioning.
    generate_ids = {n["id"] for n in nodes if "generatetext" in re.sub(r"[^a-z]", "", n.get("type", "").lower())
                    or "textgenerate" in n.get("type", "").lower()}
    auxiliary = set()
    for link in graph.get("links", []):
        if isinstance(link, dict):
            origin, target = link.get("origin_id"), link.get("target_id")
        else:
            origin, target = link[1], link[3]
        if target in generate_ids:
            auxiliary.add(origin)
    recipes = set()
    for node in nodes:
        kind = node.get("type")
        if node.get("id") in auxiliary or kind not in ("CLIPLoader", "DualCLIPLoader", "TripleCLIPLoader", "QuadrupleCLIPLoader"):
            continue
        count = {"CLIPLoader": 1, "DualCLIPLoader": 2, "TripleCLIPLoader": 3, "QuadrupleCLIPLoader": 4}[kind]
        values = node.get("widgets_values", [])
        if len(values) < count + (count < 3) or not all(isinstance(x, str) for x in values[:count + (count < 3)]):
            continue
        family = values[count] if count < 3 else ("sd3" if count == 3 else "hidream")
        recipes.add((family, tuple(values[:count]), next(iter(vaes))))
    if len(recipes) == 1:
        recipe = recipes.pop()
        for model in models:
            if isinstance(model, str):
                yield Path(model).name.lower(), recipe


@lru_cache(maxsize=1)
def template_recipes():
    spec = find_spec("comfyui_workflow_templates_json")
    if spec is None or not spec.origin:
        return {}
    folder = Path(spec.origin).parent / "templates"
    recipes = {}
    for file in sorted(folder.glob("*.json")):
        if file.name.startswith("api_"):
            continue
        try:
            workflow = json.loads(file.read_bytes())
            for graph in (workflow, *workflow.get("definitions", {}).get("subgraphs", [])):
                for model, recipe in _template_recipe(graph):
                    variants = recipes.setdefault(model, [])
                    if recipe not in variants:
                        variants.append(recipe)
        except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
            continue
    return recipes
