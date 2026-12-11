"""3D 번들 임포트 브리지 — 3D 레이아웃 도구가 내보낸 표준 번들 ZIP 을 새 프로젝트로 연다(D807–D822). 서버 모드 전용.

서버 진입점이 기능 플래그(ServerConfig.bridge_3d → GET /env 의 caps.v2_3d_bridge)가 켜졌을 때만 routes() 를 등록한다 —
꺼진 서버에는 아래 라우트가 없다(404). 만든 프로젝트는 보통 프로젝트와 같다(플래그를 꺼도 그대로 열리고 쓰인다).

라우트(서버의 기존 요청 규약 — 세션 쿠키·X-DesignPatch-Request·X-DesignPatch-Account·Origin — 을 그대로 따른다)
- POST /projects/import_3d_bundle?name=&filename=[&canvas_mode=4k|render][&crop_pass_guides=1|0][&include_full=0|1]
       본문 = 번들 ZIP(application/octet-stream · MAX_BUNDLE_UPLOAD 까지). 유료 호출 없음.
       → {ok, key, name, crop_count, ref_count, canvas, bundle_version, warnings, notes}

번들(manifest.json 의 bundle_version "1.0"·"1.1")에서 읽는 것
- passes.clay_strobe(PNG)      → <이름>_base.psd (투명한 곳은 흰색 · canvas_mode 4k = target_4k_size, render = canvas 크기)
- passes.lineart·normal_map·depth_mist·openpose_2d → refs/3d_full_<패스>.png
- characters[]                 → layout.json 의 크롭(target_4k_box, 없으면 crop_box) + refs/3d_<id>_clay.png(solo_crop_png)
                                 + (crop_pass_guides) refs/3d_<id>_<lineart|normal_map|openpose_2d>.png(crop_box 로 자른 것 —
                                 lineart·normal_map 은 그 인물의 솔로 알파로 가리고, 카메라에 더 가까운 인물이 가린 곳은 뺀다)
- 출처·카메라·ID 색          → bridge_meta.json(읽기 전용 기록 — project_meta.json 은 만들지도 고치지도 않는다, D814)
번들의 .psd 는 읽지 않는다(디스크 절감). 번들 ZIP 은 읽은 직후 지운다 — 성공·실패 모두 서버에 남지 않는다.

안전(D808): ZIP 은 디스크에 풀지 않고 필요한 멤버만 메모리로 읽는다. 항목(폴더 항목 포함)의 이름(역슬래시·':'·절대 경로·'..'·제어
문자)·심볼릭 링크·암호·중복 이름·STORED/DEFLATED 밖의 압축은 번들 전체를 거절한다. 항목 수 ≤ MAX_MEMBERS, .psd 밖 멤버 하나 ≤
MAX_MEMBER, 합 ≤ MAX_EXTRACT_TOTAL — 실제로 읽은 바이트의 합과 레퍼런스로 쓴 바이트의 합도 각각 그 값까지(같은 멤버를 여러 번
가리키는 manifest 가 불리지 못한다). 그림은 PNG 만, 한 장의 크기는 board 의 새 프로젝트 한도(긴 변·넓이), 요청 하나가 펼치는
래스터(디코드 · 키운 원화 · 잘라 만든 가이드)의 합은 MAX_DECODE_BYTES 까지.

응답을 받기 전에 연결이 끊겨도 변환은 끝까지 간다(새 프로젝트·다음 라운드와 같다) — 만들어졌는지는 프로젝트 목록으로 확인한다.
"""

from __future__ import annotations

import asyncio
import contextlib
import errno
import hashlib
import io
import json
import logging
import math
import os
import re
import secrets
import stat
import struct
import time
import unicodedata
import zipfile
import zlib

import numpy as np
from PIL import Image, ImageFilter

try:
    from . import bmk_design_patch_board as board
    from . import bmk_design_patch_pipeline as pl
    from . import bmk_design_patch_psd as dpsd
    from . import bmk_design_patch_refs as drefs
    from . import bmk_design_patch_round as rounds
    from . import bmk_design_patch_store as store
except ImportError:
    import bmk_design_patch_board as board
    import bmk_design_patch_pipeline as pl
    import bmk_design_patch_psd as dpsd
    import bmk_design_patch_refs as drefs
    import bmk_design_patch_round as rounds
    import bmk_design_patch_store as store


logger = logging.getLogger(__name__)
_TAG = "[ComfyUI_BMK_Nodes::DesignPatch]"

BRIDGE_SCHEMA = "bmk.design_patch.bridge_3d/1"
BRIDGE_META_NAME = "bridge_meta.json"
BUNDLE_VERSIONS = ("1.0", "1.1")
MAX_BUNDLE_UPLOAD = 512 * 1024 ** 2      # D816 — 받는 번들 ZIP 의 상한(ServerConfig.bridge_3d_max_bytes 로 낮출 수 있다)
MAX_EXTRACT_TOTAL = 512 * 1024 ** 2      # D808 — .psd 밖 멤버의 선언 크기 합
MAX_MEMBER = 128 * 1024 ** 2             # D808 — .psd 밖 멤버 하나
MAX_MEMBERS = 128                        # D808 — ZIP 의 항목 수
MAX_JSON_MEMBER = 16 * 1024 ** 2         # manifest.json · scene_spec_v2.json
MAX_CD_BYTES = MAX_MEMBERS * 1024        # 중앙 디렉터리 크기 — 항목 수를 세기 전에 zipfile 이 만드는 객체 수를 묶는다
MAX_CHARACTERS = MAX_MEMBERS             # characters · stage_props 항목 수(파일 수 상한과 같은 값)
MAX_DECODE_BYTES = 2 * 1024 ** 3         # 요청 하나가 펼치는 래스터(w × h × 4)의 합 — board._MAX_UPLOAD 와 같은 값
_BAND_ROWS = 512                         # 마스크 합성을 나눠 하는 띠의 높이(임시 배열 크기를 묶는다)
FULL_PASSES = ("lineart", "normal_map", "depth_mist", "openpose_2d")   # refs/3d_full_<패스>.png 로 두는 전체 패스
CROP_PASSES = ("lineart", "normal_map", "openpose_2d")                 # 인물마다 crop_box 로 잘라 두는 패스
CROP_TARGET = "character full body"      # D810 — 크롭의 타깃 A 문구(영문 고정)
ID_COLOR_SPACE = {"id_rgba": "linear_rec709", "id_rgb_u8": "srgb_u8"}
_PASS_BG = {"lineart": (255, 255, 255), "normal_map": (128, 128, 255)}  # 솔로 알파 밖을 채우는 색
_SHA_RE = re.compile(r"[0-9a-f]{64}")
_TEXT_DROP = ("Cc", "Cs", "Zl", "Zp")
_BAD_ZIP = "3D 번들 ZIP 을 읽을 수 없습니다 — 내보내기를 다시 해서 올려 주세요"
_BAD_MEMBER = "3D 번들 ZIP 에 쓸 수 없는 항목이 있습니다(경로·링크·암호·중복 이름) — 내보내기를 다시 해서 올려 주세요"
_BIG_BUNDLE = "3D 번들을 풀면 너무 큽니다(파일 하나 128 MiB · 합 512 MiB 까지)"
_BIG_IMAGES = "3D 번들의 그림이 너무 큽니다 — 렌더 크기나 인물 수를 줄여 다시 내보내 주세요"


def _reject(status: int, message: str, reason: str, **extra):
    return board._Reject(status, message, reason=reason, **extra)


def _bad_manifest(detail: str):
    return _reject(400, f"3D 번들의 manifest.json 이 맞지 않습니다 — {detail}", "bad_manifest")


# ══════════════════════════════════════════════════════════════════════
# 값 정리(번들의 JSON 은 믿지 않는다)
# ══════════════════════════════════════════════════════════════════════
def _text(value, limit: int) -> str | None:
    """문자열 → NFC · 제어 문자·짝 없는 서러게이트·줄 구분 문자 제거 · 앞뒤 공백 제거 · limit 자까지. 문자열이 아니거나 비면 None."""
    if not isinstance(value, str):
        return None
    text = "".join(c for c in unicodedata.normalize("NFC", value) if unicodedata.category(c) not in _TEXT_DROP).strip()
    return text[:limit] or None


def _num(value) -> float | None:
    """유한한 수(bool 제외) → float, 아니면 None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        out = float(value)
    except OverflowError:
        return None
    return out if math.isfinite(out) else None


def _nums(value, count: int) -> list[float] | None:
    """유한한 수 count 개의 목록 → [float …], 아니면 None."""
    if not isinstance(value, (list, tuple)) or len(value) != count:
        return None
    out = [_num(v) for v in value]
    return None if any(v is None for v in out) else out


def _size2(value) -> tuple[int, int] | None:
    """[w, h] 양의 정수(bool 제외) → (w, h), 아니면 None."""
    if (not isinstance(value, (list, tuple)) or len(value) != 2
            or any(isinstance(v, bool) or not isinstance(v, int) or v <= 0 for v in value)):
        return None
    return int(value[0]), int(value[1])


def _token(raw, fallback: str, limit: int) -> str:
    """이름·파일 이름에 넣을 토큰(D810): NFC → 영문·숫자·한글·_·- 밖은 '_' → 겹친 '_' 를 하나로 → 앞뒤 '_'·'-' 제거 → limit 자까지."""
    text = unicodedata.normalize("NFC", raw if isinstance(raw, str) else "").strip()
    text = re.sub(r"_+", "_", re.sub(r"[^0-9A-Za-z가-힣_\-]+", "_", text)).strip("_-")
    return (text or fallback)[:limit].strip("_-") or fallback


def _linear_to_srgb_u8(rgba: list[float]) -> list[int]:
    """선형 Rec.709 채널(0–1) 셋 → sRGB 8비트 [R, G, B](IEC 61966-2-1)."""
    out = []
    for c in rgba[:3]:
        c = max(0.0, min(1.0, c))
        s = 12.92 * c if c <= 0.0031308 else 1.055 * (c ** (1.0 / 2.4)) - 0.055
        out.append(int(round(max(0.0, min(1.0, s)) * 255.0)))
    return out


def _id_colors(raw_rgba, raw_u8) -> tuple[list[float] | None, list[int] | None]:
    """ID 색: id_rgba(선형 0–1 의 3·4채널 → 4채널) · id_rgb_u8(0–255 의 3채널 — 없으면 id_rgba 에서 계산)."""
    rgba = None
    if isinstance(raw_rgba, (list, tuple)) and len(raw_rgba) in (3, 4):
        vals = [_num(v) for v in raw_rgba]
        if all(v is not None for v in vals):
            rgba = [round(max(0.0, min(1.0, v)), 6) for v in vals] + ([1.0] if len(vals) == 3 else [])
    u8 = None
    if isinstance(raw_u8, (list, tuple)) and len(raw_u8) >= 3:
        vals = [_num(v) for v in raw_u8[:3]]
        if all(v is not None for v in vals):
            u8 = [max(0, min(255, int(round(v)))) for v in vals]
    if u8 is None and rgba is not None:
        u8 = _linear_to_srgb_u8(rgba)
    return rgba, u8


def _bundle_filename(value) -> str:
    """올린 번들의 파일 이름(경로 아님 — bridge_meta.json 의 source_zip 으로만 쓴다): NFC·앞뒤 공백 제거, 200자 이하, 폴더 부분·금지 문자·
    예약 이름 없음, 확장자 .zip."""
    if not isinstance(value, str):
        raise _reject(400, "파일 이름이 없습니다", "bad_request")
    name = unicodedata.normalize("NFC", value).strip()
    if not name or len(name) > 200 or "/" in name or "\\" in name:
        raise _reject(400, "파일 이름 형식이 잘못되었습니다", "bad_request")
    try:
        drefs.check_ref_name(name, any_ext=True)
    except ValueError:
        raise _reject(400, "파일 이름에 쓸 수 없는 문자가 있습니다", "bad_request") from None
    if board._UPLOAD_RESERVED_RE.fullmatch(name.split(".", 1)[0].rstrip(" ")) or name.startswith("."):
        raise _reject(400, "그 파일 이름은 쓸 수 없습니다(Windows 예약 이름·'.' 로 시작)", "bad_request")
    if os.path.splitext(name)[1].lower() != ".zip":
        raise _reject(400, "3D 번들은 .zip 파일만 받습니다", "bad_request")
    return name


# ══════════════════════════════════════════════════════════════════════
# ZIP 검사(D808) — 디스크에 풀지 않는다
# ══════════════════════════════════════════════════════════════════════
def _member_name(raw: str) -> str:
    """ZIP 항목 이름(원래 이름 그대로 — zipfile 이 고치기 전) 검사: 역슬래시·':'·절대 경로·빈/'.'/'..' 조각·제어 문자·255자 초과면 거절."""
    if (not isinstance(raw, str) or not raw or len(raw) > 255 or "\\" in raw or ":" in raw or raw.startswith("/")
            or any(ord(c) < 32 or unicodedata.category(c) in ("Cc", "Cs") for c in raw)
            or any(p in ("", ".", "..") for p in raw.split("/"))):
        raise _reject(400, _BAD_MEMBER, "bad_bundle")
    return raw


def _members(zf: zipfile.ZipFile) -> dict:
    """ZIP 의 파일 항목 {이름: ZipInfo}. 어긋난 항목이 하나라도 있으면 번들 전체를 거절한다(_BAD_MEMBER · 크기는 413)."""
    infos = zf.infolist()
    if len(infos) > MAX_MEMBERS:
        raise _reject(400, f"3D 번들 ZIP 의 파일이 너무 많습니다({MAX_MEMBERS}개까지)", "bad_bundle")
    members, seen, total = {}, set(), 0
    for info in infos:
        raw = info.orig_filename
        folder = raw.endswith("/")
        name = _member_name(raw[:-1] if folder else raw)
        if (stat.S_ISLNK((info.external_attr >> 16) & 0xFFFF) or info.flag_bits & 0x1 or name in seen
                or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
            raise _reject(400, _BAD_MEMBER, "bad_bundle")
        seen.add(name)
        if folder:  # 폴더 항목 — 검사는 파일과 같이 하고, 읽을 것은 없다
            continue
        if not name.lower().endswith(".psd"):  # .psd 는 읽지 않는다 — 크기도 세지 않는다
            total += info.file_size
            if info.file_size > MAX_MEMBER or total > MAX_EXTRACT_TOTAL:
                raise _reject(413, _BIG_BUNDLE, "too_large")
        members[name] = info
    return members


@contextlib.contextmanager
def _bundle(path: str):
    """받은 파일을 ZIP 으로 열어 (ZipFile, 파일 항목) 을 준다. 중앙 디렉터리 크기를 먼저 본다 — zipfile 은 항목 수가 아니라 그 크기만큼
    항목 객체를 만든다."""
    locate = getattr(zipfile, "_EndRecData", None)
    if locate is None:  # 이 파이썬에서는 미리 볼 수 없다 — 검사 없이 여는 대신 닫힌 쪽으로
        raise board._Reject(500, "이 서버에서는 3D 번들을 검사할 수 없습니다 — 관리자에게 알려 주세요")
    try:
        with open(path, "rb") as f:
            head = f.read(4)
            end = locate(f)
    except (struct.error, ValueError, IndexError):
        end = None
    if head != b"PK\x03\x04" or end is None:
        raise _reject(400, "ZIP 파일이 아닙니다 — 3D 번들(.zip)을 올려 주세요", "bad_bundle")
    if end[zipfile._ECD_SIZE] > MAX_CD_BYTES or end[zipfile._ECD_ENTRIES_TOTAL] > MAX_MEMBERS:
        raise _reject(400, f"3D 번들 ZIP 의 파일이 너무 많습니다({MAX_MEMBERS}개까지)", "bad_bundle")
    try:
        zf = zipfile.ZipFile(path, "r")
    except (zipfile.BadZipFile, zipfile.LargeZipFile, NotImplementedError, struct.error, EOFError, ValueError):
        raise _reject(400, _BAD_ZIP, "bad_bundle") from None
    try:
        yield zf, _members(zf)
    finally:
        zf.close()


class _Budget:
    """요청 하나의 한도 장부 — 넘으면 413.
    - 펼치는 래스터(디코드한 그림 · 키운 원화 · 잘라 만든 가이드)의 w × h × 4 합 ≤ MAX_DECODE_BYTES
    - ZIP 에서 읽은 바이트의 합 ≤ MAX_EXTRACT_TOTAL · 레퍼런스로 쓴 바이트의 합 ≤ MAX_EXTRACT_TOTAL
      (manifest 가 같은 멤버를 여러 번 가리키거나 넓은 사각형을 인물마다 되풀이해 읽기·쓰기를 불리지 못하게)"""

    def __init__(self):
        self.pixels = self.read = self.written = 0

    def take(self, w: int, h: int) -> None:
        self.pixels += int(w) * int(h) * 4
        if self.pixels > MAX_DECODE_BYTES:
            raise _reject(413, _BIG_IMAGES, "too_large")

    def took(self, size: int) -> None:
        self.read += size
        if self.read > MAX_EXTRACT_TOTAL:
            raise _reject(413, _BIG_BUNDLE, "too_large")

    def wrote(self, size: int) -> None:
        self.written += size
        if self.written > MAX_EXTRACT_TOTAL:
            raise _reject(413, _BIG_BUNDLE, "too_large")


def _read(zf: zipfile.ZipFile, info: zipfile.ZipInfo, limit: int, budget: _Budget) -> bytes:
    """멤버 하나를 메모리로(limit 바이트까지 — 넘으면 413 · 읽은 만큼 장부에 적는다). 깨진 압축·CRC 는 400."""
    budget.took(min(info.file_size, limit + 1))  # 풀기 전에 선언 크기로 먼저 본다(ZipExtFile 은 선언 크기까지만 준다)
    try:
        with zf.open(info) as f:
            data = f.read(limit + 1)
    except (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError, RuntimeError, struct.error, ValueError):
        raise _reject(400, _BAD_ZIP, "bad_bundle") from None
    if len(data) > limit:
        raise _reject(413, _BIG_BUNDLE, "too_large")
    return data


def _json_member(zf: zipfile.ZipFile, info: zipfile.ZipInfo, budget: _Budget):
    """JSON 멤버 → 값. 크기 초과는 413, 읽지 못하면 ValueError."""
    if info.file_size > MAX_JSON_MEMBER:
        raise _reject(413, _BIG_BUNDLE, "too_large")
    raw = _read(zf, info, MAX_JSON_MEMBER, budget)
    try:
        return json.loads(raw.decode("utf-8-sig"))
    except RecursionError:
        raise ValueError("JSON 이 너무 깊습니다") from None


_GRAY16_TO_8 = None


def _to8(image: Image.Image) -> Image.Image:
    """16비트 회색(I;16 계열 · I) 그림을 8비트 L 로 줄인다(값 ÷ 257) — convert 가 255 위를 흰색으로 잘라 버리지 않게. PNG 의 투명색(tRNS)이
    있으면 그 값의 픽셀을 투명하게 둔 LA 로. 그 밖의 모드는 그대로."""
    global _GRAY16_TO_8
    if not (image.mode.startswith("I;16") or image.mode == "I"):
        return image
    if _GRAY16_TO_8 is None:
        _GRAY16_TO_8 = ((np.arange(65536, dtype=np.uint32) * 255 + 32767) // 65535).astype(np.uint8)
    values = np.asarray(image)
    key = image.info.get("transparency")
    clear = (values == key) if isinstance(key, int) and not isinstance(key, bool) else None
    if values.dtype != np.uint16:
        values = np.clip(values, 0, 65535).astype(np.uint16)
    gray = Image.fromarray(_GRAY16_TO_8[values])
    if clear is None or not clear.any():
        return gray
    out = Image.new("LA", gray.size)
    out.paste(gray)
    out.putalpha(Image.fromarray(np.where(clear, 0, 255).astype(np.uint8)))
    return out


def _png_size(data: bytes) -> tuple[int, int]:
    """PNG 머리에서 (w, h). PNG 가 아니거나 board 의 그림 한도(긴 변·넓이)를 넘으면 거절."""
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n" or data[8:16] != b"\x00\x00\x00\x0dIHDR":
        raise _reject(400, "3D 번들의 그림은 PNG 여야 합니다 — 내보내기를 다시 해서 올려 주세요", "bad_bundle")
    w, h = int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if w < 1 or h < 1 or max(w, h) > board._MAX_IMAGE_SIDE or w * h > board._MAX_IMAGE_AREA:
        raise _reject(413, _BIG_IMAGES, "too_large")
    return w, h


def _decode(data: bytes, budget: _Budget) -> Image.Image:
    """PNG 바이트 → 다 읽은 PIL 그림(머리의 크기를 한도·예산과 먼저 대조 · 16비트 회색은 8비트로). 깨졌으면 400."""
    w, h = _png_size(data)
    budget.take(w, h)
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except MemoryError:
        raise
    except (OSError, SyntaxError, EOFError, struct.error, ValueError, zlib.error, Image.DecompressionBombError):
        raise _reject(400, "3D 번들의 그림이 깨졌거나 잘렸습니다 — 내보내기를 다시 해서 올려 주세요", "bad_bundle") from None
    if image.format != "PNG" or image.size != (w, h):
        raise _reject(400, "3D 번들의 그림이 깨졌거나 잘렸습니다 — 내보내기를 다시 해서 올려 주세요", "bad_bundle")
    return _to8(image)


# ══════════════════════════════════════════════════════════════════════
# manifest.json(bundle_version 1.0 · 1.1) → 쓸 값
# ══════════════════════════════════════════════════════════════════════
def _camera(raw) -> dict | None:
    """manifest 의 camera 에서 아는 칸만(형식이 맞는 것만) — 없으면 None."""
    if not isinstance(raw, dict):
        return None
    out = {}
    if _text(raw.get("projection"), 32):
        out["projection"] = _text(raw.get("projection"), 32)
    for key in ("lens_mm", "ortho_scale", "roll_deg", "shift_x", "shift_y"):
        if _num(raw.get(key)) is not None:
            out[key] = _num(raw.get(key))
    for key in ("loc", "target"):
        if _nums(raw.get(key), 3) is not None:
            out[key] = _nums(raw.get(key), 3)
    return out or None


def _lighting(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    out = {}
    if _text(raw.get("preset"), 64):
        out["preset"] = _text(raw.get("preset"), 64)
    if isinstance(raw.get("forbid_rim_light"), bool):
        out["forbid_rim_light"] = raw["forbid_rim_light"]
    return out or None


def _stage_props(raw, spec) -> tuple[list[dict], bool]:
    """stage_props(v1.1) — 없거나 비었으면 scene_spec_v2.json 의 것(v1.0 번들). → (MAX_CHARACTERS 개까지의 목록, 잘랐는가)."""
    items = raw if isinstance(raw, list) and raw else (spec.get("stage_props") if isinstance(spec, dict) else None)
    out = []
    for i, item in enumerate(items if isinstance(items, list) else [], start=1):
        if not isinstance(item, dict):
            continue
        if len(out) >= MAX_CHARACTERS:  # 기록하지 않을 항목은 만들지도 않는다
            return out, True
        pid = _text(item.get("id"), 128) or f"prop_{i:02d}"
        rgba, u8 = _id_colors(item.get("id_rgba"), item.get("id_rgb_u8"))
        out.append({"id": pid, "label": _text(item.get("label"), 128) or pid, "kind": _text(item.get("kind"), 32) or "box",
                    "id_rgba": rgba, "id_rgb_u8": u8,
                    "include_in_depth": item.get("include_in_depth", True) is not False,
                    "include_in_id_mask": item.get("include_in_id_mask", True) is not False,
                    "visible": item.get("visible", True) is not False})
    return out, False


def _needs_spec(raw) -> bool:
    """manifest 에 스테이지 소품이나 어느 인물의 ID 색이 없어 장면 명세(scene_spec_v2.json)로 채울 것이 있는가 — 없으면 그 파일을 읽지 않는다."""
    if not isinstance(raw, dict):
        return False
    props, chars = raw.get("stage_props"), raw.get("characters")
    if not (isinstance(props, list) and props):
        return True
    return isinstance(chars, list) and any(isinstance(c, dict) and _id_colors(c.get("id_rgba"), None)[0] is None for c in chars[:MAX_CHARACTERS])


def _manifest(raw, spec, zip_sha: str, warnings: list[str]) -> dict:
    """manifest.json(+ v1.0 번들의 scene_spec_v2.json)을 쓸 값만 뽑아 정리한다. 형식이 틀리면 400 bad_manifest."""
    if not isinstance(raw, dict):
        raise _bad_manifest("최상위가 객체가 아닙니다")
    version = raw.get("bundle_version")
    if not isinstance(version, str) or version.strip() not in BUNDLE_VERSIONS:
        raise _reject(400, f"지원하지 않는 3D 번들 판입니다(bundle_version {' · '.join(BUNDLE_VERSIONS)} 만)", "bad_manifest")
    canvas = _size2(raw.get("canvas"))
    if canvas is None:
        raise _bad_manifest("canvas 가 [폭, 높이] 정수가 아닙니다")
    target = _size2(raw["target_4k_size"]) if "target_4k_size" in raw else (4000, 6000)
    if target is None:
        raise _bad_manifest("target_4k_size 가 [폭, 높이] 정수가 아닙니다")
    passes = raw.get("passes")
    if not isinstance(passes, dict):
        raise _bad_manifest("passes 가 없습니다")
    chars = raw.get("characters")
    if not isinstance(chars, list) or not chars:
        raise _bad_manifest("characters 목록이 비었습니다")
    if len(chars) > MAX_CHARACTERS:
        raise _bad_manifest(f"characters 가 너무 많습니다({MAX_CHARACTERS}명까지)")
    spec_chars = {}
    if isinstance(spec, dict) and isinstance(spec.get("characters"), list):
        spec_chars = {c["id"]: c for c in spec["characters"] if isinstance(c, dict) and isinstance(c.get("id"), str)}
    out_chars, seen = [], set()
    for i, item in enumerate(chars, start=1):
        if not isinstance(item, dict):
            raise _bad_manifest(f"characters[{i}] 가 객체가 아닙니다")
        cid = _text(item.get("id"), 128)
        if not cid or cid in seen:
            raise _bad_manifest(f"characters[{i}] 의 id 가 없거나 겹칩니다")
        seen.add(cid)
        raw_rgba = item.get("id_rgba")
        if _id_colors(raw_rgba, None)[0] is None and isinstance(item.get("id"), str) and item["id"] in spec_chars:
            raw_rgba = spec_chars[item["id"]].get("id_rgba")  # v1.0 번들 — 장면 명세의 색으로 채운다
        rgba, u8 = _id_colors(raw_rgba, item.get("id_rgb_u8"))
        out_chars.append({"id": cid, "crop_aspect": _text(item.get("crop_aspect"), 16) or "auto", "depth": _num(item.get("camera_depth_m")),
                          "solo_pass": item.get("solo_pass"), "solo_crop_png": item.get("solo_crop_png"),
                          "crop_box": _nums(item.get("crop_box"), 4), "target_4k_box": _nums(item.get("target_4k_box"), 4),
                          "id_rgba": rgba, "id_rgb_u8": u8})
    sha = raw.get("bundle_sha256")
    sha = sha.strip().lower() if isinstance(sha, str) else ""
    revision = raw.get("scene_revision")
    color_space = dict(ID_COLOR_SPACE)
    if isinstance(raw.get("id_color_space"), dict):
        for key in ID_COLOR_SPACE:
            if _text(raw["id_color_space"].get(key), 32):
                color_space[key] = _text(raw["id_color_space"].get(key), 32)
    props, cut = _stage_props(raw.get("stage_props"), spec)
    if cut:
        warnings.append(f"stage_props 가 {MAX_CHARACTERS}개를 넘어 앞의 것만 기록했습니다")
    return {"bundle_version": version.strip(), "bundle_sha256": sha if _SHA_RE.fullmatch(sha) else zip_sha,
            "scene_revision": revision if isinstance(revision, int) and not isinstance(revision, bool) and 0 <= revision < 2 ** 53 else 0,
            "id_color_space": color_space, "project": _text(raw.get("project"), 200), "variant_id": _text(raw.get("variant_id"), 128),
            "canvas": canvas, "target_4k": target, "passes": passes, "camera": _camera(raw.get("camera")),
            "lighting": _lighting(raw.get("lighting")), "characters": out_chars, "stage_props": props}


def _arc(value, members: dict, what: str, warnings: list[str]):
    """manifest 가 가리키는 그림 멤버 → ZipInfo. 가리키지 않으면 None, 가리키는데 번들에 없거나 PNG 이름이 아니면 경고를 남기고 None."""
    if value is None:
        return None
    if not isinstance(value, str) or value not in members or not value.lower().endswith(".png"):
        warnings.append(f"{what}: 번들에 그 그림이 없어 건너뜁니다")
        return None
    return members[value]


def _rect(box, src: tuple[int, int], dst: tuple[int, int], label: str, warnings: list[str]) -> list[int]:
    """번들의 사각형(src 캔버스 기준)을 dst 캔버스로 옮긴다(D810): 비례 확대 → 캔버스 안으로 → 긴 변이 짧은 변의 3배를 넘으면 짧은 변을
    가운데에서 넓힌다(캔버스 한도 안). 사각형이 없으면 캔버스 전체. 바꾼 것은 warnings 에 적는다."""
    dw, dh = dst
    if box is None:
        warnings.append(f"{label}: 번들에 좌표가 없어 캔버스 전체로 두었습니다")
        return [0, 0, dw, dh]
    sx, sy = dw / float(src[0]), dh / float(src[1])
    limit = store._LAYOUT_COORD_MAX
    want = [int(round(max(-limit, min(limit, v * s)))) for v, s in zip(box, (sx, sy, sx, sy))]
    x0 = max(0, min(dw - 2, want[0]))
    y0 = max(0, min(dh - 2, want[1]))
    x1 = max(x0 + 2, min(dw, want[2]))
    y1 = max(y0 + 2, min(dh, want[3]))
    if [x0, y0, x1, y1] != want:
        warnings.append(f"{label}: 사각형을 캔버스 안으로 옮겼습니다 {want} → {[x0, y0, x1, y1]}")
    ratio = store._LAYOUT_MAX_RATIO
    w, h = x1 - x0, y1 - y0
    if w > ratio * h:
        need = min(dh, -(-w // ratio))
        ny0 = max(0, min(dh - need, int(round((y0 + y1) / 2.0 - need / 2.0))))
        warnings.append(f"{label}: 비율 3:1 을 넘어 세로를 넓혔습니다 {[x0, y0, x1, y1]} → {[x0, ny0, x1, ny0 + need]}")
        y0, y1 = ny0, ny0 + need
    elif h > ratio * w:
        need = min(dw, -(-h // ratio))
        nx0 = max(0, min(dw - need, int(round((x0 + x1) / 2.0 - need / 2.0))))
        warnings.append(f"{label}: 비율 3:1 을 넘어 가로를 넓혔습니다 {[x0, y0, x1, y1]} → {[nx0, y0, nx0 + need, y1]}")
        x0, x1 = nx0, nx0 + need
    return [x0, y0, x1, y1]


def _crop_name(index: int, cid: str, taken: set) -> str:
    """크롭 이름(D810): "<순번 3자리>_<토큰>" — 겹치면 _2, _3 …. store.check_crop_name 을 통과한 이름."""
    prefix = f"{index:03d}_"
    base = (prefix + _token(cid, f"char{index}", 56))[:64]
    cand, k = base, 2
    while cand.casefold() in taken:
        tail = f"_{k}"
        cand, k = base[:64 - len(tail)] + tail, k + 1
    try:
        name = store.check_crop_name(cand, taken)["name"]
    except ValueError:
        name = store.check_crop_name(f"{prefix}char{index}", taken)["name"]
    taken.add(name.casefold())
    return name


def _unique(token: str, taken: set, limit: int) -> str:
    cand, k = token, 2
    while cand.casefold() in taken:
        tail = f"_{k}"
        cand, k = token[:limit - len(tail)] + tail, k + 1
    taken.add(cand.casefold())
    return cand


def _pixel_box(box, canvas: tuple[int, int], size: tuple[int, int]) -> tuple[int, int, int, int]:
    """렌더 캔버스 좌표의 사각형 → 그 그림(size)의 픽셀 사각형(그림 안 · 1픽셀 이상). 패스가 렌더와 다른 해상도여도 같은 자리를 자른다."""
    w, h = size
    sx, sy = w / float(canvas[0]), h / float(canvas[1])
    limit = store._LAYOUT_COORD_MAX
    vals = [int(round(max(-limit, min(limit, v)) * s)) for v, s in zip(box, (sx, sy, sx, sy))]
    x0 = max(0, min(w - 1, vals[0]))
    y0 = max(0, min(h - 1, vals[1]))
    return x0, y0, max(x0 + 1, min(w, vals[2])), max(y0 + 1, min(h, vals[3]))


def _visible_mask(cid: str, box, canvas: tuple[int, int], alphas: dict) -> np.ndarray | None:
    """그 인물이 보이는 곳(uint8 0–255 · 솔로 알파의 해상도로 자른 box 크기)의 마스크: 솔로 알파(조금 넓힘)에서 카메라에 더 가까운
    인물들의 솔로 알파(더 넓힘)를 뺀다. 솔로 패스가 없으면 None(가리지 않는다)."""
    if cid not in alphas:
        return None
    depth, alpha = alphas[cid]
    h, w = alpha.shape[:2]
    x0, y0, x1, y1 = _pixel_box(box, canvas, (w, h))
    mine = np.asarray(Image.fromarray(alpha[y0:y1, x0:x1]).filter(ImageFilter.MaxFilter(5)), dtype=np.uint8)
    front = None
    for other, (other_depth, other_alpha) in alphas.items():
        if other == cid or other_depth >= depth - 1e-4:
            continue
        ox0, oy0, ox1, oy1 = _pixel_box(box, canvas, (other_alpha.shape[1], other_alpha.shape[0]))
        piece = Image.fromarray(other_alpha[oy0:oy1, ox0:ox1])
        if piece.size != (x1 - x0, y1 - y0):  # 그 인물의 솔로 패스만 해상도가 다르다 — 같은 자리를 이쪽 크기로 맞춘다
            piece = piece.resize((x1 - x0, y1 - y0), Image.Resampling.BILINEAR)
        cut = np.asarray(piece.filter(ImageFilter.MaxFilter(9)), dtype=np.uint8)
        front = cut if front is None else np.maximum(front, cut)
    if front is None:
        return mine
    out = np.empty_like(mine)
    for y in range(0, mine.shape[0], _BAND_ROWS):  # 띠 단위 — 큰 크롭에서도 임시 배열이 띠 하나 크기를 넘지 않는다
        band = mine[y:y + _BAND_ROWS].astype(np.uint16) * (255 - front[y:y + _BAND_ROWS])
        out[y:y + _BAND_ROWS] = (band + 127) // 255
    return out


def _crop_guide(full: Image.Image, key: str, box, canvas: tuple[int, int], mask: np.ndarray | None, budget: _Budget) -> Image.Image:
    """전체 패스에서 box(렌더 캔버스 좌표)의 자리를 자른 RGB 그림. lineart·normal_map 은 mask(보이는 곳) 밖을 그 패스의 바탕색으로 채운다."""
    x0, y0, x1, y1 = _pixel_box(box, canvas, full.size)
    budget.take(x1 - x0, y1 - y0)
    cropped = full.crop((x0, y0, x1, y1)).convert("RGB")
    if mask is None or key not in _PASS_BG:
        return cropped
    if mask.shape[:2] != (cropped.height, cropped.width):
        mask = np.asarray(Image.fromarray(mask).resize(cropped.size, Image.Resampling.BILINEAR), dtype=np.uint8)
    pixels = np.asarray(cropped)
    out = np.empty_like(pixels)
    bg = np.array(_PASS_BG[key], dtype=np.uint16)[None, None, :]
    for y in range(0, pixels.shape[0], _BAND_ROWS):
        m = mask[y:y + _BAND_ROWS].astype(np.uint16)[..., None]
        out[y:y + _BAND_ROWS] = (pixels[y:y + _BAND_ROWS] * m + bg * (255 - m) + 127) // 255
    return Image.fromarray(out, mode="RGB")


# ══════════════════════════════════════════════════════════════════════
# 번들 → 임시 폴더의 프로젝트(스레드 — 계정 잠금 밖)
# ══════════════════════════════════════════════════════════════════════
def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _save_new(path: str, data: bytes, budget: _Budget) -> None:
    budget.wrote(len(data))
    with open(path, "xb") as f:  # 새로 만든 임시 폴더 안 — 같은 이름이 있으면 만든 쪽의 잘못이다(덮어쓰지 않는다)
        f.write(data)


def _build(state: dict, part: str) -> dict:
    """받은 번들을 읽어 임시 폴더(state["stage"])에 프로젝트를 만든다. 번들 ZIP 은 성공·실패와 무관하게 여기서 지운다."""
    try:
        return _convert(state, part)
    finally:
        board._drop(part)


def _convert(state: dict, part: str) -> dict:
    stage, root, name, opts = state["stage"], state["root"], state["name"], state["opts"]
    warnings: list[str] = []
    notes: list[str] = state["notes"]
    zip_sha = _sha256(part)
    budget = _Budget()
    with _bundle(part) as (zf, members):
        if "manifest.json" not in members:
            raise _reject(400, "3D 번들 ZIP 에 manifest.json 이 없습니다 — 3D 번들(.zip)을 올려 주세요", "bad_bundle")
        try:
            raw = _json_member(zf, members["manifest.json"], budget)
        except (UnicodeDecodeError, ValueError):
            raise _bad_manifest("JSON 으로 읽을 수 없습니다") from None
        spec = None
        if _needs_spec(raw) and "scene_spec_v2.json" in members and members["scene_spec_v2.json"].file_size <= MAX_JSON_MEMBER:
            try:  # v1.0 번들의 ID 색·스테이지 소품을 채우는 보조 자료 — 읽지 못하면 없는 것으로
                spec = _json_member(zf, members["scene_spec_v2.json"], budget)
            except (UnicodeDecodeError, ValueError):
                spec = None
        man = _manifest(raw, spec, zip_sha, warnings)
        del raw, spec
        canvas, target = man["canvas"], man["target_4k"]
        dst = target if opts["canvas_mode"] == "4k" else canvas
        try:
            for w, h in (canvas, target):
                board.check_image_dims({"w": w, "h": h}, 64)
        except board._Reject as e:
            raise _bad_manifest(e.message) from None
        if opts["canvas_mode"] == "4k" and abs(canvas[0] * target[1] - canvas[1] * target[0]) > 0.01 * canvas[0] * target[1]:
            warnings.append(f"렌더 캔버스 {canvas[0]}×{canvas[1]} 와 4K 크기 {target[0]}×{target[1]} 의 비율이 달라 원화가 늘어납니다")
        clay = man["passes"].get("clay_strobe")
        if not isinstance(clay, str) or clay not in members or not clay.lower().endswith(".png"):
            raise _bad_manifest("원화로 쓸 passes.clay_strobe 그림이 번들에 없습니다")
        # 디스크: 원화 PSD + 레퍼런스. 레퍼런스로 쓰는 합은 장부가 MAX_EXTRACT_TOTAL 로 묶는다(그 합은 _disk_guard 의 최소 여유보다 작다).
        rounds._disk_guard(state["tmp"], dst[0] * dst[1] * 8 + sum(i.file_size for n, i in members.items() if not n.lower().endswith(".psd")))
        os.mkdir(stage)
        refs = os.path.join(stage, "refs")
        os.mkdir(refs)

        # ── 원화: clay_strobe 를 흰 바탕에 얹고 캔버스 크기로 맞춰 I2I_base 한 장짜리 PSD 로
        image = _decode(_read(zf, members[clay], MAX_MEMBER, budget), budget).convert("RGBA")
        if image.getchannel("A").getextrema()[0] < 255:
            notes.append("투명한 곳은 흰색으로 채웠습니다")
        base = Image.alpha_composite(Image.new("RGBA", image.size, (255, 255, 255, 255)), image).convert("RGB")
        if base.size != dst:
            budget.take(*dst)
            base = base.resize(dst, Image.Resampling.LANCZOS)
        psd_name = name + "_base.psd"
        notes.extend(dpsd.wrap_base_image(base, os.path.join(stage, psd_name)))
        del image, base

        # ── 전체 패스 → refs/3d_full_<패스>.png (받은 바이트 그대로 — 다 디코드해 본 PNG 만)
        role = {"ref_role": "pose_guide"} if opts["wave1"] else {}
        files: dict[str, dict] = {}
        full: dict[str, Image.Image] = {}
        for key in FULL_PASSES:
            info = _arc(man["passes"].get(key), members, f"passes.{key}", warnings)
            if info is None:
                continue
            data = _read(zf, info, MAX_MEMBER, budget)
            picture = _decode(data, budget)
            fname = drefs.check_ref_name(f"3d_full_{key}.png")
            _save_new(os.path.join(refs, fname), data, budget)
            files[fname] = {"size": [picture.width, picture.height], **role}
            if key in CROP_PASSES and opts["crop_pass_guides"]:
                full[key] = picture

        # ── 솔로 알파(가리기용) — 자를 lineart·normal_map 이 있을 때만 읽는다
        alphas: dict[str, tuple[float, np.ndarray]] = {}
        if any(key in _PASS_BG for key in full):
            for ch in man["characters"]:
                info = _arc(ch["solo_pass"], members, f"{ch['id']} solo_pass", warnings) if ch["crop_box"] is not None else None
                if info is not None:
                    solo = _decode(_read(zf, info, MAX_MEMBER, budget), budget)
                    alphas[ch["id"]] = (ch["depth"] if ch["depth"] is not None else 9999.0,
                                        np.asarray(solo.convert("RGBA").getchannel("A"), dtype=np.uint8))
                    del solo

        # ── 인물 → 크롭 + 그 인물의 3D 가이드
        crops: list[dict] = []
        links: dict[str, dict] = {}
        groups: list[dict] = []
        meta_chars: list[dict] = []
        names: set[str] = set()
        ids: set[str] = set()
        tokens: set[str] = {"full"}  # 3d_full_<패스>.png 와 겹치지 않게
        group_ids: set[str] = set()
        group_names: set[str] = set()
        groups_cut = False
        if opts["include_full"]:
            full_name = store.full_crop_name(names)
            names.add(full_name.casefold())
            full_id = store.new_layout_id(full_name, ids)
            ids.add(full_id)
            crops.append({"id": full_id, "name": full_name, "rect": store.check_layout_rect([0, 0, dst[0], dst[1]], list(dst), is_full=True),
                          "targets": [{"tid": "A", "text": store.FULL_TARGET, "box": None}], "psd_name": None, "note": "", "is_full": True})
        for index, ch in enumerate(man["characters"], start=1):
            cname = _crop_name(index, ch["id"], names)
            cid = store.new_layout_id(cname, ids)
            ids.add(cid)
            if ch["target_4k_box"] is not None:
                rect = _rect(ch["target_4k_box"], target, dst, cname, warnings)
            else:
                rect = _rect(ch["crop_box"], canvas, dst, cname, warnings)
            try:
                store.check_layout_rect(rect, list(dst))
            except ValueError:
                raise _bad_manifest(f"{ch['id']} 의 사각형을 이 캔버스의 크롭으로 쓸 수 없습니다") from None
            crops.append({"id": cid, "name": cname, "rect": rect, "targets": [{"tid": "A", "text": CROP_TARGET, "box": None}],
                          "psd_name": None, "note": f"3D: {ch['id']} ({ch['crop_aspect']})"[:store._LAYOUT_NOTE_MAX], "locked": False})
            token = _unique(_token(ch["id"], f"c{index:02d}", 36), tokens, 36)
            linked: list[str] = []
            info = _arc(ch["solo_crop_png"], members, f"{ch['id']} solo_crop_png", warnings)
            if info is not None:
                data = _read(zf, info, MAX_MEMBER, budget)
                picture = _decode(data, budget)
                fname = drefs.check_ref_name(f"3d_{token}_clay.png")
                _save_new(os.path.join(refs, fname), data, budget)
                files[fname] = {"for": cid, "size": [picture.width, picture.height], **role}
                linked.append(fname)
                del picture, data
            if full and ch["crop_box"] is not None:
                mask = _visible_mask(ch["id"], ch["crop_box"], canvas, alphas)
                for key in CROP_PASSES:
                    if key not in full:
                        continue
                    guide = _crop_guide(full[key], key, ch["crop_box"], canvas, mask, budget)
                    fname = drefs.check_ref_name(f"3d_{token}_{key}.png")
                    packed = io.BytesIO()
                    guide.save(packed, format="PNG")
                    _save_new(os.path.join(refs, fname), packed.getvalue(), budget)
                    files[fname] = {"for": cid, "size": [guide.width, guide.height], **role}
                    del packed
                    if key == "lineart":  # 기본 연결은 클레이 + 선화 — 노멀·포즈는 보관함에 둔다
                        linked.append(fname)
            if linked:
                link = {"files": linked, "main": linked[0], "fixed": {"why": "edit", "auto": True}}
                if opts["wave1"] and len(linked) >= 2:
                    link["send_all"] = True
                links[cid] = link
                if opts["wave1"]:
                    if len(groups) >= drefs.GROUPS_MAX:
                        groups_cut = True
                    else:
                        gid, salt = None, 0
                        while gid is None or gid in group_ids:
                            gid = "grp_" + hashlib.sha256(f"{name}:{ch['id']}:{salt}".encode("utf-8", "replace")).hexdigest()[:8]
                            salt += 1
                        group_ids.add(gid)
                        gname = _unique(drefs.group_text(_token(ch["id"], cname, drefs.GROUP_NAME_MAX), "이름", 1, drefs.GROUP_NAME_MAX),
                                        group_names, drefs.GROUP_NAME_MAX)
                        groups.append({"id": gid, "name": gname, "subject_ko": "", "subject_en": CROP_TARGET,
                                       "files": list(linked), "main": linked[0]})
            meta_chars.append({"source_id": ch["id"], "dps_crop_id": cid, "dps_crop_name": cname, "rect": rect,
                               "camera_depth_m": ch["depth"], "id_rgba": ch["id_rgba"], "id_rgb_u8": ch["id_rgb_u8"], "linked_refs": linked})
        if groups_cut:
            warnings.append(f"레퍼런스 그룹은 {drefs.GROUPS_MAX}개까지라 뒤 인물의 그룹은 만들지 않았습니다")
        del full, alphas

    # ── 문서: 매니페스트 · 레이아웃 · 레퍼런스 연결 · 출처 기록(프로젝트 폴더가 될 임시 폴더 안 — refs_dir 는 옮긴 뒤의 경로)
    with open(os.path.join(stage, store.MANIFEST_NAME), "x", encoding="utf-8") as f:
        json.dump(store.new_manifest(name), f, ensure_ascii=False, indent=2)
    layout = {"schema": store.LAYOUT_SCHEMA, "canvas": [dst[0], dst[1]],
              "psd": {"path": None, "fingerprint": None, "crop_group": None, "at": time.strftime("%Y-%m-%d %H:%M:%S"), "crops": []},
              "crops": crops}
    warnings.extend(store.validate_layout(dict(layout, rev=0)))
    store.update_layout(stage, lambda lay: lay.update(layout), expect_rev=None, create=True)
    refs_doc = drefs.new_refs(os.path.join(root, "refs"))
    refs_doc.update(links=links, files=files)
    if groups:
        refs_doc["groups"] = groups
    drefs.validate_refs(refs_doc)
    store.write_json_atomic(os.path.join(stage, drefs.REFS_NAME), refs_doc)
    store.write_json_atomic(os.path.join(stage, BRIDGE_META_NAME), {
        "schema": BRIDGE_SCHEMA, "created_at": time.strftime("%Y-%m-%d %H:%M:%S"), "bundle_version": man["bundle_version"],
        "bundle_sha256": man["bundle_sha256"], "scene_revision": man["scene_revision"], "id_color_space": man["id_color_space"],
        "source_project": man["project"], "variant_id": man["variant_id"], "source_zip": state["filename"], "source_zip_sha256": zip_sha,
        "base_origin": "bundle:clay_strobe", "canvas_mode": opts["canvas_mode"], "canvas": [dst[0], dst[1]], "render_canvas": list(canvas),
        "target_4k_size": list(target), "camera": man["camera"], "lighting": man["lighting"], "wave1_meta": bool(opts["wave1"]),
        "characters": meta_chars, "stage_props": man["stage_props"], "warnings": list(warnings)})
    return {"target": psd_name, "canvas": [dst[0], dst[1]], "crop_count": len(crops), "ref_count": len(files),
            "bundle_version": man["bundle_version"], "warnings": warnings}


def _finish(state: dict, built: dict) -> dict:
    """계정 잠금 + 새 프로젝트 잠금 안에서 이름을 다시 확인하고 임시 폴더를 프로젝트 자리로 한 번에 옮긴다(스레드). 옮긴 뒤 실행 설정을
    쓰고 보드에 등록한다(board._project_new_finish 와 같은 순서 — D815)."""
    root, name = state["root"], state["name"]
    with board._project_account_lock(root), store.manifest_lock(root):
        os.makedirs(os.path.dirname(root), exist_ok=True)
        if os.path.lexists(root):
            raise _reject(409, "같은 이름의 프로젝트가 있습니다 — 다른 이름을 써 주세요", "name_exists")
        if board._project_title_taken(name):
            raise _reject(409, "다른 프로젝트(보관함 포함)가 이 이름을 표시 이름으로 쓰고 있습니다 — 다른 이름을 써 주세요", "name_exists")
        board._project_new_rename(state["stage"], root)
        state["moved"] = True
        settings = pl.defaults(root)
        settings["import"].update(psd_path=os.path.join(root, built["target"]), refs_dir=os.path.join(root, "refs"))
        settings["export"]["filename_prefix"] = name
        rev = 0
        for section in ("import", "prepare", "export"):
            rev = pl.update(root, rev, section, settings[section])["rev"]
        pl.confirm_only(root, rev, [s for s in pl.SECTIONS if s not in ("import", "prepare", "export")])
        key = store.register_root(root)
        board._ensure_pref(key, root)
    logger.info("%s 3D 번들 → %s (판 %s · 크롭 %d · 레퍼런스 %d)", _TAG, key, built["bundle_version"], built["crop_count"], built["ref_count"])
    return {"ok": True, "key": key, "name": name, "crop_count": built["crop_count"], "ref_count": built["ref_count"],
            "canvas": built["canvas"], "bundle_version": built["bundle_version"], "warnings": built["warnings"], "notes": state["notes"]}


# ══════════════════════════════════════════════════════════════════════
# 요청
# ══════════════════════════════════════════════════════════════════════
def _options(data: dict) -> dict:
    mode = data.get("canvas_mode", "4k")
    if mode not in ("4k", "render"):
        raise _reject(400, "canvas_mode 는 4k 또는 render 여야 합니다", "bad_request")
    return {"name": data.get("name"), "filename": _bundle_filename(data.get("filename")), "canvas_mode": mode,
            "crop_pass_guides": rounds._flag(data, "crop_pass_guides", True, True),
            "include_full": rounds._flag(data, "include_full", False, True)}


def _check(opts: dict, upload_bytes: int) -> dict:
    """받기 전 판정(스레드 — 쓰지 않는다): 이름·폴더·같은 이름·디스크."""
    base_dir = board.project_input()
    try:
        name = store._check_project_name(opts["name"])
    except ValueError:
        raise _reject(400, rounds._NAME_RULE, "bad_name") from None
    if not base_dir:
        raise board._Reject(400, "프로젝트 input 폴더가 설정되지 않았습니다")
    root = store.project_root(base_dir, name)
    tmp_parent = os.path.join(os.path.abspath(base_dir), board._NEW_TMP_DIRNAME)
    for path in (os.path.dirname(root), tmp_parent, root):
        if board._is_link(path) or not rounds._plain_dir(path):
            raise _reject(400, "프로젝트·임시 폴더에 링크를 사용할 수 없습니다", "bad_request")
    if os.path.lexists(root):
        if board._project_name_is_archived(root):
            raise _reject(409, "보관함에 같은 이름의 프로젝트가 있습니다 — 다른 이름을 쓰거나 보관함에서 되돌리세요", "archived_name")
        raise _reject(409, "같은 이름의 프로젝트가 있습니다 — 다른 이름을 써 주세요", "name_exists")
    if board._project_title_taken(name):
        raise _reject(409, "다른 프로젝트(보관함 포함)가 이 이름을 표시 이름으로 쓰고 있습니다 — 다른 이름을 써 주세요", "name_exists")
    rounds._disk_guard(tmp_parent, upload_bytes)
    return {"name": name, "root": root, "tmp_parent": tmp_parent}


async def _import_request(request, max_upload: int) -> dict:
    if not board.is_octet_stream(request):
        raise _reject(415, "Content-Type 은 application/octet-stream 이어야 합니다", "bad_request")
    opts = _options(dict(request.query))
    if opts["include_full"] and not board._full_edit_enabled(request):
        raise _reject(400, "전체 화면 크롭 추가(include_full)는 전체 편집 기능이 켜진 서버에서만 쓸 수 있습니다", "full_edit_off")
    opts["wave1"] = board._smart_refs_enabled(request)  # D812 — 켜진 서버에서는 3D 가이드에 역할·다중 전송·그룹을 함께 적는다
    if request.content_length is not None and request.content_length > max_upload:
        raise _reject(413, rounds._too_large(max_upload), "too_large")
    checked = await board._project_new_thread(_check, opts, request.content_length or 0)
    # 여기부터는 임시 폴더가 생긴다 — 폴더를 만든 뒤 상태를 받을 때까지 await 가 없다(취소돼도 아래 finally 가 정리한다).
    # 번들 ZIP 은 holder 에, 프로젝트는 holder/p 에 만든다 — 옮기는 것은 p 뿐이라 ZIP 이 프로젝트 폴더에 섞일 수 없다.
    os.makedirs(checked["tmp_parent"], exist_ok=True)
    holder = os.path.join(checked["tmp_parent"], secrets.token_hex(16))
    os.mkdir(holder)
    state = {"name": checked["name"], "root": checked["root"], "adopt": False, "source": None, "filename": opts["filename"], "tmp": holder,
             "stage": os.path.join(holder, "p"), "moved": False, "created": [], "dirs": [], "notes": [], "opts": opts}
    success = False
    try:
        try:
            part = await board.recv_upload(request, holder, limit=max_upload, too_large=rounds._too_large(max_upload))
        except board._Reject as e:
            if "reason" in e.extra:
                raise
            raise _reject(e.status, e.message, "too_large" if e.status == 413 else "bad_request") from None
        built = await rounds._limited(_build, state, part)
        result = await board._project_new_thread(_finish, state, built)
        success = True
        return result
    finally:
        try:
            await asyncio.shield(asyncio.to_thread(board._project_new_cleanup, state, success))
        except Exception:
            logger.exception("%s 3D 번들 가져오기 정리 중 오류", _TAG)


# ══════════════════════════════════════════════════════════════════════
# 라우트
# ══════════════════════════════════════════════════════════════════════
def routes(*, max_upload: int = MAX_BUNDLE_UPLOAD) -> tuple:
    """서버 진입점이 플래그가 켜졌을 때만 등록하는 (메서드, 경로, 핸들러) 목록."""

    @board._guard
    async def import_post(request):
        if not board._bridge_3d_enabled(request):  # 라우트는 켜진 서버에만 있지만, 앱 설정이 꺼졌으면 없는 것으로
            raise board._Reject(404, "Not Found")
        lock = board._project_new_lock()
        if not lock.acquire(blocking=False):
            raise _reject(409, "다른 프로젝트를 만드는 중입니다 — 끝난 뒤 다시 시도하세요", "busy")
        try:
            return board._json(await _import_request(request, max_upload))
        except board._Reject:
            raise
        except FileExistsError:
            logger.exception("%s 3D 번들 가져오기 파일 이름 충돌", _TAG)
            raise _reject(409, "같은 이름의 프로젝트 또는 파일이 있습니다 — 목록을 새로고침하세요", "name_exists") from None
        except MemoryError:
            logger.exception("%s 3D 번들 가져오기 메모리 부족", _TAG)
            raise _reject(503, "그림이 커서 메모리가 부족합니다 — 잠시 뒤 다시 시도하세요", "memory") from None
        except OSError as e:
            logger.exception("%s 3D 번들 가져오기 파일 작업 실패", _TAG)
            if e.errno == errno.ENOSPC:  # 미리 본 여유와 달리 쓰는 도중 디스크가 찼다
                raise _reject(507, rounds._DISK_LOW, "disk_low") from None
            raise board._Reject(500, "파일을 쓰지 못했습니다 — 디스크 공간·다른 프로그램의 잠금 확인") from None
        except Exception:
            logger.exception("%s 3D 번들 가져오기 실패", _TAG)
            raise _reject(400, "3D 번들로 프로젝트를 만들 수 없습니다 — 내보내기를 다시 해서 올려 주세요", "bad_bundle") from None
        finally:
            lock.release()

    return (("POST", board.API + "/projects/import_3d_bundle", import_post),)
