import asyncio
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
from importlib import util
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import parse_qs, urlsplit

from aiohttp import web
from PIL import Image, PngImagePlugin


MODULE = Path(__file__).resolve().parents[1] / "__init__.py"


class Request:
    def __init__(self, body=None, user="default", **query):
        self.body = body
        self.user = user
        self.headers = {"comfy-user": user}
        self.query = query

    async def json(self):
        return self.body


class HubTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        models = self.root / "models"
        self.users = self.root / "users"
        legacy = self.root / "extension"
        legacy.mkdir()
        self.dirs = {name: models / name for name in (
            "checkpoints", "diffusion_models", "text_encoders", "vae", "vae_approx", "embeddings"
        )}
        for folder in self.dirs.values():
            folder.mkdir(parents=True)
        def list_names(category):
            return sorted(str(f.relative_to(self.dirs[category])) for f in self.dirs[category].rglob("*.safetensors"))

        def full_path(category, name):
            p = self.dirs[category] / name
            return str(p) if p.is_file() else None

        def required_path(category, name):
            p = full_path(category, name)
            if not p:
                raise FileNotFoundError(name)
            return p

        def user_path(request, file=None, type="userdata", create_dir=True):
            p = self.users / request.user
            if file:
                p = p / file
            if create_dir:
                p.parent.mkdir(parents=True, exist_ok=True)
            return str(p)

        self.folders = SimpleNamespace(
            folder_names_and_paths={name: ([str(folder)], {".safetensors"}) for name, folder in self.dirs.items()},
            get_filename_list=list_names,
            get_folder_paths=lambda category: [str(self.dirs[category])],
            get_full_path=full_path,
            get_full_path_or_raise=required_path,
            get_user_directory=lambda: str(self.users),
            get_public_user_directory=lambda user: str(self.users / user),
        )
        self.loaders = SimpleNamespace(**{k: MagicMock(name=k) for k in (
            "CheckpointLoaderSimple", "UNETLoader", "CLIPLoader", "DualCLIPLoader", "VAELoader"
        )})
        self.loaders.NODE_CLASS_MAPPINGS = {name: MagicMock() for name in ("TripleCLIPLoader", "QuadrupleCLIPLoader")}
        user_manager = SimpleNamespace(get_request_user_id=lambda request: request.user, get_request_user_filepath=user_path)
        prompt_server = SimpleNamespace(instance=SimpleNamespace(routes=web.RouteTableDef(), user_manager=user_manager))
        self.native_sd = MagicMock()
        comfy = SimpleNamespace(sd=self.native_sd, supported_models=SimpleNamespace(models=[]), model_detection=MagicMock(),
                                utils=SimpleNamespace(safetensors_header=lambda path: b""))
        modules = {"comfy":comfy, "torch":MagicMock(), "folder_paths":self.folders, "nodes":self.loaders, "server":SimpleNamespace(PromptServer=prompt_server)}
        spec = util.spec_from_file_location("hub_under_test", MODULE)
        package = util.module_from_spec(spec)
        modules[spec.name] = package
        mocks = patch.dict(sys.modules, modules)
        mocks.start()
        self.addCleanup(mocks.stop)
        spec.loader.exec_module(package)
        self.hub = package.CheckpointDiscoveryHub
        self.hub.NODE_DIR = legacy
        self.legacy = legacy

    def model(self, category, name, content=b"test model"):
        p = self.dirs[category] / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)
        return p

    def data(self, response):
        self.assertEqual(response.status, 200, getattr(response, "text", ""))
        return json.loads(response.text)

    def test_workflow_contract(self):
        cls = self.hub.NODE_CLASS_MAPPINGS["CheckpointDiscoveryHub"]
        self.assertEqual(cls.INPUT_TYPES()["required"]["selection_data"][0], "STRING")
        self.assertEqual(cls.RETURN_TYPES, ("MODEL", "CLIP", "VAE", "STRING"))
        self.assertNotEqual(cls.VALIDATE_INPUTS("{}"), True)
        model = self.model("checkpoints", "test.safetensors")
        loader = self.loaders.CheckpointLoaderSimple.return_value
        loader.load_checkpoint.return_value = ("model", "clip", "vae")
        data = json.dumps({"ckpt": "/checkpoints/" + model.name})
        self.assertEqual(cls().load_assets(selection_data=data), ("model", "clip", "vae", model.name))
        loader.load_checkpoint.assert_called_once_with(model.name)
        self.loaders.UNETLoader.assert_not_called()

    def test_sdxl_detection_checks_both_encoders_and_refreshes_a_replaced_file(self):
        path = self.model("diffusion_models", "renamed.safetensors")
        comfy = sys.modules["comfy"]
        class SDXL:
            vae_key_prefix = ["first_stage_model."]
            matches = staticmethod(lambda config, shapes, prefix: config == {"context_dim": 2048})
        comfy.supported_models.SDXL = SDXL
        comfy.supported_models.models = [SDXL]
        comfy.model_detection.unet_prefix_from_state_dict.return_value = "model.diffusion_model."
        comfy.model_detection.detect_unet_config.return_value = {"context_dim": 2048}
        keys = ["model.diffusion_model.input.weight", "first_stage_model.decoder.weight",
                "conditioner.embedders.0.transformer.text_model.layer.weight"]
        def header(path):
            return json.dumps({key: {"shape": [1]} for key in keys})
        with patch.object(comfy.utils, "safetensors_header", side_effect=header) as read:
            detect = lambda: self.hub.model_layout("diffusion_models", path.name)
            self.assertEqual(detect(), {"family": "SDXL", "clip": False, "vae": True})
            detect()
            self.assertEqual(read.call_count, 1)
            keys.append("conditioner.embedders.1.model.layer.weight")
            path.write_bytes(b"updated")
            self.assertEqual(detect(), {"family": "SDXL", "clip": True, "vae": True})

    def test_workflow_recipe_excludes_the_prompt_enhancers_encoder(self):
        detection = sys.modules["hub_under_test.model_detection_hub"]
        graph = {"nodes": [
            {"id": 1, "type": "UNETLoader", "widgets_values": ["new.safetensors", "default"]},
            {"id": 2, "type": "CLIPLoader", "widgets_values": ["conditioning.safetensors", "new"]},
            {"id": 3, "type": "VAELoader", "widgets_values": ["vae.safetensors"]},
            {"id": 4, "type": "CLIPLoader", "widgets_values": ["enhancer.safetensors", "stable_diffusion"]},
            {"id": 5, "type": "TextGenerate"}], "links": [[11, 4, 0, 5, 0, "CLIP"]]}
        self.assertEqual(list(detection._template_recipe(graph)), [
            ("new.safetensors", ("new", ("conditioning.safetensors",), "vae.safetensors"))])
        graph["links"] = [{"origin_id": 4, "target_id": 5}]
        self.assertEqual(len(list(detection._template_recipe(graph))), 1)
        graph["links"] = []
        self.assertEqual(list(detection._template_recipe(graph)), [])

    def test_partial_checkpoint_loads_only_the_missing_component(self):
        path = self.model("checkpoints", "partial.safetensors")
        opts = {"unet_dtypes": ["default"], "vae_files": ["pixel_space"]}
        selection = json.dumps({"ckpt": "/checkpoints/" + path.name, "auto_components": True,
                                "vae": {"vae_name": "pixel_space"}})
        layout = {"family": "SDXL", "clip": True, "vae": False}
        with patch.object(self.hub, "model_layout", return_value=layout), patch.object(self.hub, "_loader_options", return_value=opts):
            self.native_sd.load_checkpoint_guess_config.return_value = ("model", "SDXL CLIP", None, None)
            self.loaders.VAELoader.return_value.load_vae.return_value = ("pixel VAE",)
            self.assertEqual(self.hub.CheckpointDiscoveryHub().load_assets(selection_data=selection)[:3],
                             ("model", "SDXL CLIP", "pixel VAE"))
            call = self.native_sd.load_checkpoint_guess_config.call_args
            self.assertEqual((call.kwargs["output_clip"], call.kwargs["output_vae"]), (True, False))
            self.loaders.CLIPLoader.assert_not_called()

    def test_misplaced_bundled_model_uses_validated_path_and_no_external_components(self):
        path = self.model("diffusion_models", "Pony/renamed.safetensors")
        layout = {"family": "SDXL", "clip": True, "vae": True}
        selection = json.dumps({"ckpt": "Pony/renamed.safetensors", "auto_components": True,
                                "clip": {"type": "flux", "clip_name_1": "missing"}, "vae": {"vae_name": "missing"}})
        with patch.object(self.hub, "model_layout", return_value=layout):
            cls = self.hub.CheckpointDiscoveryHub
            self.assertIs(cls.VALIDATE_INPUTS(selection), True)
            self.native_sd.load_checkpoint_guess_config.return_value = ("Pony", "SDXL clip", "embedded VAE", None)
            self.assertEqual(cls().load_assets(selection_data=selection)[:3], ("Pony", "SDXL clip", "embedded VAE"))
            self.assertEqual(self.native_sd.load_checkpoint_guess_config.call_args.args, (str(path),))
            self.loaders.DualCLIPLoader.assert_not_called()
            self.loaders.VAELoader.assert_not_called()

    def test_external_clip_replaces_only_the_embedded_encoders(self):
        cls = self.hub.CheckpointDiscoveryHub
        clip = {"type": "flux", "external": True, "device": "cpu"}
        for i, name in enumerate(("clip_l.safetensors", "t5xxl.safetensors"), start=1):
            self.model("text_encoders", name)
            clip[f"clip_name_{i}"] = name
        options = {"unet_dtypes": ["default"], "clip_types": ["flux"], "clip_devices": ["cpu"]}
        dual = self.loaders.DualCLIPLoader.return_value.load_clip
        dual.return_value = ("external CLIP",)
        self.native_sd.load_checkpoint_guess_config.return_value = ("model", None, "embedded VAE", None)
        layout = {"family": "Flux", "clip": True, "vae": True}
        with patch.object(self.hub, "model_layout", return_value=layout), patch.object(self.hub, "_loader_options", return_value=options):
            for category, prefix in (("diffusion_models", ""), ("checkpoints", "/checkpoints/")):
                self.model(category, "flux.safetensors")
                data = {"ckpt": prefix + "flux.safetensors", "auto_components": True, "clip": clip,
                        "vae": {"vae_name": "unused.safetensors"}}
                selection = json.dumps(data)
                self.assertIs(cls.VALIDATE_INPUTS(selection), True)
                self.assertEqual(cls().load_assets(selection_data=selection)[:3], ("model", "external CLIP", "embedded VAE"))
                flags = self.native_sd.load_checkpoint_guess_config.call_args.kwargs
                self.assertEqual((flags["output_clip"], flags["output_vae"]), (False, True))
                dual.assert_called_with("clip_l.safetensors", "t5xxl.safetensors", "flux", device="cpu")
                self.loaders.VAELoader.assert_not_called()
                data["clip"] = {"external": True, "type": "flux"}
                self.assertIn("at least one CLIP", cls.VALIDATE_INPUTS(json.dumps(data)))
                data["clip"] = {"external": False, "type": "flux", "clip_name_1": "missing.safetensors"}
                self.assertIs(cls.VALIDATE_INPUTS(json.dumps(data)), True)
                self.assertEqual(len(self.hub._selected_files(self.hub._selection(json.dumps(data)))), 1)
            before = cls.IS_CHANGED(selection)
            self.model("text_encoders", "clip_l.safetensors", b"replacement")
            self.assertNotEqual(before, cls.IS_CHANGED(selection))

    def test_external_vae_alone_and_with_external_clip(self):
        cls = self.hub.CheckpointDiscoveryHub
        vae = self.model("vae", "custom.safetensors")
        encoder = self.model("text_encoders", "clip_l.safetensors")
        options = {"unet_dtypes": ["default"], "clip_types": ["stable_diffusion"], "clip_devices": ["default"],
                   "vae_files": [vae.name]}
        layout = {"family": "SD15", "clip": True, "vae": True}
        self.native_sd.load_checkpoint_guess_config.return_value = ("model", "embedded CLIP", None, None)
        self.loaders.VAELoader.return_value.load_vae.return_value = ("external VAE",)
        self.loaders.CLIPLoader.return_value.load_clip.return_value = ("external CLIP",)
        with patch.object(self.hub, "model_layout", return_value=layout), patch.object(self.hub, "_loader_options", return_value=options):
            for category, prefix in (("diffusion_models", ""), ("checkpoints", "/checkpoints/")):
                model = self.model(category, "bundle.safetensors")
                data = {"ckpt": prefix + model.name, "auto_components": True, "vae": {"external": True, "vae_name": vae.name}}
                for external_clip in (False, True):
                    with self.subTest(category=category, external_clip=external_clip):
                        data["clip"] = {"type": "stable_diffusion", "external": external_clip, "clip_name_1": encoder.name}
                        selection = json.dumps(data)
                        self.assertIs(cls.VALIDATE_INPUTS(selection), True)
                        expected_clip = "external CLIP" if external_clip else "embedded CLIP"
                        self.assertEqual(cls().load_assets(selection_data=selection)[:3], ("model", expected_clip, "external VAE"))
                        flags = self.native_sd.load_checkpoint_guess_config.call_args.kwargs
                        self.assertEqual((flags["output_clip"], flags["output_vae"]), (not external_clip, False))
                        paths = self.hub._selected_files(self.hub._selection(selection))
                        self.assertIn(str(vae), paths)
                        self.assertEqual(str(encoder) in paths, external_clip)
                        self.loaders.VAELoader.return_value.load_vae.assert_called_with(vae.name)
                data["vae"]["vae_name"] = ""
                self.assertIn("Select a VAE", cls.VALIDATE_INPUTS(json.dumps(data)))
                data["vae"]["vae_name"] = "missing.safetensors"
                self.assertIn("Unknown VAE", cls.VALIDATE_INPUTS(json.dumps(data)))
                data["vae"]["external"] = False
                self.assertIs(cls.VALIDATE_INPUTS(json.dumps(data)), True)

    def test_multi_clip_uses_registered_native_loaders_and_tracks_every_file(self):
        for name in ("UNETLoader", "VAELoader", "CLIPLoader", "DualCLIPLoader"):
            getattr(self.loaders, name).INPUT_TYPES.return_value = {
                "required": {"weight_dtype": (["default"],), "clip_name": ([],), "type": (["sd3", "hidream"],),
                             "vae_name": (["pixel_space"],)}, "optional": {"device": (["default", "cpu"],)}}
        self.loaders.UNETLoader.return_value.load_unet.return_value = ("model",)
        self.loaders.VAELoader.return_value.load_vae.return_value = ("vae",)
        cls = self.hub.CheckpointDiscoveryHub
        for count, family, loader in [(3, "sd3", "TripleCLIPLoader"), (4, "hidream", "QuadrupleCLIPLoader")]:
            self.model("diffusion_models", family + ".safetensors")
            names = [self.model("text_encoders", str(i) + ".safetensors").name for i in range(count)]
            clip = {f"clip_name_{i}": name for i, name in enumerate(names, start=1)}
            selection = dict(ckpt=family + ".safetensors", clip=dict(type=family, **clip), vae={"vae_name": "pixel_space"})
            data = json.dumps(selection)
            self.assertIs(cls.VALIDATE_INPUTS(data), True)
            native = self.loaders.NODE_CLASS_MAPPINGS[loader]
            native.execute.return_value.result = ("combined clip",)
            self.assertEqual(cls().load_assets(selection_data=data), ("model", "combined clip", "vae", selection["ckpt"]))
            native.execute.assert_called_once_with(*names)
            before = cls.IS_CHANGED(data)
            self.model("text_encoders", names[-1], b"file changed")
            self.assertNotEqual(cls.IS_CHANGED(data), before)
            selection["clip"]["device"] = "cpu"
            self.assertIn("default device", cls.VALIDATE_INPUTS(json.dumps(selection)))
            del self.loaders.NODE_CLASS_MAPPINGS[loader]
            self.assertIn(loader, cls.VALIDATE_INPUTS(data))

    async def test_model_settings_follow_model_and_user_without_overwriting_other_profiles(self):
        async def save(name, vae, remember, user="default"):
            self.model("diffusion_models", name)
            state = {"selected_ckpt": name.replace("/", os.sep), "clip": {"type": "flux"}, "vae": {"vae_name": vae}}
            self.data(await self.hub.cdh_set_ui_state(Request({"state": state, "remember": remember}, user=user)))
        await save("A/m.safetensors", "a", True)
        await save("B/m.safetensors", "b", True)
        await save("A/m.safetensors", "workflow only", False)
        await save("A/m.safetensors", "other", True, "other")
        async def profiles(user):
            listing = self.data(await self.hub.cdh_get_checkpoints(Request(user=user)))
            return {c["name"].replace(os.sep, "/"): c["loader_settings"]["vae"]["vae_name"]
                    for c in listing["checkpoints"] if "loader_settings" in c}
        self.assertEqual(await profiles("default"), {"A/m.safetensors": "a", "B/m.safetensors": "b"})
        self.assertEqual(await profiles("other"), {"A/m.safetensors": "other"})

    async def test_homonyms_have_separate_favorites_and_roundtrip_previews(self):
        for cat in ("diffusion_models", "checkpoints"):
            self.model(cat, "cloud+rain.safetensors").with_suffix(".png").write_bytes(b"preview")
        name = "cloud+rain.safetensors"
        ids = {name, "/checkpoints/" + name}
        self.data(await self.hub.cdh_set_favorite(Request({"ckpt_name": name, "fav": True})))
        listing = self.data(await self.hub.cdh_get_checkpoints(Request()))
        self.assertEqual({e["name"] for e in listing["checkpoints"]}, ids)
        for item in listing["checkpoints"]:
            self.assertEqual(item["is_favorite"], item["name"] == name)
            args = {k: values[0] for k, values in parse_qs(urlsplit(item["preview_url"]).query).items()}
            media = await self.hub.cdh_preview(Request(**args))
            self.assertIsInstance(media, web.FileResponse)
            self.assertEqual(media.status, 200)

    async def test_filter_and_paginate_before_preview_lookup(self):
        for i in range(600):
            self.model("diffusion_models", f"Folder/m{i:02}.safetensors")
        fn = self.hub.get_ckpt_preview_asset_info
        with patch.object(self.hub, "get_ckpt_preview_asset_info", wraps=fn) as preview:
            listing = self.data(await self.hub.cdh_get_checkpoints(Request(page="2", per_page="60", folder="Folder")))
        self.assertEqual(len(listing["checkpoints"]), 60)
        self.assertEqual(preview.call_count, 60)
        self.assertEqual(listing["total_pages"], 10)
        self.assertEqual(listing["current_page"], 2)
        self.assertEqual(listing["folders"], ["Folder"])

    async def test_search_filters_full_catalogue_before_sort_pagination_and_previews(self):
        names = [f"Flux/base{i:05}.safetensors" for i in range(10000)]
        target = "Flux/ZZ-Portrait-dev-FP8.safetensors"
        names.extend([target, "Flux/ZZ-Portrait-v2.safetensors", "Other/ZZ-Portrait-dev-FP8.safetensors"])
        self.data(await self.hub.cdh_set_favorite(Request({"ckpt_name": target, "fav": True})))
        def filenames(category):
            return names if category == "diffusion_models" else ["ZZ-Portrait-dev-FP8.safetensors"]

        with patch.object(self.folders, "get_filename_list", side_effect=filenames), patch.object(
            self.hub, "get_ckpt_preview_asset_info", return_value=(None, "none")
        ) as preview:
            listing = self.data(await self.hub.cdh_get_checkpoints(Request(q="  Fp8  portrait  ", per_page=1, page=2)))
            self.assertEqual((listing["current_page"], listing["total_pages"]), (2, 3))
            self.assertEqual(preview.call_count, 1)
            listing = self.data(await self.hub.cdh_get_checkpoints(Request(q="PORTRAIT fp8", favorites_only="1", folder="Flux")))
            self.assertEqual([c["name"] for c in listing["checkpoints"]], [target])
            self.assertIn("Other", listing["folders"])
            empty = self.data(await self.hub.cdh_get_checkpoints(Request(q="missing", page=5, folder="Flux")))
            self.assertEqual((empty["selected_folder"], empty["current_page"], empty["checkpoints"]), ("Flux", 1, []))
            self.assertEqual(preview.call_count, 2)

    async def test_save_requires_confirmation_of_the_current_preset(self):
        async def save(data, **options):
            return await self.hub.cdh_save_preset(Request({"name": "Portrait", "data": data, **options}))
        original = {"ckpt": "A"}
        edited = {"ckpt": "B"}
        other = {"ckpt": "C"}
        self.data(await save(original))
        conflict = await save(edited)
        self.assertEqual(conflict.status, 409)
        self.assertEqual(json.loads(conflict.text)["existing"], original)
        self.assertEqual(self.data(await self.hub.cdh_get_presets(Request()))["Portrait"], original)
        self.data(await save(other, replace=original))
        stale = await save(edited, replace=original)
        self.assertEqual(stale.status, 409)
        self.assertEqual(json.loads(stale.text)["existing"], other)
        self.assertEqual(self.data(await save(edited, replace=other))["presets"]["Portrait"], edited)
        self.data(await self.hub.cdh_delete_preset(Request({"name": "Portrait"})))
        self.assertEqual((await save(other, replace=edited)).status, 404)
        self.assertEqual(self.data(await self.hub.cdh_get_presets(Request())), {})

    async def test_legacy_windows_folder_resolves_to_current_relative_name(self):
        self.model("diffusion_models", "Cloud/model.safetensors")
        self.model("diffusion_models", "Other/model.safetensors")
        self.model("checkpoints", "Cloud/model.safetensors")
        first = self.root / "models" / "unet"
        roots = self.folders.get_folder_paths
        def configured_roots(category):
            paths = roots(category)
            return [str(first), *paths] if category == "diffusion_models" else paths

        with patch.object(self.folders, "get_folder_paths", configured_roots):
            data = self.data(await self.hub.cdh_get_checkpoints(Request(folder=r"..\diffusion_models\Cloud")))
        self.assertEqual(data["selected_folder"], "Cloud")
        self.assertEqual([item["category"] for item in data["checkpoints"]], ["diffusion_models"])

    async def test_rename_collision_keeps_both_presets(self):
        for name in ("Morning", "Evening"):
            self.data(await self.hub.cdh_save_preset(Request({"name":name, "data":{"ckpt":name}})))
        response = await self.hub.cdh_rename_preset(Request({"name":"Morning","new_name":"Evening"}))
        self.assertEqual(response.status, 409)
        expected = {"Morning":{"ckpt":"Morning"}, "Evening":{"ckpt":"Evening"}}
        self.assertEqual(self.data(await self.hub.cdh_get_presets(Request())), expected)
        self.data(await self.hub.cdh_rename_preset(Request({"name":"Morning","new_name":"Day"})))
        self.assertEqual(set(self.data(await self.hub.cdh_get_presets(Request()))), {"Day","Evening"})

    async def test_global_defaults_are_scoped_to_user(self):
        self.data(await self.hub.cdh_set_ui_state(Request({"state":{"selected_ckpt":"A","gallery_on":False}})))
        other = self.data(await self.hub.cdh_get_ui_state(Request(user="other")))
        self.assertNotIn("selected_ckpt", other)
        self.assertEqual(self.data(await self.hub.cdh_get_ui_state(Request()))["selected_ckpt"], "A")

    async def test_legacy_presets_survive_independent_of_original_file(self):
        previous = {"vintage":{"ckpt":"legacy.safetensors"}}
        path = self.legacy / "cdh_presets.json"
        path.write_text(json.dumps(previous), encoding="utf8")
        self.assertEqual(self.data(await self.hub.cdh_get_presets(Request())), previous)
        self.assertEqual(self.data(await self.hub.cdh_get_presets(Request(user="other"))), {})
        path.write_text("{}", encoding="utf8")
        self.assertEqual(self.data(await self.hub.cdh_get_presets(Request())), previous)

    async def test_failed_save_does_not_report_success_or_damage_prior_preset(self):
        self.data(await self.hub.cdh_save_preset(Request({"name":"kept","data":{"ckpt":"A"}})))
        with self.assertLogs(level="ERROR"), patch.object(os, "replace", side_effect=OSError("disk unavailable")):
            reply = await self.hub.cdh_save_preset(Request({"name":"new","data":{"ckpt":"B"}}))
        self.assertGreaterEqual(reply.status, 500)
        self.assertEqual(set(self.data(await self.hub.cdh_get_presets(Request()))), {"kept"})

    async def test_overlapping_sync_preserves_edits_and_replacement_invalidates_hash(self):
        source = self.model("diffusion_models", "sun.safetensors", b"one")
        entered, release = asyncio.Event(), asyncio.Event()
        lookups = []

        async def provider(model_id, path, stamp, digest):
            lookups.append(digest)
            entered.set()
            await release.wait()
            return "https://civitai.com/models/42?modelVersionId=7", {"version_id": 7}, ""

        async def sync():
            return self.data(await self.hub.cdh_sync_civitai(Request({"ckpt_name": source.name})))

        with patch.object(self.hub.civitai, "_fetch_civitai", provider):
            first = asyncio.create_task(sync())
            await asyncio.wait_for(entered.wait(), timeout=5)
            overlapping = asyncio.create_task(sync())
            await asyncio.sleep(0)
            self.data(await self.hub.cdh_update_metadata(Request({
                "ckpt_name": source.name, "download_url": "https://example.org/my-model", "tags": ["custom"],
            })))
            release.set()
            await asyncio.gather(first, overlapping)
            info = self.hub.load_metadata(Request())[source.name]
            self.assertEqual(info["tags"], ["custom"])
            self.assertEqual(info["download_url"], "https://example.org/my-model")
            self.assertEqual(lookups, [hashlib.sha256(b"one").hexdigest()])
            old_time = source.stat().st_mtime_ns
            source.write_bytes(b"two")
            os.utime(source, ns=(old_time, old_time + 1_000_000_000))
            await sync()
            self.assertEqual(lookups[-1], hashlib.sha256(b"two").hexdigest())

    async def test_complete_download_preserves_existing_preview_and_cleans_up_failures(self):
        model = self.model("diffusion_models", "sea.safetensors")
        out = io.BytesIO()
        Image.new("RGB", (2, 2), "green").save(out, format="PNG")
        contents = out.getvalue()
        stamp = self.hub.civitai.file_stamp(model)

        class Download:
            status = 200
            content_type = "image/png"
            content_length = len(contents)

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                pass

            async def iter_chunked(self, size):
                yield self.body

        reply = Download()
        reply.content = reply
        session = SimpleNamespace(get=lambda *args, **kwargs: reply)
        media = {"url": "https://image.civitai.com/test/preview.png", "type": "image"}
        async def download():
            return await self.hub.civitai._save_preview(session, model.name, model, stamp, media)

        reply.body = contents[:10]
        with self.assertRaises(ValueError):
            await download()
        self.assertEqual(list(model.parent.iterdir()), [model])
        reply.body = contents
        await download()
        preview = model.with_suffix(".png")
        self.assertEqual(preview.read_bytes(), contents)
        preview.write_bytes(b"hand-picked thumbnail")
        await download()
        self.assertEqual(preview.read_bytes(), b"hand-picked thumbnail")
        self.assertFalse(list(model.parent.glob("*.tmp")))

    async def test_civitai_recovers_missing_version_cover_and_persists_image_details(self):
        name = os.path.join("Krea 2", "SICK_OLLIE_Krea2_BF16.safetensors")
        model = self.model("diffusion_models", name)
        digest = hashlib.sha256(model.read_bytes()).hexdigest()
        version = {"id": 71, "modelId": 42, "model": {"name": "Sick Ollie"}, "name": "BF16",
                   "baseModel": "Krea 2", "trainedWords": [], "images": []}
        gallery = "https://civitai.com/api/v1/images?modelVersionId=71&limit=6&type=image&withMeta=true"
        image = {"type": "image", "id": 50, "url": "https://image.civitai.red/a/cover.webp",
                 "width": 8, "height": 4, "meta": {"seed": 0, "steps": 14}}
        data = io.BytesIO()
        Image.new("RGB", (8, 4), "red").save(data, format="WEBP")
        requests = []
        class Reply:
            def __init__(self, value=None, body=b"", status=200):
                self.status, self.value, self.body = status, value, body
                self.content_type, self.content_length, self.content = "image/webp", len(body), self
            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def json(self): return self.value
            async def iter_chunked(self, size): yield self.body
        class Session(Reply):
            def get(self, url, **kwargs):
                requests.append(url)
                return {
                    f"https://civitai.com/api/v1/model-versions/by-hash/{digest}": Reply(version),
                    gallery: Reply({"items": [{**image, "url": "https://image.civitai.com/deleted"}, image]}),
                    "https://image.civitai.com/deleted": Reply(status=404),
                    image["url"]: Reply(body=data.getvalue())
                }[url]
        with patch.object(self.hub.civitai.aiohttp, "ClientSession", return_value=Session()):
            res = self.data(await self.hub.cdh_sync_civitai(Request({"ckpt_name": name})))
            self.assertFalse(res["warning"])
            self.assertEqual(res["metadata"]["civitai"]["image"]["seed"], "0")
            self.assertTrue(res["metadata"]["download_url"].endswith("42?modelVersionId=71"))
            self.assertEqual(model.with_suffix(".webp").read_bytes(), data.getvalue())
            self.data(await self.hub.cdh_sync_civitai(Request({"ckpt_name": name})))
            self.assertEqual(requests.count(image["url"]), 1)
        listing = self.data(await self.hub.cdh_get_checkpoints(Request()))
        self.assertEqual(listing["checkpoints"][0]["civitai"], res["metadata"]["civitai"])

    async def test_sync_reports_missing_images_and_can_retrieve_separate_image_metadata(self):
        source = self.model("diffusion_models", "test.safetensors")
        version = {"id": 7, "modelId": 10, "name": "BF16", "images": []}
        with patch.object(self.hub.civitai, "_api_json", AsyncMock(side_effect=[version, {"items": []}])):
            res = self.data(await self.hub.cdh_sync_civitai(Request({"ckpt_name": source.name})))
            self.assertIn("no downloadable preview", res["warning"])
            self.assertEqual(res["metadata"]["civitai"]["version"], "BF16")
            self.assertIsNone(res["metadata"]["preview_url"])
        lookup = AsyncMock(return_value={"items": [{"id": 55, "meta": {"seed": "wrong"}},
                                                   {"id": 8, "meta": {"seed": 123}}]})
        with patch.object(self.hub.civitai, "_api_json", lookup):
            info = await self.hub.civitai._image_info(None, {"id": 8, "width": 90})
            self.assertEqual(info, {"id": 8, "width": 90, "seed": "123"})

    async def test_custom_preview_upload_and_latest_generation_follow_the_output_branch(self):
        name = os.path.join("Krea 2", "SICK_OLLIE_Krea2_BF16.safetensors")
        model = self.model("diffusion_models", name)
        target = Path(str(model) + ".cdh-preview.webp")
        original = model.with_suffix(".jpg")
        original.write_bytes(b"existing preview")
        out = self.root / "output"
        out.mkdir()
        data = io.BytesIO()
        Image.new("RGB", (8, 6), "red").save(data, format="PNG")

        async def upload(content):
            request = Request(ckpt_name=name, source="file")
            async def chunks(size): yield content
            request.content = SimpleNamespace(iter_chunked=chunks)
            return await self.hub.cdh_set_preview(request)

        first = self.data(await upload(data.getvalue()))
        with Image.open(target) as img:
            self.assertEqual(img.size, (8, 6))
        uploaded = target.read_bytes()
        self.assertEqual((await upload(b"broken")).status, 400)
        self.assertEqual(target.read_bytes(), uploaded)
        self.assertEqual(original.read_bytes(), b"existing preview")

        other = "/checkpoints/" + name.replace(os.sep, "/")
        graph = {
            "1": {"class_type": "CheckpointDiscoveryHub", "inputs": {"selection_data": json.dumps({"ckpt": name})}},
            "2": {"class_type": "CheckpointDiscoveryHub", "inputs": {"selection_data": json.dumps({"ckpt": other})}},
            "3": {"class_type": "KSampler", "inputs": {"model": ["1", 0], "latent_image": ["7", 0]}},
            "4": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["2", 2]}},
            "5": {"class_type": "SaveImage", "inputs": {"images": ["4", 0]}},
        }
        def png(file, graph, timestamp):
            meta = PngImagePlugin.PngInfo()
            meta.add_text("prompt", json.dumps(graph))
            Image.new("RGB", (16, 8), "blue").save(out / file, pnginfo=meta)
            os.utime(out / file, (timestamp, timestamp))
        png("older.png", graph, 1000)
        wrong = json.loads(json.dumps(graph))
        wrong["3"]["inputs"]["model"] = ["2", 0]
        png("other.png", wrong, 3000)
        mixed = {**graph, "6": {"class_type": "SaveImage", "inputs": {"images": ["7", 0]}},
                 "7": {"class_type": "LoadImage", "inputs": {}}}
        png("unknown-branch.png", mixed, 4000)
        history = {}
        queue = SimpleNamespace(get_history=lambda: history)
        with patch.object(self.hub.server.PromptServer.instance, "prompt_queue", queue, create=True), \
             patch.object(self.folders, "get_output_directory", return_value=out, create=True), \
             patch.object(self.folders, "get_temp_directory", return_value=self.root / "temp", create=True):
            async def latest(): return await self.hub.cdh_set_preview(Request(ckpt_name=name, source="latest"))
            saved = self.data(await latest())
            self.assertEqual(saved["filename"], "older.png")
            self.assertNotEqual(saved["preview_url"], first["preview_url"])
            history["job"] = {"prompt": [0, "job", mixed], "outputs": {
                "5": {"images": [{"type": "output", "filename": "latest.jpg"}]},
                "6": {"images": [{"type": "output", "filename": "unknown-branch.png"}]}}}
            Image.new("RGB", (7, 9)).save(out / "latest.jpg")
            self.assertEqual(self.data(await latest())["filename"], "latest.jpg")
            with Image.open(target) as img:
                self.assertEqual(img.size, (7, 9))
            (out / "latest.jpg").unlink()
            (out / "older.png").unlink()
            self.assertEqual((await latest()).status, 404)
            self.assertTrue(target.is_file())
            temporary = self.root / "temp"
            temporary.mkdir()
            Image.new("RGB", (11, 12)).save(temporary / "session.png")
            history["job"]["outputs"]["5"]["images"] = [{"type": "temp", "filename": "session.png"}]
            self.assertEqual(self.data(await latest())["filename"], "session.png")
