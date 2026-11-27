// Native families select the loader. Component filenames identify installed alternatives.
const qwen4 = ["Qwen3 4B", /^qwen34b(?:bf16|fp.*|int.*)?$/];
const fluxVae = ["FLUX VAE (ae)", /^ae$/];
const flux2Vae = ["FLUX.2 VAE", /^flux2vae$/];
const clipL = ["CLIP-L", /^clipl(?:sd3|fp.*)?$/];
const clipG = ["CLIP-G", /^clipg(?:sd3|fp.*)?$/];
const t5 = ["T5-XXL", /^t5xxl(?:fp.*|bf16)?$/];
const llama = ["Llama 3.1 8B Instruct", /^llama318binstruct(?:fp.*|bf16)?$/];

const recipes = [
    [/^(sdxl|ssd1b|segmindvega|koala700m|koala1b|sdxlinstructpix2pix)$|(?:^|\/)pony(?:diffusionv6xl|\/)/, "sdxl", [clipL, clipG], ["SDXL VAE", /^(?:sdxlvae|sdxlvaefp16fix|sdxlvae10)$/]],
    [/^sdxlrefiner$/, "stable_diffusion", [clipG], ["SDXL VAE", /^sdxlvae(?:fp16fix|10)?$/]],
    [/^sd15(?:instructpix2pix)?$/, "stable_diffusion", [clipL], ["SD 1.x VAE", /^(?:vaeftmse840000emapruned|vaeftema560000emapruned|sd15vae)$/]],
    [/^sd20$/, "stable_diffusion", [["OpenCLIP ViT-H", /^(?:cliph|openclipvith14)$/]], ["SD VAE", /^(?:vaeftmse840000emapruned|sd21vae)$/]],
    [/^flux(?:inpaint|schnell)?$|(?:^|\/)flux1/, "flux", [clipL, t5], fluxVae],
    [/^flux2dev$|flux2dev/, "flux2", [["Mistral 3 Small FLUX.2", /^mistral3smallflux2(?:bf16|fp.*|int.*)?$/]], flux2Vae],
    [/^krea2|(?:^|\/)krea2/, "krea2", [["Qwen3-VL 4B", /^qwen3vl4b(?:fp.*|int.*|bf16)?$/]], ["Qwen Image VAE", /^qwenimagevae(?:bf16|fp.*)?$/]],
    [/^qwenimagelayered$/, "qwen_image", [["Qwen2.5-VL 7B", /^qwen25vl7b(?:fp.*|int.*|bf16)?$/]], ["Qwen Image Layered VAE", /^qwenimagelayeredvae(?:bf16|fp.*)?$/]],
    [/^qwenimage$|qwenimage(?:edit|2512)/, "qwen_image", [["Qwen2.5-VL 7B", /^qwen25vl7b(?:fp.*|int.*|bf16)?$/]], ["Qwen Image VAE", /^qwenimagevae(?:bf16|fp.*)?$/]],
    [/^wan21$/, "wan", [["UMT5-XXL", /^umt5xxl(?:fp.*|bf16)?$/]], ["Wan 2.1 VAE", /^wan21vae(?:bf16|fp.*)?$/]],
    [/^wan22$/, "wan", [["UMT5-XXL", /^umt5xxl(?:fp.*|bf16)?$/]], ["Wan 2.2 VAE", /^wan22vae(?:bf16|fp.*)?$/]],
    [/^zimagepixelspace$/, "lumina2", [qwen4], ["Pixel space", /^pixelspace$/]],
    [/^lumina2$/, "lumina2", [["Gemma 2 2B", /^gemma22b(?:fp.*|bf16)?$/]], fluxVae],
    [/zimage(?:turbo|base|bf16|fp8|\/|$)/, "lumina2", [qwen4], fluxVae],
    [/^flux3$|flux3.*klein/, "flux3", [["Qwen3-VL 4B", /^qwen3vl4b(?:int.*|fp.*|bf16)?$/]], flux2Vae],
    [/klein[^/]*4b|klein\/4b/, "flux2", [qwen4], flux2Vae],
    [/klein[^/]*9b|klein\/9b/, "flux2", [["Qwen3 8B", /^qwen38b(?:fluxklein9bte38b|fp.*|bf16)?$/]], flux2Vae],
    [/qwenimage21/, "qwen_image", [["Qwen3-VL 8B", /^qwen3vl8b(?:int.*|fp.*|bf16)?$/]],
        ["Qwen-Image 2.1 VAE", /^qwenimage21vae(?:bf16|fp.*)?$/]],
    [/minimaxh3image/, "minimax", [["MiniMax H3 Qwen3-VL 32B", /^qwen3vl32bminimaxh3.*$/]],
        ["MiniMax H3 Image VAE", /^minimaxh3imagevae.*$/]],
    [/mingimage02design/, "qwen_image", [["Ming 0.2 Ling Mini", /^mingimage02lingmini20(?:int.*|bf16|w4a8)?$/]],
        ["Ming Image VAE", /^mingimagevae(?:bf16)?$/]],
    [/^hidream$|hidreami1/, "hidream", [["HiDream CLIP-L", /^cliplhidream$/], ["HiDream CLIP-G", /^clipghidream$/], t5, llama], fluxVae],
    [/(?:^|\/)(?:sd3(?:5|medium|large|\/|$)|stablediffusion3)/, "sd3", [clipL, clipG, t5],
        ["SD3 VAE", /^(?:sd3(?:5)?vae|vae(?:sd3|sd35))(?:fp.*|bf16)?$/]],
];

const normalize = value => value.toLowerCase().replaceAll("\\", "/").replace(/[\s_.-]/g, "");
const stem = value => normalize(value.split(/[\\/]/).pop().replace(/\.[^.]+$/, ""));

// Native families whose conditioning recipe is provided by ComfyUI's installed workflow templates.
const exampleModels = {
    Anima: "anima-base-v1.0", Boogu: "boogu_image_edit_fp8_scaled", Chroma: "chroma1-hd-fp8mixed",
    ChromaRadiance: "chroma-radiance-x0", ErnieImage: "ernie-image", Fibo2: "fibo2_dev_int8_convrot",
    Ideogram4: "ideogram4_fp8_scaled", JoyImage: "joyai_image_edit_int8_convrot",
    Kandinsky5Image: "kandinsky5lite_t2i", Kandinsky5: "kandinsky5lite_t2v_sft_5s",
    Lens: "lens_bf16", LongCatImage: "longcat_image_bf16", MageFlow: "mage_flow_int8_convrot",
    MOSSImage: "moss_image_sft_int8_convrot", PixelDiTT2I: "pixeldit_1300m_1024px_bf16",
    Omnigen2: "omnigen2_fp16", HunyuanVideo: "hunyuan_video_t2v_720p_bf16",
};

const precision = /(?:fp(?:8|16|32)|bf16|int8|int4|w4a8|nvfp4)(?:e4m3fn|e5m2|scaled|mixed|convrot|kvcache)*$/;
function templateFile(expected, available) {
    const key = stem(expected);
    return { label: expected, files: (available || []).filter(file => stem(file).replace(precision, "") === key.replace(precision, ""))
        .sort((a, b) => Number(stem(b) === key) - Number(stem(a) === key) || a.localeCompare(b)) };
}

export function loaderProfile(name, options, layout) {
    if (!name || layout?.unsupported || (layout?.clip && layout?.vae)) return null;
    const family = layout?.family;
    const filename = name.split(/[\\/]/).pop().toLowerCase();
    const path = normalize(name.replace(/\.[^.\\/]+$/, ""));
    const catalog = options.workflow_recipes || {};
    const signature = family && family !== "MingImage" ? normalize(family) : path;
    const recipe = recipes.find(([match, type]) => match.test(signature) && options.clip_types?.includes(type));
    let templates = catalog[filename] || catalog[exampleModels[family] + ".safetensors"];
    if (!templates) {
        const base = stem(filename).replace(precision, "");
        const variants = Object.keys(catalog).filter(file => stem(file).replace(precision, "") === base);
        templates = variants.flatMap(file => catalog[file]);
    }
    const profiles = templates.filter(([type, clips]) => options.clip_types?.includes(type) &&
        clips.length <= (options.multi_clip_counts?.[type] || 2)).map(([type, clips, vae]) => ({
        type, clips: clips.map(file => templateFile(file, options.clip_files)), vae: templateFile(vae, options.vae_files),
    }));
    const missing = profile => (layout?.clip ? 0 : profile.clips.filter(match => !match.files.length).length)
        + Number(!layout?.vae && !profile.vae.files.length);
    profiles.sort((a, b) => missing(a) - missing(b));
    if (!recipe) return profiles[0] || null;
    const [, type, encoders, vae] = recipe;
    const candidates = ([label, pattern], files) => ({
        label, files: (files || []).filter(file => pattern.test(stem(file))).sort((a, b) => a.localeCompare(b)),
    });
    const supported = options.multi_clip_counts?.[type] || 2;
    const slots = type === "hidream" && supported < 4 ? [t5, llama] : encoders.slice(0, supported);
    const profile = { type, clips: slots.map(slot => candidates(slot, options.clip_files)), vae: candidates(vae, options.vae_files) };
    return profiles.find(alternative => alternative.type === type && missing(alternative) < missing(profile)) || profile;
}
