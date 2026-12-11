"""Wave 2 묶음 2-B — 웹 PSD 재반입(sync_masks)과 다음 라운드 분기(new_round). 서버 모드 전용.

서버 진입점이 기능 플래그(ServerConfig.psd_reimport → GET /env 의 caps.v2_psd_reimport)가 켜졌을 때만 routes() 를 등록한다 —
꺼진 서버에는 아래 라우트가 없다(404). 이미 만든 라운드 프로젝트의 계보(round_meta.json → state·목록의 round_info)는 board 가
플래그와 무관하게 읽는다.

라우트(모두 서버의 기존 요청 규약 — 세션 쿠키·X-DesignPatch-Request·X-DesignPatch-Account·Origin — 을 그대로 따른다)
- GET  /psd/reimport/exports?root=            사이드카가 살아 있는 이 프로젝트의 Export 목록(최근순 ≤ 20 — 서버 경로 없음)
- POST /psd/reimport/preview?root=&filename=[&export_hash=]   본문 = PSD(application/octet-stream). 가져올 그룹 마스크를 미리 본다.
       PSD 는 읽은 직후 지우고(0-잔류), 바뀐 마스크의 L8 PNG 와 확장 seen 만 15분 동안 임시 토큰에 둔다.
- POST /psd/reimport/apply    {root, token, seen}   확장 seen 을 지금 프로젝트와 한 번에 다시 대조한 뒤 dmask.save_edit 으로 커밋.
- POST /psd/reimport/cancel   {root, token}         임시 토큰을 바로 지운다.
- POST /projects/round        JSON(source_type "composite") 또는 application/octet-stream(source_type "upload" — 쿼리로 옵션)
       부모 프로젝트의 ★ 합성본(또는 올린 그림)을 베이스 한 장짜리 PSD 로 만들어 새 프로젝트(다음 라운드)를 연다.

임시 자리: <계정 홈>/.bmk_dp_tmp/reimport/<계정 지문>/<토큰>/{meta.json, masks/m<n>.png}. 미리 보기는 서버 전체에서 한 번에 한 건
(psd-tools 가 파일 전체를 메모리에 올린다), 프로젝트당 미적용 토큰 1개·계정당 2개, 적용은 토큰 하나를 한 번만 쓴다.

다음 라운드는 부모 프로젝트를 읽기만 한다(부모 폴더에 쓰는 것이 없다). refs/·sheets/ 의 파일은 하드링크로 잇고(안 되면 복사) —
이 저장소의 그 두 폴더 쓰기는 「임시 파일 → 이동」뿐이라 한쪽에서 지우거나 이름을 바꿔도 다른 쪽 바이트는 그대로다.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import stat
import struct
import threading
import time

from PIL import Image

try:
    from . import bmk_design_patch_board as board
    from . import bmk_design_patch_home as home
    from . import bmk_design_patch_mask as dmask
    from . import bmk_design_patch_pipeline as pl
    from . import bmk_design_patch_prompt as dprompt
    from . import bmk_design_patch_psd as dpsd
    from . import bmk_design_patch_refs as drefs
    from . import bmk_design_patch_store as store
except ImportError:
    import bmk_design_patch_board as board
    import bmk_design_patch_home as home
    import bmk_design_patch_mask as dmask
    import bmk_design_patch_pipeline as pl
    import bmk_design_patch_prompt as dprompt
    import bmk_design_patch_psd as dpsd
    import bmk_design_patch_refs as drefs
    import bmk_design_patch_store as store


logger = logging.getLogger(__name__)
_TAG = "[ComfyUI_BMK_Nodes::DesignPatch]"

MAX_REIMPORT_UPLOAD = 1024 ** 3      # D766 — 받는 파일 하나의 기본 상한(ServerConfig.psd_reimport_max_bytes 로 바꾼다)
TOKEN_TTL = 15 * 60                  # D767 — 미리 보기 토큰이 사는 시간(초)
EXPORTS_MAX = 20                     # D768·D770 — 목록·자동 매칭이 보는 최근 Export 수
TOKENS_PER_ACCOUNT = 2               # D767 — 계정당 미적용 토큰
DISK_MIN_FREE = 2 * 1024 ** 3        # D766·D774 — 이보다 여유가 적으면 받지 않는다(507)
INHERIT_REFS_MAX = 500               # D774 — 승계할 레퍼런스 파일 수
INHERIT_SHEETS_MAX = 100             # D774 — 승계할 시트 파일 수
_STAGE_DIRNAME = "reimport"
_STAGE_SCHEMA = "bmk.design_patch.reimport/1"
_TOKEN_RE = re.compile(r"[0-9a-f]{32}")
_HASH_RE = re.compile(r"[0-9A-Za-z_\-]{1,64}")
_PREVIEW_LOCK = threading.Lock()     # 미리 보기는 서버 전체에서 한 번에 한 건(D766)
_TOKENS_LOCK = threading.Lock()      # 토큰 폴더 만들기·지우기·잡기
_CLAIMED: set[str] = set()           # 지금 적용 중인 토큰(한 번만 쓴다)
_SIDE_MEMO: dict[str, tuple] = {}    # 사이드카 경로 → (stat, 요약)
_SIDE_MEMO_LOCK = threading.Lock()
_DISK_LOW = "서버 디스크 여유 공간이 부족합니다 — 잠시 뒤 다시 시도하거나 관리자에게 알려 주세요"
_NAME_RULE = "프로젝트 이름: 문자·숫자·_ - . 만, '..'·끝 '.'·Windows 예약 이름은 쓸 수 없습니다"
_PSD_ONLY = "8비트 RGB PSD 만 — Photoshop 이미지 > 모드에서 바꿔 저장하세요"


def _reject(status: int, message: str, reason: str, **extra):
    return board._Reject(status, message, reason=reason, **extra)


def _size_text(n: int) -> str:
    return f"{n // 1024 ** 3} GiB" if n % 1024 ** 3 == 0 else f"{max(1, n // 1024 ** 2)} MiB"


def _too_large(limit: int) -> str:
    return f"파일이 너무 큽니다({_size_text(limit)} 까지)"


def _disk_free(folder: str) -> int | None:
    """folder(없으면 가장 가까운 있는 상위 폴더)가 놓인 볼륨의 여유 바이트 — 알 수 없으면 None."""
    path = os.path.abspath(folder)
    while not os.path.isdir(path):
        parent = os.path.dirname(path)
        if parent == path:
            return None
        path = parent
    try:
        return shutil.disk_usage(path).free
    except OSError:
        return None


def _disk_guard(folder: str, need: int) -> None:
    """받기·만들기 전에 여유 공간을 본다: 여유 < max(2 GiB, 예상 크기 × 2) 면 507 disk_low(D766·D774). 여유를 알 수 없으면 막지 않는다."""
    free = _disk_free(folder)
    if free is not None and free < max(DISK_MIN_FREE, int(need) * 2):
        raise _reject(507, _DISK_LOW, "disk_low")


def _plain_dir(path: str) -> bool:
    """링크·정션이 아니고 실제 경로가 부모의 실제 경로 바로 아래인 항목인가(새 프로젝트 임시 폴더 검사와 같은 규칙)."""
    return (not board._is_link(path) and os.path.normcase(os.path.realpath(path))
            == os.path.normcase(os.path.join(os.path.realpath(os.path.dirname(path)), os.path.basename(path))))


def _inside(root: str, path: str) -> bool:
    """path 의 실제 경로가 root 의 실제 경로 안인가(링크로 밖을 가리키면 밖)."""
    try:
        base = os.path.normcase(os.path.realpath(root))
        return os.path.normcase(os.path.commonpath([base, os.path.realpath(path)])) == base
    except (OSError, ValueError):
        return False


# ══════════════════════════════════════════════════════════════════════
# 모드 A — 웹 PSD 재반입(sync_masks, D766–D770)
# ══════════════════════════════════════════════════════════════════════
def _stage_home(create: bool = False) -> str:
    """이 계정의 재반입 임시 폴더 <계정 홈>/.bmk_dp_tmp/reimport/<계정 지문>. 중간 폴더가 링크면 400."""
    base = board.project_input()
    if not base:
        raise board._Reject(400, "프로젝트 input 폴더가 설정되지 않았습니다")
    scope = board.current_scope() or {}
    acct = hashlib.sha256(f"{scope.get('org')}\x00{scope.get('account')}".encode("utf-8")).hexdigest()[:16]
    tmp = os.path.join(os.path.abspath(base), board._NEW_TMP_DIRNAME)
    stage = os.path.join(tmp, _STAGE_DIRNAME)
    folder = os.path.join(stage, acct)
    for path in (tmp, stage, folder):
        if os.path.lexists(path) and not (_plain_dir(path) and os.path.isdir(path)):
            raise board._Reject(400, "임시 폴더에 링크를 사용할 수 없습니다")
    if create:
        os.makedirs(folder, exist_ok=True)
        now = time.time()
        for path in (stage, folder):  # 하루 지난 임시 항목 정리(board._sweep_new_tmp)가 쓰는 중인 폴더를 치우지 않게
            with contextlib.suppress(OSError):
                os.utime(path, (now, now))
    return folder


def _token_dir(folder: str, token: str) -> str:
    return os.path.join(folder, token)


def _token_meta(tdir: str) -> dict | None:
    """토큰의 meta.json — 없음·링크·형식이 다르면 None(미리 보기가 끝나지 않았거나 끊긴 폴더)."""
    path = os.path.join(tdir, "meta.json")
    try:
        if board._is_link(tdir) or board._is_link(path):
            return None
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError):
        return None
    if (not isinstance(doc, dict) or doc.get("schema") != _STAGE_SCHEMA or type(doc.get("created")) not in (int, float)
            or not isinstance(doc.get("seen"), dict) or not isinstance(doc.get("items"), list)):
        return None
    return doc


def _drop_token(folder: str, token: str) -> None:
    """토큰 폴더를 지운다 — 이 모듈이 만든 꼴(계정 임시 폴더 바로 아래의 32hex 폴더, 링크 아님)일 때만."""
    tdir = _token_dir(folder, token)
    if not _TOKEN_RE.fullmatch(token) or not os.path.lexists(tdir) or not _plain_dir(tdir):
        return
    shutil.rmtree(tdir, ignore_errors=True)


def _sweep_tokens(folder: str, *, root_key: str | None = None) -> None:
    """만료된 토큰(15분)을 지운다. root_key 를 주면(새 미리 보기) 그 프로젝트의 이전 미적용 토큰도 지우고, 남은 토큰이 계정 한도에
    닿았으면 오래된 것부터 지워 새 토큰 자리를 낸다. 적용 중인 토큰은 건드리지 않는다. _TOKENS_LOCK 안에서 부른다."""
    try:
        with os.scandir(folder) as entries:
            names = [e.name for e in entries if _TOKEN_RE.fullmatch(e.name) and e.is_dir(follow_symlinks=False)]
    except OSError:
        return
    now = time.time()
    live = []
    for name in names:
        tdir = _token_dir(folder, name)
        meta = _token_meta(tdir)
        try:
            created = meta["created"] if meta else os.stat(tdir).st_mtime
        except OSError:
            continue
        if name in _CLAIMED:
            continue
        if now - created > TOKEN_TTL or (meta is not None and root_key is not None and meta.get("root_key") == root_key):
            _drop_token(folder, name)
            continue
        live.append((created, name))
    if root_key is not None:
        live.sort()
        while len(live) >= TOKENS_PER_ACCOUNT:
            _drop_token(folder, live.pop(0)[1])


def _sidecar_info(side: str) -> dict | None:
    """Export 사이드카의 요약 {keys: 후보 key 집합, has_mask_fx, stamp} — 정규 파일이 아니거나 읽지 못하면 None.
    파일의 stat 이 같은 동안은 다시 읽지 않는다(사이드카는 매니페스트 전체라 크다)."""
    try:
        st = os.stat(side, follow_symlinks=False)
    except OSError:
        return None
    if board._is_link(side) or not stat.S_ISREG(st.st_mode):
        return None
    stamp = f"{st.st_mtime_ns}:{st.st_size}"
    with _SIDE_MEMO_LOCK:
        hit = _SIDE_MEMO.get(side)
    if hit is not None and hit[0] == stamp:
        return hit[1]
    try:
        with open(side, encoding="utf-8") as f:
            doc = json.load(f)
    except (OSError, ValueError, RecursionError):
        return None
    rows = doc.get("export_layers") if isinstance(doc, dict) else None
    if not isinstance(rows, list):
        return None
    keys, has_fx = set(), False
    for row in rows:
        if not isinstance(row, dict):
            continue
        if isinstance(row.get("key"), str):
            keys.add(row["key"])
        fx = row.get("mask_fx")
        if isinstance(fx, dict) and ("edge" in fx or "opacity" in fx):
            has_fx = True
    info = {"keys": frozenset(keys), "has_mask_fx": has_fx, "stamp": stamp}
    with _SIDE_MEMO_LOCK:
        if len(_SIDE_MEMO) >= 256:
            _SIDE_MEMO.clear()
        _SIDE_MEMO[side] = (stamp, info)
    return info


def _export_rows(m: dict) -> list[dict]:
    """사이드카가 출력 폴더 안에 정규 파일로 남아 있는 Export — 최근순, 같은 해시는 가장 새 기록 하나. 줄 = {rec, side, info}."""
    out, seen = [], set()
    for rec in reversed(m.get("exports") or []):
        if not isinstance(rec, dict) or not isinstance(rec.get("hash"), str) or not _HASH_RE.fullmatch(rec["hash"]) or rec["hash"] in seen:
            continue
        try:
            _psd, side = board._ps_export_paths(rec.get("psd"), require_psd=False)
        except (board._Reject, OSError, ValueError, TypeError):
            continue
        info = _sidecar_info(side)
        if info is None:
            continue
        seen.add(rec["hash"])
        out.append({"rec": rec, "side": side, "info": info})
    return out


def _export_public(row: dict) -> dict:
    """화면에 주는 Export 줄(D770) — 서버 경로는 싣지 않는다(파일 이름만)."""
    rec = row["rec"]
    opts = rec.get("options") if isinstance(rec.get("options"), dict) else {}
    return {"hash": rec["hash"], "rev": rec.get("rev"), "time": rec.get("time"),
            "filename": os.path.basename(str(rec.get("psd") or "").replace("\\", "/")),
            "include_base": opts.get("include_base", True) is not False, "layers": rec.get("layers"),
            "mask_groups": rec.get("mask_groups"), "has_mask_fx": row["info"]["has_mask_fx"]}


def _exports(root: str) -> dict:
    with contextlib.suppress(board._Reject, OSError):  # 재반입 창을 열 때 이 계정의 만료된 미리 보기를 치운다(D767 지연 정리)
        folder = _stage_home()
        with _TOKENS_LOCK:
            _sweep_tokens(folder)
    return {"ok": True, "exports": [_export_public(r) for r in _export_rows(store.load_manifest(root))[:EXPORTS_MAX]]}


def _pick_export(rows: list[dict], export_hash: str | None, so_keys: set, filename: str) -> dict:
    """올린 PSD 가 어느 Export 의 것인가(D768). export_hash 를 골랐으면 그 기록(올린 PSD 의 SO 이름에서 읽은 후보 key 가 그 Export 와
    하나도 안 맞으면 422 — 다른 프로젝트·다른 Export 의 PSD). 안 골랐으면 최근 20개 중 후보 key 가 하나라도 맞는 Export 가 정확히
    하나일 때만 그것으로 정하고, 둘 이상이거나 key 를 읽지 못했으면 409 ambiguous_export(후보 목록), 하나도 없으면 422."""
    if export_hash is not None:
        row = next((r for r in rows if r["rec"]["hash"] == export_hash), None)
        if row is None:
            raise _reject(422, "고른 Export 의 기록 또는 사이드카가 없습니다 — Export 목록을 새로 고친 뒤 다시 고르세요", "no_matching_export")
        if so_keys and not so_keys & row["info"]["keys"]:
            raise _reject(422, "이 PSD 의 스마트 오브젝트가 고른 Export 의 후보와 하나도 맞지 않습니다 — 다른 프로젝트·다른 Export 의 PSD 인지 "
                               "확인하세요", "no_matching_export")
        return row
    recent = rows[:EXPORTS_MAX]
    matches = [r for r in recent if so_keys & r["info"]["keys"]] if so_keys else recent
    if not matches:
        raise _reject(422, "이 프로젝트의 Export 와 맞는 PSD 가 아닙니다 — 이 프로젝트에서 Export 한 PSD(또는 그 사본)를 올려 주세요",
                      "no_matching_export")
    if so_keys and len(matches) == 1:
        return matches[0]
    stem = os.path.splitext(filename)[0].casefold()

    def hint(r):  # 추천 순서에만 쓴다 — 올린 파일 이름이 그 Export 이름으로 시작하는가 · 맞는 후보 수
        prefix = os.path.splitext(_export_public(r)["filename"])[0].casefold()
        return bool(prefix) and stem.startswith(prefix), len(so_keys & r["info"]["keys"])

    ordered = sorted(matches, key=hint, reverse=True)
    raise _reject(409, "어느 Export 의 PSD 인지 자동으로 정할 수 없습니다 — Export 를 고른 뒤 다시 올려 주세요", "ambiguous_export",
                  exports=[_export_public(r) for r in ordered])


def _extended_seen(root: str, m: dict, keys: list[str], items: dict, cs: dict, source: dict) -> dict:
    """확장 seen(D767) — 미리 보기와 적용이 같은 함수로 만든다: source(Export 해시·사이드카 stat), edits(후보별 마스크 편집 파일),
    targets(후보별 편집 창·기준 지문·quad·부모 그룹 이름·마스크 스택), compose(합성 설정). JSON 을 거친 꼴로 돌려준다(비교용).
    대상이 지금 ★ 가 아니거나 합성 계획에 없으면 MaskConflict(changed)."""
    canvas = board._canvas_wh(m)
    edits, targets = {}, {}
    for key in keys:
        cand = dmask.star_cand(m, key)
        if cand is None or key not in items:
            raise dmask.MaskConflict("미리 보기 뒤 ★ 가 바뀌었습니다 — PSD 를 다시 올려 미리 보기", "changed")
        _p, it, group = items[key]
        rec = board._edit_rec(m, key)
        stack = store.mask_stack_record(m, key)
        edits[key] = rec["file"] if rec else ""
        targets[key] = {"rect": dmask.edit_rect(dpsd.quad_bbox(it["quad"]), canvas),
                        "base": board._base_fp(root, m, cand, it["entry"], cs["mask_source"]),
                        "quad": [float(v) for v in it["quad"]], "group": group,
                        "stack": None if stack is None else {"at": stack["at"], "fx": store.mask_stack_applied(m, key)}}
    return json.loads(json.dumps({"source": source, "edits": edits, "targets": targets, "compose": dict(cs)}, ensure_ascii=False))


def _preview_work(root: str, folder: str, token: str, part: str, filename: str, export_hash: str | None) -> dict:
    """받은 PSD 를 읽어 가져올 그룹 마스크를 스테이징한다(스레드). PSD 는 성공·실패와 무관하게 여기서 지운다."""
    tdir = _token_dir(folder, token)
    psd_path = os.path.join(tdir, "upload.psd")
    staged: list[dict] = []
    psd = None
    try:
        kind = board.finish_received(part, psd_path)
        part = None
        info = board.image_header(psd_path, kind)
        if info["depth"] != 8 or info["mode"] != 3:
            raise _reject(400, _PSD_ONLY, "bad_psd")
        m = store.load_manifest(root)
        rk = store.root_key(root)
        board._ensure_pref(rk, root)
        try:
            psd = dpsd.open_psd(psd_path)
            so_keys = {k for layer in psd.descendants() if layer.kind == "smartobject" and (k := dmask.so_key(layer)) is not None}
        except Exception:  # psd-tools 의 파싱 오류 종류는 손상 위치에 따라 다르다
            logger.exception("%s 웹 재반입 PSD 읽기 실패", _TAG)
            raise _reject(422, "PSD 를 읽을 수 없습니다(저장 중이거나 손상) — 다시 저장한 뒤 올려 주세요", "bad_psd") from None
        row = _pick_export(_export_rows(m), export_hash, so_keys, filename)
        export = row["rec"]
        with open(row["side"], encoding="utf-8") as f:
            snapshot = json.load(f)
        if not isinstance(snapshot, dict):
            raise _reject(422, "Export 사이드카가 객체가 아닙니다", "no_matching_export")

        def source():
            side = _sidecar_info(row["side"])
            return {"export": export["hash"], "sidecar": side["stamp"] if side else None}

        def placed(*_args):  # 미리 보기는 쓰지 않는다
            raise dmask.MaskConflict("미리 보기에서는 저장하지 않습니다", "changed")

        plans: list = []
        target = board._ps_target(root, m, snapshot, export, rk, plans)
        try:
            result = dmask.import_ps_masks(root, psd_path, snapshot, manifest=m, target=target, placed=placed, source=source,
                                           dry_run=True, seen=None, staged=staged, check_so_key=True, opened=psd)
        except dmask.PSDReadError as e:
            raise _reject(422, str(e), "bad_psd") from None
        finally:
            psd = None
        out = {"ok": True, "token": None, "expires_in": 0,
               "export": {"hash": export["hash"], "rev": export.get("rev"), "filename": _export_public(row)["filename"]},
               "changed": result["changed"], "warnings": result["warnings"], "seen": None,
               "skipped": [dict(s, reason=board.public_error(s["reason"], board.current_scope())) if isinstance(s.get("reason"), str) else s
                           for s in result["skipped"]]}  # 파일을 못 읽은 줄의 까닭에는 OS 오류 글(서버 경로)이 실릴 수 있다
        if not staged:
            return out  # 가져올 것이 없다 — 토큰을 남기지 않는다(부르는 쪽이 폴더를 지운다)
        keys = [s["key"] for s in staged]
        items, cs = plans[0]
        seen = _extended_seen(root, m, keys, items, cs, source())
        engine = result["seen"]
        if seen["edits"] != engine["edits"] or any(
                seen["targets"][k]["rect"] != list(engine["targets"][k]["rect"]) or seen["targets"][k]["base"] != engine["targets"][k]["base"]
                for k in keys):
            raise dmask.MaskConflict("미리 보기 도중 편집 창·기준이 바뀌었습니다 — PSD 를 다시 올려 주세요", "changed")
        masks = os.path.join(tdir, "masks")
        os.mkdir(masks)
        rows = []
        for i, s in enumerate(staged):
            name = f"m{i}.png"
            Image.fromarray(s["arr"]).save(os.path.join(masks, name), "PNG")
            rows.append({"key": s["key"], "rect": [int(v) for v in s["rect"]], "base": s["base"], "big": bool(s["big"]), "file": name})
        scope = board.current_scope() or {}
        store.write_json_atomic(os.path.join(tdir, "meta.json"), {
            "schema": _STAGE_SCHEMA, "token": token, "root_key": rk, "account": scope.get("account"), "org": scope.get("org"),
            "created": time.time(), "filename": filename, "export": out["export"], "seen": seen, "items": rows})
        with _TOKENS_LOCK:  # 실패한 올리기가 다른 프로젝트의 유효한 미리 보기를 밀어내지 않게, 자리 내기는 여기서(새 토큰은 _CLAIMED 라 빠진다)
            _sweep_tokens(folder, root_key=rk)
        return dict(out, token=token, expires_in=TOKEN_TTL, seen=seen)
    finally:
        psd = None
        staged.clear()
        board._drop(part)
        board._drop(psd_path)  # 0-잔류(D767) — 올린 PSD 는 응답 전에 지운다


async def _preview(request, max_upload: int) -> dict:
    root = board._root_param(request.query.get("root"))
    try:
        filename = board.check_upload_name(request.query.get("filename"))
    except board._Reject as e:
        raise _reject(400, e.message, "bad_request") from None
    if os.path.splitext(filename)[1].lower() != ".psd":
        raise _reject(400, "PSD 파일만 올릴 수 있습니다(PSB·그림 파일은 받지 않습니다)", "bad_psd")
    export_hash = request.query.get("export_hash") or None
    if export_hash is not None and not _HASH_RE.fullmatch(export_hash):
        raise _reject(400, "export_hash 형식이 잘못되었습니다", "bad_request")
    if not board.is_octet_stream(request):
        raise _reject(415, "Content-Type 은 application/octet-stream 이어야 합니다", "bad_request")
    if request.content_length is not None and request.content_length > max_upload:
        raise _reject(413, _too_large(max_upload), "too_large")
    if not _PREVIEW_LOCK.acquire(blocking=False):
        raise _reject(409, "다른 PSD 를 읽는 중입니다 — 잠시 뒤 다시 올려 주세요", "busy")
    folder = token = None
    keep = False
    try:
        folder = _stage_home()
        _disk_guard(folder, request.content_length or 0)
        token = secrets.token_hex(16)
        rk = store.root_key(root)

        def begin():
            with _TOKENS_LOCK:
                home_dir = _stage_home(create=True)
                _sweep_tokens(home_dir)  # 만료된 것만 — 이전 미리 보기를 대신하는 것은 새 것이 다 만들어진 뒤(_preview_work)
                os.mkdir(_token_dir(home_dir, token))
                _CLAIMED.add(token)  # 만드는 동안에는 정리·적용·취소가 건드리지 않는다
            return home_dir

        folder = await board._project_new_thread(begin)
        try:
            part = await board.recv_upload(request, _token_dir(folder, token), limit=max_upload, too_large=_too_large(max_upload))
        except board._Reject as e:
            if "reason" in e.extra:
                raise
            raise _reject(e.status, e.message, "too_large" if e.status == 413 else "bad_request") from None
        result = await board._project_new_thread(_preview_work, root, folder, token, part, filename, export_hash)
        keep = result["token"] is not None
        return result
    except MemoryError:
        logger.exception("%s 웹 재반입 메모리 부족", _TAG)
        raise _reject(503, "PSD 가 커서 메모리가 부족합니다 — 잠시 뒤 다시 시도하세요", "memory") from None
    finally:
        try:
            if token is not None and folder is not None:
                def end():
                    with _TOKENS_LOCK:
                        _CLAIMED.discard(token)
                        if not keep:
                            _drop_token(folder, token)

                with contextlib.suppress(Exception):
                    await asyncio.shield(asyncio.to_thread(end))
        finally:
            _PREVIEW_LOCK.release()


def _claim(root: str, token: str) -> tuple[str, dict]:
    """적용할 토큰을 잡는다(한 번만 쓴다) → (계정 임시 폴더, meta). 이미 적용 중이면 409 busy, 없음·만료·다른 계정·다른 프로젝트면 404."""
    folder = _stage_home()
    gone = _reject(404, "미리 보기가 만료되었거나 없습니다 — PSD 를 다시 올려 미리 보기", "token_expired")
    scope = board.current_scope() or {}
    with _TOKENS_LOCK:
        if token in _CLAIMED:
            raise _reject(409, "이 미리 보기를 적용하는 중입니다 — 잠시 기다려 주세요", "busy")
        tdir = _token_dir(folder, token)
        if not os.path.isdir(tdir) or not _plain_dir(tdir):
            raise gone
        meta = _token_meta(tdir)
        if meta is None:
            raise gone
        if time.time() - meta["created"] > TOKEN_TTL:
            _drop_token(folder, token)
            raise gone
        if meta.get("root_key") != store.root_key(root) or meta.get("account") != scope.get("account") or meta.get("org") != scope.get("org"):
            raise gone
        _CLAIMED.add(token)
    return folder, meta


def _release(folder: str, token: str, *, drop: bool) -> None:
    with _TOKENS_LOCK:
        _CLAIMED.discard(token)
        if drop:
            _drop_token(folder, token)


def _apply(root: str, token: str, seen) -> dict:
    """스테이징한 마스크를 커밋한다(스레드). 프로젝트 잠금 안에서 확장 seen 전체를 지금 상태와 다시 대조하고, 하나라도 다르면 아무것도
    쓰지 않고 409 changed. 맞으면 후보마다 dmask.save_edit(hist 보존). 끝나면(성공·changed) 토큰을 지운다."""
    folder, meta = _claim(root, token)
    drop = False
    try:
        tdir = _token_dir(folder, token)
        rk = store.root_key(root)
        board._ensure_pref(rk, root)
        export_hash = (meta.get("export") or {}).get("hash")
        ops = dmask._CTRL_RE.sub(" ", f"PS 웹 재반입 {meta.get('filename') or ''}").strip()[:dmask.OPS_MAX]
        result = {"ok": True, "imported": [], "failed": []}
        with store.manifest_lock(root):
            try:
                if seen != meta["seen"]:
                    raise dmask.MaskConflict("미리 보기에서 받은 seen 과 다릅니다 — PSD 를 다시 올려 미리 보기", "changed")
                m = store.load_manifest(root)
                row = next((r for r in _export_rows(m) if r["rec"]["hash"] == export_hash), None)
                side = _sidecar_info(row["side"]) if row else None
                source = {"export": export_hash, "sidecar": side["stamp"] if side else None}
                keys = [it.get("key") for it in meta["items"] if isinstance(it, dict)]
                try:
                    items, cs = board._ps_items(root, m, rk)
                    now = _extended_seen(root, m, keys, items, cs, source)
                except (ValueError, OSError, KeyError, TypeError, board._Reject) as e:
                    if isinstance(e, dmask.MaskConflict):
                        raise
                    raise dmask.MaskConflict("미리 보기 뒤 프로젝트가 바뀌어 대상을 다시 계산할 수 없습니다 — PSD 를 다시 올려 미리 보기", "changed") from None
                if now != meta["seen"]:
                    raise dmask.MaskConflict("미리 보기 뒤 마스크·마스크 필터·편집 창·★·합성 설정 중 무엇인가 바뀌었습니다 — PSD 를 다시 올려 미리 보기",
                                             "changed")
                loaded = []
                for it in meta["items"]:  # 쓰기 전에 스테이징 파일을 모두 읽는다(하나라도 없으면 아무것도 쓰지 않는다)
                    path = os.path.join(tdir, "masks", str(it.get("file")))
                    if not re.fullmatch(r"m\d{1,4}\.png", str(it.get("file"))) or board._is_link(path):
                        raise dmask.MaskConflict("미리 보기 자료가 손상되었습니다 — PSD 를 다시 올려 미리 보기", "changed")
                    with open(path, "rb") as f:
                        loaded.append((it, f.read()))
            except dmask.MaskConflict:
                drop = True
                raise
            except OSError:
                drop = True
                raise dmask.MaskConflict("미리 보기 자료를 읽지 못했습니다 — PSD 를 다시 올려 미리 보기", "changed") from None
            drop = True
            for it, data in loaded:
                key, fp = it["key"], it["base"]
                _p, plan_it, _group = items[key]

                def placed(mm, key=key, fp=fp):
                    cand = dmask.star_cand(mm, key)
                    if cand is None:
                        raise dmask.MaskConflict("지금 ★ 후보가 아닙니다 — 다시 미리 보기", "not_picked")
                    entry, now_cs = board._entry_for(mm, key, board._PREF.get(rk)), board._compose_settings(root, mm)
                    if board._base_fp(root, mm, cand, entry, now_cs["mask_source"]) != fp:
                        raise dmask.MaskConflict("기준 마스크가 바뀌었습니다 — 다시 미리 보기", "changed")
                    return board._edit_window(mm, cand, entry, bool(now_cs["use_registration"]))

                try:
                    preserve = board._brush_mask(root, board._edit_rec(m, key), plan_it, it["rect"])
                    rec, rev = dmask.save_edit(root, key, data, seen=meta["seen"]["edits"][key], rect=it["rect"], base=fp, ops=ops,
                                               placed=placed, preserve_mask=preserve, big=bool(it.get("big")))
                    result["imported"].append({"key": key, "file": rec["file"], "rev": rev})
                except board._Reject as e:
                    result["failed"].append({"key": key, "reason": e.message, "conflict": False})
                except (ValueError, OSError) as e:
                    result["failed"].append({"key": key, "reason": board.public_error(str(e)), "conflict": isinstance(e, dmask.MaskConflict)})
            m = store.load_manifest(root)
            result["rev"] = m["rev"]
            try:
                result["composite_sig"] = board._composite_sig(root, m, board._PREF.get(rk)) if m.get("base") else None
            except Exception:  # 저장은 끝났다 — 서명을 못 만들어도 결과는 돌려준다(화면은 state 를 다시 받는다)
                logger.exception("%s 웹 재반입 뒤 합성 서명 계산 실패", _TAG)
                result["composite_sig"] = None
        if any(f["conflict"] for f in result["failed"]):
            raise _reject(409, "일부 마스크가 다른 창에서 바뀌었습니다 — 결과를 확인한 뒤 PSD 를 다시 올려 미리 보기", "changed",
                          **{k: v for k, v in result.items() if k != "ok"})
        logger.info("%s 웹 재반입 적용 %s: %d건", _TAG, rk, len(result["imported"]))
        return result
    finally:
        _release(folder, token, drop=drop)


def _cancel(root: str, token: str) -> dict:
    """토큰을 바로 지운다 — 이미 없거나 만료된 토큰도 ok(같은 결과). 다른 계정·다른 프로젝트의 토큰은 건드리지 않는다(자기 임시 폴더만 본다)."""
    folder = _stage_home()
    with _TOKENS_LOCK:
        if token in _CLAIMED:
            raise _reject(409, "이 미리 보기를 적용하는 중입니다 — 잠시 기다려 주세요", "busy")
        tdir = _token_dir(folder, token)
        meta = _token_meta(tdir) if os.path.isdir(tdir) else None
        if meta is not None and meta.get("root_key") == store.root_key(root):
            _drop_token(folder, token)
    return {"ok": True}


def _token_body(data: dict, keys: set) -> tuple[str, str]:
    extra = data.keys() - keys
    if extra:
        raise _reject(400, "모르는 키: " + ", ".join(sorted(extra)), "bad_request")
    token = data.get("token")
    if not isinstance(token, str) or not _TOKEN_RE.fullmatch(token):
        raise _reject(400, "token 형식이 잘못되었습니다", "bad_request")
    return board._root_param(data.get("root")), token


# ══════════════════════════════════════════════════════════════════════
# 모드 B — 다음 라운드 분기(new_round, D771–D777)
# ══════════════════════════════════════════════════════════════════════
def _flag(data: dict, name: str, default: bool, upload: bool) -> bool:
    """옵션 하나 — JSON 은 true·false, 업로드(쿼리)는 1·0·true·false. 없으면 기본값, 그 밖은 400."""
    if name not in data:
        return default
    value = data[name]
    if upload:
        if value in ("1", "true"):
            return True
        if value in ("0", "false"):
            return False
    elif type(value) is bool:
        return value
    raise _reject(400, f"{name} 는 true 또는 false 여야 합니다", "bad_request")


def _round_options(data: dict, upload: bool) -> dict:
    kind = data.get("source_type", "upload" if upload else "composite")
    if kind != ("upload" if upload else "composite"):
        raise _reject(400, "source_type 은 JSON 요청이면 composite, 파일을 올리는 요청(application/octet-stream)이면 upload 여야 합니다",
                      "bad_request")
    opts = {"source_type": kind, "name": data.get("name"), "filename": None,
            "ack_pending": _flag(data, "ack_pending", False, upload), "auto_full": _flag(data, "auto_full", False, upload)}
    for name in ("inherit_refs", "inherit_sheets", "inherit_style", "inherit_settings"):
        opts[name] = _flag(data, name, True, upload)
    if upload:
        try:
            opts["filename"] = board.check_upload_name(data.get("filename"))
        except board._Reject as e:
            raise _reject(400, e.message, "bad_request") from None
    return opts


def _pending(parent: str, m: dict) -> dict:
    """부모의 「아직 합성본에 닿지 않은 것」 요약(D772): layout = 레이아웃이 마지막 반영과 다름(또는 깨짐), unanalyzed = 분석 항목이 없는 ★ 수."""
    try:
        lay = store.load_layout(parent)
        layout = lay is not None and ((m.get("source") or {}).get("layout") or {}).get("sig") != store.layout_sig(lay)
    except ValueError:
        layout = True
    rk = store.root_key(parent)
    board._ensure_pref(rk, parent)
    pref = board._PREF.get(rk)
    return {"layout": bool(layout),
            "unanalyzed": sum(1 for c in board._composite_picks(m) if board._entry_for(m, c["key"], pref) is None)}


def _plain_files(folder: str, exts: tuple, parent: str) -> list[tuple[str, str, int]]:
    """folder 바로 아래의 승계할 수 있는 파일 [(이름, 경로, 크기)] — 정규 파일·링크 아님·실제 경로가 부모 프로젝트 안(D774)."""
    if not os.path.isdir(folder) or board._is_link(folder) or not _inside(parent, folder):
        return []
    out = []
    with os.scandir(folder) as entries:
        for e in sorted(entries, key=lambda e: e.name.casefold()):
            if os.path.splitext(e.name)[1].lower() not in exts:
                continue
            try:
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            if board._is_link(e.path) or not stat.S_ISREG(st.st_mode) or not _inside(parent, e.path):
                continue
            out.append((e.name, e.path, st.st_size))
    return out


def _parent_refs_dir(parent: str, m: dict) -> str:
    folder = board._refs_dir(m)
    if not folder:
        try:
            folder = ((pl.load(parent) or {}).get("import") or {}).get("refs_dir") or ""
        except ValueError:
            folder = ""
    return folder or os.path.join(parent, "refs")


def _inherit_plan(parent: str, m: dict, opts: dict) -> dict:
    """승계할 것을 부모에서 읽어 둔다(쓰지 않음). 파일 수가 상한을 넘으면 400(D774). 읽지 못한 것은 notes 에 적고 그 항목만 뺀다."""
    plan = {"refs": [], "refs_doc": None, "sheets_doc": None, "sheets": [], "style": None, "glossary": None, "settings": None, "notes": []}
    doc = None
    if opts["inherit_refs"] or opts["inherit_sheets"]:
        try:
            doc = drefs.load_refs(parent)
        except ValueError:
            plan["notes"].append("부모의 레퍼런스 연결 파일을 읽지 못해 역할·그룹·최근 시트 목록은 승계하지 않았습니다")
    if opts["inherit_refs"]:
        refs_dir = _parent_refs_dir(parent, m)
        for name, path, size in _plain_files(refs_dir, store.REF_EXTS, parent):
            try:
                drefs.check_ref_name(name)
            except ValueError:
                continue
            plan["refs"].append((name, path, size))
        if len(plan["refs"]) > INHERIT_REFS_MAX:
            raise _reject(400, f"레퍼런스 파일이 {INHERIT_REFS_MAX}개를 넘어 승계할 수 없습니다({len(plan['refs'])}개) — 정리하거나 레퍼런스 승계를 "
                               "끄고 다시 시도하세요", "too_many_files")
        if doc is not None and drefs.same_refs_dir(doc["refs_dir"], refs_dir):
            plan["refs_doc"] = doc
    if opts["inherit_sheets"]:
        plan["sheets_doc"] = doc
        plan["sheets"] = _plain_files(os.path.join(parent, "sheets"), drefs.SHEET_EXTS, parent)
        if len(plan["sheets"]) > INHERIT_SHEETS_MAX:
            raise _reject(400, f"시트 파일이 {INHERIT_SHEETS_MAX}개를 넘어 승계할 수 없습니다({len(plan['sheets'])}개) — 정리하거나 시트 승계를 "
                               "끄고 다시 시도하세요", "too_many_files")
    if opts["inherit_style"]:
        path = os.path.join(parent, "specs", "_project.json")
        if os.path.isfile(path) and not board._is_link(path) and _inside(parent, path):
            try:
                with open(path, "rb") as f:
                    project = json.loads(f.read().decode("utf-8-sig"))
                style = dprompt.v2_style_of(project)
                plan["style"] = copy.deepcopy(style) if style is not None else None
            except (OSError, ValueError, RecursionError):
                plan["notes"].append("부모의 프로젝트 화풍을 읽지 못해 승계하지 않았습니다")
        path = os.path.join(parent, "glossary.json")
        if os.path.isfile(path) and not board._is_link(path) and _inside(parent, path):
            plan["glossary"] = path
    if opts["inherit_settings"]:
        try:
            doc = pl.load(parent)
            if doc is not None:
                plan["settings"] = {"prepare": copy.deepcopy(doc["prepare"]), "export": copy.deepcopy(doc["export"])}
        except ValueError:
            plan["notes"].append("부모의 실행 설정을 읽지 못해 기본값으로 시작합니다")
    return plan


def _round_check(opts: dict, parent: str, runner, upload_bytes: int) -> dict:
    """분기 전 판정(스레드 — 쓰지 않는다): 이름·부모 상태·승계 계획·디스크. 통과하면 만들 때 쓸 값을 돌려준다."""
    base_dir = board.project_input()
    try:
        name = store._check_project_name(opts["name"])
    except ValueError:
        raise _reject(400, _NAME_RULE, "bad_name") from None
    if not base_dir:
        raise board._Reject(400, "프로젝트 input 폴더가 설정되지 않았습니다")
    if board._is_link(parent) or not board.in_scope(parent) or not os.path.isfile(os.path.join(parent, store.MANIFEST_NAME)):
        raise _reject(404, board._PROJECT_NOT_FOUND, "not_found")
    m = store.load_manifest(parent)
    if home._busy(runner, parent):
        raise _reject(409, "이전 라운드에 진행 중인 작업이 있습니다 — 끝난 뒤 다시 시도하세요", "busy")
    composite = opts["source_type"] == "composite"
    if composite:
        if not m.get("base") or not m.get("canvas") or not board._composite_picks(m):
            raise _reject(409, "채택된 ★ 후보가 없어 합성본으로 분기할 수 없습니다", "no_picks")
        pending = _pending(parent, m)
        if (pending["layout"] or pending["unanalyzed"]) and not opts["ack_pending"]:
            raise _reject(409, "이전 라운드에 아직 합성본에 닿지 않은 변경이 있습니다 — 확인한 뒤 진행하세요", "pending_confirm", pending=pending)
    root = store.project_root(base_dir, name)
    tmp_parent = os.path.join(os.path.abspath(base_dir), board._NEW_TMP_DIRNAME)
    for path in (os.path.dirname(root), tmp_parent, root):
        if board._is_link(path) or not _plain_dir(path):
            raise _reject(400, "프로젝트·임시 폴더에 링크를 사용할 수 없습니다", "bad_request")
    if os.path.lexists(root):
        if board._project_name_is_archived(root):
            raise _reject(409, "보관함에 같은 이름의 프로젝트가 있습니다 — 다른 이름을 쓰거나 보관함에서 되돌리세요", "archived_name")
        raise _reject(409, "같은 이름의 프로젝트가 있습니다 — 다른 이름을 써 주세요", "name_exists")
    if board._project_title_taken(name):
        raise _reject(409, "다른 프로젝트(보관함 포함)가 이 이름을 표시 이름으로 쓰고 있습니다 — 다른 이름을 써 주세요", "name_exists")
    plan = _inherit_plan(parent, m, opts)
    need = (int(m["canvas"][0]) * int(m["canvas"][1]) * 4) if composite else upload_bytes * 2
    try:
        same_volume = os.stat(parent).st_dev == os.stat(base_dir).st_dev
    except OSError:
        same_volume = False
    if not same_volume:  # 하드링크가 안 되는 배치 — 복사할 바이트를 더한다
        need += sum(size for _n, _p, size in plan["refs"] + plan["sheets"])
    _disk_guard(tmp_parent, need)
    return {"name": name, "root": root, "tmp_parent": tmp_parent, "plan": plan}


def _round_target(state: dict, part: str | None) -> str:
    """새 라운드의 베이스 PSD 를 임시 폴더에 만든다(스레드 — 계정 잠금 밖). composite = 부모의 ★ 합성본 풀해상도, upload = 올린 그림을
    늘 평탄화한 한 장(PSD 는 보이는 레이어 합성 — 크롭 영역·크롭 이미지 그룹은 빼고, 원본은 _source/ 에 참고용으로)."""
    tmp, parent, opts = state["tmp"], state["parent"], state["opts"]
    m = store.load_manifest(parent)
    rk = store.root_key(parent)
    board._ensure_pref(rk, parent)
    pref = board._PREF.get(rk)
    state["parent_rev"] = m["rev"]
    state["parent_export"] = (store.last_export(parent, m) or {}).get("hash") if m.get("base") else None
    if opts["source_type"] == "composite":
        if not m.get("base") or not m.get("canvas") or not board._composite_picks(m):
            raise _reject(409, "채택된 ★ 후보가 없어 합성본으로 분기할 수 없습니다", "no_picks")
        state["parent_sig"] = board._composite_sig(parent, m, pref)
        out, _info = board._compose_full(parent, m, pref)
        target = state["name"] + ".psd"
        dest = os.path.join(tmp, target)
        notes = dpsd.wrap_base_image(Image.fromarray(out), dest)
        del out
    else:
        try:
            state["parent_sig"] = board._composite_sig(parent, m, pref) if m.get("base") and m.get("canvas") else None
        except Exception:  # 부모의 합성 서명을 만들 수 없어도(파일 없음 등) 올린 그림으로 분기하는 데는 쓰지 않는다
            state["parent_sig"] = None
        filename = state["filename"]
        source = os.path.join(tmp, filename)
        kind = board.finish_received(part, source)
        info = board.image_header(source, kind)
        board.check_image_dims(info, 64)
        stem = os.path.splitext(filename)[0]
        try:
            if kind in ("psd", "psb"):
                if info["depth"] != 8 or info["mode"] != 3:
                    raise _reject(400, _PSD_ONLY, "bad_request")
                target = board.unique_file_name(tmp, stem + "_base.psd")
                dest = os.path.join(tmp, target)
                try:
                    psd = dpsd.open_psd(source)
                    notes = dpsd.wrap_psd_composite(psd, dest)
                except (dpsd.ImageDecodeError, dpsd.EmptyPSDImageError, dpsd.PSDCompositeRequiredError, board._Reject):
                    raise
                except (OSError, SyntaxError, EOFError, struct.error, ValueError):
                    logger.exception("%s 다음 라운드 PSD 디코드 실패", _TAG)
                    raise _reject(400, "그림 파일이 깨졌거나 잘렸습니다", "bad_request") from None
                finally:
                    psd = None
            else:
                target = board.unique_file_name(tmp, stem + ".psd")
                dest = os.path.join(tmp, target)
                notes = dpsd.wrap_image_file(source, dest)
        except dpsd.ImageDecodeError:
            logger.exception("%s 다음 라운드 그림 디코드 실패", _TAG)
            raise _reject(400, "그림 파일이 깨졌거나 잘렸습니다", "bad_request") from None
        except dpsd.EmptyPSDImageError:
            raise _reject(400, "보이는 그림이 없습니다 — 레이어가 숨겨져 있으면 보이게 저장하세요", "bad_request") from None
        except dpsd.PSDCompositeRequiredError:
            raise _reject(400, "Photoshop 에서 호환성 최대화로 다시 저장하세요", "bad_request") from None
        originals = os.path.join(tmp, "_source")
        os.mkdir(originals)
        board._project_new_rename(source, os.path.join(originals, filename))
    state["created"].append(dest)
    state["notes"].extend(notes)
    size = board.image_header(dest, "psd")
    state["canvas"] = [int(size["w"]), int(size["h"])]
    digest = hashlib.sha256()
    with open(dest, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    state["base_sha"] = digest.hexdigest()[:16]
    return target


def _inherit_file(src: str, dst: str) -> bool:
    """부모의 파일 하나를 새 라운드로 잇는다 — 하드링크 먼저, 안 되면(다른 볼륨·파일 시스템이 막음) 복사. 반환 = 하드링크였는가.
    원본은 읽기만 한다. 대상은 새로 만든 임시 폴더 안이라 같은 이름이 없다."""
    try:
        os.link(src, dst)
        return True
    except OSError:
        shutil.copy2(src, dst)
        return False


def _inherit_refs_doc(doc: dict, refs_dir: str, names: set, sheets: set, *, with_refs: bool = True) -> dict:
    """부모 refs.json → 새 라운드의 것(D773): files(역할 ref_role 포함 — 승계한 파일의 기록만, 보류 기록 제외)와 groups 는 잇고,
    links·held·deleted 는 비우고 rev 0·refs_dir = 새 폴더. 크롭에 묶인 기록(for = 크롭 ID)은 새 라운드에 그 크롭이 없으므로 보관함 것으로
    (for null). sheets(최근 시트)는 승계한 sheets/ 파일을 가리키는 것만. with_refs=False(레퍼런스 승계를 끔)면 files·groups 는 비운다."""
    out = drefs.new_refs(refs_dir)
    for key, rec in (doc.get("files", {}) if with_refs else {}).items():
        if "/" in key or drefs.ref_key(key) not in names or not isinstance(rec, dict):
            continue
        rec = copy.deepcopy(rec)
        if rec.get("for") is not None:
            rec["for"] = None
        out["files"][key] = rec
    if with_refs and doc.get("groups"):
        out["groups"] = copy.deepcopy(doc["groups"])
    out["sheets"] = [copy.deepcopy(s) for s in doc.get("sheets", []) if isinstance(s, dict) and s.get("path") in sheets]
    return out


def _round_finish(state: dict, target: str) -> dict:
    """임시 폴더에 승계 파일·계보·(auto_full 이면) 레이아웃을 채운 뒤, 계정 잠금 + 새 프로젝트 잠금 안에서 이름을 다시 확인하고 폴더를
    한 번에 옮긴다(스레드). 옮긴 뒤 실행 설정을 쓰고 보드에 등록한다."""
    root, tmp, parent, opts, plan, name = state["root"], state["tmp"], state["parent"], state["opts"], state["plan"], state["name"]
    notes = state["notes"]
    notes.extend(plan["notes"])
    inherited = {"refs": 0, "groups": 0, "sheets": 0, "style": False, "settings": False, "auto_full": False}
    refs = os.path.join(tmp, "refs")
    os.mkdir(refs)
    names, sheets, copied = set(), set(), 0
    for fname, src, _size in plan["refs"]:
        copied += not _inherit_file(src, os.path.join(refs, fname))
        names.add(drefs.ref_key(fname))
    inherited["refs"] = len(plan["refs"])
    if plan["sheets"]:
        os.mkdir(os.path.join(tmp, "sheets"))
        for fname, src, _size in plan["sheets"]:
            copied += not _inherit_file(src, os.path.join(tmp, "sheets", fname))
            sheets.add("sheets/" + fname)
        inherited["sheets"] = len(plan["sheets"])
    if copied:
        notes.append(f"파일 {copied}개는 하드링크가 되지 않아 복사했습니다")
    source_doc = plan["refs_doc"] if plan["refs_doc"] is not None else plan["sheets_doc"]
    doc = None if source_doc is None else _inherit_refs_doc(source_doc, os.path.join(root, "refs"), names, sheets,
                                                             with_refs=plan["refs_doc"] is not None)
    if doc is not None and (plan["refs_doc"] is not None or doc["sheets"]):
        try:
            drefs.validate_refs(doc)
            store.write_json_atomic(os.path.join(tmp, drefs.REFS_NAME), doc)
            inherited["groups"] = len(doc.get("groups") or [])
        except ValueError:
            notes.append("부모의 레퍼런스 연결을 새 라운드 꼴로 옮기지 못해 역할·그룹은 승계하지 않았습니다")
    if plan["style"] is not None:
        os.mkdir(os.path.join(tmp, "specs"))
        store.write_json_atomic(os.path.join(tmp, "specs", "_project.json"), {dprompt.V2_STYLE_KEY: plan["style"]})
        inherited["style"] = True
    if plan["glossary"]:
        shutil.copyfile(plan["glossary"], os.path.join(tmp, "glossary.json"))
    if opts["auto_full"]:
        W, H = state["canvas"]

        def fill(lay):
            lay.update({"schema": store.LAYOUT_SCHEMA, "canvas": [W, H],
                        "psd": {"path": None, "fingerprint": None, "crop_group": None, "at": time.strftime("%Y-%m-%d %H:%M:%S"), "crops": []},
                        "crops": [{"id": store.new_layout_id(store.FULL_NAME, []), "name": store.FULL_NAME,
                                   "rect": store.check_layout_rect([0, 0, W, H], [W, H], is_full=True),
                                   "targets": [{"tid": "A", "text": store.FULL_TARGET, "box": None}],
                                   "psd_name": None, "note": "", "is_full": True}]})

        store.update_layout(tmp, fill, expect_rev=None, create=True)
        inherited["auto_full"] = True
    before = store.read_round_meta(parent)
    lineage = store.check_round_meta({
        "schema": store.ROUND_META_SCHEMA, "round": (before["round"] + 1) if before else 2, "source_type": opts["source_type"],
        "parent_key": store.root_key(parent), "parent_name": os.path.basename(parent), "parent_rev": state["parent_rev"],
        "parent_composite_sig": state["parent_sig"],
        "parent_export_hash": state["parent_export"] if isinstance(state["parent_export"], str) and _HASH_RE.fullmatch(state["parent_export"]) else None,
        "base_sha": state["base_sha"], "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "inherited": {k: inherited[k] for k in ("refs", "groups", "sheets", "style")}})
    store.write_json_atomic(os.path.join(tmp, store.ROUND_META_NAME), lineage)
    with open(os.path.join(tmp, store.MANIFEST_NAME), "x", encoding="utf-8") as f:
        json.dump(store.new_manifest(name), f, ensure_ascii=False, indent=2)
    with board._project_account_lock(root), store.manifest_lock(root):
        os.makedirs(os.path.dirname(root), exist_ok=True)
        if os.path.lexists(root):
            raise _reject(409, "같은 이름의 프로젝트가 있습니다 — 다른 이름을 써 주세요", "name_exists")
        if board._project_title_taken(name):
            raise _reject(409, "다른 프로젝트(보관함 포함)가 이 이름을 표시 이름으로 쓰고 있습니다 — 다른 이름을 써 주세요", "name_exists")
        board._project_new_rename(tmp, root)
        state["moved"] = True
        settings = pl.defaults(root)
        settings["import"].update(psd_path=os.path.join(root, target), refs_dir=os.path.join(root, "refs"))
        settings["export"]["filename_prefix"] = name
        fallback = {}
        if plan["settings"] is not None:
            fallback = {"prepare": settings["prepare"], "export": settings["export"]}
            settings["prepare"] = plan["settings"]["prepare"]
            settings["export"] = dict(plan["settings"]["export"], filename_prefix=name, subfolder="")
            inherited["settings"] = True
        rev = 0
        for section in ("import", "prepare", "export"):
            try:
                rev = pl.update(root, rev, section, settings[section])["rev"]
            except pl.PipelineConflict:
                raise
            except ValueError:
                if section not in fallback:
                    raise
                notes.append(f"부모의 실행 설정({section})이 지금 규칙에 맞지 않아 기본값으로 시작합니다")
                inherited["settings"] = False
                rev = pl.update(root, rev, section, fallback[section])["rev"]
        pl.confirm_only(root, rev, [s for s in pl.SECTIONS if s not in ("import", "prepare", "export")])
        key = store.register_root(root)
        board._ensure_pref(key, root)
    logger.info("%s 다음 라운드 %s → %s (round %d, %s)", _TAG, lineage["parent_key"], key, lineage["round"], opts["source_type"])
    return {"ok": True, "key": key, "name": name, "round": lineage["round"], "round_info": board.round_info(root),
            "inherited": inherited, "notes": notes}


async def _limited(fn, *args):
    """무거운 디코드·합성은 새 프로젝트와 같은 자리 수(board._PROJECT_NEW_SLOTS) 안에서 — 자리 대기는 이벤트 루프에서 한다."""
    acquired = False
    if board.server_mode():
        while not board._PROJECT_NEW_SLOTS.acquire(blocking=False):
            await asyncio.sleep(0.2)
        acquired = True
    try:
        return await board._project_new_thread(fn, *args)
    finally:
        if acquired:
            board._PROJECT_NEW_SLOTS.release()


async def _round_request(request, runner, max_upload: int) -> dict:
    upload = board.is_octet_stream(request)
    data = dict(request.query) if upload else await board._body(request)
    opts = _round_options(data, upload)
    parent = board._root_param(data.get("root"))
    if opts["auto_full"] and not board._full_edit_enabled(request):
        raise _reject(400, "전체 화면 크롭 자동 추가(auto_full)는 전체 편집 기능이 켜진 서버에서만 쓸 수 있습니다", "full_edit_off")
    if upload and request.content_length is not None and request.content_length > max_upload:
        raise _reject(413, _too_large(max_upload), "too_large")
    checked = await board._project_new_thread(_round_check, opts, parent, runner, (request.content_length or 0) if upload else 0)
    # 여기부터는 임시 폴더가 생긴다 — 폴더를 만든 뒤 상태를 받을 때까지 await 가 없다(취소돼도 아래 finally 가 정리한다)
    os.makedirs(checked["tmp_parent"], exist_ok=True)
    tmp = os.path.join(checked["tmp_parent"], secrets.token_hex(16))
    os.mkdir(tmp)
    state = {"name": checked["name"], "root": checked["root"], "adopt": False, "source": None, "filename": opts["filename"], "tmp": tmp,
             "moved": False, "created": [], "dirs": [], "notes": [], "parent": parent, "opts": opts, "plan": checked["plan"]}
    success = False
    try:
        part = None
        if upload:
            try:
                part = await board.recv_upload(request, tmp, limit=max_upload, too_large=_too_large(max_upload))
            except board._Reject as e:
                if "reason" in e.extra:
                    raise
                raise _reject(e.status, e.message, "too_large" if e.status == 413 else "bad_request") from None
        target = await _limited(_round_target, state, part)
        result = await board._project_new_thread(_round_finish, state, target)
        success = True
        return result
    finally:
        try:
            await asyncio.shield(asyncio.to_thread(board._project_new_cleanup, state, success))
        except Exception:
            logger.exception("%s 다음 라운드 정리 중 오류", _TAG)


# ══════════════════════════════════════════════════════════════════════
# 라우트
# ══════════════════════════════════════════════════════════════════════
def routes(runner, *, max_upload: int = MAX_REIMPORT_UPLOAD) -> tuple:
    """서버 진입점이 플래그가 켜졌을 때만 등록하는 (메서드, 경로, 핸들러) 목록. runner = 작업 큐(부모 실행 중 판정)."""

    def enabled(request) -> None:
        if not board._psd_reimport_enabled(request):  # 라우트는 켜진 서버에만 있지만, 앱 설정이 꺼졌으면 없는 것으로
            raise board._Reject(404, "Not Found")

    @board._guard
    async def exports_get(request):
        enabled(request)
        root = board._root_param(request.query.get("root"))
        return board._json(await asyncio.to_thread(_exports, root))

    @board._guard
    async def preview_post(request):
        enabled(request)
        return board._json(await _preview(request, max_upload))

    @board._guard
    async def apply_post(request):
        enabled(request)
        data = await board._body(request, limit=4 * 1024 * 1024)
        root, token = _token_body(data, {"root", "token", "seen"})
        if not isinstance(data.get("seen"), dict):
            raise _reject(400, "seen 은 [미리 보기]에서 받은 값이어야 합니다", "bad_request")
        return board._json(await board._project_new_thread(_apply, root, token, data["seen"]))

    @board._guard
    async def cancel_post(request):
        enabled(request)
        data = await board._body(request)
        root, token = _token_body(data, {"root", "token"})
        return board._json(await asyncio.to_thread(_cancel, root, token))

    @board._guard
    async def round_post(request):
        enabled(request)
        lock = board._project_new_lock()
        if not lock.acquire(blocking=False):
            raise _reject(409, "다른 프로젝트를 만드는 중입니다 — 끝난 뒤 다시 시도하세요", "busy")
        try:
            return board._json(await _round_request(request, runner, max_upload))
        except board._Reject:
            raise
        except FileExistsError:
            logger.exception("%s 다음 라운드 파일 이름 충돌", _TAG)
            raise _reject(409, "같은 이름의 프로젝트 또는 파일이 있습니다 — 목록을 새로고침하세요", "name_exists") from None
        except MemoryError:
            logger.exception("%s 다음 라운드 메모리 부족", _TAG)
            raise _reject(503, "그림이 커서 메모리가 부족합니다 — 잠시 뒤 다시 시도하세요", "memory") from None
        except OSError:
            logger.exception("%s 다음 라운드 파일 작업 실패", _TAG)
            raise board._Reject(500, "파일을 쓰지 못했습니다 — 디스크 공간·다른 프로그램의 잠금 확인") from None
        except Exception:
            logger.exception("%s 다음 라운드 만들기 실패", _TAG)
            raise _reject(400, "다음 라운드를 만들 수 없습니다 — 그림 형식과 폴더 접근 권한을 확인하세요", "bad_request") from None
        finally:
            lock.release()

    api = board.API
    return (("GET", api + "/psd/reimport/exports", exports_get), ("POST", api + "/psd/reimport/preview", preview_post),
            ("POST", api + "/psd/reimport/apply", apply_post), ("POST", api + "/psd/reimport/cancel", cancel_post),
            ("POST", api + "/projects/round", round_post))
