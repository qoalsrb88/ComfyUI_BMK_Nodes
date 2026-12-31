"""BMK Animagine Refine — Animagine-XL(SDXL) 화풍으로 전신 + 얼굴을 한 번에 다시 그리고 업스케일하는 올인원 노드.

배경
----
Anima 용 타일 i2i 는 "타일 분할 → 타일 태깅 → [LAB] 프롬프트 → LLLite 훅 → Detailer → 얼굴 Detailer" 를
노드 수십 개로 이어야 했다. 이 모듈은 같은 일을 SDXL(Animagine-XL 3.1)용으로 두 노드에 담는다.

    BMK Animagine Loader ─ pipe ─→ BMK Animagine Refine ─ image
    (체크포인트·LoRA 3칸·컨트롤넷 2종)   (전신 타일 패스 → 얼굴 패스 → 합성)

동작
----
1. 전신 패스: 캔버스 전체를 겹치는 타일로 나누되, 타일을 하나씩 끝까지 그리지 않고 **매 스텝** 모든 타일의
   예측을 가중 평균한다(MultiDiffusion). 이음매가 생기지 않고, 타일마다 다른 프롬프트와 컨트롤 이미지를 쓴다.
   완전히 빈 배경 타일은 계산하지 않고 원본을 유지한다.
2. 얼굴 패스: SAM3 로 얼굴을 찾아 정사각으로 크게 잘라(face_size) 따로 그린 뒤 부드러운 마스크로 되돌린다.
   얼굴은 전신 패스 결과가 아니라 **원본**에서 잘라 한 번만 그린다(face_source 로 변경 가능).
   두 번 그리면 인상이 그만큼 더 틀어지기 때문이다.
3. 색 유지: 합성까지 끝난 그림의 색차(색상·채도)를 color_keep 만큼 원본에 맞춘다. 명암과 붓질은 새로 그린 것을
   쓰므로 화풍은 남고, 은색 장식이 금색으로 바뀌거나 초록 구슬이 청동색이 되는 디자인 변화만 되돌아온다.
   얼굴 피부·눈은 절반만 맞춰 Animagine 특유의 혈색과 눈빛을 살린다.
4. 배경 정리: 흰 배경에서 인물과 떨어진 곳과, 윤곽 바깥에 옅게 번진 자국을 원본 배경으로 되돌린다.
5. 눈만 다시 뽑기(eye_redraw): 완성한 그림에서 눈만 다른 시드(eye_seed)로 바꾼다. 얼굴 패스를 eye_seed 로 한 번 더
   돌리고 SAM3 가 찾은 눈 자리만 가져온다. 전신·얼굴 결과는 노드가 들고 있다가 다시 쓰므로, 눈 관련 값만
   바꿔 실행하면 얼굴 패스 한 번만큼만 걸린다. eye_seed 가 seed 와 같으면 지금 얼굴과 같은 눈이 나온다.

부위별 프롬프트(part_prompts)
-----------------------------
    [face] purple eyes, light smile
    [weapon | sword, sword sheath] katana, dark wrapped hilt, bronze fittings
    [feet | foot, sandal] black open-toe sandals, neon green soles

- [이름 | SAM3 검색어] 형식. 검색어를 생략하면 이름을 그대로 검색어로 쓴다.
- 부위가 타일에 충분히 걸칠 때만 그 타일의 프롬프트에 들어간다. 많이 걸친 부위가 앞에 온다.
- [face] 는 얼굴 패스에도 그대로 쓰인다.
- auto_tag 를 켜면 WD 태거가 타일마다 보이는 것을 태그로 보탠다. tag_exclude 의 태그는 넣지 않는다.

preset
------
충실 / 균형 / 자유 는 아래 _PRESETS 의 강도 묶음을 쓰고, 이때 "직접 설정" 용 강도 위젯은 무시한다.
"얼굴만" 은 전신 패스를 건너뛴다. scale 이 1 이면 얼굴 크롭 바깥 픽셀은 원본과 완전히 같다.
"직접 설정" 을 고르면 강도 위젯 값을 그대로 쓴다. 실제로 쓴 값은 info 출력에 남는다.

모델 메모
---------
- 컨트롤넷은 SDXL 용이면 된다. 타일(색·형태 유지)과 라인(Canny, 윤곽 유지)을 각각 비워 둘 수 있다.
  union 형 컨트롤넷은 타입(tile / canny)을 자동 지정한다.
- 새 화풍 LoRA 는 models/loras 에 넣고 Loader 의 빈 칸에서 고른다. 트리거 단어는 style_prompt 에 적는다.
- model / clip / vae 입력을 연결하면 체크포인트 대신 그것을 쓴다(외부 LoRA 로더와 조합할 때).
"""

from __future__ import annotations

import csv
import hashlib
import logging
import math
import os
import re
import weakref

import cv2
import numpy as np
import torch
import torch.nn.functional as F

import comfy.controlnet
import comfy.model_management
import comfy.patcher_extension
import comfy.sample
import comfy.samplers
import comfy.sd
import comfy.utils
import folder_paths
import latent_preview

logger = logging.getLogger(__name__)

_TAG = "[ComfyUI_BMK_Nodes::AnimagineRefine]"

PIPE_TYPE = "BMK_ANIMAGINE_PIPE"
_NONE = "None"
_CUSTOM = "직접 설정"

# 강도 묶음. 값의 근거는 guide/bmk_animagine_refine_guide.md 의 실측 표.
_PRESETS = {
    "충실": dict(body_denoise=0.40, body_tile_cn=0.60, body_line_cn=0.50, cn_end=0.90,
                 face_denoise=0.50, face_tile_cn=0.45, face_line_cn=0.60),
    "균형": dict(body_denoise=0.50, body_tile_cn=0.50, body_line_cn=0.40, cn_end=0.80,
                 face_denoise=0.60, face_tile_cn=0.35, face_line_cn=0.60),
    "자유": dict(body_denoise=0.62, body_tile_cn=0.40, body_line_cn=0.25, cn_end=0.65,
                 face_denoise=0.70, face_tile_cn=0.25, face_line_cn=0.55),
    "얼굴만": dict(body_denoise=0.0, body_tile_cn=0.0, body_line_cn=0.0, cn_end=0.90,
                  face_denoise=0.50, face_tile_cn=0.45, face_line_cn=0.60),
}
_STRENGTH_KEYS = tuple(_PRESETS["균형"])

# 눈 감지. 얼굴 크롭 안에서만 찾으므로 화면 전체에서 찾을 때보다 문턱을 낮춰도 다른 곳이 잡히지 않는다.
_EYE_QUERY, _EYE_THRESHOLD = "eye:4", 0.4

_DEFAULT_STYLE = (
    "dcjamm3rdhighres, newest, highres, masterpiece, best quality, very aesthetic, absurdres, very awa, amazing quality, year 2024,\n"
    "(artist:kim hyung tae:1.4), eastern clothes, wuxia, blade & soul, eastern fantasy, intricate details"
)
_DEFAULT_NEGATIVE = (
    "lowres, (worst quality, bad quality:1.2), displeasing, very displeasing, bad anatomy, conjoined,\n"
    "sketch, jpeg artifacts, signature, watermark, text, logo, copyright name, bar censor, censored, "
    "grumpy, old, oldest, red lips, ribs, nostrils"
)
_DEFAULT_EXCLUDE = (
    "1girl, 1boy, solo, no humans, multiple girls, multiple boys, close-up, out of frame, head out of frame, "
    "white background, simple background, grey background, transparent background, still life, "
    "virtual youtuber, 3d, blender (medium), monochrome, greyscale"
)

_PART_RE = re.compile(r"^\s*\[([^\]\|]+)(?:\|([^\]]+))?\]\s*(.*)$")


# ──────────────────────────────────────────────────────────────
# 텍스트
# ──────────────────────────────────────────────────────────────
def parse_part_prompts(text):
    """[이름 | 검색어] 프롬프트 → [{"name", "queries", "prompt"}]. 머리말 없는 첫 줄들은 오류로 알린다."""
    parts = []
    for line in (text or "").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = _PART_RE.match(line)
        if m:
            name = m.group(1).strip()
            queries = [q.strip() for q in (m.group(2) or name).split(",") if q.strip()]
            parts.append({"name": name, "queries": queries, "prompt": m.group(3).strip()})
        elif parts:
            parts[-1]["prompt"] = f'{parts[-1]["prompt"]} {line.strip()}'.strip()
        else:
            raise ValueError(f"{_TAG} part_prompts 는 [부위] 로 시작해야 합니다: {line.strip()[:60]}")
    return parts


def _join(*chunks):
    return ", ".join(c.strip().strip(",").strip() for c in chunks if c and c.strip().strip(","))


# ──────────────────────────────────────────────────────────────
# 타일 기하
# ──────────────────────────────────────────────────────────────
def axis_starts(length, tile, overlap):
    """length 를 tile 로 덮는 시작 좌표(균등 배치). 겹침은 overlap 이상."""
    if length <= tile:
        return [0]
    n = math.ceil((length - overlap) / max(1, tile - overlap))
    return [round(i * (length - tile) / (n - 1)) for i in range(n)]


def _axis_weight(size, start, length, overlap):
    """한 축의 가중치. 캔버스 가장자리에 닿은 쪽은 줄이지 않는다."""
    w = torch.ones(size)
    r = min(overlap, size // 2)
    if r > 0:
        ramp = 0.5 - 0.5 * torch.cos(math.pi * (torch.arange(r) + 0.5) / r)
        if start > 0:
            w[:r] = ramp
        if start + size < length:
            w[size - r:] = torch.minimum(w[size - r:], ramp.flip(0))
    return w.clamp_min(1e-3)


def make_tiles(width, height, tile, overlap):
    """픽셀 캔버스 → latent 단위 타일 목록 [{"x","y","w","h","weight"}]."""
    W, H, T, O = width // 8, height // 8, tile // 8, overlap // 8
    tw, th = min(T, W), min(T, H)
    out = []
    for y in axis_starts(H, th, O):
        for x in axis_starts(W, tw, O):
            weight = _axis_weight(th, y, H, O)[:, None] * _axis_weight(tw, x, W, O)[None, :]
            out.append({"x": x, "y": y, "w": tw, "h": th, "weight": weight})
    return out


# ──────────────────────────────────────────────────────────────
# 이미지 보조
# ──────────────────────────────────────────────────────────────
def _resize(image, width, height, method="lanczos"):
    if image.shape[1] == height and image.shape[2] == width:
        return image
    return comfy.utils.common_upscale(image.movedim(-1, 1), width, height, method, "disabled").movedim(1, -1).clamp(0, 1)


def _gaussian(x, sigma):
    """[B,C,H,W] 가우시안 블러. 큰 σ 는 줄여서 계산한다."""
    f = max(1, int(sigma // 4))
    h, w = x.shape[-2:]
    y = F.interpolate(x, size=(max(1, h // f), max(1, w // f)), mode="area") if f > 1 else x
    s = sigma / f
    r = max(1, math.ceil(s * 3))
    k = torch.exp(-(torch.arange(-r, r + 1, dtype=x.dtype, device=x.device) ** 2) / (2 * s * s))
    k = (k / k.sum())
    c = y.shape[1]
    pad_h, pad_w = min(r, y.shape[-2] - 1), min(r, y.shape[-1] - 1)
    y = F.pad(y, (pad_w, pad_w, pad_h, pad_h), mode="reflect")
    y = F.pad(y, (r - pad_w, r - pad_w, r - pad_h, r - pad_h), mode="replicate")
    y = F.conv2d(y, k.view(1, 1, 1, -1).expand(c, 1, 1, -1), groups=c)
    y = F.conv2d(y, k.view(1, 1, -1, 1).expand(c, 1, -1, 1), groups=c)
    return F.interpolate(y, size=(h, w), mode="bilinear", align_corners=False) if f > 1 else y


_YCC = torch.tensor([[0.299, 0.587, 0.114], [-0.168736, -0.331264, 0.5], [0.5, -0.418688, -0.081312]])


def keep_color(out, src, amount, sigma, face=None):
    """out 의 명암은 두고 색차만 src 쪽으로 amount 만큼 당긴다. 큰 명암은 그 절반만 당긴다.

    sigma 보다 가는 색 변화는 out 의 것을 남겨 새 윤곽선 옆에 원본 색이 번지지 않게 한다.
    face(bool [H,W]) 안쪽은 절반만 당긴다.
    """
    if amount <= 0:
        return out
    dev = comfy.model_management.get_torch_device()
    m = _YCC.to(dev)
    o = torch.einsum("ij,bhwj->bihw", m, out.to(dev))
    s = torch.einsum("ij,bhwj->bihw", m, src.to(dev))
    k = torch.full_like(o[:, :1], amount)
    if face is not None:
        k = k * (1 - 0.5 * _gaussian(face[None, None].to(o), sigma * 4))
    chroma = k * (_gaussian(s[:, 1:], sigma) - _gaussian(o[:, 1:], sigma))
    luma = 0.5 * k * (_gaussian(s[:, :1], sigma * 12) - _gaussian(o[:, :1], sigma * 12))
    ycc = o + torch.cat([luma, chroma], dim=1)
    return torch.einsum("ij,bjhw->bhwi", torch.linalg.inv(m), ycc).clamp(0, 1).to(out.device)


def canny(image, low, high):
    """[1,H,W,3] → 흰 선 / 검은 배경 [1,H,W,3]."""
    a = (image[0].cpu().numpy() * 255).round().astype(np.uint8)
    e = cv2.Canny(cv2.cvtColor(a, cv2.COLOR_RGB2GRAY), low, high)
    return torch.from_numpy(e.astype(np.float32) / 255.0)[None, ..., None].expand(-1, -1, -1, 3).clone()


def restore_background(out, src, margin):
    """흰 배경을 원본으로 되돌린다. 배경이 희지 않으면 그대로 둔다.

    테두리에서 이어진 흰 영역 중 인물에서 margin px 넘게 떨어진 곳은 모두, 그보다 가까운 곳은
    거의 흰 자국(번짐)만 되돌린다. 윤곽 밖으로 새로 뻗은 머리카락·천은 어두우므로 남는다.
    """
    a = (src[0].cpu().numpy() * 255).round().astype(np.uint8)
    n, lab = cv2.connectedComponents((a.min(axis=2) >= 244).astype(np.uint8), connectivity=4)
    edge = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
    bg = np.isin(lab, edge[edge > 0])
    if n <= 1 or bg.mean() < 0.05:
        return out
    dist = cv2.distanceTransform(bg.astype(np.uint8), cv2.DIST_L2, 5)
    far = np.clip((dist - margin) / max(1.0, margin * 0.5), 0, 1)
    haze = np.clip((out[0].cpu().numpy().min(axis=2) - 0.80) / 0.12, 0, 1) * np.clip(dist / 3, 0, 1)
    w = torch.from_numpy(np.maximum(far, haze).astype(np.float32))[None, ..., None]
    return out * (1 - w) + src * w


# ──────────────────────────────────────────────────────────────
# 부위 감지 · 자동 태깅
# ──────────────────────────────────────────────────────────────
def detect_parts(sam3_ckpt, image, parts, threshold=0.5):
    """부위 이름 → bool [H,W] 마스크. 검색어가 여럿이면 합친다. SAM3 트렁크는 한 번만 돈다."""
    if sam3_ckpt == _NONE or not parts:
        return {}
    from . import bmk_sam3_mask_layers as sam3

    layers, owner = [], []
    for p in parts:
        for q in p["queries"]:
            layers.append({"prompt": q if ":" in q else f"{q}:8", "threshold": threshold})
            owner.append(p["name"])
    found = {}
    for name, (mask, count) in zip(owner, sam3._detect(sam3_ckpt, image, layers, 0)):
        found[name] = mask[0] | found[name] if name in found else mask[0]
    return found


def tile_parts(parts, masks, box, min_tile=0.02, min_part=0.35):
    """box(x0,y0,x1,y1) 에 충분히 걸친 부위를 많이 걸친 순서로."""
    x0, y0, x1, y1 = box
    area = max(1, (x1 - x0) * (y1 - y0))
    hit = []
    for p in parts:
        m = masks.get(p["name"])
        if m is None:
            continue
        inside = int(m[y0:y1, x0:x1].sum())
        total = int(m.sum())
        if inside and (inside / area >= min_tile or inside / total >= min_part):
            hit.append((inside, p))
    return [p for _, p in sorted(hit, key=lambda t: -t[0])]


_tagger = None


def _tagger_models():
    root = os.path.join(folder_paths.models_dir, "wd_taggers")
    if not os.path.isdir(root):
        return []
    return sorted(d for d in os.listdir(root) if d.startswith("wd-") and os.path.isfile(os.path.join(root, d, "selected_tags.csv")))


def tag_images(model_name, crops, threshold, exclude):
    """crops([H,W,3] 목록) → 일반 태그 문자열 목록."""
    global _tagger
    import timm

    if _tagger is None or _tagger[0] != model_name:
        path = os.path.join(folder_paths.models_dir, "wd_taggers", model_name)
        model = timm.create_model(f"local-dir:{path}").eval()
        model.load_state_dict(comfy.utils.load_torch_file(os.path.join(path, "model.safetensors")))
        with open(os.path.join(path, "selected_tags.csv"), encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        size = timm.data.resolve_data_config(model.pretrained_cfg, model=model)["input_size"][-1]
        _tagger = (model_name, model, [(r["name"].replace("_", " "), r["category"]) for r in rows], size)
    _, model, tags, size = _tagger

    skip = {t.strip().lower() for t in exclude.replace("\n", ",").split(",") if t.strip()}
    dev = comfy.model_management.get_torch_device()
    batch = []
    for c in crops:
        h, w = c.shape[:2]
        s = max(h, w)
        canvas = torch.ones(1, 3, s, s)
        y, x = (s - h) // 2, (s - w) // 2
        canvas[0, :, y:y + h, x:x + w] = c.movedim(-1, 0)
        batch.append(F.interpolate(canvas, size=(size, size), mode="bicubic", antialias=True).clamp(0, 1))
    out = []
    model.to(dev)
    try:
        with torch.inference_mode():
            for b in batch:
                probs = model((b.to(dev) * 2 - 1).flip(1)).sigmoid()[0].float().cpu()  # WD 태거는 BGR 입력
                picked = [(float(p), t) for p, (t, cat) in zip(probs, tags) if cat == "0" and p >= threshold and t not in skip]
                out.append(", ".join(t.replace("(", r"\(").replace(")", r"\)") for _, t in sorted(picked, reverse=True)))
    finally:
        model.to("cpu")
    return out


# ──────────────────────────────────────────────────────────────
# 타일 합동 샘플링
# ──────────────────────────────────────────────────────────────
class _TiledGuider(comfy.samplers.CFGGuider):
    """매 스텝 타일별 조건으로 예측한 뒤 가중 평균하는 CFG 가이더(MultiDiffusion)."""

    def set_tiles(self, tiles, source_latent):
        self.tiles = tiles
        self.source_latent = source_latent
        active = [t for t in tiles if t.get("positive") is not None]
        self.inner_set_conds({f"{k[:3]}_{t['index']}": t[k] for t in active for k in ("positive", "negative")})
        th, tw = tiles[0]["h"], tiles[0]["w"]

        # 메모리 예측은 캔버스 전체가 아니라 타일 하나 기준으로 한다.
        def tile_memory(executor, model, noise_shape, conds, *args, **kwargs):
            return executor(model, [noise_shape[0], noise_shape[1], th, tw], conds, *args, **kwargs)

        self.model_options = comfy.model_patcher.create_model_options_clone(self.model_options)
        comfy.patcher_extension.add_wrapper_with_key(
            comfy.patcher_extension.WrappersMP.PREPARE_SAMPLING, "bmk_animagine_tiles", tile_memory,
            self.model_options, is_model_options=True)

    def predict_noise(self, x, timestep, model_options={}, seed=None):
        out, total = torch.zeros_like(x), torch.zeros_like(x[:1, :1])
        source = None
        for t in self.tiles:
            comfy.model_management.throw_exception_if_processing_interrupted()
            ys, xs = slice(t["y"], t["y"] + t["h"]), slice(t["x"], t["x"] + t["w"])
            if t.get("positive") is None:  # 빈 배경 타일: 원본을 예측값으로 쓴다
                if source is None:
                    source = self.inner_model.process_latent_in(self.source_latent.to(x))
                pred = source[..., ys, xs]
            else:
                pred = comfy.samplers.sampling_function(
                    self.inner_model, x[..., ys, xs], timestep, self.conds[f"neg_{t['index']}"],
                    self.conds[f"pos_{t['index']}"], self.cfg, model_options=model_options, seed=seed)
            w = t["weight"].to(x)
            out[..., ys, xs] += pred * w
            total[..., ys, xs] += w
        return out / total


def _encode_prompt(clip, text, tile_w, tile_h, cache):
    key = (text, tile_w, tile_h)
    if key not in cache:
        cond = clip.encode_from_tokens_scheduled(clip.tokenize(text))
        size = {"width": tile_w, "height": tile_h, "target_width": tile_w, "target_height": tile_h}
        cache[key] = [[c, {**d, **size}] for c, d in cond]
    return cache[key]


def _controls(pipe, tile_img, line_img, tile_strength, line_strength, end):
    """타일 하나에 쓸 컨트롤 객체(체인). 쓸 것이 없으면 None."""
    prev = None
    for net, hint, strength, kind in ((pipe["cn_tile"], tile_img, tile_strength, 6), (pipe["cn_line"], line_img, line_strength, 3)):
        if net is None or strength <= 0 or end <= 0:
            continue
        c = net.copy().set_cond_hint(hint.movedim(-1, 1), strength, (0.0, end))
        if getattr(net, "bmk_is_union", False):
            c.set_extra_arg("control_type", [kind])
        c.set_previous_controlnet(prev)
        prev = c
    return prev


def _with_control(cond, control):
    if control is None:
        return cond
    return [[c, {**d, "control": control, "control_apply_to_uncond": False}] for c, d in cond]


def redraw(pipe, image, tiles, prompts, negative, s, denoise, tile_cn, line_cn, seed):
    """image[1,H,W,3](64 배수)를 타일 조건으로 다시 그린다. prompts[i] 가 None 이면 그 타일은 원본 유지."""
    model, clip, vae = pipe["model"], pipe["clip"], pipe["vae"]
    line = canny(image, s["canny_low"], s["canny_high"]) if pipe["cn_line"] is not None and line_cn > 0 else image
    cache = {}
    for i, (t, text) in enumerate(zip(tiles, prompts)):
        t["index"], t["positive"] = i, None
        if text is None:
            continue
        ys, xs = slice(t["y"] * 8, (t["y"] + t["h"]) * 8), slice(t["x"] * 8, (t["x"] + t["w"]) * 8)
        control = _controls(pipe, image[:, ys, xs], line[:, ys, xs], tile_cn, line_cn, s["cn_end"])
        w, h = t["w"] * 8, t["h"] * 8
        t["positive"] = _with_control(_encode_prompt(clip, text, w, h, cache), control)
        t["negative"] = _with_control(_encode_prompt(clip, negative, w, h, cache), control)
    if all(t["positive"] is None for t in tiles):
        return image

    big = image.shape[1] * image.shape[2] > 2048 * 2048
    latent = vae.encode_tiled(image, tile_x=1024, tile_y=1024, overlap=128) if big else vae.encode(image)

    guider = _TiledGuider(model)
    guider.set_cfg(s["cfg"])
    guider.set_tiles(tiles, latent)
    total = max(1, int(s["steps"] / denoise)) if denoise < 0.9999 else s["steps"]
    sigmas = comfy.samplers.calculate_sigmas(model.get_model_object("model_sampling"), s["scheduler"], total)[-(s["steps"] + 1):]
    noise = comfy.sample.prepare_noise(latent, seed)
    samples = guider.sample(noise, latent, comfy.samplers.sampler_object(s["sampler"]), sigmas,
                            callback=latent_preview.prepare_callback(model, s["steps"]), seed=seed)
    samples = samples.to(comfy.model_management.intermediate_device())
    out = vae.decode_tiled(samples, tile_x=128, tile_y=128, overlap=16) if big else vae.decode(samples)
    return out[..., :3].float().cpu().clamp(0, 1)


# ──────────────────────────────────────────────────────────────
# 얼굴
# ──────────────────────────────────────────────────────────────
def face_boxes(mask, crop_factor, W, H, min_area=0.0004):
    """얼굴 마스크 → 정사각 크롭 [(x, y, size)], 큰 얼굴부터. 캔버스 밖으로 나가지 않게 민다."""
    if mask is None:
        return []
    n, _, stats, _ = cv2.connectedComponentsWithStats(mask.numpy().astype(np.uint8), connectivity=8)
    boxes = []
    for x, y, w, h, area in sorted(stats[1:].tolist(), key=lambda r: -r[4]):
        if area < min_area * W * H:
            continue
        size = int(min(max(w, h) * crop_factor, W, H))
        cx, cy = x + w / 2, y + h / 2 - 0.12 * size  # 머리카락과 장식이 들어오게 조금 위로
        box = (int(min(max(cx - size / 2, 0), W - size)), int(min(max(cy - size / 2, 0), H - size)), size)
        if all(abs(box[0] - b[0]) + abs(box[1] - b[1]) > 0.3 * size for b in boxes):
            boxes.append(box)
    return boxes


def face_blend_mask(size, feather=0.16):
    """모서리가 둥근 정사각 마스크 [size,size]. 가장자리 feather 비율만큼 부드럽게 줄어든다."""
    a = (torch.arange(size) + 0.5) / size * 2 - 1
    r = (a[None].abs() ** 4 + a[:, None].abs() ** 4) ** 0.25
    t = ((1 - r) / (feather * 2)).clamp(0, 1)
    return t * t * (3 - 2 * t)


def soften_eyes(mask):
    """눈 마스크(bool [size,size], 얼굴 크롭 기준) → 조금 넓혀 가장자리를 흐린 가중치 [1,size,size,1]."""
    size = mask.shape[0]
    r = max(1, round(size * 0.006))
    wide = cv2.dilate(mask.numpy().astype(np.uint8), np.ones((2 * r + 1, 2 * r + 1), np.uint8))
    return _gaussian(torch.from_numpy(wide)[None, None].float(), max(1.0, size * 0.0036)).clamp(0, 1)[0, ..., None]


def keep_outside(out, image, boxes, W, H):
    """얼굴 크롭(boxes, W×H 좌표) 바깥을 image 픽셀 그대로 되돌린다. out 과 image 는 같은 크기."""
    m = torch.zeros(H, W)
    for x, y, size in boxes:
        m[y:y + size, x:x + size] = torch.maximum(m[y:y + size, x:x + size], face_blend_mask(size))
    m = F.interpolate(m[None, None], size=out.shape[1:3], mode="bilinear")[0, 0, None, ..., None]
    m = (m * 8).clamp(0, 1)  # 얼굴 합성에서 이미 부드럽게 섞었으므로 가장자리에서만 한 번 더 줄인다
    return image * (1 - m) + out * m


# ──────────────────────────────────────────────────────────────
# 노드: Loader
# ──────────────────────────────────────────────────────────────
class _Pipe(dict):
    def __repr__(self):
        return f"<BMK Animagine pipe: {self.get('label')}>"


def _default(names, *keywords):
    """keywords 를 모두 가진 첫 파일, 없으면 목록의 첫 항목."""
    for n in names:
        if all(k in n.lower() for k in keywords):
            return n
    return names[0]


class BMKAnimagineLoader:
    """Animagine 체크포인트 + LoRA 3칸 + 타일·라인 컨트롤넷을 하나의 pipe 로 묶는다."""

    @classmethod
    def INPUT_TYPES(cls):
        ckpts = folder_paths.get_filename_list("checkpoints")
        loras = [_NONE] + folder_paths.get_filename_list("loras")
        nets = [_NONE] + folder_paths.get_filename_list("controlnet")
        strength = {"default": 0.8, "min": -4.0, "max": 4.0, "step": 0.05}
        return {
            "required": {
                "ckpt_name": (ckpts, {"default": _default(ckpts, "animagine", "3.1") if ckpts else None,
                                      "tooltip": "SDXL 계열 체크포인트. Animagine-XL 3.1 기준으로 맞춘 노드입니다."}),
                "lora_1": (loras, {"default": _default(loras, "dcjamm3rd"), "tooltip": "화풍 LoRA. 트리거 단어는 Refine 의 style_prompt 에 적습니다."}),
                "strength_1": ("FLOAT", strength),
                "lora_2": (loras, {"default": _default(loras, "xl_color_temp")}),
                "strength_2": ("FLOAT", {**strength, "default": 0.5}),
                "lora_3": (loras, {"default": _NONE, "tooltip": "새 화풍 LoRA 를 받으면 여기서 고릅니다."}),
                "strength_3": ("FLOAT", strength),
                "cn_tile": (nets, {"default": _default(nets, "xl", "tile"), "tooltip": "SDXL 타일 컨트롤넷. 색과 형태를 원본에 묶습니다."}),
                "cn_line": (nets, {"default": _default(nets, "xl", "canny"), "tooltip": "SDXL 라인(Canny) 컨트롤넷. 윤곽선을 묶습니다."}),
            },
            "optional": {
                "model": ("MODEL", {"tooltip": "연결하면 체크포인트의 모델 대신 씁니다."}),
                "clip": ("CLIP", {"tooltip": "연결하면 체크포인트의 CLIP 대신 씁니다."}),
                "vae": ("VAE", {"tooltip": "연결하면 체크포인트의 VAE 대신 씁니다."}),
            },
        }

    RETURN_TYPES = (PIPE_TYPE,)
    RETURN_NAMES = ("pipe",)
    FUNCTION = "load"
    CATEGORY = "BMK/Image"
    DESCRIPTION = ("Animagine-XL(SDXL) 체크포인트, LoRA 3칸, 타일·라인 컨트롤넷을 한 번에 불러와 "
                   "BMK Animagine Refine 에 넘기는 pipe 로 묶습니다.")
    SEARCH_ALIASES = ["animagine", "sdxl", "loader", "controlnet", "lora", "애니마진", "로더", "화풍"]

    def load(self, ckpt_name, lora_1, strength_1, lora_2, strength_2, lora_3, strength_3, cn_tile, cn_line,
             model=None, clip=None, vae=None):
        if model is None or clip is None or vae is None:
            path = folder_paths.get_full_path_or_raise("checkpoints", ckpt_name)
            m, c, v = comfy.sd.load_checkpoint_guess_config(
                path, output_vae=True, output_clip=True, embedding_directory=folder_paths.get_folder_paths("embeddings"))[:3]
            model, clip, vae = model or m, clip or c, vae or v

        applied = []
        for name, strength in ((lora_1, strength_1), (lora_2, strength_2), (lora_3, strength_3)):
            if name == _NONE or strength == 0:
                continue
            sd = comfy.utils.load_torch_file(folder_paths.get_full_path_or_raise("loras", name), safe_load=True)
            model, clip = comfy.sd.load_lora_for_models(model, clip, sd, strength, strength)
            applied.append(f"{name}({strength:g})")

        nets = {}
        for slot, name in (("cn_tile", cn_tile), ("cn_line", cn_line)):
            nets[slot] = None
            if name != _NONE:
                net = comfy.controlnet.load_controlnet(folder_paths.get_full_path_or_raise("controlnet", name))
                net.bmk_is_union = getattr(net.control_model, "num_control_type", None) is not None or "union" in name.lower()
                nets[slot] = net

        label = f"{ckpt_name} | LoRA {', '.join(applied) or '없음'} | tile {cn_tile} | line {cn_line}"
        return (_Pipe(model=model, clip=clip, vae=vae, label=label, **nets),)


# ──────────────────────────────────────────────────────────────
# 노드: Refine
# ──────────────────────────────────────────────────────────────
def _digest(tensor):
    if tensor is None:
        return None
    return tuple(tensor.shape), hashlib.blake2b(tensor.contiguous().cpu().numpy(), digest_size=16).digest()


class BMKAnimagineRefine:
    """전신 타일 i2i → 얼굴 i2i → 합성을 한 노드에서 처리한다."""

    def __init__(self):
        self._drawn = {}  # 배치 번호 → 마지막으로 그린 전신·얼굴 결과. 노드가 캔버스에서 사라지면 함께 사라진다.

    @classmethod
    def INPUT_TYPES(cls):
        sam3 = [_NONE] + [n for n in folder_paths.get_filename_list("checkpoints") if "sam3" in n.lower()]
        taggers = [_NONE] + _tagger_models()
        base = _PRESETS["충실"]

        def f(default, tip, lo=0.0, hi=1.0, step=0.01, adv=True):
            return ("FLOAT", {"default": default, "min": lo, "max": hi, "step": step, "tooltip": tip, "advanced": adv})

        only = " (preset 이 '직접 설정' 일 때만 사용)"
        return {
            "required": {
                "pipe": (PIPE_TYPE,),
                "image": ("IMAGE",),
                "style_prompt": ("STRING", {"multiline": True, "default": _DEFAULT_STYLE, "tooltip": "모든 타일과 얼굴에 공통으로 들어가는 화풍·품질 프롬프트. LoRA 트리거 단어도 여기에."}),
                "character_prompt": ("STRING", {"multiline": True, "default": "", "tooltip": "인물 설명. 모든 타일과 얼굴에 들어갑니다."}),
                "part_prompts": ("STRING", {"multiline": True, "default": "[face] \n[hand] detailed fingers\n[weapon | sword, sword sheath] \n[feet | foot, shoe] ", "tooltip": "[이름 | SAM3 검색어] 프롬프트. 해당 부위가 보이는 타일에만 들어갑니다. [face] 는 얼굴 패스에도 쓰입니다."}),
                "negative": ("STRING", {"multiline": True, "default": _DEFAULT_NEGATIVE}),
                "preset": (list(_PRESETS) + [_CUSTOM], {"default": "충실", "tooltip": "충실: 형태·디자인 유지 / 균형 / 자유: 실루엣과 붓질을 풀어 줌 / 얼굴만: 전신은 그대로 두고 얼굴만 다시 그림 / 직접 설정: 강도 위젯 사용"}),
                "scale": ("FLOAT", {"default": 1.0, "min": 0.25, "max": 4.0, "step": 0.05, "tooltip": "출력 배율. 이 크기에서 바로 그립니다."}),
                "face_pass": ("BOOLEAN", {"default": True, "tooltip": "얼굴을 크게 잘라 따로 그립니다."}),
                "seed": ("INT", {"default": 8576647, "min": 0, "max": 0xffffffffffffffff, "control_after_generate": True}),
                "body_denoise": f(base["body_denoise"], "전신 변화량" + only),
                "body_tile_cn": f(base["body_tile_cn"], "전신 타일 컨트롤넷 강도" + only, hi=2.0),
                "body_line_cn": f(base["body_line_cn"], "전신 라인 컨트롤넷 강도" + only, hi=2.0),
                "cn_end": f(base["cn_end"], "컨트롤넷을 끄는 시점. 낮출수록 마무리 붓질이 자유로워집니다" + only),
                "face_denoise": f(base["face_denoise"], "얼굴 변화량" + only),
                "face_tile_cn": f(base["face_tile_cn"], "얼굴 타일 컨트롤넷 강도" + only, hi=2.0),
                "face_line_cn": f(base["face_line_cn"], "얼굴 라인 컨트롤넷 강도" + only, hi=2.0),
                "color_keep": f(0.8, "색상·채도를 원본에 맞추는 정도. 0 = 모델이 칠한 색 그대로, 1 = 원본 색. 명암과 붓질은 바뀌지 않습니다"),
                "steps": ("INT", {"default": 28, "min": 1, "max": 100, "advanced": True}),
                "cfg": f(7.0, "CFG", hi=30.0, step=0.1),
                "sampler": (comfy.samplers.KSampler.SAMPLERS, {"default": "euler_ancestral", "advanced": True}),
                "scheduler": (comfy.samplers.KSampler.SCHEDULERS, {"default": "karras", "advanced": True}),
                "tile_size": ("INT", {"default": 1216, "min": 512, "max": 2048, "step": 64, "advanced": True}),
                "tile_overlap": ("INT", {"default": 256, "min": 64, "max": 768, "step": 64, "advanced": True}),
                "face_size": ("INT", {"default": 1536, "min": 768, "max": 2048, "step": 64, "advanced": True, "tooltip": "얼굴을 그리는 해상도(정사각)."}),
                "face_crop": f(2.6, "얼굴 크기 대비 잘라 낼 범위. 키우면 머리카락과 장식까지 함께 그립니다.", lo=1.2, hi=5.0, step=0.1),
                "face_source": (["원본", "전신 결과"], {"default": "원본", "advanced": True, "tooltip": "얼굴 패스의 입력. 원본이면 얼굴은 한 번만 다시 그립니다."}),
                "part_detector": (sam3, {"default": sam3[-1], "advanced": True, "tooltip": "부위·얼굴을 찾을 SAM3 체크포인트. None 이면 부위별 프롬프트와 얼굴 패스를 쓰지 않습니다."}),
                "part_threshold": f(0.5, "부위 감지 문턱. 낮추면 더 많이 찾지만, 화면에 없는 부위를 엉뚱한 곳에서 찾을 수 있습니다", step=0.05),
                "auto_tag": (taggers, {"default": _default(taggers, "vit-large"), "advanced": True, "tooltip": "타일마다 보이는 것을 태그로 보탤 WD 태거. None 이면 끕니다."}),
                "tag_threshold": f(0.45, "자동 태그 문턱"),
                "tag_exclude": ("STRING", {"multiline": True, "default": _DEFAULT_EXCLUDE, "advanced": True, "tooltip": "자동 태그에서 뺄 태그. 비우면 모두 넣습니다."}),
                "keep_background": ("BOOLEAN", {"default": True, "advanced": True, "tooltip": "흰 배경 이미지에서 배경과 윤곽 밖의 옅은 번짐을 원본으로 되돌립니다."}),
                "canny_low": ("INT", {"default": 100, "min": 0, "max": 255, "advanced": True}),
                "canny_high": ("INT", {"default": 200, "min": 0, "max": 255, "advanced": True}),
            },
            "optional": {
                "upscale_model": ("UPSCALE_MODEL", {"tooltip": "scale > 1 일 때 먼저 적용할 업스케일 모델(선택). 없으면 lanczos."}),
                "face_mask": ("MASK", {"tooltip": "얼굴 위치를 직접 줄 때 연결합니다(자동 감지 대신)."}),
                # 예전 워크플로우와 API 프롬프트가 그대로 돌도록 선택 입력으로, 맨 뒤에 둔다.
                "eye_redraw": ("BOOLEAN", {"default": False, "tooltip": "완성한 그림에서 눈만 다시 그립니다. 다른 값이 그대로면 전신·얼굴은 지난 결과를 다시 씁니다. seed 는 fixed 로 두세요."}),
                # 문자열은 제어 위젯의 이름이 된다. True 로 두면 seed 의 것과 이름이 같아 저장값이 섞인다.
                "eye_seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffffffffffff, "control_after_generate": "eye_seed_control", "tooltip": "눈을 다시 그릴 시드. seed 와 같은 숫자면 지금 얼굴과 같은 눈이 나옵니다. eye_redraw 가 켜져 있을 때만 쓰입니다."}),
                "eye_negative": ("STRING", {"multiline": True, "default": "", "placeholder": "눈에만 더할 부정 프롬프트 (예: red pupils, red eyes)", "tooltip": "눈을 다시 그릴 때만 negative 뒤에 붙습니다."}),
            },
        }

    RETURN_TYPES = ("IMAGE", "IMAGE", "IMAGE", "STRING")
    RETURN_NAMES = ("image", "faces", "tile_map", "info")
    OUTPUT_TOOLTIPS = ("완성 이미지", "얼굴 원본 | 결과 비교", "타일과 감지한 부위 확인용", "실제로 쓴 값과 타일별 프롬프트")
    FUNCTION = "run"
    CATEGORY = "BMK/Image"
    DESCRIPTION = ("Animagine-XL 화풍으로 전신을 타일 i2i 하고 얼굴을 따로 크게 그려 합성하는 올인원 노드입니다. "
                   "부위별 프롬프트, 타일·라인 컨트롤넷, 업스케일을 한 번에 처리합니다.")
    SEARCH_ALIASES = ["animagine", "tiled i2i", "upscale", "face detailer", "multidiffusion", "화풍 변환", "타일 업스케일", "얼굴 보정", "부위별 프롬프트"]

    def run(self, pipe, image, upscale_model=None, face_mask=None, eye_redraw=False, eye_seed=0, eye_negative="", **kw):
        outs = []
        for i in range(image.shape[0]):
            one = image[i:i + 1, ..., :3]
            mask = None if face_mask is None else face_mask[min(i, face_mask.shape[0] - 1)]
            drawn, reused = self._draw_or_reuse(i, pipe, one, upscale_model, mask, kw)
            out, tile_map, info = drawn["out"], drawn["tile_map"], list(drawn["info"])
            if reused:
                info.append("전신·얼굴은 지난 결과를 다시 씀")
            if eye_redraw:
                out, tile_map, lines = self._redraw_eyes(pipe, drawn, eye_seed, eye_negative)
                info += lines
            outs.append((self._fit(out, one, drawn), self._compare(out, drawn), tile_map, "\n".join(info)))
        self._drawn = {i: d for i, d in self._drawn.items() if i < len(outs)}
        faces = [o[1] for o in outs if o[1] is not None]
        width = max((f.shape[2] for f in faces), default=64)
        faces = [_resize(f, width, round(f.shape[1] * width / f.shape[2])) for f in faces]
        return (torch.cat([o[0] for o in outs]), torch.cat(faces) if faces else torch.zeros(1, 64, 64, 3),
                torch.cat([o[2] for o in outs]), "\n\n".join(o[3] for o in outs))

    def _draw_or_reuse(self, i, pipe, image, upscale_model, face_mask, s):
        """(전신·얼굴 결과, 다시 썼는지). 눈 관련 값만 바뀌었으면 지난번에 그린 것을 돌려준다."""
        key = (_digest(image), _digest(face_mask), s)
        old = self._drawn.get(i)
        if old and old["key"] == key and old["pipe"]() is pipe and old["upscale_model"]() is upscale_model:
            return old, True
        self._drawn.pop(i, None)
        new = self._draw(pipe, image, upscale_model, face_mask, s)
        # 모델은 약한 참조로만 기억한다. 로더 설정을 바꿨을 때 예전 모델이 메모리에 남지 않게.
        new.update(key=key, pipe=weakref.ref(pipe),
                   upscale_model=(lambda: None) if upscale_model is None else weakref.ref(upscale_model))
        self._drawn[i] = new
        return new, False

    def _draw(self, pipe, image, upscale_model, face_mask, s):
        """전신 → 얼굴 → 색·배경 정리. 눈만 다시 그릴 때 쓸 얼굴별 재료도 함께 담는다."""
        strengths = {k: s[k] for k in _STRENGTH_KEYS} if s["preset"] == _CUSTOM else _PRESETS[s["preset"]]
        s = {**s, **strengths}

        # 캔버스: 최종 크기를 64 배수로 맞춰 그리고 마지막에 정확한 크기로 되돌린다.
        out_w, out_h = round(image.shape[2] * s["scale"]), round(image.shape[1] * s["scale"])
        W, H = max(512, round(out_w / 64) * 64), max(512, round(out_h / 64) * 64)
        src = image.cpu()
        if upscale_model is not None and s["scale"] > 1:
            from comfy_extras.nodes_upscale_model import ImageUpscaleWithModel
            src = ImageUpscaleWithModel.execute(upscale_model, src)[0].cpu()
        src = _resize(src, W, H)

        parts = parse_part_prompts(s["part_prompts"])
        face_part = next((p for p in parts if p["name"].lower() == "face"), None)
        want_face = s["face_pass"] and face_mask is None
        queries = [p for p in parts if p["prompt"]]
        if want_face and face_part not in queries:
            queries.append(face_part or {"name": "face", "queries": ["face"], "prompt": ""})
        masks = detect_parts(s["part_detector"], src, queries, s["part_threshold"])
        if face_mask is not None:
            m = F.interpolate(face_mask[None, None].float(), size=(H, W), mode="bilinear")[0, 0] > 0.5
            masks[face_part["name"] if face_part else "face"] = m.cpu()

        info = [f"모델: {pipe['label']}",
                f"캔버스 {W}×{H} → 출력 {out_w}×{out_h} | preset {s['preset']} | "
                + ", ".join(f"{k}={strengths[k]:g}" for k in _STRENGTH_KEYS)
                + f" | steps {s['steps']}, cfg {s['cfg']:g}, {s['sampler']}/{s['scheduler']}, seed {s['seed']}",
                "감지한 부위: " + (", ".join(f"{k} {100 * v.float().mean():.1f}%" for k, v in masks.items()) or "없음")]

        # ── 전신 ──
        tiles = make_tiles(W, H, s["tile_size"], s["tile_overlap"])
        boxes = [(t["x"] * 8, t["y"] * 8, (t["x"] + t["w"]) * 8, (t["y"] + t["h"]) * 8) for t in tiles]
        crops = [src[0, y0:y1, x0:x1] for x0, y0, x1, y1 in boxes]
        blank = [bool((c.amax(dim=(0, 1)) - c.amin(dim=(0, 1))).max() < 0.06) for c in crops]
        prompts = [None] * len(tiles)
        body = src
        if s["body_denoise"] > 0:
            live = [i for i, b in enumerate(blank) if not b]
            tags = [""] * len(live)
            if s["auto_tag"] != _NONE and live:
                tags = tag_images(s["auto_tag"], [crops[i] for i in live], s["tag_threshold"], s["tag_exclude"])
            for i, tag in zip(live, tags):
                here = [p["prompt"] for p in tile_parts([p for p in parts if p["prompt"]], masks, boxes[i])]
                prompts[i] = _join(s["style_prompt"], s["character_prompt"], *here, tag)
                info.append(f"[타일 {i + 1}] {_join(*here, tag)}")
            body = redraw(pipe, src, tiles, prompts, s["negative"], s, s["body_denoise"], s["body_tile_cn"], s["body_line_cn"], s["seed"])
        out = body

        # ── 얼굴 ──
        face = masks.get(face_part["name"] if face_part else "face")
        found = face_boxes(face, s["face_crop"], W, H) if s["face_pass"] else []
        base = src if s["face_source"] == "원본" else body
        faces = []
        for i, (x, y, size) in enumerate(found):
            n = s["face_size"]
            crop = _resize(base[:, y:y + size, x:x + size], n, n)
            text = _join(s["style_prompt"], s["character_prompt"], "face focus, portrait", face_part["prompt"] if face_part else "")
            drawn = redraw(pipe, crop, make_tiles(n, n, n, 0), [text], s["negative"], s,
                           s["face_denoise"], s["face_tile_cn"], s["face_line_cn"], s["seed"] + 1 + i)
            m = face_blend_mask(size)[None, ..., None]
            out = out.clone()
            out[:, y:y + size, x:x + size] = out[:, y:y + size, x:x + size] * (1 - m) + _resize(drawn, size, size) * m
            info.append(f"[얼굴 {i + 1}] 위치 ({x}, {y}) 크기 {size}px → {n}px")
            faces.append({"at": (slice(None), slice(y, y + size), slice(x, x + size)), "crop": crop, "text": text})
        if s["face_pass"] and not found:
            info.append("얼굴을 찾지 못해 얼굴 패스를 건너뜀")
            logger.warning("%s 얼굴을 찾지 못해 얼굴 패스를 건너뜁니다.", _TAG)

        sigma = max(2.0, W / 800)
        for f in faces:
            f.update(src=src[f["at"]].clone(), raw=out[f["at"]].clone(), face=face[f["at"][1:]].clone())
        out = keep_color(out, src, s["color_keep"], sigma=sigma, face=face)
        if s["keep_background"]:
            out = restore_background(out, src, margin=max(24, W // 64))
        return {"out": out, "faces": faces, "found": found, "sigma": sigma, "s": s, "info": info, "size": (out_w, out_h),
                "body_kept": body is src, "tile_map": self._tile_map(src, boxes, prompts, masks, found)}

    @staticmethod
    def _redraw_eyes(pipe, drawn, seed, negative):
        """얼굴 패스를 seed 로 한 번 더 돌려 눈 자리만 바꾼다 → (그림, 눈을 표시한 tile_map, info 줄)."""
        s, out, tile_map, info = drawn["s"], drawn["out"].clone(), drawn["tile_map"].clone(), []
        k = tile_map.shape[2] / out.shape[2]
        if not drawn["faces"]:
            info.append("얼굴 패스 결과가 없어 눈을 다시 그리지 않음 (face_pass, part_detector 확인)")
            logger.warning("%s 얼굴 패스 결과가 없어 눈을 다시 그리지 않습니다.", _TAG)
        for i, f in enumerate(drawn["faces"]):
            eyes = detect_parts(s["part_detector"], f["src"], [{"name": "eye", "queries": [_EYE_QUERY]}], _EYE_THRESHOLD).get("eye")
            if eyes is None or not eyes.any():
                info.append(f"[눈 {i + 1}] 눈을 찾지 못해 그대로 둠")
                logger.warning("%s 얼굴 %d 에서 눈을 찾지 못해 그대로 둡니다.", _TAG, i + 1)
                continue
            n, size = f["crop"].shape[1], f["src"].shape[1]
            new = redraw(pipe, f["crop"], make_tiles(n, n, n, 0), [f["text"]], _join(s["negative"], negative), s,
                         s["face_denoise"], s["face_tile_cn"], s["face_line_cn"], seed + 1 + i)
            m = face_blend_mask(size)[None, ..., None]
            new = f["raw"] * (1 - m) + _resize(new, size, size) * m
            new = keep_color(new, f["src"], s["color_keep"], sigma=drawn["sigma"], face=f["face"])
            w = soften_eyes(eyes)
            out[f["at"]] = out[f["at"]] * (1 - w) + new * w
            info.append(f"[눈 {i + 1}] seed {seed} 로 다시 그림 (얼굴 크롭의 {100 * eyes.float().mean():.1f}%)")

            y, x = f["at"][1].start, f["at"][2].start
            small = _resize(w.expand(-1, -1, -1, 3), max(1, round(size * k)), max(1, round(size * k)), "bilinear")
            spot = tile_map[:, round(y * k):, round(x * k):][:, :small.shape[1], :small.shape[2]]
            small = small[:, :spot.shape[1], :spot.shape[2]]
            spot.copy_(spot * (1 - small) + torch.tensor([1.0, 0.0, 1.0]) * small)
        return out, tile_map, info

    @staticmethod
    def _compare(out, drawn):
        """얼굴마다 원본 | 결과. 얼굴이 없으면 None."""
        n = drawn["s"]["face_size"]
        rows = [_resize(torch.cat([f["src"], out[f["at"]]], dim=2), 2 * n, n) for f in drawn["faces"]]
        return torch.cat(rows, dim=1) if rows else None

    @staticmethod
    def _fit(out, image, drawn):
        """캔버스 → 출력 크기."""
        final = _resize(out, *drawn["size"])
        if drawn["body_kept"] and final.shape == image.shape:  # 전신을 그리지 않았으면 크기 맞춤으로 생긴 흐림도 남기지 않는다
            final = keep_outside(final, image.cpu(), drawn["found"], out.shape[2], out.shape[1])
        return final

    @staticmethod
    def _tile_map(src, boxes, prompts, masks, faces, width=1024):
        """타일 경계(그린 것 = 노랑, 건너뛴 것 = 회색), 부위 마스크, 얼굴 크롭(빨강)을 겹친 확인용 그림."""
        k = width / src.shape[2]
        a = (_resize(src, width, round(src.shape[1] * k))[0].numpy() * 255).astype(np.uint8).copy()
        palette = [(230, 60, 60), (60, 160, 240), (70, 200, 90), (200, 110, 230), (240, 160, 40), (40, 200, 200)]
        for i, (name, m) in enumerate(masks.items()):
            small = cv2.resize(m.numpy().astype(np.uint8), (a.shape[1], a.shape[0]), interpolation=cv2.INTER_NEAREST) > 0
            a[small] = (a[small] * 0.55 + np.array(palette[i % len(palette)]) * 0.45).astype(np.uint8)
            cv2.putText(a, name.encode("ascii", "replace").decode(), (10, 28 + 28 * i), cv2.FONT_HERSHEY_SIMPLEX, 0.8, palette[i % len(palette)], 2)
        for i, ((x0, y0, x1, y1), p) in enumerate(zip(boxes, prompts)):
            color = (235, 190, 0) if p is not None else (170, 170, 170)
            cv2.rectangle(a, (int(x0 * k) + 2, int(y0 * k) + 2), (int(x1 * k) - 3, int(y1 * k) - 3), color, 2)
            cv2.putText(a, str(i + 1), (int((x0 + x1) / 2 * k) - 10, int((y0 + y1) / 2 * k) + 10), cv2.FONT_HERSHEY_SIMPLEX, 0.9, color, 2)
        for x, y, size in faces:
            cv2.rectangle(a, (int(x * k), int(y * k)), (int((x + size) * k), int((y + size) * k)), (255, 0, 0), 4)
        return torch.from_numpy(a.astype(np.float32) / 255.0)[None]


NODE_CLASS_MAPPINGS = {
    "BMKAnimagineLoader": BMKAnimagineLoader,
    "BMKAnimagineRefine": BMKAnimagineRefine,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "BMKAnimagineLoader": "BMK Animagine Loader",
    "BMKAnimagineRefine": "BMK Animagine Refine",
}
