"""BMK Design Patch Mask — Studio S4 마무리 편집: ★ 후보의 최종 마스크(= Export 타깃 그룹 마스크) 편집 기록·적용 규칙(ComfyUI 비의존).

배경
----
지금 이음매 손질은 PS 에서 그룹 마스크를 칠하는 일이다. S4 는 Studio 가 ★ 후보의 마스크를 크롭 해상도로 칠해 [적용] 때 래스터 PNG 를
올리고(붓·경계 페이드·전체 페더는 모두 브라우저 — 서버는 검사·저장만, D2), 노드 _plan 이 그 래스터로 _final_mask 의 결과를 바꾼다
(msrc "edit"). 편집을 손 마스크(hand_mask)로 쓰지 않는다 — 손 마스크는 분석 해시·정합 제외·톤 제외에 들어가 편집 한 번에 재분석이 돌고
패치가 움직인다(명세 §1.2). 그래서 매니페스트 최상위 mask_edits {후보 key: 기록} 에 두고(★·탈락처럼 보드가 update_manifest 로 씀,
store 3-way 병합은 키 단위), 분석·z 순서(기준 마스크 넓이, D5)는 편집을 모른다. 편집은 mask_source 와 상관없이 이긴다(D4) — 기준이
바뀌면 stale 로 알릴 뿐. 변형으로 창이 넓어지면 기록 창 안은 편집, 밖은 기준 마스크를 쓴다(기록 원본 보존, 창 변화만으로 stale 아님).
★ 가 아닌 후보(탈락·★ 해제·크롭에서 빠진 타깃)의 기록은 지우지 않고 쓰이지 않을 뿐이다(다시 ★ 하면 살아남).
torch·comfy·vlm·노드 모듈을 import 하지 않는다(store·numpy·PIL 만) — 노드와 보드(라우트·state)가 같은 함수를 쓴다.
명세: H:\\BmkNodeDesign\\MultiLayerCropEdit\\_proto\\STUDIO_S4_SPEC.md §3(데이터 모델)·§4(라우트), 응답 모양 정본 tools/fixtures/mask_api.json.

기록 mask_edits[key] (키 = 아래 여섯, 모르는 키·빠진 키는 ValueError)
  file  "masks/<key 앞 10자>_e_<pixel_sha 12>.png" — L 8비트(255 = 패치 보임), 크기 = rect, 창 밖 = 0(bg 0). 내용 주소(store.save_png_ca)
  rect  편집 창 [x0, y0, x1, y1] = 그 ★ 항목의 실효 quad bbox ∩ 캔버스(edit_rect)
  base  편집을 시작한 기준 지문 {src: auto|hand|none, file: 그 마스크 파일 | null(none), ph: 분석 params_hash | null, ms: mask_source}
  ops   사람이 읽는 요약(≤ 200자 한 줄)   at  "YYYY-MM-DD HH:MM:SS"
  hist  이전 판(가장 최근이 앞, ≤ 20) [{file, rect, base, at, ops}] — [이전 판으로]가 그 판의 창·기준까지 되돌린다

공개 API (예외는 ValueError + 한국어 메시지. MaskConflict(→ 409)만 다름)
- class MaskConflict(ValueError)   .extra = {"reason": "not_picked" | "changed" | "rect_changed"(+ rect)} — 보드가 409 {error, **extra}
- star_cand(m, key) -> cand | None   지금 ★: picked·탈락 아님·크롭과 타깃이 매니페스트에 있음(보드 _composite_picks·노드 _in_crop 과 같은 규칙)
- edit_record(m, key) -> 기록 | None
- base_source(cand, entry, mask_source) -> (src, file)   노드 _final_mask 의 고르기(노드가 이것을 부른다 — 지문과 실제 기준이 늘 같게)
- base_fp(cand, entry, mask_source) -> {src, file, ph, ms} · is_stale(rec, fp) -> 넷 중 하나라도 다름
- edit_rect(bbox, canvas) -> [x0, y0, x1, y1] | None   bbox = dpsd.quad_bbox(_plan 항목의 실효 quad)
- edit_mask(root, rec) -> (마스크 dict {"arr", "left", "top", "bg": 0} | None, 경고 | None)   기록 형식 오류·파일 없음·깨진 PNG·크기 다름 =
  None + 경고, 잠김·권한(errno 가 있는 OSError)은 올림
- check_record(rec) -> rec · validate_png(data, rect=None, *, big=False) -> uint8 HxW(PNG·모드 L·투명 없음·≤ save_limit(big) —
  일반 크롭 4096² · 전체 화면 크롭의 후보 32,000,000 화소·rect 가 있으면 그 크기)
- save_edit(root, key, data, *, seen, rect, base, ops, placed=None) -> (rec, rev)   이전 판은 hist 앞에(20 넘으면 버림). placed(m) = 잠근
  매니페스트로 다시 계산한 지금 편집 창 — rect 와 다르면 MaskConflict("rect_changed", rect=지금 창)(창을 고른 뒤 Analyze 가 정합을 바꾼 경합)
- undo_edit(root, key, *, seen) -> (rec | None, rev)   hist 첫 판으로, hist 가 비면 기록 지움(= 기준). 기록이 없으면 그대로
- reset_edit(root, key, *, seen) -> (None, rev)        기록 지움(hist 도)
  셋 다 store.update_manifest 의 mutate 안에서 seen(지금 기록의 file, 없으면 "")을 대조 — 다르면 MaskConflict("changed"). 형식이 깨진 기록
  (check_record 실패 — 손으로 고친 매니페스트)은 없음("")으로 본다: save 는 hist 없이 덮고 undo·reset 은 지운다(_plan·보드처럼 편집 없음).
  save 는 지금 ★ 가 아니면 MaskConflict("not_picked"). save 의 PNG(내용 주소)는 잠금 밖에서 먼저 쓴다(mutate 안 인코딩 금지 —
  update_manifest) — 그래서 409 로 거절된 저장도 masks/ 에 파일이 남는다(같은 내용은 한 파일, 정리는 명세 §12 범위 밖). rect·base 는 보드가 지금 계획(_plan)에서 계산해 넘긴다 — 올린 PNG 크기나
  Studio 가 세션을 연 창(쿼리 rect)이 지금 창과 다른지(창이 바뀜 — 409 rect_changed {rect})는 보드가 validate_png(data) 로 크기를 먼저 보고 가린다
  (mask_api.json 'save 판정 순서'). stale 판정도 보드가 is_stale 에 '기록 rect ≠ 지금 창'을 더한다(board._edit_stale). 노드 _plan 은
  그 Compose·Export 설정의 창·분석 항목 ph 가 기록과 다르면 경고만 한다(편집은 그대로 씀).
"""
from __future__ import annotations

import io
import os
import re
import time
from typing import Callable

import numpy as np
from PIL import Image

try:
    from . import bmk_design_patch_store as store
except ImportError:  # 단독 실행/테스트
    import bmk_design_patch_store as store

MASKS_DIR = "masks"
HIST_KEEP = 20
OPS_MAX = 200
MAX_PIXELS = store.MASK_MAX_PIXELS          # 편집 창을 읽고 합성하는 한도(전체 화면 크롭까지 — D760)
SAVE_MAX_PIXELS = store.MASK_SAVE_PIXELS    # 일반 크롭의 편집 창을 새로 저장하는 한도(4096²). 더 큰 창은 전체 화면 크롭만 저장한다
BASE_SRCS = ("auto", "hand", "none")
MASK_SOURCES = ("auto", "hand", "hand_else_auto")  # 노드 _MASK_SOURCES(노드를 import 하지 않아 복사 — mask_node_unit 이 대조)
_REC_KEYS = ("file", "rect", "base", "ops", "at", "hist")
_HIST_KEYS = ("file", "rect", "base", "at", "ops")
_BASE_KEYS = ("src", "file", "ph", "ms")
_FILE_RE = re.compile(r"masks/[A-Za-z0-9_\-]{1,64}\.png")
_AT_RE = re.compile(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_PNG_SIG = b"\x89PNG\r\n\x1a\n"


class MaskConflict(ValueError):
    """seen 이 지금 기록과 다름(다른 창에서 바뀜)·지금 ★ 가 아님 — 보드가 409 {error, reason} 로 돌려준다."""

    def __init__(self, msg: str, reason: str, **extra):
        super().__init__(msg)
        self.extra = {"reason": reason, **extra}


# ══════════════════════════════════════════════════════════════════════
# 기준·적용 (노드 _plan · 보드 state·라우트)
# ══════════════════════════════════════════════════════════════════════
def star_cand(m: dict, key: str) -> dict | None:
    c = next((c for c in m.get("candidates") or [] if c.get("key") == key), None)
    if c is None or not c.get("picked") or key in (m.get("rejects") or {}):
        return None
    crop = next((x for x in m.get("crops") or [] if x.get("id") == c.get("crop_id")), None)
    return c if crop is not None and any(t.get("tid") == c.get("tid") for t in crop.get("targets") or []) else None


def edit_record(m: dict, key: str) -> dict | None:
    edits = m.get("mask_edits")
    return edits.get(key) if isinstance(edits, dict) else None


def base_source(cand: dict, entry: dict | None, mask_source: str, *, no_auto: bool = False) -> tuple[str, str | None]:
    """hand = 손 마스크(없으면 none), hand_else_auto = 손 마스크가 있으면 손, 아니면 자동, auto = 자동, 자동이 없으면 손(없으면 none).
    no_auto = 자동 마스크를 쓰지 않는 후보(store.solo_cutout — 단독 인물 추출 ★ 에 배경 제거가 켜짐): 자동 자리에 손(없으면 none)."""
    hm = cand.get("hand_mask")
    hand = ("hand", hm["file"]) if hm else ("none", None)
    if mask_source == "hand" or (mask_source == "hand_else_auto" and hm):
        return hand
    if not no_auto and entry and not entry.get("skipped") and entry.get("automask"):
        return "auto", entry["automask"]
    return hand


def base_fp(cand: dict, entry: dict | None, mask_source: str, *, no_auto: bool = False) -> dict:
    """기준 지문. 정합·톤이 바뀌면 자동 마스크 파일(내용 주소)과 ph 가 함께 바뀐다. 분석 항목이 없으면 ph null."""
    src, file = base_source(cand, entry, mask_source, no_auto=no_auto)
    return {"src": src, "file": file, "ph": entry.get("params_hash") if entry else None, "ms": mask_source}


def is_stale(rec: dict, fp: dict) -> bool:
    return any(rec["base"].get(k) != fp.get(k) for k in _BASE_KEYS)


def edit_rect(bbox, canvas) -> list[int] | None:
    W, H = canvas
    x0, y0, x1, y1 = max(0, int(bbox[0])), max(0, int(bbox[1])), min(int(W), int(bbox[2])), min(int(H), int(bbox[3]))
    return [x0, y0, x1, y1] if x1 > x0 and y1 > y0 else None


def edit_mask(root: str, rec: dict) -> tuple[dict | None, str | None]:
    """기록 → 노드 마스크 dict. 쓸 수 없으면 (None, 경고) — 호출자는 기준 마스크를 쓰고 경고 앞에 후보를 붙인다.
    기준으로 떨어뜨리는 것은 파일 없음·크기 다름(명세 §3.2)과 다시 읽어도 같은 내용 오류(기록 형식·깨진 PNG — errno 없음)뿐이다.
    잠김·권한처럼 errno 가 있는 OSError 는 올린다(손·자동 마스크를 못 읽을 때와 같게 — 노드는 실패, 보드는 캐시하지 않는 422).
    떨어뜨리면 보드 서명(기록 file·rect)은 그대로라 편집 전 ★ 합성·이음매가 그 서명으로 캐시되어, 풀린 뒤에도 Studio 는 편집 전을
    보이고 Export 는 편집을 쓴다."""
    try:
        check_record(rec)
        with Image.open(store.resolve_path(root, rec["file"])) as im:
            arr = np.asarray(im.convert("L"))
    except FileNotFoundError:
        return None, "마스크 편집 파일 없음 → 기준 마스크"
    except OSError as e:
        if e.errno is not None:
            raise
        return None, f"마스크 편집을 읽지 못함({e}) → 기준 마스크"
    except (ValueError, SyntaxError, EOFError, Image.DecompressionBombError) as e:
        return None, f"마스크 편집을 읽지 못함({e}) → 기준 마스크"
    x0, y0, x1, y1 = rec["rect"]
    if arr.shape != (y1 - y0, x1 - x0):
        return None, f"마스크 편집 크기 {arr.shape[1]}x{arr.shape[0]} ≠ 기록의 창 {x1 - x0}x{y1 - y0} → 기준 마스크"
    return {"arr": arr, "left": x0, "top": y0, "bg": 0}, None


# ══════════════════════════════════════════════════════════════════════
def contains_rect(outer, inner) -> bool:
    """빈 현재 창도 포함으로 본다 — 캔버스 밖 패치 때문에 편집 래스터를 다시 만들지 않는다."""
    return inner is None or (outer[0] <= inner[0] and outer[1] <= inner[1] and outer[2] >= inner[2] and outer[3] >= inner[3])


def expand_edit_mask(edit: dict, base: dict | None, rect: list[int] | None) -> dict:
    """기록 창 밖에 드러난 패치에는 기준을 채운다. 포함이면 dict 자체를 돌려줘 기존 픽셀을 보존한다."""
    old = [edit["left"], edit["top"], edit["left"] + edit["arr"].shape[1], edit["top"] + edit["arr"].shape[0]]
    if contains_rect(old, rect):
        return edit
    x0, y0, x1, y1 = min(old[0], rect[0]), min(old[1], rect[1]), max(old[2], rect[2]), max(old[3], rect[3])
    arr = np.full((y1 - y0, x1 - x0), 255 if base is None else base.get("bg", 0), np.uint8)

    def paste(mask):
        left, top = mask["left"], mask["top"]
        h, w = mask["arr"].shape
        a, b, c, d = max(x0, left), max(y0, top), min(x1, left + w), min(y1, top + h)
        if a < c and b < d:
            arr[b - y0:d - y0, a - x0:c - x0] = mask["arr"][b - top:d - top, a - left:c - left]

    if base is not None:
        paste(base)
    paste(edit)
    return {"arr": arr, "left": x0, "top": y0, "bg": 0}


def apply_stack(mask: dict | None, rect: list[int], effect: dict, *, big: bool = False) -> dict:
    """편집 창의 기준·붓 마스크에 4면 페이드, 전체 페더, 불투명도를 차례로 적용한다.
    big = 전체 화면 크롭의 ★(D760): 4096² 를 넘는 창을 float32 로 계산한다 — 그 밖의 후보는 창이 커도 지금까지의 float64 그대로."""
    x0, y0, x1, y1 = rect
    edge = effect.get("edge")
    if mask is None and not (edge and (edge["feather"] > 0 or any(edge["fade"].values()))):
        # 기준 마스크가 없고 경계 효과도 없으면(불투명도만) 전체가 같은 값이다 — 아래 계산과 같은 순서로 한 값만 구한다(D760).
        value = np.float64(255.0) / 255.0
        if "opacity" in effect:
            value = value * (effect["opacity"] / 100.0)
        value = np.floor(min(max(value, 0.0), 1.0) * 255.0 + 0.5)
        return {"arr": np.full((y1 - y0, x1 - x0), int(value), np.uint8), "left": x0, "top": y0, "bg": 0}
    # 전체 화면 크롭의 4096² 를 넘는 창만 float32 로 — 그 밖은 지금까지의 float64 계산 그대로(결과 비트가 같다).
    dtype = np.float32 if big and (y1 - y0) * (x1 - x0) > store.MASK_SAVE_PIXELS else np.float64
    values = np.full((y1 - y0, x1 - x0), 255 if mask is None else mask["bg"], dtype)
    if mask is not None:
        left, top = mask["left"], mask["top"]
        arr = mask["arr"]
        a, b = max(x0, left), max(y0, top)
        c, d = min(x1, left + arr.shape[1]), min(y1, top + arr.shape[0])
        if a < c and b < d:
            values[b - y0:d - y0, a - x0:c - x0] = arr[b - top:d - top, a - left:c - left]
    values /= 255.0

    if edge:
        # 각 뷰의 첫 줄이 해당 변이다. 폭 안쪽 띠만 곱하면 나머지 픽셀의 배수는 1이다.
        for side, inward in (("top", values), ("bottom", values[::-1]), ("left", values.T), ("right", values.T[::-1])):
            width = min(edge["fade"][side], inward.shape[0] // 2)
            if width:
                t = (np.arange(width, dtype=np.float64) + 0.5) / width
                inward[:width] *= (t * t * (3 - 2 * t))[:, None]
        sigma = edge["feather"]
        if sigma > 0:
            import cv2
            radius = int(np.ceil(3 * sigma))
            offsets = np.arange(-radius, radius + 1, dtype=np.float64)
            kernel = np.exp(-offsets ** 2 / (2 * sigma ** 2))
            kernel /= kernel.sum()
            values = cv2.sepFilter2D(values, -1, kernel, kernel, borderType=cv2.BORDER_REPLICATE)
    if "opacity" in effect:
        values *= effect["opacity"] / 100.0
    np.clip(values, 0, 1, out=values)
    values *= 255.0
    values += 0.5
    return {"arr": np.floor(values, out=values).astype(np.uint8), "left": x0, "top": y0, "bg": 0}


# 검사
# ══════════════════════════════════════════════════════════════════════
def _keys(d, keys, what: str) -> None:
    if not isinstance(d, dict) or set(d) != set(keys):
        got = sorted(d) if isinstance(d, dict) else type(d).__name__
        raise ValueError(f"{what} 의 키는 {', '.join(keys)} 여야 합니다: {got}")


def _check_rect(v, what: str = "rect", limit: int | None = None) -> None:
    """limit = 화소 상한(없으면 MAX_PIXELS — 읽고 합성하는 한도). 새로 저장할 창은 save_limit(big) 을 준다."""
    limit = MAX_PIXELS if limit is None else limit
    if not (isinstance(v, list) and len(v) == 4 and all(isinstance(x, int) and not isinstance(x, bool) for x in v)):
        raise ValueError(f"{what} 는 정수 4개 [x0, y0, x1, y1] 여야 합니다: {v!r}")
    x0, y0, x1, y1 = v
    if x0 < 0 or y0 < 0 or x1 <= x0 or y1 <= y0 or (x1 - x0) * (y1 - y0) > limit:
        over = "4096²" if limit == store.MASK_SAVE_PIXELS else f"{limit:,} 화소"  # 일반 한도의 문구는 지금까지의 것 그대로
        raise ValueError(f"{what} 가 잘못되었습니다(음수·빈 창·{over} 초과): {v!r}")


def _check_base(b, what: str = "base") -> None:
    _keys(b, _BASE_KEYS, what)
    if b["src"] not in BASE_SRCS or b["ms"] not in MASK_SOURCES:
        raise ValueError(f"{what}.src 는 {BASE_SRCS}, ms 는 {MASK_SOURCES} 중 하나여야 합니다: {b['src']!r} {b['ms']!r}")
    if (b["src"] == "none") != (b["file"] is None) or not isinstance(b["file"], (str, type(None))):
        raise ValueError(f"{what}.file 은 src none 이면 null, 아니면 문자열이어야 합니다: {b['file']!r}")
    if not isinstance(b["ph"], (str, type(None))):
        raise ValueError(f"{what}.ph 는 문자열 또는 null 이어야 합니다: {b['ph']!r}")


def _check_ops(v) -> None:
    if not isinstance(v, str) or len(v) > OPS_MAX or _CTRL_RE.search(v):
        raise ValueError(f"ops 는 {OPS_MAX}자 이하 한 줄 문자열이어야 합니다: {str(v)[:40]!r}")


def _check_version(v: dict, what: str) -> None:
    if not isinstance(v["file"], str) or not _FILE_RE.fullmatch(v["file"]):
        raise ValueError(f"{what}.file 은 masks/ 바로 아래 PNG 이름이어야 합니다: {v['file']!r}")
    _check_rect(v["rect"], f"{what}.rect")
    _check_base(v["base"], f"{what}.base")
    _check_ops(v["ops"])
    if not isinstance(v["at"], str) or not _AT_RE.fullmatch(v["at"]):
        raise ValueError(f"{what}.at 은 'YYYY-MM-DD HH:MM:SS' 여야 합니다: {v['at']!r}")


def check_record(rec) -> dict:
    _keys(rec, _REC_KEYS, "마스크 편집 기록")
    _check_version(rec, "마스크 편집 기록")
    if not isinstance(rec["hist"], list) or len(rec["hist"]) > HIST_KEEP:
        raise ValueError(f"hist 는 {HIST_KEEP}개 이하 목록이어야 합니다")
    for i, h in enumerate(rec["hist"]):
        _keys(h, _HIST_KEYS, f"hist[{i}]")
        _check_version(h, f"hist[{i}]")
    return rec


def save_limit(big: bool = False) -> int:
    """편집 창을 새로 저장할 수 있는 화소 상한 — 전체 화면 크롭(big)은 MAX_PIXELS, 그 밖은 SAVE_MAX_PIXELS(4096²)."""
    return MAX_PIXELS if big else SAVE_MAX_PIXELS


def limit_text(big: bool = False) -> str:
    """save_limit 의 안내 문구 조각 — 「4096² 픽셀」 · 「32,000,000 픽셀」."""
    return f"{MAX_PIXELS:,} 픽셀" if big else "4096² 픽셀"


def validate_png(data, rect=None, *, big: bool = False) -> np.ndarray:
    """올린 편집 래스터 → uint8 HxW. rect 가 있으면 크기 = 그 창이어야 한다. big = 전체 화면 크롭의 저장(상한 MAX_PIXELS)."""
    if not isinstance(data, (bytes, bytearray)) or bytes(data[:8]) != _PNG_SIG:
        raise ValueError("마스크 본문이 PNG 가 아닙니다")
    try:
        with Image.open(io.BytesIO(bytes(data))) as im:
            w, h = im.size
            if im.format != "PNG" or im.mode != "L" or "transparency" in im.info:
                raise ValueError(f"마스크 PNG 는 8비트 회색조(L, 투명 없음)여야 합니다: {im.mode}")
            if w * h > save_limit(big):
                raise ValueError(f"마스크 PNG 가 너무 큽니다: {w}x{h} (최대 {limit_text(big)})")
            if rect is not None and (w, h) != (rect[2] - rect[0], rect[3] - rect[1]):
                raise ValueError(f"마스크 크기 {w}x{h} ≠ 편집 창 {rect[2] - rect[0]}x{rect[3] - rect[1]}")
            arr = np.asarray(im)
    except (OSError, EOFError, SyntaxError, Image.DecompressionBombError) as e:
        raise ValueError(f"깨진 PNG 입니다: {e}") from None
    return arr


# ══════════════════════════════════════════════════════════════════════
# 쓰기 (보드 라우트 — 잠금 안에서 seen 대조)
# ══════════════════════════════════════════════════════════════════════
def export_mask(root: str, snapshot: dict, row: dict, mask_source: str, *, use_registration=False) -> dict | None:
    """Export 사이드카의 실제 mask_src를 복원한다. 파일 없음·모호한 자동 마스크는 현재 기준으로 대체하지 않는다."""
    try:
        if mask_source not in MASK_SOURCES:
            raise ValueError("Export mask_source 기록 없음")
        src, rect = row.get("mask_src"), row.get("mask_rect")
        if src == "none" and rect is None:
            return None
        if not (isinstance(rect, list) and len(rect) == 4 and all(isinstance(v, int) for v in rect)
                and rect[2] > rect[0] and rect[3] > rect[1]):
            raise ValueError("mask_rect 기록 없음·잘못된 창")

        def read(file, left, top, bg=0):
            path = store.resolve_path(root, file)
            if os.path.normcase(os.path.commonpath([os.path.realpath(root), os.path.realpath(path)])) != os.path.normcase(os.path.realpath(root)):
                raise ValueError("마스크 파일이 프로젝트 밖을 가리킴")
            with Image.open(path) as im:
                arr = np.asarray(im.convert("L"))
            if [left, top, left + arr.shape[1], top + arr.shape[0]] != rect:
                raise ValueError("마스크 파일 크기·위치가 Export 기록과 다름")
            return {"arr": arr, "left": left, "top": top, "bg": bg}

        fx = row.get("mask_fx")
        if "mask_file" in row and isinstance(fx, dict) and ("edge" in fx or "opacity" in fx):
            # 기준 종류(hand·auto·none)와 무관하게 Export 당시의 최종 래스터.
            return read(row["mask_file"], rect[0], rect[1])
        if src == "edit":
            return read(row["mask_file"] if "mask_file" in row else row["mask_edit"], rect[0], rect[1])
        cand = next(c for c in snapshot.get("candidates") or [] if c.get("key") == row["key"])
        if src == "hand":
            hand = cand["hand_mask"]
            return read(hand["file"], int(hand["rect"][0]), int(hand["rect"][1]), int(hand.get("bg", 0)))
        if src != "auto":
            raise ValueError("알 수 없는 mask_src")
        crop = next(c for c in snapshot.get("crops") or [] if c.get("id") == cand["crop_id"])
        per = (snapshot.get("analysis") or {}).get(row["key"]) or {}
        entries = [per] if "params_hash" in per else list(per.values())
        sources = set()
        for entry in entries:
            if not isinstance(entry, dict) or base_source(cand, entry, mask_source)[0] != "auto":
                continue
            if "params_hash" in row:
                if not row["params_hash"] or entry.get("params_hash") != row["params_hash"]:
                    continue
            elif use_registration:
                # 옛 사이드카는 정합 결과로 후보를 좁힌다. 정합 미적용 항목은 원래 후보 quad로 대조한다.
                quad = entry.get("quad_reg") if (entry.get("reg") or {}).get("applied") else cand.get("quad")
                quad, expected = np.asarray(quad, dtype=float), np.asarray(row.get("quad"), dtype=float)
                if quad.shape != (8,) or expected.shape != (8,) or not np.allclose(quad, expected, rtol=0, atol=1e-4):
                    continue
            left, top = (entry.get("rect") or crop["rect"])[:2]
            if [left, top] == rect[:2]:
                sources.add((entry["automask"], left, top))
        if not sources:
            raise ValueError("Export 때의 자동 마스크 기록 없음")
        masks = [read(*s) for s in sorted(sources)]
        if any(not np.array_equal(m["arr"], masks[0]["arr"]) for m in masks[1:]):
            raise ValueError("서로 다른 자동 마스크 기록이 여럿이라 당시 값을 확정할 수 없음")
        return masks[0]
    except (OSError, ValueError, KeyError, TypeError, IndexError, StopIteration) as e:
        raise ValueError(f"Export 때 마스크를 다시 만들 수 없음: {e or '후보·크롭 기록 없음'}") from e


_SO_KEY_RE = re.compile(r"[A-Za-z0-9_\-]{1,96}")  # 후보 key 의 꼴(Export 가 SO 원본 이름으로 심는다)


class PSDReadError(ValueError):
    """PS 가져오기에서 PSD 전체를 읽지 못함 — 보드는 422로 전달한다."""


def so_key(layer) -> str | None:
    """Export 가 SO 에 심은 원본 파일 이름(<후보 key>.<확장자>)의 key — 이름이 없거나 key 꼴이 아니면 None."""
    try:
        name = layer.smart_object.filename
    except Exception:  # psd-tools 가 SO 자료를 읽지 못하는 꼴(외부 편집·손상)
        return None
    if not isinstance(name, str):
        return None
    stem = os.path.splitext(name.replace("\\", "/").rsplit("/", 1)[-1])[0]
    return stem if _SO_KEY_RE.fullmatch(stem) else None


def import_ps_masks(root: str, psd_path: str, sidecar: dict, *, manifest: dict, target: Callable,
                    placed: Callable, source: Callable, dry_run: bool, seen,
                    staged: list | None = None, check_so_key: bool = False, opened=None) -> dict:
    """Export ★ SO의 바로 부모 그룹 마스크 → S4 새 판. target(cand, row)는 현재 창·마스크·당시 마스크·그룹을 준다.

    차이는 L8 절댓값 > 2인 픽셀 1개부터. seen은 미리보기의 source(PSD·sidecar stat), edits(file),
    targets(rect·base)이며 확인 후 파일·편집·창·기준이 바뀌면 409. PSD는 요청당 한 번만 연다.
    웹 재반입(Wave 2 묶음 2-B D767·D768 — 로컬 가져오기는 둘 다 쓰지 않는다): staged(목록)를 주면 미리 보기(dry_run)가 가져올 마스크를
    {key, arr, rect, base, big} 로 거기에 담는다(PSD 는 미리 보기 뒤 지워지므로 적용은 이것으로 한다). check_so_key 면 SO 에 심긴 원본
    이름의 key 가 그 줄의 key 와 다를 때 건너뛴다(같은 템플릿으로 만든 다른 프로젝트·다른 Export 의 PSD). opened = 부르는 쪽이 이미 연
    PSD(Export 를 고르느라 SO 이름을 먼저 읽은 경우 — 큰 파일을 두 번 열지 않는다).
    """
    try:
        from . import bmk_design_patch_psd as dpsd
    except ImportError:
        import bmk_design_patch_psd as dpsd

    stamp = source()
    if not dry_run:
        if not isinstance(seen, dict) or not all(isinstance(seen.get(k), dict) for k in ("edits", "targets")):
            raise ValueError("seen 은 [미리 보기]에서 받은 값이어야 합니다")
        if seen.get("source") != stamp:
            raise MaskConflict("PSD 또는 사이드카가 바뀌었습니다 — 다시 미리 보기", "changed")
        for key, file in seen["edits"].items():
            _expect(manifest, key, file)
    rows = sidecar.get("export_layers")
    if not isinstance(rows, list):
        raise ValueError("Export 사이드카에 export_layers 목록이 없습니다")
    try:
        psd = opened if opened is not None else dpsd.open_psd(psd_path)
        opened = None
        layers = {}
        for layer in psd.descendants():
            layers.setdefault(layer.name, []).append(layer)
    except Exception as e:  # psd-tools의 파싱·압축 오류 종류는 파일의 손상 위치에 따라 다르다.
        raise PSDReadError("PSD 를 읽을 수 없습니다(저장 중이거나 손상) — 잠시 뒤 다시") from e
    result = {"changed": [], "skipped": [], "warnings": [], "seen": {"source": stamp, "edits": {}, "targets": {}}}
    pending = []
    counts, group_counts, counted_layers = {}, {}, set()
    for row in rows:
        if isinstance(row, dict) and isinstance(row.get("key"), str) and row.get("visible") and "★" in str(row.get("name", "")):
            counts[row.get("key")] = counts.get(row.get("key"), 0) + 1
            # 이름이 중복되어 그 행을 매핑할 수 없어도, 같은 그룹의 다른 별까지 안전하다고 보지 않는다.
            for layer in layers.get(row.get("name"), []):
                if layer.kind == "smartobject" and layer.parent is not None and id(layer) not in counted_layers:
                    counted_layers.add(id(layer))
                    owner = id(layer.parent)
                    group_counts[owner] = group_counts.get(owner, 0) + 1
    for row in rows:
        if not isinstance(row, dict) or not row.get("visible") or "★" not in str(row.get("name", "")):
            continue
        name, key = row.get("name", ""), row.get("key")
        skipped = {"name": name, "key": key}
        try:
            fx = row.get("mask_fx")
            if isinstance(fx, dict) and ("edge" in fx or "opacity" in fx):
                raise ValueError("새 화면의 마스크 필터가 적용된 Export 입니다 — 필터를 지운 뒤 다시 Export 하세요")
            if not isinstance(key, str) or counts[key] != 1:
                raise ValueError("사이드카 후보 key 중복·누락 — 매핑 불가")
            cand = star_cand(manifest, key)
            if cand is None:
                raise ValueError("지금 ★ 후보가 아님")
            found = layers.get(name, [])
            if not found:
                raise ValueError("레이어 이름을 찾을 수 없음")
            if len(found) != 1:
                raise ValueError("레이어 이름 중복 — 매핑 불가")
            layer = found[0]
            if layer.kind != "smartobject":
                raise ValueError("pixel 모드 Export 등 SO 매핑 불가 — Candidate In 수확 이용")
            if check_so_key and (embedded := so_key(layer)) is not None and embedded != key:
                raise ValueError("SO 원본 이름이 이 Export 의 후보와 다름 — 다른 Export·다른 프로젝트의 PSD")
            group = layer.parent
            if group_counts.get(id(group), 0) > 1:
                raise ValueError("여러 ★가 같은 그룹 마스크를 가리킴 — 관련 행 모두 매핑 불가")
            quad = np.asarray(layer.smart_object.transform_box, dtype=float)
            expected = np.asarray(row.get("quad"), dtype=float)
            if (quad.shape != (8,) or expected.shape != (8,) or not np.isfinite(quad).all()
                    or not np.isfinite(expected).all() or not np.allclose(quad, expected, rtol=0, atol=1e-4)):
                raise ValueError("SO 변환(quad)이 Export 때와 다름 — 패치를 옮겼다면 Candidate In 수확 이용")
            if group is None or group is psd or not group.is_group():
                raise ValueError("그룹 마스크 없음·꺼짐")
            if not layer.is_visible() or any(child is not layer and child.kind == "smartobject" and child.is_visible() for child in group):
                raise ValueError("PS 에서 별 레이어가 숨겨졌거나 대안이 보임 — 별 기준으로 고친 마스크만 가져옴")
            try:
                if layer.has_mask() or layer.has_vector_mask() or group.has_vector_mask():
                    result["warnings"].append(f"{name}: SO 레이어 마스크·벡터 마스크는 가져오지 않음 — 그룹 마스크로 옮겨 저장")
                enabled = group.has_mask() and not group.mask.disabled
            except Exception as e:
                raise ValueError(f"마스크를 읽지 못함: {e}") from e
            if not enabled:
                raise ValueError("그룹 마스크 없음·꺼짐")
            t = target(cand, row)
            current_quad = np.asarray(t["quad"], dtype=float)
            if current_quad.shape != (8,) or not np.allclose(current_quad, expected, rtol=0, atol=1e-4):
                raise ValueError("Export 뒤 패치 위치(정합·quad)가 바뀜 — 마스크 모드에서 직접")
            if group.name != t["group"]:
                raise ValueError(f"부모 그룹 이름이 지금 계획과 다름({group.name} ≠ {t['group']}) — 매핑 불가")
            _check_rect(t["rect"], limit=save_limit(bool(t.get("big"))))  # 가져오면 새 편집 창으로 저장한다 — 저장 한도로 본다
            if not np.array_equal(t["export_mask"], t["mask"]):
                raise ValueError("Export 뒤 Studio 에서 이 마스크가 바뀜 — 마스크 모드에서 직접")
            try:
                arr, outside, warnings = dpsd.group_mask_window(group, t["rect"], manifest["canvas"])
            except Exception as e:
                raise ValueError(f"마스크를 읽지 못함: {e}") from e
            result["warnings"].extend(warnings)
            diff = int(np.count_nonzero(np.abs(arr.astype(np.int16) - t["export_mask"].astype(np.int16)) > 2))
            if not diff:
                continue
            if outside:
                result["warnings"].append(f"{group.name}: 편집 창 밖 보이는 픽셀 {outside}개 — 창 안만 가져옴")
            record = edit_record(manifest, key)
            try:
                record = check_record(record) if record is not None else None
            except ValueError:
                record = None
            result["seen"]["edits"][key] = record["file"] if record else ""
            result["seen"]["targets"][key] = {"rect": t["rect"], "base": t["fp"]}
            result["changed"].append({"key": key, "crop": t["crop"], "label": name, "diff_px": diff, "outside_px": outside})
            pending.append((key, arr, t["rect"], t["fp"], t.get("preserve_mask"), bool(t.get("big"))))
            if staged is not None:
                staged.append({"key": key, "arr": arr, "rect": list(t["rect"]), "base": t["fp"], "big": bool(t.get("big"))})
        except (ValueError, OSError, AttributeError, TypeError, KeyError, IndexError) as e:
            result["skipped"].append(dict(skipped, reason=str(e)))
        finally:
            t = None  # 비교용 마스크 창 두 장은 저장 대기열에 남기지 않는다.
    psd = layers = layer = group = found = None  # 쓰기 전에 큰 PSD와 부모·자식 참조를 놓는다.
    if source() != stamp:
        raise MaskConflict("읽는 동안 PSD 또는 사이드카가 바뀌었습니다 — 다시 미리 보기", "changed")
    if dry_run:
        return result
    if seen != result["seen"]:
        raise MaskConflict("미리 보기 뒤 가져올 대상·편집 창·기준이 바뀌었습니다 — 다시 미리 보기", "changed")
    result["imported"], result["failed"] = [], []
    for key, arr, rect, fp, preserve_mask, big in pending:
        try:
            data = io.BytesIO()
            Image.fromarray(arr).save(data, "PNG")
            ops = _CTRL_RE.sub(" ", f"PS 그룹 마스크 {os.path.basename(psd_path)}")[:OPS_MAX]
            rec, rev = save_edit(root, key, data.getvalue(), seen=seen["edits"][key], rect=rect, base=fp, ops=ops,
                                 placed=lambda m, k=key, fp=fp: placed(m, k, fp), preserve_mask=preserve_mask, big=big)
            result["imported"].append({"key": key, "file": rec["file"], "rev": rev})
        except (ValueError, OSError) as e:
            result["failed"].append({"key": key, "reason": str(e), "conflict": isinstance(e, MaskConflict)})
    return result


def _expect(m: dict, key: str, seen) -> dict | None:
    """seen 대조 → 지금 기록(없으면 None). 형식이 깨진 기록(손으로 고친 매니페스트 — save_edit 은 쓰지 않음)은 없음으로 본다: _plan·보드
    (_edit_rec)가 편집 없음으로 보여 Studio 는 seen "" 를 보내므로, [적용]은 그 기록을 hist 없이 덮고 되돌리기·지우기는 지운다."""
    rec = edit_record(m, key)
    try:
        rec = rec if rec is None else check_record(rec)
    except ValueError:
        rec = None
    cur = rec["file"] if rec else ""
    if seen != cur:
        raise MaskConflict(f"마스크 편집이 다른 창에서 바뀌었습니다({seen or '없음'} → {cur or '없음'}) — 다시 받기", "changed")
    return rec


def save_edit(root: str, key: str, data, *, seen: str, rect: list[int], base: dict, ops: str,
              placed: Callable[[dict], list[int] | None] | None = None, preserve_mask: dict | None = None,
              big: bool = False) -> tuple[dict, int]:
    """big = 전체 화면 크롭의 ★(D760): 4096² 를 넘는 창도 MAX_PIXELS 까지 저장한다 — 그 밖의 후보는 4096² 까지.
    placed(m) = 잠근 매니페스트로 다시 계산한 지금 편집 창 — rect 와 다르면 409 rect_changed {rect}(창을 고른 뒤 잠그기 전에 Analyze 가 정합을
    바꾼 경우 옛 좌표로 저장하지 않게). preserve_mask = 현재 계획의 합친 마스크. 기록 창이 저장 창 밖에 남으면 그 편집을 보존하되
    합집합이 저장 상한(save_limit)을 넘으면 저장 창만 쓴다. placed 검사는 합집합이 아닌 세션 rect 기준이다."""
    _check_rect(rect)
    if (rect[2] - rect[0]) * (rect[3] - rect[1]) > save_limit(big):
        raise ValueError(f"편집 창 {rect[2] - rect[0]}x{rect[3] - rect[1]} 가 {limit_text(big)}을 넘어 저장할 수 없습니다")
    _check_base(base)
    _check_ops(ops)
    arr = validate_png(data, rect, big=big)

    def mutate(m):
        if star_cand(m, key) is None:
            raise MaskConflict("지금 ★ 후보가 아닙니다(★ 해제·탈락·크롭에서 빠짐) — 다시 받기", "not_picked")
        if placed is not None and (now := placed(m)) != list(rect):
            raise MaskConflict("편집 창이 바뀌었습니다(정합·배치 변경) — 다시 받기", "rect_changed", rect=now)
        old = _expect(m, key, seen)
        hist = [{k: old[k] for k in _HIST_KEYS}] + old["hist"] if old else []
        rec = check_record({"file": rel, "rect": saved_rect, "base": dict(base), "ops": ops,
                            "at": time.strftime("%Y-%m-%d %H:%M:%S"), "hist": hist[:HIST_KEEP]})
        m["mask_edits"] = {**(m.get("mask_edits") or {}), key: rec}
        _touch_dropped(root, old, rec)  # HIST_KEEP 을 넘어 밀려난 판
        return rec

    # 파일 쓰기(같은 내용이면 옛 파일을 그대로 씀 — mtime 그대로)부터 기록까지 한 잠금: 보드 masks/ 정리(board.mask_cleanup, 같은 잠금)가 그 사이 지우지 않게
    with store.manifest_lock(root):
        saved_rect = list(rect)
        if preserve_mask is not None:
            old = edit_record(store.load_manifest(root), key)
            try:
                old = check_record(old) if old else None
            except ValueError:
                old = None
            if old and not contains_rect(rect, old["rect"]):
                r = old["rect"]
                union = [min(r[0], rect[0]), min(r[1], rect[1]), max(r[2], rect[2]), max(r[3], rect[3])]
                if (union[2] - union[0]) * (union[3] - union[1]) <= save_limit(big):
                    arr = expand_edit_mask({"arr": arr, "left": rect[0], "top": rect[1], "bg": 0}, preserve_mask, union)["arr"]
                    saved_rect = union
        rel = store.save_png_ca(root, MASKS_DIR, arr, prefix=re.sub(r"[^A-Za-z0-9_\-]", "", key)[:10] + "_e_")
        return store.update_manifest(root, mutate)


def _touch_dropped(root: str, before: dict | None, after: dict | None) -> None:
    """기록에서 빠지는 편집 파일(되돌리기·지우기·hist 밀려남)의 수정 시각을 지금으로 — 보드 masks/ 정리는 10분 안에 바뀐 파일을 남기므로,
    빠지기 전에 매니페스트를 읽어 간 실행(Export·Compose)이 쓰는 동안 지우지 않는다(Codex 3a 5차)."""
    files = lambda r: {x["file"] for x in [r, *r["hist"]]} if r else set()  # noqa: E731
    for f in files(before) - files(after):
        try:
            os.utime(store.resolve_path(root, f))
        except (OSError, ValueError):
            pass  # 이미 없는 파일·폴더 밖 이름 — 지킬 것 없음


def _drop(m: dict, key: str) -> None:
    """기록을 지운다(형식이 깨진 기록도 — _expect 가 없음으로 본 것). 기록이 없으면 그대로(update_manifest 가 저장하지 않음)."""
    if isinstance(m.get("mask_edits"), dict):
        m["mask_edits"].pop(key, None)


def undo_edit(root: str, key: str, *, seen: str) -> tuple[dict | None, int]:
    def mutate(m):
        old = _expect(m, key, seen)
        if old is None or not old["hist"]:
            _drop(m, key)
            _touch_dropped(root, old, None)
            return None
        rec = m["mask_edits"][key] = check_record(dict(old["hist"][0], hist=old["hist"][1:]))
        _touch_dropped(root, old, rec)
        return rec

    return store.update_manifest(root, mutate)


def reset_edit(root: str, key: str, *, seen: str) -> tuple[None, int]:
    def mutate(m):
        old = _expect(m, key, seen)
        _drop(m, key)
        _touch_dropped(root, old, None)

    return store.update_manifest(root, mutate)
