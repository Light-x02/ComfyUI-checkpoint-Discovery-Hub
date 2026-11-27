// Developed by Light-x02
// https://github.com/Light-x02/ComfyUI-checkpoint-Discovery-Hub

import { app } from "../../scripts/app.js";
import { getJSON, postJSON } from "./requests.js";
import { loaderProfile } from "./loaderProfiles.js";
import { createGallery } from "./gallery.js";

const stylesheet = document.createElement("link");
stylesheet.rel = "stylesheet";
stylesheet.href = new URL("./hub.css", import.meta.url).href;
document.head.append(stylesheet);

(function () {

    // ======================================================================
    // [CDH] Constantes
    // ======================================================================
    const EXT_NAME = "CheckpointDiscoveryHub.UI";
    const TARGET_CLASS = "CheckpointDiscoveryHub";

    // ======================================================================
    // [CDH] Utilitaires
    // ======================================================================
    const editedProfiles = new Map();
    let savingDefaults = Promise.resolve();

    app.registerExtension({
        name: EXT_NAME,

        // --------------------------------------------------------------
        // [CDH] Hooks de définition du nœud
        // --------------------------------------------------------------
        beforeRegisterNodeDef(nodeType, nodeData) {
            const comfyClass = (nodeType?.comfyClass || nodeData?.name || "").toString();
            if (comfyClass !== TARGET_CLASS) return;

            const _onNodeCreated = nodeType.prototype.onNodeCreated;
            nodeType.prototype.onNodeCreated = function () {
                const r = _onNodeCreated?.apply(this, arguments);
                const node = this;

                node.properties ||= {};
                if (!node.properties.__cdh?.colored_once) {
                    node.color = "#000000";
                    node.bgcolor = "#0b0b0b";
                    node.boxcolor = "#1e1e1e";
                    node.title_color = "#ffffff";
                }
                const selectionWidget = node.widgets.find(w => w.name === "selection_data");
                selectionWidget.hidden = true;
                let disposed = false;
                let configured = false;
                let ready = false;
                let initRequest;

                const uid = `cdh-${Math.random().toString(36).slice(2, 9)}`;
                const root = document.createElement("div");
                root.id = uid;
                root.className = "cdh-widget";
                root.inert = true;
                root.innerHTML = `
<div class="cdh-root">
  <div class="cdh-header">
    <div class="cdh-bar">
      <div class="cdh-brand"><span class="cdh-mark" aria-hidden="true"><i></i><i></i><i></i></span>Checkpoint Discovery Hub</div>
      <div class="cdh-tabs" role="tablist" aria-label="Checkpoint settings">
        <button type="button" id="${uid}-models-tab" role="tab" aria-controls="${uid}-models" aria-selected="true">Models</button>
        <button type="button" id="${uid}-presets-tab" role="tab" aria-controls="${uid}-presets" aria-selected="false" tabindex="-1">Presets</button>
      </div>
      <div class="cdh-actions">
        <button type="button" class="cdh-btn cdh-auto" title="Select installed components for this model" hidden>Auto-select</button>
        <button type="button" class="cdh-btn cdh-favonly" aria-pressed="false">Favorites</button>
        <button type="button" class="cdh-btn cdh-toggle" aria-controls="${uid}-gallery">Gallery: ON</button>
      </div>
    </div>
    <div id="${uid}-models" class="cdh-fields" role="tabpanel" aria-labelledby="${uid}-models-tab">
      <div class="cdh-field">
        <label for="${uid}-folder">Folder</label>
        <select id="${uid}-folder" class="cdh-select cdh-folder"><option value="">All Folders</option></select>
      </div>
      <div class="cdh-field">
        <label for="${uid}-search">Search models</label>
        <input type="search" id="${uid}-search" class="cdh-input cdh-search" placeholder="Name or variant" autocomplete="off">
      </div>
      <div class="cdh-field">
        <label for="${uid}-dtype">UNet dtype</label>
        <select id="${uid}-dtype" class="cdh-select cdh-dtype">
          <option value="default">default</option>
          <option value="fp8_e4m3fn">fp8_e4m3fn</option>
          <option value="fp8_e4m3fn_fast">fp8_e4m3fn_fast</option>
          <option value="fp8_e5m2">fp8_e5m2</option>
        </select>
      </div>
      <div class="cdh-field">
        <label for="${uid}-cliptype">CLIP type</label>
        <select id="${uid}-cliptype" class="cdh-select cdh-cliptype"></select>
      </div>
      <div class="cdh-field">
        <label for="${uid}-device">Device</label>
        <select id="${uid}-device" class="cdh-select cdh-device">
          <option value="default">default</option>
          <option value="cpu">cpu</option>
        </select>
      </div>
      ${[1, 2, 3, 4].map(i => `<div class="cdh-field" ${i > 2 ? "hidden" : ""}>
        <label for="${uid}-clip${i}">CLIP ${i}</label>
        <select id="${uid}-clip${i}" class="cdh-select cdh-clip${i}"></select>
      </div>`).join("")}
      <div class="cdh-field">
        <label for="${uid}-vae">VAE</label>
        <select id="${uid}-vae" class="cdh-select cdh-vae"></select>
      </div>
      <div class="cdh-component-status" hidden>
        <span class="cdh-bundled-info" hidden></span>
        <label class="cdh-component-source" hidden><input type="checkbox" class="cdh-external-clip">Use external CLIP</label>
        <label class="cdh-component-source" hidden><input type="checkbox" class="cdh-external-vae">Use external VAE</label>
        <span class="cdh-loader-hint" role="status" hidden></span>
      </div>
    </div>
    <div id="${uid}-presets" class="cdh-presets" role="tabpanel" aria-labelledby="${uid}-presets-tab" hidden>
      <div class="cdh-preset-toolbar">
        <span class="cdh-active-preset">Active preset <b class="cdh-active-preset-label">None</b></span>
        <button type="button" class="cdh-btn cdh-save">Save as…</button>
        <button type="button" class="cdh-btn cdh-preset-rename" title="Rename active preset">Rename</button>
        <button type="button" class="cdh-btn cdh-preset-clear" title="Deselect active preset">Deselect</button>
      </div>
      <form class="cdh-save-form" hidden>
        <label for="${uid}-preset-name">Preset name</label>
        <input class="cdh-input cdh-preset-name" id="${uid}-preset-name" required autocomplete="off">
        <span role="status" class="cdh-save-message"></span>
        <button type="submit" class="cdh-btn cdh-submit">Save</button>
        <button type="button" class="cdh-btn cdh-other-name" hidden>Choose another name</button>
        <button type="button" class="cdh-btn cdh-cancel-save">Cancel</button>
      </form>
      <div class="cdh-preset-list" aria-label="Saved presets"></div>
    </div>
  </div>
  <div class="cdh-scroll" id="${uid}-gallery">
    <div class="cdh-masonry"></div>
    <div class="cdh-empty cdh-hidden">No models match this view.</div>
    <div class="cdh-sentinel"></div>
  </div>
  <div class="cdh-foot">
    <span class="cdh-selection">Selected <b class="cdh-selected-chip-label">None</b></span>
    <span class="cdh-status" role="status" aria-live="polite"></span>
  </div>
</div>
`;
                const galleryWidget = node.addDOMWidget("cdh_gallery", "div", root, { serialize: false,
                    getMinHeight: () => 100,
                });
                galleryWidget.serialize = false;
                node.size = [820, 620];


                // -------------------------
                // SECTION: Références DOM
                // -------------------------
                const $ = (s) => root.querySelector(s);

                const elFolder = $(".cdh-folder");
                const bundledInfo = $(".cdh-bundled-info");
                const externalClip = $(".cdh-external-clip");
                const externalVae = $(".cdh-external-vae");
                const autoSelect = $(".cdh-auto");
                const elDType = $(".cdh-dtype");
                const elClipType = $(".cdh-cliptype");
                const elDevice = $(".cdh-device");
                const clipFields = [1, 2, 3, 4].map(i => $(".cdh-clip" + i));
                const loaderHint = $(".cdh-loader-hint");
                const elVAE = $(".cdh-vae");

                const elSave = $(".cdh-save");
                const presetList = $(".cdh-preset-list");

                const elToggle = $(".cdh-toggle");
                const elFavOnly = $(".cdh-favonly");
                const elSelChip = $(".cdh-selected-chip-label");

                const elActivePresetLbl = $(".cdh-active-preset-label");
                const btnPresetRename = $(".cdh-preset-rename");
                const btnPresetClear = $(".cdh-preset-clear");

                const elScroll = root.querySelector(".cdh-scroll");

                // -------------------------
                // SECTION: État
                // -------------------------
                const freshState = () => ({
                    galleryOn: true, folder: "", favoritesOnly: false, activePreset: "",
                    selectedCkpt: "", dtype: "default", clipType: "flux", clipDevice: "default",
                    clip1: "", clip2: "", clip3: "", clip4: "", vae: "",
                });
                let state = freshState();
                let loaderOptions = {};
                let detectedLayout = null;
                const hasEmbedded = key => detectedLayout && state.autoComponents
                    ? detectedLayout[key] : state.selectedCkpt.startsWith("/checkpoints/") && !detectedLayout?.family;
                const embedded = key => hasEmbedded(key) && !(key === "clip" ? state.externalClip : state.externalVae);
                const isBundled = () => embedded("clip") && embedded("vae");

                const selectionPayload = () => ({
                    ckpt: state.selectedCkpt, weight_dtype: state.dtype,
                    ...(state.autoComponents ? { auto_components: true } : {}),
                    clip: { type: state.clipType, device: state.clipDevice,
                        ...(state.externalClip !== undefined ? { external: state.externalClip } : {}),
                        clip_name_1: state.clip1, clip_name_2: state.clip2,
                        ...(state.clip3 && state.clip3 !== "None" ? { clip_name_3: state.clip3 } : {}),
                        ...(state.clip4 && state.clip4 !== "None" ? { clip_name_4: state.clip4 } : {}) },
                    vae: { vae_name: state.vae, ...(state.externalVae !== undefined ? { external: state.externalVae } : {}) },
                });
                const applySelection = (selection) => {
                    if (state.selectedCkpt !== selection.ckpt) detectedLayout = null;
                    state.selectedCkpt = selection.ckpt ?? "";
                    state.autoComponents = selection.auto_components ?? (state.selectedCkpt.startsWith("/checkpoints/") || !selection.clip?.clip_name_1 || selection.clip?.clip_name_1 === "None");
                    state.externalClip = selection.clip?.external;
                    state.externalVae = selection.vae?.external;
                    state.dtype = selection.weight_dtype || "default";
                    state.clipType = selection.clip?.type ?? (state.selectedCkpt ? "" : "flux");
                    if (/^(flux\s*[/_]\s*sd3|sd3\s*\/\s*flux)$/i.test(state.clipType)) state.clipType = "flux";
                    state.clipDevice = selection.clip?.device || "default";
                    state.clip1 = selection.clip?.clip_name_1 ?? "";
                    state.clip2 = selection.clip?.clip_name_2 ?? "";
                    state.clip3 = selection.clip?.clip_name_3 ?? "";
                    state.clip4 = selection.clip?.clip_name_4 ?? "";
                    state.vae = selection.vae?.vae_name ?? "";
                };
                const preferences = () => {
                    const { ckpt, ...loaders } = selectionPayload();
                    return { ...loaders, selected_ckpt: ckpt, gallery_on: state.galleryOn,
                        folder: state.folder, favorites_only: state.favoritesOnly, active_preset: state.activePreset };
                };
                const applyPreferences = (p) => {
                    applySelection({ ...p, ckpt: p.selected_ckpt });
                    state.galleryOn = p.gallery_on ?? true;
                    state.folder = (p.folder || "").replaceAll("\\", "/");
                    state.favoritesOnly = p.favorites_only ?? p.state?.favoritesOnly ?? false;
                    state.activePreset = p.active_preset ?? p.state?.activePreset ?? "";
                };
                const syncNode = () => {
                    selectionWidget.value = JSON.stringify(selectionPayload());
                    node.properties.__cdh = { ...preferences(), selection_data: selectionWidget.value, colored_once: true };
                    node.setDirtyCanvas(true, true);
                };
                const commitSelection = (remember = false) => {
                    syncNode();
                    const body = { state: preferences() };
                    if (remember && state.selectedCkpt) {
                        const { ckpt, ...settings } = selectionPayload();
                        editedProfiles.set(ckpt, settings);
                        body.remember = true;
                    }
                    savingDefaults = savingDefaults.then(() => postJSON("/localckptgallery/set_ui_state", body))
                        .catch(error => { if (!disposed) gallery.setStatus(`Could not save defaults: ${error.message}`); });
                };

                // [CDH] Presets  ---------------------------------------------------
                // ==================================================================
                const tabs = [...root.querySelectorAll('[role="tab"]')];
                const panels = [...root.querySelectorAll('[role="tabpanel"]')];
                let presetListRevision = 0;

                const updateActivePresetUI = () => {
                    elActivePresetLbl.textContent = state.activePreset || "None";
                    elActivePresetLbl.title = state.activePreset;
                    btnPresetRename.disabled = btnPresetClear.disabled = !state.activePreset;
                    presetList.querySelectorAll(".cdh-preset-row").forEach(row => {
                        row.classList.toggle("active", row.dataset.name === state.activePreset);
                    });
                };
                const setActivePreset = (name, remember = false) => {
                    state.activePreset = name;
                    updateActivePresetUI();
                    commitSelection(remember);
                };

                const mutatePreset = async (button, action, body, onSaved) => {
                    button.disabled = true;
                    try {
                        const result = await postJSON(`/localckptgallery/${action}_preset`, body);
                        if (disposed) return;
                        ++presetListRevision;
                        onSaved();
                        renderPresets(result.presets);
                    } catch (err) {
                        if (!disposed) gallery.setStatus(`Preset ${action} failed: ${err.message}`);
                    } finally {
                        button.disabled = false;
                        updateActivePresetUI();
                    }
                };

                const renderPresets = (presets) => {
                    presetList.replaceChildren();
                    for (const [name, data] of Object.entries(presets)) {
                        const row = document.createElement("div");
                        row.className = "cdh-preset-row";
                        row.dataset.name = name;

                        const load = document.createElement("button");
                        load.type = "button";
                        load.textContent = name;
                        load.className = "cdh-preset-load";
                        load.addEventListener("click", () => {
                            if (typeof data?.ckpt !== "string" || !data.ckpt) {
                                gallery.setStatus(`Preset "${name}" has no model selection.`);
                                return;
                            }
                            applySelection(data);
                            refreshLayout();
                            syncControls();
                            setActivePreset(name, true);
                            activateTab(0);
                            tabs[0].focus();
                            gallery.reload(state);
                        });

                        const del = document.createElement("button");
                        del.type = "button";
                        del.textContent = "×";
                        del.title = `Delete preset "${name}"`;
                        del.setAttribute("aria-label", del.title);
                        del.className = "cdh-btn";
                        del.classList.add("cdh-preset-delete");
                        del.addEventListener("click", () => {
                            if (!confirm(`Delete preset "${name}"?`)) return;
                            mutatePreset(del, "delete", { name }, () => {
                                if (state.activePreset === name) setActivePreset("");
                                gallery.setStatus(`Deleted preset "${name}".`);
                                elSave.focus();
                            });
                        });
                        row.append(load, del);
                        presetList.append(row);
                    }
                    if (!presetList.childElementCount) {
                        const empty = document.createElement("div");
                        empty.textContent = "No saved presets.";
                        empty.className = "cdh-preset-empty";
                        presetList.append(empty);
                    }
                    updateActivePresetUI();
                };

                const loadPresets = async () => {
                    const revision = ++presetListRevision;
                    try {
                        const presets = await getJSON("/localckptgallery/get_presets");
                        if (!disposed && revision === presetListRevision) renderPresets(presets);
                    } catch (err) {
                        if (!disposed && revision === presetListRevision) {
                            gallery.setStatus(`Could not load presets: ${err.message}`);
                        }
                    }
                };

                function activateTab(index) {
                    tabs.forEach((tab, i) => {
                        tab.setAttribute("aria-selected", String(i === index));
                        tab.tabIndex = i === index ? 0 : -1;
                        panels[i].hidden = i !== index;
                    });
                    if (index === 1) loadPresets();
                    else closeSaveForm();
                }

                tabs.forEach((tab, index) => {
                    tab.addEventListener("click", () => activateTab(index));
                    tab.addEventListener("keydown", event => {
                        let next;
                        if (event.key === "Home") next = 0;
                        else if (event.key === "End") next = tabs.length - 1;
                        else if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
                        else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
                        else return;
                        event.preventDefault();
                        event.stopPropagation();
                        activateTab(next);
                        tabs[next].focus();
                    });
                });

                const saveForm = $(".cdh-save-form");
                const presetName = $(".cdh-preset-name");
                const submitSave = $(".cdh-submit");
                const otherName = $(".cdh-other-name");
                const cancelSaveButton = $(".cdh-cancel-save");
                const saveMessage = $(".cdh-save-message");
                let draft;

                function editPresetName() {
                    delete draft.replace;
                    saveMessage.textContent = "";
                    otherName.hidden = true;
                    presetName.readOnly = false;
                    submitSave.textContent = "Save";
                    presetName.focus();
                    presetName.select();
                }

                function closeSaveForm() {
                    draft = null;
                    saveForm.hidden = true;
                    elSave.disabled = false;
                }

                elSave.addEventListener("click", () => {
                    if (!state.selectedCkpt) { gallery.setStatus("Select a model first."); return; }
                    if (!embedded("vae") && !state.vae) { gallery.setStatus("Select a VAE first."); return; }
                    draft = { data: selectionPayload() };
                    elSave.disabled = true;
                    saveForm.hidden = false;
                    submitSave.disabled = cancelSaveButton.disabled = false;
                    presetName.value = "";
                    editPresetName();
                });
                otherName.addEventListener("click", editPresetName);
                const cancelSave = () => {
                    if (submitSave.disabled) return;
                    closeSaveForm();
                    elSave.focus();
                };
                cancelSaveButton.addEventListener("click", cancelSave);
                saveForm.addEventListener("keydown", event => {
                    if (event.key === "Escape") {
                        event.stopPropagation();
                        cancelSave();
                    }
                });
                saveForm.addEventListener("submit", async event => {
                    event.preventDefault();
                    const name = presetName.value.trim();
                    if (!name) { presetName.value = ""; presetName.reportValidity(); return; }
                    if (!draft || submitSave.disabled) return;
                    const saving = draft;
                    submitSave.disabled = cancelSaveButton.disabled = true;
                    presetName.readOnly = true;
                    otherName.hidden = true;
                    try {
                        const result = await postJSON("/localckptgallery/save_preset", { name, ...saving });
                        if (disposed) return;
                        ++presetListRevision;
                        if (draft === saving) {
                            closeSaveForm();
                            if (JSON.stringify(selectionPayload()) === JSON.stringify(saving.data)) setActivePreset(name);
                            elSave.focus();
                        }
                        renderPresets(result.presets);
                        gallery.setStatus(`Saved preset "${name}".`);
                    } catch (err) {
                        if (disposed || draft !== saving) return;
                        if (err.status === 409 && Object.hasOwn(err.details, "existing")) {
                            saveMessage.textContent = "replace" in draft
                                ? "This preset changed again. Replace the latest version?"
                                : "This name is already in use.";
                            draft.replace = err.details.existing;
                            submitSave.textContent = "Replace";
                            otherName.hidden = false;
                            otherName.focus();
                        } else {
                            editPresetName();
                            saveMessage.textContent = err.message;
                        }
                    } finally {
                        if (draft === saving) submitSave.disabled = cancelSaveButton.disabled = false;
                    }
                });

                btnPresetRename.addEventListener("click", () => {
                    const name = state.activePreset;
                    if (!name) return;
                    const newName = prompt("New preset name:", name)?.trim();
                    if (!newName || newName === name) return;
                    mutatePreset(btnPresetRename, "rename", { name, new_name: newName }, () => {
                        if (state.activePreset === name) setActivePreset(newName);
                        gallery.setStatus(`Renamed preset to "${newName}".`);
                    });
                });
                btnPresetClear.addEventListener("click", () => setActivePreset(""));

                // ==================================================================
                // [CDH] Gallery toggle  ------------------------------------------
                // ==================================================================
                const renderGalleryState = () => {
                    elToggle.setAttribute("aria-expanded", String(state.galleryOn));
                    elToggle.textContent = state.galleryOn ? "Gallery: ON" : "Gallery: OFF";
                    elScroll.classList.toggle("cdh-hidden", !state.galleryOn);
                };
                elToggle.addEventListener("click", () => {
                    state.galleryOn = !state.galleryOn;
                    renderGalleryState();
                    commitSelection();
                    if (state.galleryOn) gallery.reload(state);
                    else { gallery.cancel(); gallery.setStatus(""); }
                });

                const setOptions = (select, values) => select.replaceChildren(
                    ...[...new Set(values)].map(value => new Option(value, value))
                );
                const selectValue = (select, value) => {
                    if (select.value === value) return;
                    select.value = value;
                    if (value && select.value !== value) select.add(new Option(value, value, false, true));
                };
                let profileModel, matchedProfile, displayedProfile;
                const profileFor = name => {
                    if (name !== profileModel) {
                        profileModel = name;
                        matchedProfile = loaderProfile(name, loaderOptions, {
                            ...detectedLayout, clip: embedded("clip"), vae: embedded("vae"),
                        });
                    }
                    return matchedProfile;
                };
                const setSuggestedOptions = (select, values, match) => {
                    setOptions(select, values);
                    if (!match?.files.length) return;
                    const group = document.createElement("optgroup");
                    group.label = "Suggested for this model";
                    for (const option of [...select.options]) {
                        if (match.files.includes(option.value)) group.append(option);
                    }
                    select.insertBefore(group, [...select.children].find(option => option.value && option.value !== "None") || null);
                };
                const syncControls = () => {
                    const suggested = profileFor(state.selectedCkpt);
                    const profile = embedded("clip") || suggested?.type === state.clipType ? suggested : null;
                    if (profile !== displayedProfile) {
                        displayedProfile = profile;
                        clipFields.forEach((field, i) => setSuggestedOptions(field, ["None", ...(loaderOptions.clip_files || [])], profile?.clips[i]));
                        setSuggestedOptions(elVAE, ["", ...(loaderOptions.vae_files || [])], profile?.vae);
                        elVAE.options[0].textContent = "Select VAE";
                    }
                    if (!state.selectedCkpt && !state.vae) state.vae = loaderOptions.vae_files?.[0] || "";
                    selectValue(elFolder, state.folder);
                    selectValue(elClipType, state.clipType);
                    selectValue(elDevice, state.clipDevice);
                    selectValue(elVAE, state.vae);
                    selectValue(elDType, state.dtype);
                    const bundled = isBundled();
                    externalClip.parentElement.hidden = !hasEmbedded("clip");
                    externalClip.checked = state.externalClip === true;
                    externalVae.parentElement.hidden = !hasEmbedded("vae");
                    externalVae.checked = state.externalVae === true;
                    for (const control of [elDType, elClipType, elDevice, elVAE]) {
                        const hide = control === elVAE ? embedded("vae") : control === elDType ? hasEmbedded("clip") && hasEmbedded("vae") : embedded("clip");
                        control.disabled = Boolean(hide);
                        control.parentElement.hidden = Boolean(hide);
                    }
                    const labels = loaderOptions.clip_label_map?.[state.clipType] || [];
                    const max = loaderOptions.multi_clip_counts?.[state.clipType] || 2;

                    const hints = [];
                    const checkFile = (value, files, match, field) => {
                        if (!files || bundled) return;
                        if (value && value !== "None") {
                            if (!files.includes(value)) hints.push(field + " missing: " + value);
                        } else if (match) {
                            hints.push(match.files.length ? "Choose " + match.label + " (" + match.files.length + " available)" : "Missing " + match.label);
                        }
                    };
                    clipFields.forEach((field, i) => {
                        const value = state["clip" + (i + 1)];
                        const used = value && value !== "None";
                        const hidden = embedded("clip") || (i + 1 > max && !used);
                        const label = profile?.clips[i]?.label || labels[i] || "CLIP " + (i + 1);
                        field.previousElementSibling.textContent = label;
                        field.parentElement.hidden = hidden;
                        field.disabled = hidden || (i === 1 && labels[1]?.includes("(unused)") && !used);
                        selectValue(field, value || "None");
                        if (!hidden) checkFile(value, loaderOptions.clip_files, profile?.clips[i], "CLIP " + (i + 1));
                    });
                    if (state.selectedCkpt && !bundled) {
                        if (!embedded("clip") && !profile && !clipFields.some(field => field.value && field.value !== "None")) hints.push("Select a text encoder");
                        if (!embedded("vae") && !profile && !state.vae) hints.push("Select a VAE");
                        if (suggested && !profile) hints.push("Suggested CLIP type: " + suggested.type);
                        if ([state.clip3, state.clip4].some(value => value && value !== "None")) {
                            elDevice.disabled = state.clipDevice === "default";
                            if (!elDevice.disabled) hints.push("Select the default device for the multi-encoder loader");
                        }
                    }
                    if (!embedded("vae")) checkFile(state.vae, loaderOptions.vae_files, profile?.vae, "VAE");
                    if (detectedLayout?.unsupported) hints.splice(0, hints.length, detectedLayout.unsupported);
                    else if (!bundled && detectedLayout) {
                        if (embedded("clip")) hints.unshift("Using embedded text encoder");
                        if (embedded("vae")) hints.unshift("Using embedded VAE");
                    }
                    loaderHint.textContent = hints.join(" · ");
                    loaderHint.hidden = !hints.length;
                    panels[0].classList.toggle("cdh-multi", !bundled && max > 2);
                    panels[0].classList.toggle("cdh-bundled", bundled);
                    bundledInfo.hidden = !bundled;
                    bundledInfo.parentElement.hidden = !bundled && externalClip.parentElement.hidden && externalVae.parentElement.hidden && loaderHint.hidden;
                    bundledInfo.textContent = (detectedLayout?.family ? detectedLayout.family + " · " : "") + "Using embedded CLIP and VAE";
                    autoSelect.hidden = !state.selectedCkpt || bundled || Boolean(detectedLayout?.unsupported);
                    elSelChip.textContent = bundled ? "Checkpoint: " + state.selectedCkpt.replace(/^\/checkpoints\//, "")
                        : (state.selectedCkpt || "None");
                    elFavOnly.setAttribute("aria-pressed", String(state.favoritesOnly));
                    elSelChip.title = elSelChip.textContent;
                };
                const populateOptions = (opts) => {
                    loaderOptions = opts;
                    setOptions(elClipType, ["", ...(opts.clip_types || [])]);
                    elClipType.options[0].textContent = "Select type";
                    setOptions(elDevice, opts.clip_devices || []);
                    profileModel = displayedProfile = undefined;
                    setOptions(elDType, opts.unet_dtypes || []);
                };
                for (const [select, key] of [[elClipType, "clipType"], [elDevice, "clipDevice"],
                    ...clipFields.map((field, i) => [field, "clip" + (i + 1)]), [elVAE, "vae"], [elDType, "dtype"]]) {
                    select.addEventListener("change", () => {
                        state[key] = select.value;
                        if (select === elClipType) {
                            const max = loaderOptions.multi_clip_counts?.[state.clipType] || 2;
                            for (let i = max + 1; i <= 4; i++) state["clip" + i] = "";
                            if (loaderOptions.clip_label_map?.[state.clipType]?.[1]?.includes("(unused)")) state.clip2 = "None";
                        }
                        if ([state.clip3, state.clip4].some(value => value && value !== "None")) state.clipDevice = "default";
                        state.activePreset = "";
                        syncControls();
                        updateActivePresetUI();
                        commitSelection(true);
                    });
                }
                for (const [toggle, key] of [[externalClip, "externalClip"], [externalVae, "externalVae"]]) {
                    toggle.addEventListener("change", () => {
                        state[key] = toggle.checked;
                        state.autoComponents = true;
                        profileModel = undefined;
                        const profile = profileFor(state.selectedCkpt);
                        if (profile && toggle.checked) {
                            if (toggle === externalVae && !state.vae) state.vae = profile.vae.files[0] || "";
                            if (toggle === externalClip && !state.clipType) {
                                state.clipType = profile.type;
                                profile.clips.forEach((match, i) => { state["clip" + (i + 1)] = match.files[0] || ""; });
                            }
                        }
                        state.activePreset = "";
                        syncControls();
                        updateActivePresetUI();
                        commitSelection(true);
                    });
                }
                elFavOnly.addEventListener("click", () => {
                    state.favoritesOnly = !state.favoritesOnly;
                    syncControls();
                    commitSelection();
                    gallery.reload(state);
                });

                function chooseModel(name, saved, layout, reset = false) {
                    closeSaveForm();
                    const previous = state.selectedCkpt;
                    const suggestion = loaderProfile(name, loaderOptions, layout);
                    if (layout?.clip && layout?.vae && saved?.clip?.external === undefined && saved?.vae?.external === undefined) {
                        applySelection({ ckpt: name });
                    } else if (saved) {
                        applySelection({ ...saved, ckpt: name });
                        if (suggestion && (!state.clipType || state.clipType === suggestion.type)) {
                            state.clipType = suggestion.type;
                            suggestion.clips.forEach((match, i) => {
                                const slot = "clip" + (i + 1);
                                if (state[slot] && state[slot] !== "None" && !loaderOptions.clip_files.includes(state[slot])) {
                                    state[slot] = match.files[0] || "";
                                }
                            });
                        }
                        if (suggestion && !loaderOptions.vae_files.includes(state.vae)) state.vae = suggestion.vae.files[0] || "";
                    } else if (suggestion) {
                        applySelection({ ckpt: name, clip: { type: suggestion.type,
                            ...Object.fromEntries(suggestion.clips.map((match, i) => ["clip_name_" + (i + 1), match.files[0] || ""])) },
                            vae: { vae_name: suggestion.vae.files[0] || "" } });
                    } else if (previous || !state.clip1 || state.clip1 === "None") {
                        applySelection({ ckpt: name });
                    } else state.selectedCkpt = name;
                    state.autoComponents = true;
                    detectedLayout = layout;
                    profileModel = undefined;
                    state.activePreset = "";
                    syncControls();
                    const complete = (embedded("vae") || state.vae) && (embedded("clip") || (state.clip1 && state.clip1 !== "None"));
                    commitSelection(reset || (!saved && !isBundled() && complete));
                    updateActivePresetUI();
                }

                async function refreshLayout() {
                    const name = state.selectedCkpt;
                    if (!name) return;
                    try {
                        const result = await getJSON("/localckptgallery/model_layout?" + new URLSearchParams({ ckpt_name: name }));
                        if (disposed || name !== state.selectedCkpt) return;
                        detectedLayout = result;
                        profileModel = undefined;
                        syncControls();
                    } catch (error) {
                        if (!disposed && name === state.selectedCkpt) gallery.setStatus("Model detection: " + error.message);
                    }
                }
                autoSelect.addEventListener("click", () => chooseModel(state.selectedCkpt, null, detectedLayout, true));
                const gallery = createGallery(root, {
                    onSelect(name, stored, layout) {
                        if (state.selectedCkpt !== name) chooseModel(name, editedProfiles.get(name) || stored, layout);
                    },
                    onFolderResolved(folder) {
                        state.folder = folder;
                        syncNode();
                    },
                });

                elFolder.addEventListener("change", () => {
                    state.folder = elFolder.value;
                    commitSelection();
                    gallery.reload(state);
                });

                // ==================================================================
                // [CDH] Init  ------------------------------------------------------
                // ==================================================================
                function restore(info) {
                    closeSaveForm();
                    configured = true;
                    state = freshState();
                    const props = info.properties?.__cdh || {};
                    applyPreferences(props);
                    // LiteGraph restores the named or positional widget before this hook.
                    const raw = info.widgets_values || info.widgets_values_named ? selectionWidget.value : props.selection_data;
                    for (const value of [raw, props.selection_data]) {
                        if (typeof value !== "string") continue;
                        try {
                            const saved = JSON.parse(value);
                            if (typeof saved?.ckpt !== "string") continue;
                            applySelection(saved);
                            break;
                        } catch { /* Older workflows may only contain the separate properties. */ }
                    }
                    syncControls();
                    updateActivePresetUI();
                    syncNode();
                    renderGalleryState();
                    if (ready && !disposed) { refreshLayout(); gallery.reload(state); }
                }

                const onConfigure = node.onConfigure;
                node.onConfigure = function (info) {
                    onConfigure?.call(this, info);
                    restore(info);
                };
                const onRemoved = node.onRemoved;
                node.onRemoved = function (...args) {
                    closeSaveForm();
                    disposed = true;
                    initRequest?.abort();
                    gallery.cancel();
                    onRemoved?.apply(this, args);
                };
                const onAdded = node.onAdded;
                node.onAdded = function (...args) {
                    onAdded?.apply(this, args);
                    if (disposed) {
                        disposed = false;
                        if (ready) gallery.reload(state);
                        else initialize();
                    }
                };

                async function initialize() {
                    initRequest = new AbortController();
                    const { signal } = initRequest;
                    await savingDefaults;
                    if (signal.aborted) return;
                    const [options, defaults] = await Promise.allSettled([
                        getJSON("/localckptgallery/get_loader_options", { signal }),
                        configured ? null : getJSON("/localckptgallery/get_ui_state", { signal }),
                    ]);
                    if (signal.aborted) return;
                    if (!configured && defaults.status === "fulfilled" && defaults.value) applyPreferences(defaults.value);
                    if (options.status === "fulfilled") populateOptions(options.value);
                    await refreshLayout();
                    if (signal.aborted) return;
                    syncControls();
                    updateActivePresetUI();
                    syncNode();
                    renderGalleryState();
                    ready = true;
                    root.inert = false;
                    await gallery.reload(state);
                    const failure = [options, defaults].find(result => result.status === "rejected");
                    if (!signal.aborted && failure) gallery.setStatus(`Could not initialize all settings: ${failure.reason.message}`);
                }
                initialize();

                return r;
            };
        },
    });

})();
