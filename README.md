⭐ **Give a star, it shines and keeps us motivated! ✨**

# 🔬 ComfyUI-Checkpoint-Discovery-Hub

![ComfyUI](https://img.shields.io/badge/ComfyUI-custom%20nodes-5a67d8)
![License: MIT](https://img.shields.io/badge/License-MIT-green)
![Status](https://img.shields.io/badge/status-active-brightgreen)

[☕ Support on Ko-fi](https://ko-fi.com/light_x02)

> Browse and manage your **checkpoints** directly inside **ComfyUI**. Discover models, sync metadata with **Civitai**, create presets, mark favorites, and filter by folders — all in a modern and responsive interface.

- **GitHub**: [https://github.com/Light-x02/ComfyUI-checkpoint-Discovery-Hub](https://github.com/Light-x02/ComfyUI-checkpoint-Discovery-Hub)
- **Node name in ComfyUI**: **Checkpoint Discovery Hub**

![Checkpoint Discovery Hub showing the model gallery and external CLIP and VAE controls](assets/468786786.png)

## Changelog

### 2026-12-06 | Civitai sync and custom checkpoint previews

- **Sync with Civitai** links to the exact model version identified by the file's SHA-256. If a cover is missing or unreadable, the Hub tries other images from that version and reports when none are available.
- Open **Preview and model info** on a card to see the model name, version, base model, trigger words, and available generation details for the Civitai image.
- **Choose image…** sets a thumbnail from your computer. **Use latest generation** finds an output or session preview generated with that checkpoint. After a restart, saved PNGs with an identifiable workflow can still be matched. The Hub keeps custom thumbnails when syncing again.

### 1.1.0 | ComfyUI Nodes 2.0 (V2) support and automatic model setup

#### ComfyUI Nodes 2.0 and the classic canvas

- The Hub works in both **ComfyUI Nodes 2.0 (V2)** and the classic canvas. Hover over a card and use the mouse wheel to scroll the gallery immediately. **Ctrl + wheel** zooms the workflow. Moving the pointer outside the gallery restores the usual canvas controls.
- Each Hub remembers its size, position, selected model, and loader settings when you reopen a workflow. Scrolling, filtering, or loading more previews preserves the dimensions you set, including in workflows with multiple Hubs.

#### Model detection and component selection

- Browse bundled checkpoints and standalone diffusion models in the configured `checkpoints` and `diffusion_models` folders, including `unet`. The Hub reads safetensors headers to identify the architecture and embedded components. For example, a full Pony XL checkpoint uses its SDXL CLIP-L, CLIP-G, and VAE even when stored under `diffusion_models`.
- For separate components, the Hub uses the detected architecture and installed ComfyUI workflow templates to select matching local files. It distinguishes FLUX.2 Klein 4B from 9B, lists available alternatives, and identifies missing components. **Auto-select** reapplies the detected configuration.
- **Use external CLIP** and **Use external VAE** work independently. Choose your own text encoders, a different VAE, or both. Clear either checkbox to restore that component from the checkpoint. The Hub remembers these choices per model and saves them in workflows and presets.
- SD3 supports three text encoders and HiDream-I1 supports four when their native ComfyUI loaders are available. Unknown split models can be configured manually.

#### Gallery, presets, and Civitai

- The redesigned toolbar separates **Models** and **Presets**. Search by model or variant name across the entire library and combine the results with folder and favorites filters.
- Mixed-size previews fit together more closely. Missing or broken previews use compact cards. Interrupted gallery loads can be retried without duplicating cards, and stale search results no longer replace a newer query.
- Each ComfyUI user has separate presets, favorites, defaults, and Civitai metadata. The default profile imports existing extension data on first use. Saving over a preset asks for confirmation.
- Models with identical filenames in different locations keep separate previews, favorites, and loader settings. Civitai sync preserves the existing preview if a download fails.

#### Testing

- **46 automated tests passed**, including 26 browser tests covering the classic canvas and Nodes 2.0. Image generation was verified on an RTX 5080 with Pony XL, Z-Image Turbo, and FLUX, including FLUX with an external VAE and either embedded or external text encoders.

<details>
<summary>Earlier changes</summary>

11/10/25:

Change: Unified UI state storage — replaced per-node cdh_ui_state.json entries (e.g. "-1_579", "-1") with a single global object.
This improvement can fix incorrect persistence of the last settings when multiple Checkpoint Discovery Hub nodes were present, which could cause conflicts.

Migration/Cleanup: Auto-detect old map-based UI state; pick the most recent valid state and rewrite the file to the new flat format (auto-clean).

JS alignment:

LocalStorage key normalized (no node.id),

/set_ui_state no longer sends node_id / gallery_id,

/get_ui_state called without params — now consumes the global state.

Fix: Corrected VAELoader.vae_list() TAESD F1 encoder/decoder flag mapping so taef1 appears when both files exist.

Backward-compat: Old files are still read once and transparently migrated.

</details>

---

## ✨ Main Features

- **Model browser**: browse ComfyUI’s configured diffusion model and checkpoint folders.
- **Presets system**: save, rename, and reapply model setups instantly.
- **Favorites**: mark and filter only your starred checkpoints.
- **Civitai sync**: fetch metadata and preview images directly from Civitai.
- The Hub remembers loader settings for each model in your ComfyUI user profile. Opening a workflow or applying a preset uses the settings saved with it.
- Selecting a model inspects its safetensors header and reuses embedded text encoders and VAEs. For separate components, the Hub matches the detected architecture or an installed ComfyUI workflow template to local files. When multiple versions match, it selects one and lists the alternatives. Missing components appear in the toolbar.
- SD3 and HiDream-I1 support three and four encoders respectively when their native ComfyUI loaders are available. These loaders use ComfyUI’s default device.
- **Smart UI restore**: automatically remembers all selections after restart.
- **Modern design**: adaptive layout, quick access buttons, dark-themed interface.

---

## 🧩 Installation

### Method 1: Via ComfyUI Manager
1. Open **ComfyUI Manager**.
2. Go to **Custom Nodes**.
3. Search for **"ComfyUI-checkpoint-Discovery-Hub"** and install.
4. **Restart ComfyUI** to load the node.

### Method 2: Manual Installation
```bash
git clone https://github.com/Light-x02/ComfyUI-checkpoint-Discovery-Hub.git
```
Restart ComfyUI after cloning.

---

## 🚀 Usage

Outputs:
- **MODEL**, **CLIP** and **VAE** supply the components of the selected configuration.
- **model_name** returns the model's relative filename, including its subfolder.

Click a model card in `checkpoints` or `diffusion_models` (including `unet`). A bundled Pony XL checkpoint uses its embedded SDXL encoders and VAE in either folder. Enable **Use external CLIP** to select your text encoders or **Use external VAE** to select a VAE. You can enable both together. Clear either checkbox to restore that component from the checkpoint. Workflows and presets remember both choices. For split models, check the selected components in the toolbar. Use **Auto-select** to replace a saved choice with the detected configuration. Unknown split models can be configured manually.

Each Hub stores its selection inside the workflow. A newly added Hub can start with the most recent settings for the current user.

### Toolbar Controls
- **Folder** filters by model directory. **Search models** matches words anywhere in the filename across all pages and can be combined with Folder and Favorites.
- **UNet dtype / CLIP type / Device**: quick model configuration.
- **Presets** lets you load a saved setup or use **Save as…**. When a name already exists, choose **Replace** or **Choose another name**.
- **Favorites**: toggle starred checkpoints.
- For a bundled checkpoint, enable **Use external CLIP** or **Use external VAE** to show the corresponding file selectors.
- **Gallery ON/OFF** shows or hides the previews. Drag the node corner to resize it. The workflow saves each node’s size and position.

---

## 💾 Presets

- Save any setup (checkpoint, dtype, CLIP, VAE).
- Rename or clear your active preset.
- The last used preset is remembered between sessions.

---

## 🖼️ Civitai Integration

- **Sync with Civitai** looks up the exact file by SHA-256, saves the model and version details, and tries other images from that version if the first preview is unavailable.
- Open **Preview and model info** on a card to see the Civitai details, including image dimensions and generation settings when available.
- **Choose image…** uses an image from your computer. **Use latest generation** finds the newest saved output or session preview attributable to that model. After a restart it can also identify saved PNGs from their embedded workflows. Both actions save a separate thumbnail next to the model and preserve the original image.
- **Open ↗**: directly open the Civitai page after syncing.

---

## Compatibility

The gallery supports the classic canvas and Nodes 2.0. Older workflows that identify a diffusion model by its filename keep using that model.

Compatible with the extension [ComfyUI-ImageMetadataExtension](https://github.com/edelvarden/ComfyUI-ImageMetadataExtension). This integration ensures metadata compatibility with **Civitai**, allowing details such as model to be correctly captured and displayed on the Civitai platform.

---

## ❤️ Credits

Created by [Light-x02](https://github.com/Light-x02)

> ⭐ Give a star if you like this project — it really helps and keeps the motivation high!

[☕ Support development on Ko-fi](https://ko-fi.com/light_x02)

