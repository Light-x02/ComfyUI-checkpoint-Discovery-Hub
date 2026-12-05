import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { getJSON, postJSON } from "./requests.js";

export function createGallery(root, { onSelect, onFolderResolved }) {
    const elGrid = root.querySelector(".cdh-masonry");
    const elEmpty = root.querySelector(".cdh-empty");
    const elSentinel = root.querySelector(".cdh-sentinel");
    const elScroll = root.querySelector(".cdh-scroll");
    const elFolder = root.querySelector(".cdh-folder");
    const elSearch = root.querySelector(".cdh-search");
    const elStatus = root.querySelector(".cdh-status");

    let searchTimer;
    let search = "";
    let pageRequest = null;
    let ioSentinel = null;
    let pinnedModel = "";
    let selectedModel = "";
    let folder = "";
    let favoritesOnly = false;
    let active = false;
    let page = 0;
    let totalPages = 1;
    const displayedModels = new Set();
    const setStatus = (message) => { elStatus.textContent = message; };

    // CSS grid lays out cards in catalogue order. Measure in layout pixels, independent of canvas zoom.
    const cardSizes = new ResizeObserver(entries => {
        for (const entry of entries) {
            const height = entry.borderBoxSize[0].blockSize;
            if (height) entry.target.style.setProperty("--cdh-card-rows", Math.ceil((height + 10) / 4));
        }
    });

    const verticalWheel = (event) => event.deltaY !== 0 && Math.abs(event.deltaY) >= Math.abs(event.deltaX);

    // Nodes 2.0 forwards wheel input to the canvas in capture, before it reaches the widget.
    function keepGalleryWheel(event) {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !verticalWheel(event)) return;
        if (event.composedPath().includes(elScroll) && elScroll.scrollHeight > elScroll.clientHeight) {
            event.stopPropagation();
        }
    }
    const releaseWheel = () => document.removeEventListener("wheel", keepGalleryWheel, true);
    elScroll.addEventListener("pointerenter", () => {
        document.addEventListener("wheel", keepGalleryWheel, { capture: true, passive: true });
    });
    elScroll.addEventListener("pointerleave", releaseWheel);

    // Classic DOM widgets sit beside the canvas, so Ctrl+wheel needs its normal zoom handler.
    elScroll.addEventListener("wheel", (event) => {
        if (!event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !verticalWheel(event)) return;
        if (!app.ui.settings.getSettingValue("Comfy.VueNodes.Enabled")) app.canvas.processMouseWheel(event);
    }, { passive: false });

    const cancelPage = () => {
        clearTimeout(searchTimer);
        pageRequest?.abort();
        pageRequest = null;
        ioSentinel?.disconnect();
        ioSentinel = null;
    };

    const folderLabel = (folder) => {
        const path = folder.replaceAll("\\", "/");
        if (path === "/checkpoints") return "Checkpoints";
        if (path.startsWith("/checkpoints/")) return "Checkpoints / " + path.slice(13);
        return path === "." ? "Diffusion models" : "Diffusion models / " + path;
    };

    const webLink = (value) => {
        try {
            const url = new URL(value);
            return ["https:", "http:"].includes(url.protocol) ? url.href : "";
        } catch {
            return "";
        }
    };

    const missingPreview = (label) => {
        const icon = document.createElement("span");
        icon.className = "cdh-no-preview";
        icon.title = label;
        icon.setAttribute("role", "img");
        icon.setAttribute("aria-label", label);
        return icon;
    };

    const cardMedia = (item) => {
        if (!item.preview_url) return missingPreview("No preview");
        const isVideo = item.preview_type === "video";
        const media = document.createElement(isVideo ? "video" : "img");
        media.className = "cdh-media";
        if (isVideo) {
            media.controls = true;
            media.muted = true;
            media.playsInline = true;
            media.preload = "metadata";
        } else {
            media.loading = "lazy";
            media.alt = "Preview of " + (item.model_name || item.name);
        }
        media.addEventListener("error", () => media.replaceWith(missingPreview("Preview unavailable")), { once: true });
        media.src = api.apiURL(item.preview_url);
        return media;
    };

    const makeCard = (item) => {
        const card = document.createElement("div");
        card.className = "cdh-card";
        card.dataset.ckpt = item.name;
        const modelName = item.model_name || item.name;
        const name = document.createElement("button");
        name.type = "button";
        name.className = "cdh-name";
        const filename = modelName.split(/[\\/]/).pop();
        // Wrap near the middle so the last line can keep the variant and extension.
        const chars = Array.from(filename);
        const middle = Math.ceil(chars.length / 2);
        let split = middle;
        for (let offset = 0; offset < Math.floor(chars.length / 4); offset++) {
            const boundary = [middle + offset, middle - offset].find(i => /[._ -]/.test(chars[i]));
            if (boundary !== undefined) { split = boundary + 1; break; }
        }
        const prefix = document.createElement("span");
        prefix.textContent = chars.slice(0, split).join("");
        const tail = document.createElement("span");
        const suffix = document.createElement("bdi");
        suffix.textContent = chars.slice(split).join("");
        tail.className = "cdh-name-end";
        tail.append(suffix);
        name.append(prefix, tail);
        name.title = item.name;
        name.setAttribute("aria-label", "Select " + item.name);
        const markSelected = (selected) => {
            card.classList.toggle("selected", selected);
            name.setAttribute("aria-pressed", String(selected));
        };
        markSelected(selectedModel === item.name);
        card.addEventListener("click", (event) => {
            if (event.target.closest(".cdh-preview-panel")) return;
            const control = event.target.closest("button, a, video");
            if (control && control !== name) return;
            selectedModel = item.name;
            onSelect(item.name, item.loader_settings, item.layout);
            for (const prev of elGrid.querySelectorAll(".cdh-card.selected")) {
                prev.classList.remove("selected");
                prev.querySelector(".cdh-name").setAttribute("aria-pressed", "false");
            }
            markSelected(true);
        });

        const open = document.createElement("a");
        open.className = "cdh-open";
        open.target = "_blank";
        open.rel = "noopener noreferrer";
        open.textContent = "↗";
        open.title = "Open model link";
        open.setAttribute("aria-label", "Open link for " + modelName);
        const setLink = (value) => {
            item.download_url = webLink(value);
            open.hidden = !item.download_url;
            if (item.download_url) open.href = item.download_url;
            else open.removeAttribute("href");
        };
        setLink(item.download_url);

        const actionButton = (className, label, symbol, action) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = className;
            btn.title = label;
            btn.setAttribute("aria-label", label + " · " + modelName);
            btn.textContent = symbol;
            btn.addEventListener("click", async (event) => {
                event.stopPropagation();
                if (btn.disabled || !active) return;
                btn.disabled = true;
                try {
                    await action(btn);
                } catch (err) {
                    if (active && elGrid.contains(card)) setStatus(label + ": " + err.message);
                } finally {
                    btn.disabled = false;
                }
            });
            return btn;
        };

        const mediaWrap = document.createElement("div");
        mediaWrap.className = "cdh-media-wrap";
        const sync = actionButton("cdh-card-btn cdh-sync", "Sync with Civitai", "☁", async () => {
            edit.disabled = choose.disabled = latest.disabled = true;
            sync.classList.add("loading");
            setStatus("Looking up " + filename + " on Civitai…");
            try {
                const res = await postJSON("/localckptgallery/sync_civitai", { ckpt_name: item.name }, { timeoutMs: null });
                if (!active || !elGrid.contains(card)) return;
                Object.assign(item, res.metadata);
                mediaWrap.replaceChildren(cardMedia(item));
                setLink(item.download_url);
                showInfo();
                setStatus(res.warning || "Synced " + modelName);
            } finally {
                edit.disabled = choose.disabled = latest.disabled = false;
                sync.classList.remove("loading");
            }
        });
        const edit = actionButton("cdh-card-btn cdh-edit", "Edit download URL", "✎", async () => {
            const input = prompt("Download URL:", item.download_url);
            if (input === null) return;
            const value = input.trim();
            if (value && !webLink(value)) throw new Error("Enter an HTTP or HTTPS URL.");
            sync.disabled = true;
            try {
                await postJSON("/localckptgallery/update_metadata", { ckpt_name: item.name, download_url: value });
                setLink(value);
            } finally {
                sync.disabled = false;
            }
        });
        mediaWrap.append(cardMedia(item));

        const panel = document.createElement("section");
        panel.className = "cdh-preview-panel";
        panel.hidden = true;
        const details = document.createElement("dl");
        const showInfo = () => {
            details.replaceChildren();
            const info = item.civitai || {};
            const image = info.image || {};
            for (const [label, value] of [
                ["Model", info.model], ["Version", info.version], ["Base model", info.base_model],
                ["Trigger words", Array.isArray(info.trained_words) ? info.trained_words.join(", ") : ""],
                ["Civitai image", [image.id && "#" + image.id, image.width && image.height && image.width + " × " + image.height].filter(Boolean).join(" · ")],
                ["Prompt", image.prompt], ["Negative prompt", image.negativePrompt], ["Sampler", image.sampler],
                ["Steps", image.steps], ["CFG", image.cfgScale], ["Seed", image.seed],
            ]) {
                if (!value) continue;
                const term = document.createElement("dt");
                const description = document.createElement("dd");
                term.textContent = label;
                description.textContent = value;
                details.append(term, description);
            }
            details.hidden = !details.childElementCount;
        };
        showInfo();
        const preview = actionButton("cdh-card-btn", "Preview and model info", "▧", () => {
            panel.hidden = !panel.hidden;
            preview.setAttribute("aria-expanded", String(!panel.hidden));
        });
        preview.setAttribute("aria-expanded", "false");
        const fileInput = document.createElement("input");
        fileInput.type = "file";
        fileInput.accept = "image/png,image/jpeg,image/webp,image/gif,image/avif";
        fileInput.hidden = true;
        const savePreview = async (file) => {
            choose.disabled = latest.disabled = sync.disabled = edit.disabled = true;
            try {
                const query = new URLSearchParams({ ckpt_name: item.name, source: file ? "file" : "latest" });
                setStatus(file ? "Saving preview…" : "Looking for the latest image generated with " + filename + "…");
                const res = await getJSON("/localckptgallery/set_preview?" + query, {
                    method: "POST", body: file, timeoutMs: null,
                });
                if (!active || !elGrid.contains(card)) return;
                Object.assign(item, res);
                mediaWrap.replaceChildren(cardMedia(item));
                setStatus("Preview saved · " + (file?.name || res.filename));
            } finally {
                choose.disabled = latest.disabled = sync.disabled = edit.disabled = false;
            }
        };
        const choose = actionButton("cdh-btn", "Choose image from computer", "Choose image…", () => fileInput.click());
        const latest = actionButton("cdh-btn", "Use latest generated image", "Use latest generation", () => savePreview(null));
        fileInput.addEventListener("change", async () => {
            const file = fileInput.files[0];
            fileInput.value = "";
            if (!file) return;
            try { await savePreview(file); }
            catch (err) { if (active && elGrid.contains(card)) setStatus(err.message); }
        });
        panel.append(choose, latest, fileInput, details);

        const meta = document.createElement("div");
        meta.className = "cdh-meta";
        const star = actionButton("cdh-star", "Toggle favorite", "", async () => {
            const fav = !item.is_favorite;
            await postJSON("/localckptgallery/set_favorite", { ckpt_name: item.name, fav });
            if (!active || !elGrid.contains(card)) return;
            item.is_favorite = fav;
            showFavorite();
            if (favoritesOnly && !fav) await refresh();
        });
        const showFavorite = () => {
            star.classList.toggle("on", !!item.is_favorite);
            star.setAttribute("aria-pressed", String(!!item.is_favorite));
            star.textContent = item.is_favorite ? "★" : "☆";
        };
        showFavorite();
        const folder = document.createElement("span");
        folder.className = "cdh-chip";
        const folderPath = (item.folder || ".").replaceAll("\\", "/");
        folder.title = folderLabel(folderPath);
        folder.textContent = folderPath === "." || folderPath === "/checkpoints"
            ? folder.title : folderPath.split("/").pop();
        meta.append(folder, sync, preview, edit, star, open);
        card.append(mediaWrap, name, meta, panel);
        return card;
    };

    const loadPage = async (next = false) => {
        if (!active || pageRequest || (next && page >= totalPages)) return;
        const request = new AbortController();
        pageRequest = request;
        const query = new URLSearchParams({
            folder,
            page: String(next ? page + 1 : 1),
            per_page: "60",
            q: search,
            selected_ckpt: pinnedModel,
            favorites_only: favoritesOnly ? "1" : "0",
        });
        setStatus("Loading…");
        try {
            const data = await getJSON("/localckptgallery/get_checkpoints?" + query, { signal: request.signal });
            if (request !== pageRequest || !active) return;
            if (!next) {
                if (typeof data.selected_folder === "string" && data.selected_folder !== folder) {
                    folder = data.selected_folder;
                    onFolderResolved(folder);
                }
                elFolder.replaceChildren(new Option("All Folders", ""));
                const folders = data.folders || [];
                for (const value of folders) elFolder.add(new Option(folderLabel(value), value));
                if (folder && !folders.includes(folder)) {
                    elFolder.add(new Option(folderLabel(folder), folder));
                }
                elFolder.value = folder;
            }
            const fragment = document.createDocumentFragment();
            for (const item of data.checkpoints || []) {
                if (displayedModels.has(item.name)) continue;
                const card = makeCard(item);
                cardSizes.observe(card, { box: "border-box" });
                fragment.append(card);
                displayedModels.add(item.name);
            }
            elGrid.append(fragment);
            elEmpty.classList.toggle("cdh-hidden", displayedModels.size > 0);
            page = data.current_page;
            totalPages = data.total_pages;
            setStatus("Page " + page + "/" + totalPages);
            if (page < totalPages) {
                ioSentinel?.disconnect();
                ioSentinel = new IntersectionObserver((entries, observer) => {
                    if (observer === ioSentinel && entries.some(entry => entry.isIntersecting)) loadPage(true);
                }, { root: elScroll, rootMargin: "900px" });
                ioSentinel.observe(elSentinel);
            } else {
                ioSentinel?.disconnect();
                ioSentinel = null;
            }
        } catch (err) {
            if (request !== pageRequest || !active) return;
            ioSentinel?.disconnect();
            setStatus("Gallery: " + err.message + " ");
            const retry = document.createElement("button");
            retry.type = "button";
            retry.className = "cdh-btn";
            retry.textContent = "Retry";
            retry.onclick = () => next ? loadPage(true) : refresh();
            elStatus.append(retry);
        } finally {
            if (pageRequest === request) pageRequest = null;
        }
    };

    const refresh = (debounce = false) => {
        cancelPage();
        search = elSearch.value.trim();
        pinnedModel = selectedModel;
        page = 0;
        totalPages = 1;
        cardSizes.disconnect();
        displayedModels.clear();
        elGrid.replaceChildren();
        elEmpty.classList.add("cdh-hidden");
        elScroll.scrollTop = 0;
        if (!active) return;
        if (debounce) {
            setStatus("Searching…");
            searchTimer = setTimeout(loadPage, 180);
            return;
        }
        return loadPage();
    };

    elSearch.addEventListener("input", () => {
        if (elSearch.value.trim() !== search) refresh(true);
    });

    function reload({ selectedCkpt, folder: filter, favoritesOnly: onlyFavorites, galleryOn }) {
        active = galleryOn;
        selectedModel = selectedCkpt;
        folder = filter;
        favoritesOnly = onlyFavorites;
        return refresh();
    }

    function cancel() {
        active = false;
        releaseWheel();
        cardSizes.disconnect();
        cancelPage();
    }

    return { reload, cancel, setStatus };
}
