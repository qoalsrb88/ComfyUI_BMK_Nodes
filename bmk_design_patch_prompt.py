"""BMK Design Patch Prompt — 크롭 1개의 GPT 이미지 편집 프롬프트를 스펙에서 결정적으로 렌더(+변형)하고, 전송 전 이미지를 평탄화하는 순수 모듈.

배경
----
Design Patch(가제 Multi Layer Crop Edit)는 일러스트의 크롭마다 GPT 편집 후보를 만들어 PSD 로 되돌린다.
이 모듈은 그중 "무엇을 보낼지"를 담당한다. ComfyUI 에 의존하지 않는다(numpy / PIL / scipy + 같은 패키지 store).

- 렌더러: 시제품 `_proto\\work_prompts\\gpt_edit_prompt.py` 의 문장과 코드를 **그대로** 이식했다.
  같은 스펙 → 바이트 단위로 같은 프롬프트(난수 없음, 순서 고정, 공유 레퍼런스 중복 제거).
  템플릿 문장을 바꾸면 TEMPLATE_VERSION 을 올릴 것(cell_key 에 들어가 "템플릿 변경" 신규 사유가 된다).
- 평탄화: 크롭의 투명 여백 아래 RGB 는 (0,0,0) 이고, 알파를 버리고 보내면 GPT 가 그 자리를 검정 띠로 그린다
  (실측: 007 오른쪽 18.4%, 001 8.3%). 레퍼런스 컷아웃의 투명 아래 RGB 도 제각각(회색 잔상, 흰색 등)이다.
  → 크롭은 edge-replicate(가장 가까운 불투명 픽셀 색), 레퍼런스는 단색 매트(#808080) 위 합성으로 평탄화해 보낸다.

공개 API
--------
- TEMPLATE_VERSION = "dp-prompt/1"
- render(spec) -> {"prompt": str, "images": [path, ...], "legend": [str, ...]}
    images = 업로드 순서(Image 1 = canvas → guide → before_paste → 타깃 순서 refs, 중복 제거). prompt 의 @imageN 과 1:1.
- variants(spec) -> {name: variant}
    이름: V1_standard / V2_isolate_<id>(타깃 2개 이상) / V3_freer_shape(ref_correct·fix 타깃이 있을 때) / V4_checklist.
    variant = 변형 스펙 dict + 렌더 결과 키(prompt / images / legend). 파일 역할이 있으면 apply_role_legend 로
    각 변형의 범례와 타깃 글을 조립한다. 역할이 없으면 render(v) 와 같은 결과다.
- variant_specs(spec) -> {name: spec}            렌더 결과 키가 없는 순수 변형 스펙.
- select_variants(all_variants, wanted) -> dict  "V1,V4" 로 고름(V2 → V2_isolate_* 전부, 없는 변형은 건너뜀).
- validate_spec(spec) -> list[str]               렌더 전 점검(빈 목록 = 문제 없음). render 는 시제품처럼 검사하지 않는다.
- flatten_canvas(rgba) -> (rgb HxWx3 uint8, info)
- flatten_ref(rgba, matte=(128,128,128)) -> rgb HxWx3 uint8
- spec_from_manifest(crop, target, refs_dir, glossary, overrides) -> spec   매니페스트 crop/target 항목 → 최소 스펙.
- auto_pick_ref(crop_name, refs_auto) -> str      refs_auto 중 Prepare 가 고르는 1장(아래 refs 규칙 — Studio S2 refs.seed_link 도 이것).
- UX v2 본문 경로(파일 끝 절): v2_of / v2_update / v2_roles / v2_layout / v2_images / roles_problem / v2_input_hash / v2_state / render_body / body_problem / text_problem,
  BODY_TEMPLATE = "dp-body/1" · BODY_VARIANT = "B1_body". 스펙의 "_v2" 가 없으면 아무것도 바뀌지 않는다.

스펙 형식 (JSON 직렬화 가능 dict — 시제품 docstring 과 같음)
------------------------------------------------------------
{
  "crop_id": "002_toast_right",
  "canvas": "path.png",                 # Image 1 (paste_harmonize 이면 붙여넣은 합성본)
  "before_paste": "path.png" | null,    # paste_harmonize 타깃이 있을 때만 사용
  "guide": "path.png" | null,           # 가이드 1장을 가이드 타깃 전부가 공유
  "style_note": "..." | "",             # @image1 렌더링을 구체적으로 묘사(선택)
  "preserve": ["...", ...],             # 타깃 근처에서 바뀌면 안 되는 것(이름으로)
  "notes": "",                          # 맨 끝에 붙는 자유 문장
  "ref_style": "at" | "plain" | "both", # 토큰 "@image1" / "Image 1" / 범례에 둘 다
  "targets": [
    {"id": "A", "name": "toast hair clip",
     "mode": "ref_correct" | "self_restore" | "sketch_guide" | "paste_harmonize",
     "action": "fix" | "add" | "relocate" | "replace",          # 기본 fix (sketch_guide 는 add)
     "refs": ["path.png", ...], "ref_object": "the toast-shaped clip", "ref_ignore": "the white hair ...",
     "detail": "...", "must_not": ["..."], "location": "on the ... (가이드 없이 add 일 때)",
     "shape": "locked" | "moderate" | "free",
     "guide_color": "green", "guide_type": "outline" | "blob" | "path" | "area",
     "occluded_by": "..." | "", "defects": "..." (self_restore),
     "text": "none" | "keep" | "plausible" | "exact_ref",
     "ref_view": "same" | "different"}                          # 레퍼런스가 다른 각도/포즈
  ]
}
렌더러는 위에 없는 키(warnings, bbox, prompt 등)를 무시한다.

평탄화 규칙
-----------
- 입력: HxWx4 / HxWx3 의 uint8 또는 float(0..1) 배열, 또는 PIL.Image. 출력은 항상 새 HxWx3 uint8.
- flatten_canvas: 알파<255 픽셀을 "가장 가까운 완전 불투명(255) 픽셀의 색"(scipy distance_transform_edt 의
  최근접 인덱스) 위에 자기 알파로 합성한다. 알파 0 → 최근접 불투명 색 그대로(edge-replicate),
  부분 알파 → 둘의 알파 혼합, 불투명 → 비트 그대로. 투명 영역이 한 변에 붙은 띠면 np.pad(mode="edge") 와 비트 동일.
  완전 불투명 픽셀이 하나도 없으면 ValueError. 복원 때는 info["filled_bbox"] 영역을 버리면 된다(여백은 정보가 아님).
- flatten_ref: out = (rgb·a + matte·(255−a) + 127) // 255 (정수 연산). 알파 0 → 정확히 매트색.
  PIL alpha_composite 와 ±1 이내(00.크롭레퍼런스 _t 컷아웃 16개는 차 0).

spec_from_manifest 규칙 (최소 스펙)
-----------------------------------
- target: 매니페스트 타깃 dict 하나, 또는 None(크롭의 모든 타깃 → 다중 타깃 스펙).
- 이름: overrides 타깃 name → target.name_en → store.translate(label, glossary) → label 그대로(+경고).
- refs: self_restore 면 늘 비운다(스펙·매니페스트에 refs 가 남아 있어도 올리지 않는다). 그 밖에는
  overrides 타깃 refs → target.refs → crop.refs_auto 순서로 고른다. refs_send_all 이 True 면 대표부터 중복 없이
  refs_auto 전체를 사용한다. 기본값에서는 1장을 고른다(+경고):
  crop.refs_main(Studio S2 가 고정한 대표)이 refs_auto 안이면 그것, 아니면 자동 선택(auto_pick_ref) —
  크롭 이름으로 시작 → `_t` 컷아웃 → 크롭 이름과 공통 접두 길이 → refs_auto 순서. crop.refs_roles 에 화풍·포즈 역할로
  적힌 그림은 자동 선택에서 뒤로 미룬다(디자인 그림이 있으면 그 안에서 — Wave 1 묶음 1-A §12.5 ①. 고정한 대표는 그대로).
  refs_dir 가 있으면 상대 경로를 refs_dir 기준으로 합치고, 없는 파일은 경고.
- mode: overrides → target.mode → "ref_correct". 렌더가 깨지는 조합은 고치고 경고:
  sketch_guide 인데 spec guide 없음 → ref_correct, ref_correct·sketch_guide 인데 refs 없음 → self_restore.
- guide_color·guide_type 은 모드가 정해진 뒤 정리한다(normalize_guide_keys): guide_color 는 앞뒤 공백을 떼고 빈 값이면
  없는 것으로, self_restore 면 뺀다(가이드 그림을 올리지 않는다), sketch_guide 에 없으면 green. guide_type 이 빈 값이면
  뺀다(outline). 렌더러는 시제품 그대로라 값을 다듬지 않으므로 — render 에 넘기는 스펙은 이 함수를 거친 것이어야 한다.
- ref_correct·sketch_guide 의 detail 이 비면 DEFAULT_DETAIL 을 넣고 경고(빈 detail 은 "in @image2: ." 로 렌더됨).
- 크롭 공통 키(canvas, guide, before_paste, ref_style, style_note, preserve, notes)는 overrides 가 이긴다.
  canvas 기본값 = crop.source(프로젝트 루트 기준 상대 경로, 평탄화 전 원본) — 평탄화본으로 바꾸는 것은 호출자 몫.
- overrides 는 스펙과 같은 모양(specs/<crop_id>.json). overrides["targets"] 의 같은 id 항목을 키 단위로 덮어쓴다.
  모르는 키는 무시하고 경고("_" 로 시작하는 주석 키는 조용히 무시).
- 경고는 spec["warnings"](list[str], 한국어)에만 담는다(노드 report 가 보여줌).

버전 이력
---------
v1 (2026-10, M1) — 시제품 gpt_edit_prompt.py(2026-10-06) 문장 그대로 이식(TEMPLATE_VERSION "dp-prompt/1").
  rendered/*.spec.json 5건(toast, pen, fingers, toast_paste, self_receipt)의 .txt 와 바이트 일치 확인.
  flatten_canvas / flatten_ref / spec_from_manifest / validate_spec / select_variants 추가.
Studio S2 (2026-10, TEMPLATE_VERSION 그대로) — _auto_pick_ref → 공개 이름 auto_pick_ref(refs.seed_link 가 같은 규칙),
  refs 선택에 crop.refs_main. 렌더러·변형·평탄화는 바꾸지 않음(고정 때 refs_main = 지금 자동 선택이라 cell_key 그대로).
UX v2-A (2026-11, TEMPLATE_VERSION 그대로) — 스펙 "_v2"(목적·한국어 지시·AI 자동·쓸 글)와 본문 경로(render_body — 틀은 render 의 것,
  Target…Integration 만 "Request:" + 본문, template 칸 "dp-body/1"). 렌더러·변형·평탄화는 바꾸지 않음(_v2 없는 스펙은 바이트 그대로).
충실도 감사 F-009·F-010 (2026-11, TEMPLATE_VERSION 그대로) — self_restore 는 레퍼런스·가이드를 올리지 않고, 빈 guide_color 는 없는
  것으로, sketch_guide 의 기본색은 green. **렌더러는 고치지 않고** spec_from_manifest 의 정리(normalize_guide_keys)로 낸다.
  결과가 달라지는 스펙 = self_restore 에 refs·guide_color 가 적혀 있던 것, guide_color 가 빈 값(빈 글·공백뿐·null·false·0·빈 목록)
  이거나 앞뒤에 공백·줄바꿈이 붙어 있던 것 — 그 크롭의 cell_key 는 바뀐다(다음 실행에서 새 생성으로 잡힌다). 그 밖의 스펙은
  바이트 그대로. 본문 경로(render_body)의 줄바꿈 검사는 정리된 값을 본다 — 틀에 들어가지 않는 줄바꿈(self_restore 의 guide_color,
  앞뒤에만 붙은 줄바꿈)은 막지 않고, 값 가운데의 줄바꿈은 지금처럼 막는다.
"""

from __future__ import annotations

import copy
import logging
import os
import re
import unicodedata

import numpy as np
from PIL import Image
from scipy import ndimage

try:
    from . import bmk_design_patch_store as store
except ImportError:  # 단독 실행/테스트
    import bmk_design_patch_store as store

logger = logging.getLogger(__name__)

_TAG = "[ComfyUI_BMK_Nodes::DesignPatch]"

TEMPLATE_VERSION = "dp-prompt/1"
PROMPT_HEAD = "Input images, in upload order:"  # render() 가 내는 프롬프트의 첫 줄(시험이 같은지 본다) — 가져오기 창이 스튜디오가 만든 조각을 가릴 때 쓴다

MODES = ("ref_correct", "self_restore", "sketch_guide", "paste_harmonize")
ACTIONS = ("fix", "add", "relocate", "replace")
REF_STYLES = ("at", "plain", "both")
REF_VIEWS = ("same", "different")
DEFAULT_MATTE = (128, 128, 128)
# spec_from_manifest 가 detail 이 빈 ref_correct / sketch_guide 타깃에 넣는 기본 설명(스펙 데이터, 템플릿 문장 아님).
DEFAULT_DETAIL = "its shape, colors, materials, and surface details"

_CROP_KEYS = ("canvas", "guide", "before_paste", "ref_style", "style_note", "preserve", "notes")
_TARGET_KEYS = ("action", "ref_object", "ref_ignore", "detail", "must_not", "location", "shape", "guide_color",
                "guide_type", "occluded_by", "defects", "text", "ref_view", "bbox")


# ════════════════════════════════════════════════════════════════
# 렌더러 — 시제품 gpt_edit_prompt.py 에서 그대로 이식 (GUIDE_NOUN ~ _target_line 수정 금지, 테스트가 AST 대조)
# ════════════════════════════════════════════════════════════════
GUIDE_NOUN = {"outline": "outline", "blob": "solid shape", "path": "line", "area": "hatched area"}
GUIDE_RULE = {
    "outline": "Follow the outline closely for its silhouette and extent.",
    "blob": "The solid shape marks only its position and approximate size; take the exact shape from the reference.",
    "path": "The line is the centerline it follows; draw it along this path at a natural width.",
    "area": "The hatched area marks the region it should cover.",
}
SHAPE = {
    "locked": " Keep its current silhouette and volume; change only its surface design and details.",
    "moderate": " Change its outline only where the reference design requires it.",
    "free": " Its shape and proportions may change as much as the reference design requires, adapted to the pose,"
            " perspective, and attachment point in {c}.",
}
TEXT = {
    "none": "",
    "keep": " Keep any writing at its current legibility; do not invent words or numbers.",
    "plausible": " Where its writing is illegible, render short, plausible text that suits the object.",
    "exact_ref": " Copy its lettering glyph by glyph from {r} exactly as drawn; do not substitute real or different characters.",
}


def _join(items):
    items = list(items)
    if len(items) <= 1:
        return "".join(items)
    if len(items) == 2:
        return f"{items[0]} and {items[1]}"
    return ", ".join(items[:-1]) + f", and {items[-1]}"


def _plan_images(spec):
    """Upload order: canvas, guide, before-paste, then refs in target order (deduplicated)."""
    order, roles = [], {}

    def add(path, role):
        if path not in roles:
            order.append(path)
            roles[path] = []
        roles[path].append(role)

    add(spec["canvas"], ("canvas", None))
    if spec.get("guide") and any(t["mode"] == "sketch_guide" or t.get("guide_color") for t in spec["targets"]):
        add(spec["guide"], ("guide", None))
    if spec.get("before_paste") and any(t["mode"] == "paste_harmonize" for t in spec["targets"]):
        add(spec["before_paste"], ("before", None))
    for t in spec["targets"]:
        for r in t.get("refs", []):
            add(r, ("ref", t["id"]))
    return order, roles


def render(spec: dict) -> dict:
    style = spec.get("ref_style", "at")
    order, roles = _plan_images(spec)
    idx = {p: i + 1 for i, p in enumerate(order)}

    def tok(path):
        i = idx[path]
        return f"Image {i}" if style == "plain" else f"@image{i}"

    c = tok(spec["canvas"])
    g = tok(spec["guide"]) if spec.get("guide") in idx else None
    b = tok(spec["before_paste"]) if spec.get("before_paste") in idx else None
    targets = spec["targets"]
    multi = len(targets) > 1
    pasted = any(t["mode"] == "paste_harmonize" for t in targets)

    # Legend
    legend = []
    for p in order:
        i = idx[p]
        head = f"Image {i} ({tok(p)})" if style == "both" else tok(p)
        kinds = [r[0] for r in roles[p]]
        if "canvas" in kinds:
            what = ("the canvas: a crop of a finished illustration into which reference cutouts were roughly pasted."
                    if pasted else "the canvas: a crop of a finished illustration.") + " This is the image to edit."
        elif "guide" in kinds:
            what = f"placement guide: a copy of {c} with colored annotation marks. Instructions only."
        elif "before" in kinds:
            what = f"the same crop before the cutouts were pasted. Use it only to restore surroundings."
        else:
            owners = [r[1] for r in roles[p] if r[0] == "ref"]
            objs = []
            for t in targets:
                if t["id"] in owners and t.get("ref_object"):
                    objs.append(t["ref_object"])
            ign = [t["ref_ignore"] for t in targets if t["id"] in owners and t.get("ref_ignore")]
            label = ("Targets " if len(owners) > 1 else "Target ") + _join(owners) if multi else "the target"
            what = f"design reference for {label}" + (f" ({_join(dict.fromkeys(objs))})" if objs else "") + "."
            if ign:
                what += f" Ignore {ign[0]}."
        legend.append(f"- {head}: {what}")
    lines = ["Input images, in upload order:", *legend, ""]

    # Canvas
    canvas = (f"Canvas: Edit {c} and output only its finished edit. Keep {c}'s framing, composition, and aspect ratio"
              f" exactly, so every unchanged area stays aligned with it.")
    if len(order) > 1:
        canvas += " Use the other images only as described here; never take their framing, backgrounds, or unrelated content."
    lines.append(canvas)

    # Guide
    guided = [t for t in targets if t["mode"] == "sketch_guide" or (t["mode"] == "paste_harmonize" and t.get("guide_color") and g)]
    if guided and g:
        marks = _join(f"{t['guide_color']} {GUIDE_NOUN[t.get('guide_type', 'outline')]}" + (f" = Target {t['id']}" if multi else "")
                      for t in guided)
        lines.append(f"Guide: {g} is {c} with annotation marks ({marks}). The marks only show where things go and how"
                     f" much area they cover; they are not artwork. The output must contain no trace of them.")

    # Targets
    lines.append("Targets (change only these):" if multi else "Target:")
    for t in targets:
        lines.append(_target_line(t, c, g, b, tok, multi))

    # Integration
    style_note = spec.get("style_note") or "its line weight and line color, shading style, texture, and level of detail"
    if any(t["mode"] != "self_restore" for t in targets):
        lines.append(f"Integration: Paint {'each target' if multi else 'the target'} in {c}'s own rendering—{style_note}—so it looks"
                     f" painted together with the surrounding illustration. Take base colors and materials from the"
                     f" references, but show them under {c}'s lighting and color grading. Do not copy the references'"
                     f" line art, flat lighting, or backgrounds.")
    else:
        lines.append(f"Integration: Match {c}'s colors, materials, lighting, line quality, texture, and level of detail."
                     f" Keep intentional brushwork, softness, and effects; avoid blanket smoothing, sharpening, or added detail.")

    # Preserve
    keep = spec.get("preserve") or []
    keep_txt = f", especially {_join(keep)}" if keep else ""
    lines.append(f"Preserve: Leave everything outside the {'targets' if multi else 'target'} as it is in {c}{keep_txt}. Do not"
                 f" re-line, sharpen, smooth, recolor, or restyle untouched areas; keep the overall brightness, saturation,"
                 f" and color temperature; add no other objects. Around {'each target' if multi else 'the target'}, adjust only"
                 f" the edges, overlaps, and contact shadows needed to blend it in.")
    if spec.get("notes"):
        lines.append(f"Notes: {spec['notes']}")
    return {"prompt": "\n".join(lines), "images": order, "legend": legend}


def _target_line(t, c, g, b, tok, multi):
    name = t["name"]
    refs = [tok(r) for r in t.get("refs", [])]
    r = _join(refs) if refs else ""
    obj = t.get("ref_object") or f"the {name}"
    head = f"- Target {t['id']} — {name}" if multi else f"- {name[0].upper() + name[1:]}"
    detail = t.get("detail", "").rstrip(".")
    must_not = t.get("must_not") or []
    mode, action = t["mode"], t.get("action")
    text = TEXT[t.get("text", "none")].format(r=r or c)
    if t.get("ref_view") == "different" and mode in ("ref_correct", "sketch_guide"):
        text += f" {r} shows it from another angle; draw it at the angle and perspective it needs in {c}."

    if mode == "ref_correct":
        action = action or "fix"
        if action == "add":
            body = (f"Add the {name} {t.get('location', 'where it belongs')}, with the design of {obj} in {r}: {detail}."
                    f" Adapt it to {c}'s pose, perspective, surface curvature, and occlusion, at a scale consistent with"
                    f" the surrounding forms.")
        else:
            body = f"Correct the {name} in {c} to match {obj} in {r}: {detail}."
            if must_not:
                body += f" Remove {_join(must_not)}."
            body += SHAPE[t.get("shape", "moderate")].format(c=c) + " Keep its position, size, and orientation."
        return f"{head} (reference: {r}): {body}{text}"

    if mode == "sketch_guide":
        action = action or "add"
        col, gt = t.get("guide_color", "green"), t.get("guide_type", "outline")
        noun = f"{col} {GUIDE_NOUN[gt]}"
        verb = {"add": f"Add the {name} where {g} marks it with the {noun}.",
                "relocate": f"Move the {name}: remove it from its current place, restoring what lies behind it, and draw it"
                            f" where {g} marks it with the {noun}.",
                "replace": f"Replace what is inside the {noun} in {g} with the {name}.",
                "fix": f"Redraw the {name} inside the {noun} in {g}."}[action]
        body = (f"{verb} {GUIDE_RULE[gt]} Take its design from {obj} in {r}, adapted to the perspective, curvature,"
                f" and lighting at that spot: {detail}.")
        if must_not:
            body += f" Remove {_join(must_not)}."
        if t.get("occluded_by"):
            body += f" Keep it behind {t['occluded_by']}."
        return f"{head} (reference: {r}; guide: {noun} in {g}): {body}{text}"

    if mode == "paste_harmonize":
        where = f" (outlined in {t['guide_color']} in {g})" if g and t.get("guide_color") else ""
        body = (f"A cutout of the {name} has been roughly pasted into {c}{where}. Its design, position, scale, and"
                f" orientation are already correct—keep them. Re-render it so it belongs in the painting: clean up cutout"
                f" edges, halos, and leftover outlines; match {c}'s line weight, shading, texture, and sharpness;")
        if r:
            body += f" restore crisp detail from {r} where the paste is blurry;"
        occ = f" and let {t['occluded_by']} overlap it as before" if t.get("occluded_by") else ""
        body += f" add contact shadows{occ}; and remove any remains of the previous {name} around it."
        if b:
            body += f" Use {b} only to restore the surroundings where the paste left gaps or seams."
        if detail:
            body += f" Its design: {detail}."
        return f"{head} (reference: {r or 'none'}): {body}{text}"

    if mode == "self_restore":
        defects = f": {t['defects'].rstrip('.')}" if t.get("defects") else ""
        body = (f"Repair the {name} in {c}{defects}. Infer the intended form from intact parts of {c}—repeated shapes,"
                f" symmetry, materials, and what each part holds, connects to, or overlaps—and rebuild the simplest"
                f" coherent structure. Keep its silhouette, size, position, orientation, and design; change only what is"
                f" broken; where the form stays uncertain, keep it simple instead of inventing new detail.")
        return f"{head} (no reference): {body}{text}"
    raise ValueError(mode)


# ════════════════════════════════════════════════════════════════
# best-of-N 변형 (규칙은 시제품 variants() 와 동일)
# ════════════════════════════════════════════════════════════════
def variant_specs(spec: dict) -> dict:
    """V1 그대로, V2 타깃마다 단독, V3 형태 자유도 한 단계 위, V4 detail 체크리스트. {이름: 스펙(깊은 복사)}."""
    out = {"V1_standard": copy.deepcopy(spec)}
    if len(spec["targets"]) > 1:
        for t in spec["targets"]:
            s = copy.deepcopy(spec)
            s["targets"] = [copy.deepcopy(t)]
            if t["mode"] not in ("sketch_guide", "paste_harmonize") and not t.get("guide_color"):
                s["guide"] = None
            out[f"V2_isolate_{t['id']}"] = s
    s = copy.deepcopy(spec)
    bump = {"locked": "moderate", "moderate": "free", "free": "free"}
    changed = False
    for t in s["targets"]:
        if t["mode"] == "ref_correct" and t.get("action", "fix") == "fix":
            t["shape"] = bump[t.get("shape", "moderate")]
            changed = True
    if changed:
        out["V3_freer_shape"] = s
    s = copy.deepcopy(spec)
    for t in s["targets"]:
        parts = [p.strip() for p in t.get("detail", "").split(";") if p.strip()]
        if len(parts) > 1:
            t["detail"] = "all of these features — " + "; ".join(f"({i}) {q}" for i, q in enumerate(parts, 1))
    out["V4_checklist"] = s
    return out


def variants(spec: dict) -> dict:
    """{이름: 변형 스펙 + render 결과 키(prompt / images / legend)} — 모듈 docstring 참조."""
    return {name: {**s, **apply_role_legend(render(s), s.get("ref_roles"), spec=s)}
            for name, s in variant_specs(spec).items()}


_ROLE_LEGENDS = {
    "style": "art-direction and rendering finish reference ONLY. Take only line quality, shading, material rendering, "
             "color mood, and finish; NEVER copy its pose, composition, subject, or layout.",
    "pose_guide": "pose and structural guide ONLY (3D blocking, sketch, or anatomy crop). Match ONLY pose, perspective, "
                  "proportions, and anatomical connection; NEVER paste it as an extra person/object or copy its raw untextured shading.",
}
_REF_KINDS = {"style": "ref_style", "pose_guide": "ref_pose"}


def ref_kind(role):
    return _REF_KINDS.get(role, "ref")


def _after_legend(rendered):
    # 설명에 줄바꿈이 들어 있어도 render 가 돌려준 전체 범례 바로 뒤에서 끊는다.
    prefix = "\n".join([PROMPT_HEAD, *rendered["legend"], "", ""])
    return rendered["prompt"][len(prefix):]


def _mark_user_image_numbers(spec):
    """번호를 옮길 스펙 사본에서 사용자 글의 숫자만 잠시 표시한다. 경로는 그림 순서의 키이므로 보존한다."""
    import json
    source = json.dumps(spec, ensure_ascii=False, default=str)
    marker = "␟"  # 목록·dict의 repr 안에서도 그대로 출력되는 문자
    while marker in source:
        marker *= 2

    def mark(value):
        if isinstance(value, str):
            # 단일 타깃의 이름은 렌더러가 첫 글자를 대문자로 바꿀 수 있다.
            return re.sub(r"(@image|\b[Ii]mage )(?=\d)", lambda m: m[0] + marker, value)
        if isinstance(value, dict):
            return {mark(k): mark(v) for k, v in value.items()}
        if isinstance(value, (list, tuple)):
            return type(value)(mark(v) for v in value)
        return value

    def mark_fields(record, skip):
        return {k: v if k in skip else mark(v) for k, v in record.items()}

    marked = mark_fields(spec, ("canvas", "guide", "before_paste", "ref_roles", "targets"))
    marked["targets"] = [mark_fields(t, ("refs",)) for t in spec["targets"]]
    return marked, marker


def ref_only_paths(spec):
    """실제 업로드에서 레퍼런스 역할만 맡은 그림 경로."""
    paths, uses = _plan_images(spec)
    return [p for p in paths if all(kind == "ref" for kind, _ in uses[p])]


def apply_role_legend(rendered, ref_roles=None, *, spec=None, legend_only=False) -> dict:
    """본문은 범례만, 템플릿은 디자인 그림만 가리키는 타깃 글까지 조립한다."""
    if not ref_roles:
        return rendered
    if spec is not None:
        paths = ref_only_paths(spec)
    else:
        # render 결과만 받은 호출에서는 기준 렌더러의 레퍼런스 범례가 같은 구분을 담고 있다.
        paths = [p for p, line in zip(rendered["images"], rendered["legend"])
                 if line.partition(": ")[2].startswith("design reference for ")]
    tagged = {p: role for p in paths if isinstance(role := ref_roles.get(p), str) and role in _ROLE_LEGENDS}
    if not tagged:
        return rendered
    legend = []
    for path, line in zip(rendered["images"], rendered["legend"]):
        if path in tagged:
            line = line.partition(": ")[0] + ": " + _ROLE_LEGENDS[tagged[path]]
        legend.append(line)
    frame = _after_legend(rendered)
    result = {**rendered, "legend": legend}
    if spec is not None and not legend_only:
        targets, warnings = [], []
        for target in spec["targets"]:
            refs = [p for p in target.get("refs", []) if p not in tagged]
            t = {**target, "refs": refs}
            if t["mode"] in ("ref_correct", "sketch_guide") and not refs:
                t["mode"] = "self_restore"
                normalize_guide_keys(t)
                warnings.append(f"{t['id']}: 디자인 레퍼런스가 없어(포즈·화풍 그림만 연결) 기본 글을 레퍼런스 없는 꼴로 씁니다"
                                " — 지시문을 적으면 그 글이 쓰입니다")
            targets.append(t)
        lean_spec = {**spec, "targets": targets}
        lean_images, _ = _plan_images(lean_spec)
        full_numbers = {p: i for i, p in enumerate(rendered["images"], 1)}
        moved = {str(i): str(full_numbers[p]) for i, p in enumerate(lean_images, 1) if i != full_numbers[p]}
        if moved:
            lean_spec, marker = _mark_user_image_numbers(lean_spec)
        tail = _after_legend(render(lean_spec)).partition("\n")[2]
        if moved:
            tail = re.sub(r"(@image|\bImage )(\d+)\b", lambda m: m[1] + moved.get(m[2], m[2]), tail)
            tail = tail.replace(marker, "")
        canvas, _, full_tail = frame.partition("\n")
        if full_tail.startswith("Guide: ") and not tail.startswith("Guide: "):
            # 여기서는 full의 스케치 표시가 모두 빠졌다. 색 이름과 다중 타깃 ID의 줄바꿈도 원래 가이드 문장의 일부다.
            marks = [t for t in spec["targets"] if t["mode"] == "sketch_guide"]
            guide_lines = 1 + sum(str(t["guide_color"]).count("\n") for t in marks)
            if len(targets) > 1:
                guide_lines += sum(str(t["id"]).count("\n") for t in marks)
            guide = "\n".join(full_tail.split("\n", guide_lines)[:-1])
            tail = guide + "\n" + tail
        frame = canvas + "\n" + tail
        if warnings:
            result["warnings"] = [*spec.get("warnings", []), *warnings]
    result["prompt"] = "\n".join([PROMPT_HEAD, *legend, "", frame])
    return result


def select_variants(all_variants: dict, wanted) -> dict:
    """wanted("V1,V4" 또는 목록)에 맞는 변형만 원래 순서로. 토큰 = 정확한 이름 또는 V<n>(그 접두 전부)."""
    tokens = re.split(r"[\s,;]+", wanted.strip()) if isinstance(wanted, str) else [str(w).strip() for w in wanted]
    tokens = [tk if "_" in tk else tk.upper() for tk in tokens if tk]
    for tk in tokens:
        if not re.fullmatch(r"V\d+(_\w+)?", tk):
            raise ValueError(f"변형 이름 형식이 아닙니다: {tk!r} (예: V1, V4, V2_isolate_A)")
    return {name: v for name, v in all_variants.items()
            if any(name == tk or name.startswith(tk + "_") for tk in tokens)}


def validate_spec(spec: dict) -> list:
    """렌더 전에 스펙을 점검해 문제 목록(한국어)을 돌려준다. 빈 목록 = 문제 없음."""
    if not isinstance(spec, dict):
        return ["스펙이 dict 가 아닙니다"]
    probs = []
    if not spec.get("canvas"):
        probs.append("canvas 가 없습니다")
    if spec.get("ref_style", "at") not in REF_STYLES:
        probs.append(f"ref_style {spec.get('ref_style')!r} 은 {REF_STYLES} 중 하나여야 합니다")
    targets = spec.get("targets")
    if not isinstance(targets, list) or not targets:
        return probs + ["targets 가 비어 있습니다"]
    ids = [t.get("id") for t in targets]
    if len(set(ids)) != len(ids):
        probs.append(f"타깃 id 가 중복됩니다: {ids}")
    for t in targets:
        tid = t.get("id") or "?"
        if not t.get("id"):
            probs.append("id 없는 타깃이 있습니다")
        if not str(t.get("name") or "").strip():
            probs.append(f"{tid}: name(영문 이름)이 비어 있습니다")
        mode = t.get("mode")
        if mode not in MODES:
            probs.append(f"{tid}: mode {mode!r} 은 {MODES} 중 하나여야 합니다")
            continue
        for key, allowed, default in (("action", ACTIONS, "fix"), ("shape", tuple(SHAPE), "moderate"),
                                      ("text", tuple(TEXT), "none"), ("guide_type", tuple(GUIDE_NOUN), "outline"),
                                      ("ref_view", REF_VIEWS, "same")):
            if t.get(key, default) not in allowed:
                probs.append(f"{tid}: {key} {t.get(key)!r} 은 {allowed} 중 하나여야 합니다")
        if mode in ("ref_correct", "sketch_guide"):
            if not t.get("refs"):
                probs.append(f"{tid}: {mode} 에는 refs 가 필요합니다(없으면 self_restore)")
            if not str(t.get("detail") or "").strip():
                probs.append(f"{tid}: detail 이 비어 있어 '...: .' 로 렌더됩니다")
        if mode == "sketch_guide" and not spec.get("guide"):
            probs.append(f"{tid}: sketch_guide 에는 spec guide 이미지가 필요합니다")
    return probs


# ════════════════════════════════════════════════════════════════
# 평탄화 (전송 전 알파 제거)
# ════════════════════════════════════════════════════════════════
def _to_uint8_hwc(img) -> np.ndarray:
    """PIL / ndarray → HxWx(3|4) uint8 (입력은 바꾸지 않음)."""
    if isinstance(img, Image.Image):
        has_alpha = "A" in img.getbands() or (img.mode == "P" and "transparency" in img.info)
        return np.asarray(img.convert("RGBA" if has_alpha else "RGB"))
    arr = np.asarray(img)
    if arr.ndim != 3 or arr.shape[2] not in (3, 4) or arr.shape[0] == 0 or arr.shape[1] == 0:
        raise ValueError(f"이미지 배열 모양이 HxWx3 / HxWx4 가 아닙니다: {arr.shape}")
    if np.issubdtype(arr.dtype, np.floating):
        return np.clip(np.rint(arr.astype(np.float64) * 255.0), 0, 255).astype(np.uint8)
    if arr.dtype != np.uint8:
        raise ValueError(f"지원하지 않는 dtype 입니다: {arr.dtype} (uint8 또는 float 0..1)")
    return arr


def flatten_canvas(rgba) -> tuple:
    """크롭 평탄화: 알파<255 픽셀을 가장 가까운 완전 불투명 픽셀 색 위에 합성(edge-replicate, 거리 변환).

    반환 (rgb HxWx3 uint8, info). info = {"method": "none"|"edge_replicate", "alpha_frac": 알파<255 비율,
    "transparent_frac": 알파 0 비율, "filled_bbox": [x0,y0,x1,y1](끝 배타) | None, "max_fill_dist": px}."""
    arr = _to_uint8_hwc(rgba)
    info = {"method": "none", "alpha_frac": 0.0, "transparent_frac": 0.0, "filled_bbox": None, "max_fill_dist": 0.0}
    if arr.shape[2] == 3:
        return arr.copy(), info
    rgb, a = arr[..., :3], arr[..., 3]
    trans = a < 255
    if not trans.any():
        return rgb.copy(), info
    if trans.all():
        raise ValueError("완전 불투명 픽셀이 없어 edge-replicate 평탄화를 할 수 없습니다(크롭이 캔버스 밖이거나 반투명 레이어)")
    ys, xs = np.nonzero(trans)
    iy, ix = ndimage.distance_transform_edt(trans, return_distances=False, return_indices=True)
    sy, sx = iy[ys, xs], ix[ys, xs]
    at = a[ys, xs].astype(np.uint32)[:, None]
    out = rgb.copy()
    out[ys, xs] = (rgb[ys, xs].astype(np.uint32) * at + rgb[sy, sx].astype(np.uint32) * (255 - at) + 127) // 255
    d2 = (sy - ys).astype(np.int64) ** 2 + (sx - xs).astype(np.int64) ** 2
    info.update(method="edge_replicate", alpha_frac=len(ys) / a.size, transparent_frac=float(np.mean(a == 0)),
                filled_bbox=[int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1],
                max_fill_dist=float(np.sqrt(d2.max())))
    return out, info


def flatten_ref(rgba, matte=DEFAULT_MATTE) -> np.ndarray:
    """레퍼런스 컷아웃 평탄화: 단색 매트 위 알파 합성. matte = (r, g, b) 또는 "#rrggbb". 반환 HxWx3 uint8."""
    if isinstance(matte, str) and re.fullmatch(r"#?[0-9a-fA-F]{6}", matte.strip()):
        hx = matte.strip().lstrip("#")
        matte = tuple(int(hx[i:i + 2], 16) for i in (0, 2, 4))
    if not (isinstance(matte, (tuple, list)) and len(matte) == 3
            and all(isinstance(v, (int, np.integer)) and 0 <= v <= 255 for v in matte)):
        raise ValueError(f"매트 색은 (r, g, b) 0~255 또는 '#rrggbb' 여야 합니다: {matte!r}")
    arr = _to_uint8_hwc(rgba)
    if arr.shape[2] == 3:
        return arr.copy()
    m = np.array([int(v) for v in matte], dtype=np.uint32)
    a32 = arr[..., 3].astype(np.uint32)[..., None]
    out = (arr[..., :3].astype(np.uint32) * a32 + m * (255 - a32) + 127) // 255
    return out.astype(np.uint8)


# ════════════════════════════════════════════════════════════════
# 매니페스트 → 최소 스펙
# ════════════════════════════════════════════════════════════════
def auto_pick_ref(crop_name: str, refs_auto: list, roles=None) -> str:
    """refs_auto 중 하나: 크롭 이름으로 시작 → `_t` 컷아웃 → 크롭 이름과 공통 접두 길이 → refs_auto 순서.
    roles({refs_auto 항목: 역할} — Wave 1 묶음 1-A §12.5 ①)에 화풍·포즈(_ROLE_LEGENDS) 역할로 적힌 그림은 뒤로 미룬다: 그 밖의
    그림(디자인)이 하나라도 있으면 그 안에서 같은 규칙으로 고르고, 전부 화풍·포즈면 예전 규칙 그대로다. roles 가 비면 예전과 같다."""
    def key(item):
        i, r = item
        stem = os.path.splitext(os.path.basename(r))[0]
        lcp = len(os.path.commonprefix([stem, crop_name]))
        return (stem.startswith(crop_name), store.is_ref_cutout(os.path.basename(r)), lcp, -i)

    pool = list(enumerate(refs_auto))
    if isinstance(roles, dict) and roles:
        def deferred(r):
            role = roles.get(r) if isinstance(r, str) else None
            return isinstance(role, str) and role in _ROLE_LEGENDS

        pool = [item for item in pool if not deferred(item[1])] or pool
    return max(pool, key=key)[1]


def normalize_guide_keys(tt: dict) -> None:
    """모드가 정해진 타깃의 guide_color·guide_type 을 렌더러가 읽는 꼴로 정리한다(그 자리에서 고친다).

    렌더러(_plan_images·render·_target_line)는 시제품 그대로라 값을 다듬지 않는다 — guide_color 가 「있으면」 가이드 그림을
    올리고 그 글자를 그대로 문장에 넣는다. 그래서 스펙을 만드는 여기서 맞춘다:
    - guide_color: 앞뒤 공백을 떼고, 빈 글·공백뿐이면 없는 것으로 본다(키를 뺀다).
    - self_restore 는 가이드를 쓰지 않는다 — guide_color 가 남아 있어도 뺀다(이 타깃 때문에 가이드 그림이 올라가지 않게).
    - sketch_guide 에 색이 없으면 기본색 green.
    - guide_type: 빈 값(None·"")이면 뺀다 → 렌더러 기본값 outline."""
    color = str(tt.get("guide_color") or "").strip()
    if tt["mode"] == "self_restore" or not color:
        tt.pop("guide_color", None)
    else:
        tt["guide_color"] = color
    if tt["mode"] == "sketch_guide" and "guide_color" not in tt:
        tt["guide_color"] = "green"
    if "guide_type" in tt and not tt["guide_type"]:
        del tt["guide_type"]


def spec_from_manifest(crop: dict, target, refs_dir: str, glossary, overrides) -> dict:
    """매니페스트 crop 항목 + 타깃(dict, None=전부)에서 렌더 가능한 최소 스펙을 만든다(규칙은 모듈 docstring).

    refs_dir: 레퍼런스 폴더("" 이면 경로 그대로). glossary: store.load_glossary 결과(없으면 {} 또는 None).
    overrides: specs/<crop_id>.json 내용(dict) 또는 None. 경고는 반환 스펙의 "warnings"."""
    if not isinstance(crop, dict):
        raise ValueError("crop 은 매니페스트 crops[] 항목(dict)이어야 합니다")
    if overrides is not None and not isinstance(overrides, dict):
        raise ValueError("overrides 는 dict 여야 합니다")
    ov = overrides or {}
    crop_name = str(crop.get("name") or "")
    crop_id = str(crop.get("id") or crop_name)
    chosen = (crop.get("targets") or []) if target is None else [target]
    if not chosen or not all(isinstance(t, dict) for t in chosen):
        raise ValueError(f"크롭 {crop_name!r}: 타깃이 없습니다(target 은 매니페스트 타깃 dict 또는 None)")
    warnings = []

    spec = {"crop_id": crop_id, "canvas": crop.get("source"), "guide": None, "before_paste": None,
            "ref_style": "at", "style_note": "", "preserve": [], "notes": "", "targets": []}
    for k in _CROP_KEYS:
        if k in ov:
            spec[k] = copy.deepcopy(ov[k])
    unknown = sorted(k for k in ov if k not in _CROP_KEYS + ("targets", "crop_id") and not str(k).startswith("_"))
    if unknown:
        warnings.append(f"overrides 의 모르는 키를 무시했습니다: {unknown}")
    if not spec["canvas"]:
        raise ValueError(f"크롭 {crop_name!r}: canvas 경로가 없습니다(crop.source 또는 overrides.canvas)")
    if spec["ref_style"] not in REF_STYLES:
        raise ValueError(f"ref_style {spec['ref_style']!r} 은 {REF_STYLES} 중 하나여야 합니다")

    ov_t = {str(t.get("id")): t for t in ov.get("targets") or [] if isinstance(t, dict)}
    refs_auto = [str(r) for r in crop.get("refs_auto") or [] if r]
    main = crop.get("refs_main")
    roles = crop.get("refs_roles")
    role_paths = {}
    if isinstance(roles, dict):
        for name, role in roles.items():
            if isinstance(name, str) and isinstance(role, str) and role in _ROLE_LEGENDS:
                path = os.path.join(refs_dir, name) if refs_dir and not os.path.isabs(name) else name
                role_paths[path] = role
    for t in chosen:
        tid = str(t.get("tid") or t.get("id") or "A")
        o = ov_t.get(tid, {})

        name = str(o.get("name") or t.get("name_en") or "").strip()
        if not name:
            label = str(t.get("label") or crop.get("part") or crop_name).strip()
            name = (store.translate(label, glossary) or "").strip()
            if not name:
                name = label or tid
                warnings.append(f"{tid}: 영문 이름(name_en)이 없어 라벨 {label!r} 을 그대로 씁니다"
                                f" — 용어집이나 레이어명 '| {tid}: <영문>' 으로 채우세요")

        mode = str(o.get("mode") or t.get("mode") or "ref_correct")
        if mode not in MODES:
            raise ValueError(f"{tid}: mode {mode!r} 은 {MODES} 중 하나여야 합니다")

        if mode == "self_restore":
            refs = []   # 레퍼런스 없이 복원하는 모드 — 스펙에 refs 가 남아 있어도 올리지 않는다(범례에도 없다)
        elif "refs" in o:
            refs = [str(r) for r in o["refs"] or []]
        elif t.get("refs"):
            refs = [str(r) for r in t["refs"]]
        elif crop.get("refs_send_all") is True and refs_auto:
            refs = list(dict.fromkeys(([main] if main in refs_auto else []) + refs_auto))
            primary = f"(대표 {os.path.basename(main)})" if main in refs_auto else ""
            warnings.append(f"{tid}: 연결된 레퍼런스 {len(refs)}장을 모두 보냅니다{primary}")
        elif refs_auto and crop.get("refs_main") in refs_auto:
            refs = [crop["refs_main"]]
            warnings.append(f"{tid}: 대표 레퍼런스: {os.path.basename(refs[0])} (Studio 연결, 후보 {len(refs_auto)}개)")
        elif refs_auto:
            refs = [auto_pick_ref(crop_name, refs_auto, roles)]  # 화풍·포즈 역할 그림은 뒤로(§12.5 ① — 역할이 없으면 예전 그대로)
            warnings.append(f"{tid}: 레퍼런스를 자동 선택했습니다: {os.path.basename(refs[0])} (후보 {len(refs_auto)}개)")
        else:
            refs = []
        if refs_dir:
            refs = [r if os.path.isabs(r) else os.path.join(refs_dir, r) for r in refs]
            warnings += [f"{tid}: 레퍼런스 파일이 없습니다: {r}" for r in refs if not os.path.isfile(r)]

        tt = {"id": tid, "name": name, "mode": mode, "refs": refs}
        for k, v in o.items():
            if k in _TARGET_KEYS:
                tt[k] = copy.deepcopy(v)
            elif k not in ("id", "name", "mode", "refs") and not str(k).startswith("_"):
                warnings.append(f"{tid}: overrides 타깃의 모르는 키를 무시했습니다: {k}")
        if tt["mode"] == "sketch_guide" and not spec["guide"]:
            tt["mode"] = "ref_correct"
            warnings.append(f"{tid}: sketch_guide 인데 guide 이미지가 없어 ref_correct 로 바꿨습니다")
        if tt["mode"] in ("ref_correct", "sketch_guide") and not refs:
            warnings.append(f"{tid}: {tt['mode']} 인데 레퍼런스가 없어 self_restore 로 바꿨습니다")
            tt["mode"] = "self_restore"
        if tt["mode"] in ("ref_correct", "sketch_guide") and not str(tt.get("detail") or "").strip():
            tt["detail"] = DEFAULT_DETAIL
            warnings.append(f"{tid}: detail 이 없어 기본 설명을 넣었습니다 — specs/{crop_id}.json 에 레퍼런스 디자인을 적으세요")
        if "guide_type" in tt and not tt["guide_type"]:
            warnings.append(f"{tid}: guide_type 이 비어 있어 기본값 outline 으로 봅니다")
        normalize_guide_keys(tt)
        spec["targets"].append(tt)

    used_roles = {p: role_paths[p] for t in spec["targets"] for p in t["refs"] if p in role_paths}
    if used_roles:
        spec["ref_roles"] = used_roles
    ids = [t["id"] for t in spec["targets"]]
    if len(set(ids)) != len(ids):
        raise ValueError(f"크롭 {crop_name!r}: 타깃 id 가 중복됩니다: {ids}")
    spec["warnings"] = warnings
    return spec


# ════════════════════════════════════════════════════════════════
# UX v2 — 패치별 지시(스펙의 _v2)와 본문 경로 (UX v2 Phase V2-A D495–D509)
# 스펙 오버라이드의 "_v2" 키 하나에 목적·한국어 지시·AI 자동 여부·쓸 글(AI 작성본 또는 직접 입력)을 둔다. "_" 키라
# spec_from_manifest 가 조용히 무시한다 — _v2 가 없거나 쓸 글이 없으면 프롬프트·생성 조건 키는 지금과 바이트가 같다.
# 쓸 글이 있으면 그 크롭은 「본문 경로」로 간다: render() 가 만든 틀(범례·Canvas·Guide·Preserve·Notes)은 그대로 두고
# Target… 줄부터 Integration 줄까지만 "Request:" + 본문으로 바꾼다. 렌더러 함수는 고치지 않는다(결과를 줄 단위로 조립).
# ════════════════════════════════════════════════════════════════
V2_KEY = "_v2"
PURPOSES = ("correct", "add", "remove", "vary", "detail", "extract_solo")
BODY_ONLY_PURPOSES = ("remove", "vary", "detail", "extract_solo")   # 템플릿에 대응 문장이 없는 목적 — 본문이 있어야 생성한다
SOLO_PURPOSE = "extract_solo"    # 단독 인물 추출(Wave 2 묶음 2-C D777–D779) — 앞의 다섯 목적의 글·키는 이 목적이 생기기 전과 같다
PROMPT_SOURCES = ("assist", "manual")
BODY_TEMPLATE = "dp-body/1"      # 본문 경로의 cell_key template 칸(조립 규칙의 판) — 템플릿 경로는 TEMPLATE_VERSION 그대로
BODY_VARIANT = "B1_body"         # 본문 경로의 변형 이름(하나뿐 — V1–V4 는 템플릿의 detail·shape 변형이라 본문에는 없다)
# 전용 틀(Wave 2 묶음 2-A D762 · 2-C D779): 본문 경로의 틀에서 @image1 범례·Canvas·Preserve 세 줄만 바꾼다. 틀마다 cell_key 의
# template 칸이 달라 일반 본문 틀(dp-body/1)의 생성 조건 키와 섞이지 않는다. render() 는 고치지 않는다(결과의 줄을 바꿔 조립).
BODY_TEMPLATE_FULL = "dp-body/full-1"            # 전체 화면 크롭(is_full)
BODY_TEMPLATE_SOLO = store.SOLO_TEMPLATE         # 단독 인물 추출(목적 extract_solo) — 전체 화면 크롭이어도 이 틀이 먼저다
_BODY_FRAMES = {
    BODY_TEMPLATE_FULL: (
        "the full-canvas illustration to edit globally. This is the image to edit.",
        "Edit the entire @image1 canvas and output the finished full-frame image. Keep @image1's exact framing, composition,"
        " camera perspective, aspect ratio, and subjects' alignment so the output registers cleanly onto @image1.",
        "Preserve all subjects' anatomy, faces, costumes, poses, and overall layout unless explicitly requested otherwise."
        " Apply the requested global lighting, atmosphere, color grading, and contact shadows coherently across the whole image;"
        " add no unrelated objects."),
    BODY_TEMPLATE_SOLO: (
        "the source composition (rough sketch, 3D blocking, or multi-character canvas) containing the character to extract.",
        "Extract ONLY the requested solo character from @image1, keeping their exact framing, scale, pose, camera perspective,"
        " and pixel position within the canvas so the isolated asset aligns back onto @image1.",
        "Remove all other characters, scenery, props not belonging to the target character, and ground shadows. Place the"
        " isolated character alone on a clean, uniform, flat solid neutral background (no checkerboard, no gradients, no drop"
        " shadows) ready for clean alpha cutout."),
}
# render() 가 레퍼런스·가이드가 있을 때 Canvas 줄 끝에 붙이는 문장 — 전용 틀에서도 그대로 남긴다(다른 그림의 쓰임을 묶는 규칙)
_CANVAS_OTHERS = " Use the other images only as described here; never take their framing, backgrounds, or unrelated content."
V2_DEFAULT = {"purpose": "correct", "user_instruction_ko": "", "ai_auto": True, "prompt": None}  # _v2 가 없는 크롭의 기본 지시
BODY_HEAD = "Request:"
ASSIST_VERSION = "dp-assist/1"   # 입력 해시의 판(재료를 바꾸면 올린다 — 저장된 작성본이 모두 '낡음'이 된다)
INSTRUCTION_MAX = 2000
BODY_MAX = 4000
# 프로젝트 화풍(Wave 1 묶음 1-B — D728): specs/_project.json 의 _v2_style 객체. 같은 파일의 최상위 style_note(로컬판 Spec Draft 의 값)는
# 서버 쪽이 읽지도 쓰지도 않는다 — 두 값이 서로를 덮거나 무효로 만들지 않게 키를 나눴다.
V2_STYLE_KEY = "_v2_style"
STYLE_EXTRACTOR = "dp-style/1"   # 화풍 추출의 지시·출력 규칙의 판(캐시 키의 한쪽 — 바꾸면 저장된 캐시가 모두 빗나간다)
STYLE_NOTE_MAX = 240
STYLE_CACHE_MAX = 16             # _v2_style.cache 에 남기는 추출 결과 수(가장 오래 안 쓴 것부터 버린다)
_TARGET_HEADS = ("Target:", "Targets (change only these):")
_BODY_TOKEN = re.compile(r"@image(\d+)")
_BODY_MENTION = re.compile(r"(?i)@?\s*\bimages?\s*#?\s*\d+")   # 그림 번호로 읽힐 수 있는 모든 표기 — @image1 꼴만 받는다
_BODY_PLAIN_FRAME = re.compile(r"\bImage \d+ \(@image\d+\)|(?<!@)\bImage \d+: ")
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
_ADDRESS = re.compile(r"(?im)\b[a-z][a-z0-9+.-]*://|\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b|[A-Za-z]:[\\/]|\\\\"
                      r"|(?:^|[\s\"'(=\[])(?:\.{1,2}/|~/|/)[A-Za-z0-9_.-]")
# 본문이 틀의 줄(범례·Canvas·Guide·Target·Integration·Preserve·Notes·Request)을 흉내 내면 뒤의 규칙과 섞인다 — 그런 줄 머리는 받지 않는다.
# 줄 머리의 낱말 뒤에 머리말 꼴의 부호(콜론·등호·여는 괄호·줄표, 띄어 쓴 하이픈)가 오면 틀의 줄로 본다. "Preserve the face …"·
# "Preserve @image1's lighting …"·'Target "SALE" on the sign.' 같은 문장은 통과(전각 부호는 _WIDE 가 따로 막는다).
_RESERVED_LINE = re.compile(r"(?im)^[^\S\r\n]*(?:input[^\S\r\n]+images\b|(?:canvas|guide|targets?|integration|preserve|notes|request)\b[^\S\r\n]*"
                            r"(?:[:=(\[\u2012-\u2015]|-(?=[\s-]|$)))")
_WIDE = re.compile("[\uff00-\uffef]")  # 전각·반각 꼴 문자 — 영문 본문에 쓸 일이 없고, 줄 머리·그림 표기 검사를 피하는 데 쓰일 수 있다
# 보이지 않는 서식 문자 + 줄·문단 구분 문자(U+2028·2029 — 줄바꿈으로 보이지만 줄 머리 검사의 줄 경계가 아니다)
_INVISIBLE = re.compile("[\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff]")
_FILE_SHA: dict = {}
_REF_PIXEL_SHA: dict = {}


def text_problem(text, limit: int, what: str, *, empty_ok: bool = True) -> str | None:
    """저장할 글(지시문·본문) 점검 → 문제 문구(없으면 None): 문자열·길이·제어 문자·주소나 경로 꼴."""
    if not isinstance(text, str):
        return f"{what}은 문자열이어야 합니다"
    if not text.strip():
        return None if empty_ok else f"{what}이 비었습니다"
    if len(text) > limit:
        return f"{what}이 너무 깁니다({len(text)}자 — {limit}자까지)"
    if _CONTROL.search(text):
        return f"{what}에 쓸 수 없는 제어 문자가 있습니다"
    if _ADDRESS.search(text):
        return f"{what}에 주소·경로 꼴이 있습니다 — 빼고 적어 주세요"
    return None


def body_problem(body, image_count: int | None = None) -> str | None:
    """본문(틀 안에 들어갈 영문 글) 점검 → 문제 문구(없으면 None). image_count 를 주면 @imageN 이 1…image_count 인지도 본다."""
    problem = text_problem(body, BODY_MAX, "프롬프트 본문", empty_ok=False)
    if problem:
        return problem
    if not re.search(r"[A-Za-z0-9]", body):
        return "프롬프트 본문에 읽을 글자가 없습니다"
    if _INVISIBLE.search(body):
        return "프롬프트 본문에 보이지 않는 서식 문자가 있습니다 — 빼고 적어 주세요"
    if _WIDE.search(body):
        return "프롬프트 본문에 전각 문자가 있습니다 — 반각 영문·숫자·문장 부호로 적어 주세요"
    reserved = _RESERVED_LINE.search(body)
    if reserved:
        return f"프롬프트 본문의 줄은 「{reserved.group(0).strip()}」로 시작할 수 없습니다(프롬프트의 틀이 쓰는 줄 머리)"
    odd = next((m.group(0).strip() for m in _BODY_MENTION.finditer(body) if not _BODY_TOKEN.fullmatch(m.group(0).strip())), None)
    if odd:
        return f"프롬프트 본문은 그림을 @image1 꼴로만 가리켜야 합니다(「{odd}」 꼴은 쓰지 않음)"
    numbers = [int(n) for n in _BODY_TOKEN.findall(body)]
    if any(n < 1 for n in numbers):
        return "프롬프트 본문의 @image 번호는 1부터입니다"
    if image_count is not None and any(n > image_count for n in numbers):
        return f"프롬프트 본문이 없는 그림(@image{max(numbers)})을 가리킵니다 — 지금 그림은 {image_count}장"
    return None


def v2_of(overrides) -> dict | None:
    """스펙 오버라이드의 _v2 를 정규화한 사본. use_project_style 은 False 일 때만 담는다.
    값이 객체가 아니거나 필드 꼴이 틀리면 {"invalid": 사유}, _v2 키가 없으면 None."""
    if not isinstance(overrides, dict) or V2_KEY not in overrides:
        return None
    raw = overrides[V2_KEY]
    if not isinstance(raw, dict):
        return {"invalid": "스펙의 _v2 가 객체가 아닙니다"}
    purpose = raw.get("purpose", "correct")
    instruction = raw.get("user_instruction_ko", "")
    ai_auto = raw.get("ai_auto", True)
    prompt = raw.get("prompt")
    if purpose not in PURPOSES or not isinstance(instruction, str) or type(ai_auto) is not bool:
        return {"invalid": "스펙의 _v2 값이 잘못되었습니다(목적·지시문·AI 자동)"}
    use_project_style = raw.get("use_project_style", True)
    if type(use_project_style) is not bool:
        return {"invalid": "스펙의 _v2 값이 잘못되었습니다(프로젝트 화풍 사용)"}
    if prompt is not None:
        if (not isinstance(prompt, dict) or prompt.get("source") not in PROMPT_SOURCES or not isinstance(prompt.get("body_en"), str)
                or not isinstance(prompt.get("input_hash"), str)):
            return {"invalid": "스펙의 _v2.prompt 값이 잘못되었습니다"}
        prompt = copy.deepcopy(prompt)
    result = {"purpose": purpose, "user_instruction_ko": instruction, "ai_auto": ai_auto}
    if not use_project_style:
        result["use_project_style"] = False
    result["prompt"] = prompt
    return result


def v2_style_of(project) -> dict | None:
    """specs/_project.json 을 읽은 값에서 _v2_style 객체만 — 파일이 없거나(None·{}) 그 키가 객체가 아니면 None. 사본이 아니다(고치지 말 것)."""
    value = project.get(V2_STYLE_KEY) if isinstance(project, dict) else None
    return value if isinstance(value, dict) else None


def has_hangul(text: str) -> bool:
    return any("HANGUL" in unicodedata.name(c, "") for c in text)


def style_note_problem(text: str) -> str | None:
    """앞뒤 공백을 뗀 화풍 글의 공용 검사. 세션 토큰 검사는 저장 경로에서 한다."""
    problem = text_problem(text, STYLE_NOTE_MAX, "화풍 글", empty_ok=False)
    if problem:
        return problem
    if _INVISIBLE.search(text):
        return "화풍 글에 보이지 않는 서식 문자가 있습니다 — 빼고 적어 주세요"
    if _WIDE.search(text):
        return "화풍 글에 전각 문자가 있습니다 — 반각 영문·숫자·문장 부호로 적어 주세요"
    if any(unicodedata.category(c) in ("Cc", "Cs") for c in text):
        return "화풍 글에 줄바꿈·제어 문자 또는 잘못된 유니코드 문자가 있습니다"
    if has_hangul(text):
        return "영문 화풍 글에 한글이 있습니다"
    if "data:image/" in text.lower() or re.search(r"(?:^|\s)/[^\s/]+/", text):
        return "화풍 글에 비공개 데이터가 있습니다"
    return None


STYLE_UNREADABLE = ("프로젝트 설정 파일(_project.json)을 읽지 못해 프로젝트 화풍을 확인할 수 없습니다"
                    " — 파일을 바로잡은 뒤 다시 시도해 주세요")


def read_style_project(root: str, vlm) -> tuple[dict | None, bool]:
    """작성·생성에서 쓸 프로젝트 스펙과 「있는데 읽지 못함」 여부 → (프로젝트 스펙 | None, 읽지 못함).
    파일이 없으면 (None, False) — 화풍 없음. JSON 오류·UTF-8 아님·최상위가 객체가 아님·읽기 실패·지나치게 깊은 중첩이면 (None, True):
    화풍이 켜져 있었는지 알 수 없으므로 프로젝트 화풍을 따르는 AI 작성본은 쓰지 않는다(v2_state 의 style_unreadable — D826)."""
    try:
        project, error = vlm._load_spec(root, vlm.PROJECT_SPEC_ID)
    except (ValueError, RecursionError):
        return None, True
    return (None, True) if error else (project, False)


def load_style_project(root: str, vlm) -> dict | None:
    """작성·생성에서 쓸 프로젝트 스펙. 손상되었거나 읽을 수 없으면 프로젝트 화풍을 생략한다(읽지 못함 여부까지는 read_style_project)."""
    return read_style_project(root, vlm)[0]


def project_style_note(project) -> str | None:
    """켜진 프로젝트 화풍의 영문 글. 손으로 고친 파일도 저장 때와 같은 문자·내용 검사를 거친다."""
    style = v2_style_of(project)
    if style is None or style.get("active") is not True:
        return None
    text = style.get("style_note_en")
    if not isinstance(text, str):
        return None
    text = text.strip()
    return text if style_note_problem(text) is None else None


def style_v(project) -> str | None:
    """GET /state 의 style_v(D729). _v2_style 이 없으면 None, 있으면 cache 를 뺀 내용의 짧은 지문 — 화면에 보이는 값(켬·글·요약·출처)이 바뀔 때만
    달라진다(같은 파일의 다른 키나 캐시만 바뀐 것으로는 그대로)."""
    style = v2_style_of(project)
    if style is None:
        return None
    import hashlib
    import json
    material = {k: v for k, v in style.items() if k != "cache"}
    return hashlib.sha256(json.dumps(material, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()[:12]


def v2_follows_project_style(spec, v2) -> bool:
    """이 크롭의 AI 작성이 프로젝트 화풍을 보는가: 유효한 v2 이고, 크롭에서 끄지 않았고(use_project_style), 크롭 자체 화풍(style_note)이 없다."""
    if v2 is None or "invalid" in v2 or v2.get("use_project_style") is False:
        return False
    crop_style = spec.get("style_note")
    return not (isinstance(crop_style, str) and crop_style.strip())


def v2_effective_style(project, spec, v2) -> str | None:
    """크롭 화풍이 우선한다. 유효한 v2 크롭이 프로젝트 화풍을 따를 때만 작성용 화풍을 돌려준다."""
    return project_style_note(project) if v2_follows_project_style(spec, v2) else None


def v2_update(overrides, *, purpose=None, user_instruction_ko=None, ai_auto=None, prompt=..., use_project_style=None) -> dict:
    """오버라이드 사본에 _v2 변경을 적용해 돌려준다(입력은 바꾸지 않음). None 인 인자는 그대로 둔다. prompt: ... = 그대로,
    None = 글 지움, dict = 그 글로. 결과가 기본 상태(목적 correct·지시문 없음·AI 자동 켬·프로젝트 화풍 따름·글 없음)면 _v2 키를 지운다 —
    지시를 썼다가 모두 지우면 스펙이 쓰기 전과 같다. _v2 는 _draft 앞에 둔다(_draft 는 늘 맨 끝)."""
    out = copy.deepcopy(overrides) if isinstance(overrides, dict) else {}
    cur = v2_of(out) or {}
    if "invalid" in cur:
        # 일부 필드만 틀린 _v2: 멀쩡한 필드는 살린다(AI 자동만 바꾸는 저장이 목적·지시문을 지우지 않게). 틀린 필드만 기본값으로.
        raw = out.get(V2_KEY) if isinstance(out.get(V2_KEY), dict) else {}
        cur = {}
        if raw.get("purpose") in PURPOSES:
            cur["purpose"] = raw["purpose"]
        if isinstance(raw.get("user_instruction_ko"), str):
            cur["user_instruction_ko"] = raw["user_instruction_ko"]
        if type(raw.get("ai_auto")) is bool:
            cur["ai_auto"] = raw["ai_auto"]
        if type(raw.get("use_project_style")) is bool:
            cur["use_project_style"] = raw["use_project_style"]
        one = v2_of({V2_KEY: {"prompt": raw.get("prompt")}}) if raw.get("prompt") is not None else None
        if one and "invalid" not in one:
            cur["prompt"] = one["prompt"]
    if use_project_style is None:
        use_project_style = cur.get("use_project_style", True)
    elif type(use_project_style) is not bool:
        raise ValueError("_v2 값이 잘못되었습니다(프로젝트 화풍 사용)")
    new = {"purpose": cur.get("purpose", "correct") if purpose is None else purpose,
           "user_instruction_ko": cur.get("user_instruction_ko", "") if user_instruction_ko is None else user_instruction_ko,
           "ai_auto": cur.get("ai_auto", True) if ai_auto is None else ai_auto,
           "prompt": cur.get("prompt") if prompt is ... else copy.deepcopy(prompt)}
    if new["purpose"] not in PURPOSES or not isinstance(new["user_instruction_ko"], str) or type(new["ai_auto"]) is not bool:
        raise ValueError("_v2 값이 잘못되었습니다(목적·지시문·AI 자동)")
    new["user_instruction_ko"] = new["user_instruction_ko"].strip()
    if new["prompt"] is not None and (not isinstance(new["prompt"], dict) or new["prompt"].get("source") not in PROMPT_SOURCES
                                      or not isinstance(new["prompt"].get("body_en"), str)
                                      or not isinstance(new["prompt"].get("input_hash"), str)):
        raise ValueError("_v2.prompt 값이 잘못되었습니다")
    out.pop(V2_KEY, None)
    default = new["purpose"] == "correct" and not new["user_instruction_ko"] and new["ai_auto"] is True and new["prompt"] is None
    if default and use_project_style:
        return out
    value = {"purpose": new["purpose"]}
    if new["user_instruction_ko"]:
        value["user_instruction_ko"] = new["user_instruction_ko"]
    value["ai_auto"] = new["ai_auto"]
    if not use_project_style:
        value["use_project_style"] = False
    if new["prompt"] is not None:
        value["prompt"] = new["prompt"]
    draft = out.pop("_draft", ...)
    out[V2_KEY] = value
    if draft is not ...:
        out["_draft"] = draft
    return out


def _cached_sha(path, cache, read):
    try:
        st = os.stat(path)
        key = (os.path.normcase(os.path.abspath(path)), st.st_size, st.st_mtime_ns)
        value = cache.get(key)
        if value is None:
            value = read(path)
            if len(cache) > 4096:  # 다른 스레드가 비워도 이 호출은 지역 값(value)을 돌려준다
                cache.clear()
            cache[key] = value
        return value
    except OSError:
        return "missing"


def _read_file_sha(path):
    import hashlib
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _file_sha(path: str) -> str:
    """파일 내용의 sha256(없거나 못 읽으면 "missing"). (경로·크기·수정 시각)이 같으면 기억한 값."""
    return _cached_sha(path, _FILE_SHA, _read_file_sha)


def _read_ref_pixel_sha(path):
    try:
        with Image.open(path) as im:
            return store.pixel_sha(flatten_ref(im))
    except (ValueError, SyntaxError, Image.DecompressionBombError):
        return "missing"


DUPLICATE_REF = "같은 레퍼런스 그림이 두 번 연결되어 프롬프트의 그림 번호가 달라집니다 — 겹친 연결을 정리해 주세요"
DUPLICATE_REF_PIXELS = "같은 내용의 레퍼런스 그림이 두 번 연결되어 있습니다 — 겹친 연결을 정리해 주세요"


def send_all_problem(paths, *, pixel_shas=None):
    """다중 전송의 서로 다른 레퍼런스 파일만 대조한다. Prepare 는 방금 평탄화한 지문을 넘긴다."""
    paths = list(dict.fromkeys(paths))
    if len(paths) < 2:
        return None
    existing = {p: sha for p in paths if (sha := _file_sha(p)) != "missing"}
    if len(existing) != len(set(existing.values())):
        return DUPLICATE_REF
    seen = set()
    for p in existing:
        sha = pixel_shas[p] if pixel_shas is not None else _cached_sha(p, _REF_PIXEL_SHA, _read_ref_pixel_sha)
        if sha != "missing":
            if sha in seen:
                return DUPLICATE_REF_PIXELS
            seen.add(sha)
    return None


def v2_roles(spec: dict, root: str = "") -> list:
    """레퍼런스 구성 = 크롭(@image1) 뒤에 올라갈 그림들의 [역할, 파일 지문] 목록(업로드 순서 — _plan_images). 역할 = "guide" /
    "before" / "ref" / "ref_style" / "ref_pose". spec = spec_from_manifest 결과 그대로(평탄화 전 — guide·before_paste 는 root 기준 상대 경로일 수 있다).
    크롭 자신은 넣지 않는다(크롭을 조금 옮겨도 쓴 글은 유효하다)."""
    order, roles = _plan_images(spec)
    out = []
    for path in order[1:]:
        kind = roles[path][0][0]
        # Prepare 가 여는 파일 그대로: 가이드·붙이기 전은 프로젝트 폴더 기준, 레퍼런스는 스펙의 경로 그대로(레퍼런스 폴더가 붙은 절대 경로)
        full = path if os.path.isabs(path) or kind == "ref" else os.path.join(root, path)
        if kind == "ref":
            kind = ref_kind(spec.get("ref_roles", {}).get(path))
        out.append([kind, _file_sha(full)])
    return out


def roles_problem(roles: list, image_count: int | None = None) -> str | None:
    """쓴 글의 @imageN 이 가리키는 그림이 실제 업로드와 달라지는 구성 → 문제 문구(없으면 None). Prepare 는 없는 파일을 빼고 같은
    그림(평탄화한 픽셀이 같은 것)을 하나로 합쳐 올리므로, 그런 구성에서는 번호가 한 칸씩 밀린다 — 번호가 범위 안이어도 다른 그림이다.
    image_count = 실제로 올라갈 그림 수(Prepare 가 평탄화 뒤에 준다): 크롭 1 + 레퍼런스 구성의 수와 다르면 겹치거나 빠진 것이다."""
    if any(sha == "missing" for _, sha in roles):
        return "레퍼런스·가이드 파일이 없어 프롬프트의 그림 번호가 달라집니다 — 레퍼런스 연결을 확인해 주세요"
    refs = [sha for role, sha in roles if role == "ref" or role in _REF_KINDS.values()]
    if len(set(refs)) != len(refs):
        return DUPLICATE_REF
    if image_count is not None and image_count != 1 + len(roles):
        return "올라갈 그림 수가 프롬프트를 쓸 때와 다릅니다(같은 그림이 겹치거나 빠짐) — 레퍼런스 연결을 정리해 주세요"
    return None


IMAGES_MOVED = "올라갈 그림의 구성이 프롬프트를 쓸 때와 다릅니다(같은 그림이 겹치거나 갈라짐) — 레퍼런스 연결을 정리해 주세요"


def v2_layout(spec: dict) -> list:
    """업로드 자리마다 그 그림이 맡은 역할 목록(_plan_images 의 순서) — 가이드·붙이기 전 = [역할, None], 레퍼런스 = [역할, 타깃 id,
    그 타깃 안의 순번]. Prepare 가 평탄화 전·후의 값을 대조한다 — 그림 수가 같아도 한쪽이 갈라지고 다른 쪽이 합쳐지거나, 같은 타깃의
    두 레퍼런스가 자리를 바꾸면(가이드와 픽셀이 같은 쪽이 가이드 자리로 합쳐짐) @imageN 이 다른 그림을 가리킨다."""
    order, roles = _plan_images(spec)
    slots = {path: [[kind, owner] for kind, owner in roles[path] if kind != "ref"] for path in order}
    for t in spec["targets"]:
        for i, r in enumerate(t.get("refs", [])):
            slots[r].append(["ref", t["id"], i])
    return [slots[path] for path in order]


def v2_images(spec: dict) -> list:
    """업로드 순서의 (경로, 역할) — 역할 = "canvas" / "guide" / "before_paste" / "ref"(렌더러가 실제로 배정한 첫 역할. 경로가 guide 칸과
    같아도 렌더러가 가이드로 쓰지 않으면 ref 다)."""
    order, roles = _plan_images(spec)
    names = {"canvas": "canvas", "guide": "guide", "before": "before_paste", "ref": "ref"}
    return [(path, names[roles[path][0][0]]) for path in order]


def body_template(v2, is_full: bool = False) -> str:
    """본문 경로의 틀 이름(cell_key 의 template 칸) — 목적이 extract_solo 면 단독 인물 틀, 아니면 전체 화면 크롭은 전체 화면 틀,
    그 밖은 BODY_TEMPLATE."""
    if isinstance(v2, dict) and v2.get("purpose") == SOLO_PURPOSE:
        return BODY_TEMPLATE_SOLO
    return BODY_TEMPLATE_FULL if is_full else BODY_TEMPLATE


def v2_effective(v2, is_full: bool = False):
    """판정에 쓸 _v2 — 전체 화면 크롭은 _v2 가 없어도 기본 지시(V2_DEFAULT)로 본다(D762: 늘 본문 경로 · 글이 없으면 작업 없음).
    그 밖의 크롭은 받은 값 그대로(None 포함)."""
    return dict(V2_DEFAULT) if v2 is None and is_full else v2


def _roles_hash(roles, **fields):
    import hashlib
    import json
    material = {"v": ASSIST_VERSION, "roles": [[str(r), str(s)] for r, s in roles], **fields}
    return hashlib.sha256(json.dumps(material, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()[:24]


def v2_input_hash(v2: dict, model: str, roles: list, *, manual: bool = False, style_note=None, is_full: bool = False) -> str:
    """직접 입력 글의 지문에는 그림 순서만, AI 작성본에는 역할·목적·지시문·생성 모델과 적용된 화풍도 담는다.
    is_full(전체 화면 크롭 — D762)일 때만 재료에 "is_full": true 가 더해진다 — 그 밖의 크롭의 지문은 그대로다."""
    full = {"is_full": True} if is_full else {}
    if manual:
        return _roles_hash([("ref" if r in _REF_KINDS.values() else r, s) for r, s in roles], **full)
    fields = dict(purpose=v2["purpose"], instruction=v2["user_instruction_ko"].strip(), model=str(model), **full)
    if isinstance(style_note, str) and style_note:
        fields["style_note"] = style_note
    return _roles_hash(roles, **fields)


def v2_state(v2, model: str, roles: list, image_count: int | None = None, *, style_note=None, is_full: bool = False,
             style_unreadable: bool = False) -> dict:
    """이 크롭이 지금 어느 경로로 가는가 → {"state": "template" | "body" | "blocked", "why": str | None, "body": str | None,
    "source": str | None, "input_hash": 지금 입력의 AI 작성 지문 | None}.
    - template: _v2 가 없거나, 쓸 글이 없고 지시문도 없고 목적이 correct·add — 지금 템플릿 글 그대로.
    - body: 쓸 글이 있다 — 직접 입력 글(레퍼런스 구성이 쓸 때와 같음) 또는 AI 작성본(AI 자동이 켜져 있고 입력이 쓸 때와 같음).
    - blocked: 지시문이 있거나 목적이 remove·vary·detail 인데 쓸 글이 없다(없음·낡음·AI 자동 꺼짐·그림 번호 어긋남) — 작업을
      만들지 않는다(과금 없음, D503).
    is_full(전체 화면 크롭 — D762): 템플릿 경로가 없다 — _v2 가 없어도 기본 지시로 보고, 쓸 글이 없으면 blocked.
    style_unreadable(D826 — 부르는 쪽이 「프로젝트 스펙을 읽지 못함 + 이 크롭이 프로젝트 화풍을 따름」일 때만 True): AI 작성본은 쓰지
    않는다(blocked · STYLE_UNREADABLE). 직접 입력 글·템플릿 경로·지문(input_hash)은 그대로다."""
    v2 = v2_effective(v2, is_full)
    if v2 is None:
        return {"state": "template", "why": None, "body": None, "source": None, "input_hash": None}
    if "invalid" in v2:
        return {"state": "blocked", "why": v2["invalid"], "body": None, "source": None, "input_hash": None}
    current = v2_input_hash(v2, model, roles, style_note=style_note, is_full=is_full)
    prompt = v2["prompt"]
    why = None
    if prompt is not None:
        manual = prompt["source"] == "manual"
        if not manual and not v2["ai_auto"]:
            why = "AI 자동이 꺼져 있습니다 — 영문 프롬프트를 직접 입력해 주세요"
        elif not manual and style_unreadable:
            why = STYLE_UNREADABLE
        elif prompt["input_hash"] != (v2_input_hash(v2, model, roles, manual=True, is_full=is_full) if manual else current):
            why = ("레퍼런스 구성이 바뀌어 직접 입력한 프롬프트의 그림 번호를 다시 확인해야 합니다 — 프롬프트를 다시 저장해 주세요" if manual
                   else "지시·모델·레퍼런스가 바뀌어 작성본이 낡았습니다 — 다시 작성해 주세요")
        else:
            why = roles_problem(roles, image_count) or body_problem(prompt["body_en"], image_count)
        if why is None:
            return {"state": "body", "why": None, "body": prompt["body_en"].replace("\r\n", "\n").replace("\r", "\n").strip(),
                    "source": prompt["source"], "input_hash": current}
    needs = bool(v2["user_instruction_ko"].strip()) or v2["purpose"] in BODY_ONLY_PURPOSES or is_full
    if prompt is None and needs:
        why = ("지시문에 맞는 프롬프트가 없습니다 — [AI 작성] 을 누르거나 영문 프롬프트를 직접 입력해 주세요" if v2["ai_auto"]
               else "AI 자동이 꺼져 있습니다 — 영문 프롬프트를 직접 입력해 주세요")
    if needs or prompt is not None:
        return {"state": "blocked", "why": why, "body": None, "source": None, "input_hash": current}
    return {"state": "template", "why": None, "body": None, "source": None, "input_hash": current}


def render_body(spec: dict, body: str, *, ref_roles=None, template: str = BODY_TEMPLATE) -> dict:
    """본문 경로의 프롬프트 = render(spec) 의 틀 + 본문. Target… 줄부터 Preserve 줄 앞(Integration 줄 포함)까지를 "Request:" 줄과
    본문으로 바꾼다. 그림 순서는 render 그대로이며, 범례에는 파일별 역할을 반영한다.
    template = body_template() 의 값: 전용 틀(전체 화면 · 단독 인물)이면 @image1 범례 줄 · Canvas 줄 · Preserve 줄을 그 틀의 글로 바꾼다
    (Canvas 줄 끝의 「다른 그림은 여기 적힌 대로만」 문장은 남긴다 · Preserve 줄의 preserve 목록은 전용 틀에 없다)."""
    if template != BODY_TEMPLATE and template not in _BODY_FRAMES:
        raise ValueError(f"모르는 본문 틀입니다: {template!r}")
    # 틀은 줄 단위로 자른다 — 범례·타깃 줄에 들어가는 글에 줄바꿈이 있으면 경계(Target…·Preserve 줄)를 잘못 짚을 수 있어 받지 않는다.
    # (preserve·notes 는 Preserve 줄 뒤라 경계에 닿지 않는다.)
    between = [spec.get("style_note"), spec.get("ref_style")]
    for t in spec.get("targets") or []:
        between += [t.get(k) for k in ("name", "detail", "ref_object", "ref_ignore", "location", "occluded_by", "defects", "guide_color")]
        between += list(t.get("must_not") or [])
    if any(isinstance(x, str) and ("\n" in x or "\r" in x) for x in between):
        raise ValueError("타깃 설명에 줄바꿈이 있어 직접 쓴 프롬프트를 넣을 자리를 정할 수 없습니다 — 타깃 설명을 한 줄로 고쳐 주세요")
    # 본문은 @imageN 으로만 그림을 가리킨다 — 틀도 같은 표기로 맞춘다(실행 설정의 ref_style 이 plain·both 여도. 본문 경로의 글만 달라진다).
    body_spec = {**spec, "ref_style": "at"}
    roles = spec.get("ref_roles") if ref_roles is None else ref_roles
    rendered = apply_role_legend(render(body_spec), roles, spec=body_spec, legend_only=True)
    lines = rendered["prompt"].split("\n")
    start = next((i for i, line in enumerate(lines) if line in _TARGET_HEADS), None)
    end = next((i for i, line in enumerate(lines) if start is not None and i > start and line.startswith("Preserve: ")), None)
    if start is None or end is None:
        raise ValueError("프롬프트 틀에서 Target·Preserve 줄을 찾지 못했습니다")
    if _BODY_PLAIN_FRAME.search("\n".join(lines[:start] + lines[end:])):
        raise ValueError("프롬프트 틀의 그림 표기가 @image 꼴이 아닙니다")
    text = body.replace("\r\n", "\n").replace("\r", "\n").strip()
    problem = body_problem(text, len(rendered["images"]))
    if problem:
        raise ValueError(problem)
    legend = list(rendered["legend"])
    if template in _BODY_FRAMES:
        what, canvas, preserve = _BODY_FRAMES[template]
        at = len(legend) + 2  # 머리 줄 · 범례 · 빈 줄 다음이 Canvas 줄(render 의 조립 순서)
        if (not legend or not legend[0].startswith("- @image1: ") or "This is the image to edit." not in legend[0]
                or lines[1] != legend[0] or at >= start or not lines[at].startswith("Canvas: ")):
            raise ValueError("프롬프트 틀에서 @image1 범례·Canvas 줄을 찾지 못했습니다")
        legend[0] = lines[1] = "- @image1: " + what
        lines[at] = "Canvas: " + canvas + (_CANVAS_OTHERS if lines[at].endswith(_CANVAS_OTHERS) else "")
        lines[end] = "Preserve: " + preserve
    return {"prompt": "\n".join(lines[:start] + [BODY_HEAD, text] + lines[end:]), "images": rendered["images"], "legend": legend}
