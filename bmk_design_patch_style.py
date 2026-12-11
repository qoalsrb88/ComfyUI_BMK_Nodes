"""서버 모드의 프로젝트 화풍(Wave 1 묶음 1-B): specs/_project.json 의 _v2_style 을 읽고, 직접 고치고, 레퍼런스 그림에서 뽑는다.

- 저장 자리와 읽기 도우미의 정본은 bmk_design_patch_prompt(V2_STYLE_KEY · STYLE_EXTRACTOR · v2_style_of · project_style_note · style_v) —
  반영·생성 쪽(로컬판 공용)은 그쪽만 쓰고 이 모듈을 import 하지 않는다.
- 같은 파일의 최상위 style_note(로컬판 Spec Draft 의 값)는 읽지도 쓰지도 않는다.
- 라우트는 서버 설정 smart_refs 가 켜진 앱에만 붙는다(bmk_design_patch_server.make_app) — 꺼진 서버에서는 404 다.
"""

import asyncio
import base64
import hashlib
import io
import json
import logging
import os
import threading
import time
import unicodedata
from datetime import datetime, timezone

from PIL import Image

try:
    from . import bmk_design_patch_assist as assist
    from . import bmk_design_patch_board as board
    from . import bmk_design_patch_cropgen as cropgen
    from . import bmk_design_patch_forge as forge
    from . import bmk_design_patch_prompt as dprompt
    from . import bmk_design_patch_refs as drefs
    from . import bmk_design_patch_runner as backend
    from . import bmk_design_patch_store as store
except ImportError:
    import bmk_design_patch_assist as assist
    import bmk_design_patch_board as board
    import bmk_design_patch_cropgen as cropgen
    import bmk_design_patch_forge as forge
    import bmk_design_patch_prompt as dprompt
    import bmk_design_patch_refs as drefs
    import bmk_design_patch_runner as backend
    import bmk_design_patch_store as store


STYLE_SYSTEM = ("Analyze ONLY the rendering finish of this image: line art weight/color, shading style, brushstroke/paint texture, "
                "material rendering, and color grading finish. Do NOT mention characters, outfits, equipment, poses, anatomy, "
                "composition, background, objects, or light source direction. Return ONLY a JSON object with `style_note_en` "
                "(concise English noun-phrase style description, <= 240 chars, lowercase comma-separated phrases) and "
                "`summary_ko` (1 Korean sentence <= 100 chars).")
STYLE_REQUEST = "Describe the rendering finish of the attached image as instructed."
_STALE = "프로젝트 설정이 다른 곳에서 바뀌었습니다 — 다시 읽어 주세요."
_TIMEOUT = "화풍 추출 시간이 초과되었습니다."
_ENCODING_ERROR = "프로젝트 스펙에 저장할 수 없는 문자가 있습니다 — 파일을 확인해 주세요."
_LOGGER = logging.getLogger(__name__)


class _SaveError(board._Reject):
    def __init__(self):
        super().__init__(500, "화풍을 저장하지 못했습니다 — 잠시 뒤 다시 시도해 주세요.")


class _DeadlineExpired(Exception):
    """추출 요청 전체에 주어진 시간이 지났다."""


def _note(value, token, *, empty_ok=False):
    if not isinstance(value, str):
        raise ValueError("화풍 글은 문자열이어야 합니다")
    text = value.strip()
    if empty_ok and not text:
        return text
    problem = dprompt.style_note_problem(text)
    if problem:
        raise ValueError(problem)
    if token and token in text:
        raise ValueError("화풍 글에 비공개 데이터가 있습니다")
    return text


def _display_summary(value, token):
    if not isinstance(value, str) or "data:image/" in value.lower():
        return ""
    lines = value.splitlines()
    # 한 줄 안의 토큰은 display가 가린다. 줄 사이에서 이어지는 토큰은 두 조각 모두 내보내지 않는다.
    if token and len(lines) > 1 and token in "".join(line.replace(token, "\n") for line in lines):
        return ""
    return forge.display(" ".join(lines), token, size=400)


def _output_style(text, token):
    try:
        data = json.loads(text)
    except (TypeError, ValueError, RecursionError):
        raise ValueError("화풍 추출 결과가 JSON 객체가 아닙니다.") from None
    if not isinstance(data, dict) or not all(isinstance(data.get(k), str) for k in ("style_note_en", "summary_ko")):
        raise ValueError("화풍 추출 결과에 style_note_en·summary_ko 문자열이 필요합니다.")
    note = _note(data["style_note_en"], token)
    return note, _display_summary(data["summary_ko"], token)


def _ref_path(root, name):
    manifest = store.load_manifest(root)
    if name == "__base__":
        if not manifest.get("base"):
            raise board._Reject(404, "프로젝트 원화가 없습니다.")
        path = store.resolve_path(root, manifest["base"])
    else:
        drefs.check_ref_name(name)
        folder = board._refs_dir(manifest)
        if not board._refs_dir_ok(folder):
            raise board._Reject(404, "레퍼런스 폴더가 없습니다.")
        path = os.path.join(folder, name)
    if not os.path.isfile(path):
        raise board._Reject(404, "그림 파일이 없습니다.")
    return path


def _source(root, name):
    path = _ref_path(root, name)
    try:
        with open(path, "rb") as f:
            raw = f.read()
    except FileNotFoundError:
        raise board._Reject(404, "그림 파일이 없습니다.") from None
    except OSError:
        raise board._Reject(422, "그림 파일을 읽지 못했습니다.") from None
    # 파일이 교체되어도 캐시 지문과 Forge 가 보는 픽셀은 같은 바이트에서 얻는다.
    return raw, hashlib.sha256(raw).hexdigest()


def _image(raw, name):
    try:
        with Image.open(io.BytesIO(raw)) as source:
            rgb = dprompt.flatten_canvas(source)[0] if name == "__base__" else dprompt.flatten_ref(source)
        picture = Image.fromarray(rgb)
        picture.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
        encoded = io.BytesIO()
        picture.save(encoded, format="JPEG", quality=85)
    except (OSError, ValueError, SyntaxError, EOFError, Image.DecompressionBombError):
        raise board._Reject(422, "그림을 열거나 변환하지 못했습니다.") from None
    return "data:image/jpeg;base64," + base64.b64encode(encoded.getvalue()).decode("ascii")


def _seen(root):
    vlm = board._vlm()
    return vlm._spec_seen(vlm._spec_path(root, vlm.PROJECT_SPEC_ID))


def _project(root):
    vlm = board._vlm()
    try:
        project, error = vlm._load_spec(root, vlm.PROJECT_SPEC_ID)
    except RecursionError:
        raise board._Reject(422, "프로젝트 설정의 JSON 중첩을 읽지 못했습니다.") from None
    if error:
        raise board._Reject(422, error)
    return project


def _view(root):
    with store.manifest_lock(root):
        seen = _seen(root)
        project = _project(root)
        style = dprompt.v2_style_of(project) or {}
        view = {"ok": True, "seen": seen, "active": dprompt.project_style_note(project) is not None}
        for key in ("style_note_en", "summary_ko", "source", "ref_file", "written_at"):
            value = style.get(key)
            view[key] = value if isinstance(value, str) else ("" if key in ("style_note_en", "summary_ko") else None)
        stale = False
        if view["active"] and view["source"] == "vlm" and view["ref_file"] and style.get("ref_sha"):
            try:
                with open(_ref_path(root, view["ref_file"]), "rb") as f:
                    stale = hashlib.file_digest(f, "sha256").hexdigest() != style["ref_sha"]
            except (ValueError, OSError, board._Reject):
                stale = True
        for key, value in view.items():
            if isinstance(value, str):
                view[key] = "".join(c for c in value if unicodedata.category(c) != "Cs")
        return {**view, "stale_ref": stale}


def _check_seen(root, seen):
    if _seen(root) != seen:
        raise board._Reject(409, _STALE, reason="stale", style=_view(root))


def _empty_style():
    return {"active": False, "style_note_en": "", "summary_ko": "", "source": None,
            "ref_file": None, "ref_sha": None, "extractor": None, "written_at": None, "cache": {}}


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _edited(previous, data):
    current = {**_empty_style(), **previous}
    updated = current.copy()
    note = data.get("style_note_en")
    if note == "":
        if data.get("active"):
            raise board._Reject(400, "빈 화풍 글은 켤 수 없습니다.")
        updated.update(active=False, style_note_en="", summary_ko="", source=None, ref_file=None, ref_sha=None, extractor=None)
        if updated != current:
            updated["written_at"] = _now()
    elif note is not None and note != current["style_note_en"]:
        updated.update(active=data.get("active", True), style_note_en=note, summary_ko=data.get("summary_ko", ""),
                       source="manual", ref_file=None, ref_sha=None, extractor=None, written_at=_now())
    else:
        updated.update({k: data[k] for k in ("active", "summary_ko") if k in data})
        if data.get("active") and dprompt.project_style_note({dprompt.V2_STYLE_KEY: updated}) is None:
            raise board._Reject(400, "켤 수 있는 화풍 글이 없습니다.", reason="no_style")
    return None if board._vlm()._eq(updated, current) else updated


def _cache(style):
    cache = style.get("cache")
    return cache if isinstance(cache, dict) else {}


def _cached(style, sha, token):
    entry = _cache(style).get(sha)
    if not isinstance(entry, dict) or entry.get("extractor") != dprompt.STYLE_EXTRACTOR:
        return None
    try:
        note = _note(entry.get("style_note_en"), token)
    except ValueError:
        return None
    return note, _display_summary(entry.get("summary_ko"), token)


def _extracted(previous, name, sha, note, summary, cached):
    stamp = _now()
    cache = _cache(previous).copy()
    old = cache.pop(sha, None)
    if cached and isinstance(old, dict):
        cache[sha] = {**old, "summary_ko": summary}
    else:
        cache[sha] = {"style_note_en": note, "summary_ko": summary, "extractor": dprompt.STYLE_EXTRACTOR, "written_at": stamp}
    while len(cache) > dprompt.STYLE_CACHE_MAX:
        del cache[next(iter(cache))]
    return {"active": True, "style_note_en": note, "summary_ko": summary, "source": "vlm", "ref_file": name,
            "ref_sha": sha, "extractor": dprompt.STYLE_EXTRACTOR, "written_at": stamp, "cache": cache}


def _save(root, seen, change, before_commit=None):
    """화풍을 저장하고 GET /style 과 같은 조회 + rewrite_needed(이번 저장으로 다시 작성 대상이 된 AI 작성 영역 수 — D828:
    바뀐 것이 없어 쓰지 않은 저장은 0, 세지 못하면 null)를 돌려준다."""
    vlm = board._vlm()
    rewrite = [0]

    def decide(cur):
        _check_seen(root, seen)
        style = change(dprompt.v2_style_of(cur) or {})
        updated = None
        if style is not None:
            updated = {}
            key = dprompt.V2_STYLE_KEY
            for field, value in (cur or {}).items():
                if field == "_draft" and key not in cur:
                    updated[key] = style
                updated[field] = value
            updated[key] = style
            if not vlm._eq(updated, cur if cur is not None else {}):  # write_spec 이 쓰지 않는 조건과 같다 — 쓰지 않으면 0
                rewrite[0] = cropgen.rewrite_needed(root, cur, updated)
        if before_commit:
            before_commit()
        return vlm.MergeResult(updated, updated is not None and updated != cur, [], False, False, [])

    with store.manifest_lock(root):
        try:
            vlm.write_spec(root, vlm.PROJECT_SPEC_ID, decide)
        except UnicodeEncodeError:
            raise board._Reject(422, _ENCODING_ERROR) from None
        except (ValueError, RecursionError) as exc:
            raise board._Reject(422, str(exc)) from None
        return {**_view(root), "rewrite_needed": rewrite[0]}


def _prepare(root, seen, name, force, token):
    with store.manifest_lock(root):
        _check_seen(root, seen)
        project = _project(root) or {}
        style = dprompt.v2_style_of(project) or {}
    raw, sha = _source(root, name)
    entry = None if force else _cached(style, sha, token)
    if entry is None:
        # 새 추출이 교체할 글과 캐시 항목을 반영한 뒤, 남을 문서를 호출 전에 검사한다.
        preview = _extracted(style, name, sha, "", "", cached=False)
        try:
            json.dumps({**project, dprompt.V2_STYLE_KEY: preview}, ensure_ascii=False).encode("utf-8")
        except UnicodeEncodeError:
            raise board._Reject(422, _ENCODING_ERROR) from None
    return raw, sha, entry


async def _params(request, required, optional):
    data = await board._body(request)
    unknown = data.keys() - {*required, *optional}
    if unknown:
        raise board._Reject(400, "모르는 키: " + ", ".join(sorted(unknown)))
    for key in required:
        if not isinstance(data.get(key), str):
            raise board._Reject(400, f"{key}는 필수 문자열입니다")
    return data


def routes(accounts=None, *, limit: tuple | None = None, model: str | None = None, timeout: float = 90.0,
           clock=time.monotonic) -> tuple:
    """GET /style · POST /style · POST /style/describe 의 (method, path, handler) 목록.
    accounts = 이 앱의 Forge 계정(없으면 None — 읽기·직접 편집만 되고 추출은 409 no_backend), limit = 작성 라우트 처리기의 limit
    (bmk_design_patch_assist.limiter() 의 결과 — 지시문 작성과 한도를 나눠 쓴다 · None 이면 이 라우트만의 한도), model = 작성 모델(None = Forge 기본)."""
    reserve, release = limit if limit is not None else assist.limiter(clock=clock)

    def session_token(scope):
        return accounts.context(scope)["token_of"]() if accounts is not None and scope is not None else None

    @board._guard
    async def get_style(request):
        root = await asyncio.to_thread(board._root_param, request.query.get("root"))
        return board._json(await asyncio.to_thread(_view, root))

    @board._guard
    async def edit_style(request):
        fields = {"active", "style_note_en", "summary_ko"}
        data = await _params(request, ("root", "seen"), fields)
        root = await asyncio.to_thread(board._root_param, data["root"])
        if not fields.intersection(data):
            raise board._Reject(400, "바꿀 화풍 항목이 필요합니다.")
        if type(data.get("active", False)) is not bool:
            raise board._Reject(400, "active는 true/false여야 합니다")
        if "style_note_en" in data:
            data["style_note_en"] = _note(data["style_note_en"], session_token(board.current_scope()), empty_ok=True)
        if "summary_ko" in data:
            summary = data["summary_ko"]
            if isinstance(summary, str) and any(unicodedata.category(c) == "Cs" for c in summary):
                raise board._Reject(400, "화풍 요약에 잘못된 유니코드 문자가 있습니다.")
            problem = dprompt.text_problem(summary, 400, "화풍 요약")
            if problem:
                raise board._Reject(400, problem)
            if "\n" in summary or "\r" in summary or "data:image/" in summary.lower():
                raise board._Reject(400, "화풍 요약에 줄바꿈이나 그림 데이터가 있습니다.")
        try:
            view = await asyncio.to_thread(_save, root, data["seen"], lambda prev: _edited(prev, data))
        except OSError:
            raise _SaveError() from None
        return board._json(view)

    async def save_description(root, data, sha, pair, cached, check):
        def change(previous):
            return _extracted(previous, data["ref_file"], sha, *pair, cached)

        try:
            view = await asyncio.to_thread(_save, root, data["seen"], change, check)
        except OSError:
            raise _SaveError() from None
        return {**view, "status": "written", "cached": cached, "forge_calls": 0 if cached else 1}

    async def write(root, scope, data, raw, sha, deadline, connected):
        calls = 0
        token = None

        def remaining():
            seconds = deadline - clock()
            if seconds <= 0:
                raise _DeadlineExpired
            return seconds

        def before_commit():
            connected()
            remaining()

        def failed(reason, error):
            message = "" if "data:image/" in error.lower() else board.public_error(forge.display(error, token, size=400))
            return {"ok": True, "status": "failed", "reason": reason, "error": message,
                    "seen": data["seen"], "cached": False, "forge_calls": calls}

        try:
            seconds = remaining()
            await asyncio.wait_for(accounts.ensure_access(scope), seconds)
            ctx = accounts.context(scope)
            token = ctx["token_of"]()
            if token is None:
                raise assist._access_error(forge.ForgeError("unauthorized"))
            seconds = remaining()
            image = await asyncio.wait_for(asyncio.to_thread(_image, raw, data["ref_file"]), seconds)
            connected()
            seconds = remaining()
            calls = 1
            response = await asyncio.wait_for(ctx["client"].prompt_assist(
                token, system=STYLE_SYSTEM, prompt=STYLE_REQUEST, image=image, model=model, timeout=seconds), seconds)
            remaining()
        except forge.ForgeError as exc:
            if token is not None and exc.reason == "unauthorized":
                ctx["reject_token"](token)
            if exc.kind == "timeout":
                return failed("timeout", _TIMEOUT)
            raise assist._access_error(exc) from None
        except (_DeadlineExpired, asyncio.TimeoutError):
            return failed("timeout", _TIMEOUT)
        if not response["ok"]:
            return failed("writer", response["error"])
        try:
            pair = _output_style(response["text"], token)
        except ValueError as exc:
            return failed("bad_output", str(exc))
        try:
            return await save_description(root, data, sha, pair, False, before_commit)
        except _DeadlineExpired:
            return failed("timeout", _TIMEOUT)

    @board._guard
    async def describe(request):
        started = clock()
        result = "failed"
        reserved = None
        cancelled = threading.Event()

        def connected():
            transport = request.transport
            if cancelled.is_set() or transport is None or transport.is_closing() is True:
                raise asyncio.CancelledError

        try:
            scope = board.current_scope()
            if scope is None:
                raise board._Reject(401, board.NO_SESSION, reason="no_session")
            data = await _params(request, ("root", "seen", "ref_file"), ("force",))
            if type(data.get("force", False)) is not bool:
                raise board._Reject(400, "force는 true/false여야 합니다")
            root = await asyncio.to_thread(board._root_param, data["root"])
            if accounts is None or await asyncio.to_thread(backend.backend_name, root) != backend.BACKEND_FORGE:
                raise board._Reject(409, "Forge 생성 백엔드가 연결되지 않았습니다.", reason="no_backend")
            raw, sha, entry = await asyncio.to_thread(_prepare, root, data["seen"], data["ref_file"], data.get("force"),
                                                      session_token(scope))
            if entry is not None:
                payload = await save_description(root, data, sha, entry, True, connected)
            else:
                key = (scope["org"], scope["account"])
                retry = reserve(key)
                if retry is not None:
                    result = "rate_limited"
                    response = board._json({"error": board.public_error("프롬프트 작성 횟수가 많습니다 — 잠시 뒤 다시 시도해 주세요."),
                                            "reason": result}, status=429)
                    response.headers["Retry-After"] = str(retry)
                    return response
                reserved = key
                payload = await write(root, scope, data, raw, sha, started + timeout, connected)
            result = payload["status"]
            return board._json(payload)
        except asyncio.CancelledError:
            result = "cancelled"
            raise
        except _SaveError:
            result = "io_error"
            raise
        except board._Reject as exc:
            result = exc.extra.get("reason", "rejected")
            raise
        finally:
            cancelled.set()
            if reserved is not None:
                release(reserved)
            _LOGGER.info("POST /style/describe %s %.3fs", result, clock() - started)

    return (("GET", board.API + "/style", get_style), ("POST", board.API + "/style", edit_style),
            ("POST", board.API + "/style/describe", describe))
