"""Design Patch Studio — Forge 생성 백엔드(서버 모드 F2). bmk_design_patch_runner 의 백엔드 계약(name · check() ·
async request(job, input_paths, call_id) · async download(url, ctx))을 Forge 잡(제출 → 폴링 → 내려받기)으로 구현한다.

로컬판(ComfyUI 안)은 이 모듈을 import 하지 않는다 — runner.make_backend 가 서버 모드 + forge 일 때만 늦게 부른다.
유료 실행 함수(runner._billable 등)의 본문은 바꾸지 않는다. Forge 고유 기록은 원장 파일이 아니라 사이드카에 둔다:

  cands/<cell_key>/r<rep>.forge.json   {"schema": "dp-forge/1", "requests": [{"id", "attempt", "state", "job_id"?, "time",
                                         "inputs_reduced"?: [{"index", "from": [w, h], "to": [w, h]}…]}…],
                                         "job_id", "result_ids", "prompt_changed": [슬롯별 bool], "prompt_used": [슬롯별 글 또는 null]}
  cands/_forge.json                    {"schema": "dp-forge-project/1", "nonce": 12hex}   (프로젝트마다 한 번, 배타 생성)

원장 resp.json 의 data[].url 에는 실제 주소 대신 불투명 주소 `forge-job:<job_id>/<slot>` 만 적힌다. 제출 응답을 받으면 폴링
전에 resp.json(영수증)을 써서, 그 뒤 무엇으로 끊겨도 기존 「다운로드만 다시」(recover)가 download() 로 이어받게 한다.
토큰·조직 이름·Forge 주소는 디스크·로그·예외 문구에 싣지 않는다. request()·download() 는 runner.CallError 와 인터럽트
말고는 어떤 예외도 내보내지 않는다.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import math
import os
import re
import secrets
import tempfile
import threading
import time
import unicodedata
from datetime import datetime

from PIL import Image

try:
    from . import bmk_design_patch_runner as runner
    from . import bmk_design_patch_models as models
    from .bmk_design_patch_forge import ForgeError, MEDIA_LIMIT
except ImportError:
    import bmk_design_patch_runner as runner
    import bmk_design_patch_models as models
    from bmk_design_patch_forge import ForgeError, MEDIA_LIMIT

CHECKPOINTS = {
    "gpt-image-2.5-sunburst": "gpt_image_25_sunburst",
    "gpt-image-2.5-flare": "gpt_image_25_flare",
    "gpt-image-2.6-sunburst": "gpt_image_26_sunburst",
    "gpt-image-2.6-flare": "gpt_image_26_flare",
}
MAX_INPUTS = 16
URL_SCHEME = "forge-job:"
SIDECAR_SCHEMA = "dp-forge/1"
POLL_FAST, POLL_SLOW, POLL_SLOW_AFTER = 3.0, 5.0, 30.0
DEADLINE_GRACE, DEADLINE_DEFAULT = 150.0, 1500.0
AUTH_WAIT = 90.0
SUBMIT_RETRY_DELAY = 0.25
_CALL_ID = re.compile(r"([0-9a-f]{24})_r(\d+)")
_JOB_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
_REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
_PRIVATE_TEXT = re.compile(r"://|data:|\\|[a-z0-9_.-]+:\d+|(?:\d{1,3}\.){3}\d{1,3}|::|(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}", re.I)
# 주소와 UTF-8로 쓸 수 없는 서로게이트는 원문 전체에서 검사한 뒤 저장 길이를 제한한다.
_UNRECORDABLE_PROMPT = re.compile(r"://|data:|[\ud800-\udfff]", re.I)
_LOCK = threading.Lock()
_PROGRESS = {}
CATALOG_TTL = 600.0
CATALOG_PREVIEW_TTL = 60.0
_CATALOG_LOCK = threading.Lock()
_CATALOG = {}
_CATALOG_FAILED = {}
_CATALOG_UNREADABLE = "Forge 의 모델 목록을 읽지 못했습니다 — 잠시 뒤 다시 시도해 주세요."
_OVERLOADED = "Forge 가 요청을 받지 못하고 있습니다 — 새 생성 요청을 멈췄습니다. 잠시 뒤 다시 실행해 주세요."
_INPUT_ERROR = "요청 크기·옵션을 Forge 가 받지 않았습니다 — 반영을 다시 실행해 주세요."
_INPUT_ERRORS = {
    "seedream": ("Seedream 크기는", "Seedream 배경 옵션이 올바르지 않습니다",
                 "Seedream 이미지 생성·편집에는 프롬프트를 입력해 주세요"),
    "ideogram": ("Ideogram 프롬프트는 1~10000자여야 합니다", "Ideogram은 원본 포함 입력 최대 5장",
                 "Ideogram 출력 수는 1~8장이어야 합니다", "Ideogram이 입력을 거절했습니다",
                 "지원하지 않는 이미지 파일 형식입니다", "입력 이미지를 읽을 수 없습니다"),
    "gemini": (),
}


def parse_catalog(data) -> dict:
    if not isinstance(data, dict) or not isinstance(data.get("models"), list):
        raise ForgeError("unreachable", kind="format")
    result = {}
    by_id = []
    for row in data["models"]:
        if not isinstance(row, dict):
            continue
        identifier = row.get("id")
        if not isinstance(identifier, str) or not identifier.strip():
            identifier = None
        checkpoint = row.get("checkpoint")
        if not isinstance(checkpoint, str) or not checkpoint.strip():
            checkpoint = identifier
        if checkpoint is None:
            continue
        limit = row.get("max_input_images")
        limit = limit if type(limit) is int and limit > 0 else None
        result[checkpoint] = limit
        if identifier is not None:
            by_id.append((identifier, limit))
    # 생성 서버는 요청의 checkpoint 를 모델 id 로도 찾는다 — 행의 checkpoint 가 파일 경로인 모델(업스케일 등)을
    # id 로 부를 수 있게 id 도 키로 싣는다. 위에서 정해진 키와 값은 바꾸지 않는다(같은 이름이면 checkpoint 쪽이 남는다).
    for identifier, limit in by_id:
        result.setdefault(identifier, limit)
    return result


async def read_catalog(client, token) -> dict:
    return parse_catalog(await client._json("GET", "/api/image/templates", token, call="GET /api/image/templates"))


def cached_catalog(key, *, max_age=CATALOG_TTL, failure_max_age=None) -> dict | None:
    with _CATALOG_LOCK:
        entry = _CATALOG.get(key)
        failed_at = _CATALOG_FAILED.get(key)
        now = time.monotonic()
        if (failed_at is not None and (failure_max_age is None or now - failed_at <= failure_max_age)
                or entry is None or max_age is not None and now - entry[0] > max_age):
            return None
        return entry[1].copy()


def mark_catalog_failed(key):
    with _CATALOG_LOCK:
        _CATALOG_FAILED[key] = time.monotonic()


def clear_catalog_failed(key):
    with _CATALOG_LOCK:
        _CATALOG_FAILED.pop(key, None)


def catalog_failed(key, *, max_age=None) -> bool:
    """실행 안에서는 표지를 유지하고, 미리 보기만 지정한 나이 뒤에 무시한다."""
    with _CATALOG_LOCK:
        failed_at = _CATALOG_FAILED.get(key)
        return failed_at is not None and (max_age is None or time.monotonic() - failed_at <= max_age)


async def ensure_catalog(key, client, token_of, reject_token, *, max_age=CATALOG_TTL, timeout=None,
                         failure_max_age=None) -> dict | None:
    catalog = cached_catalog(key, max_age=max_age, failure_max_age=failure_max_age)
    if catalog is not None:
        return catalog

    async def read():
        token = token_of()
        for attempt in range(2):
            if not token:
                return None
            try:
                return await read_catalog(client, token)
            except ForgeError as exc:
                if exc.reason != "unauthorized" and exc.status != 401:
                    return None
                reject_token(token)
                if attempt == 0:
                    replacement = token_of()
                    if replacement and replacement != token:
                        token = replacement
                        continue
                return None

    try:
        reading = read()
        catalog = await reading if timeout is None else await asyncio.wait_for(reading, timeout)
    except Exception:
        return None
    if catalog is None:
        return None
    with _CATALOG_LOCK:
        _CATALOG[key] = (time.monotonic(), catalog.copy())
        _CATALOG_FAILED.pop(key, None)
    return catalog


def forget_catalog(key=None):
    with _CATALOG_LOCK:
        if key is None:
            _CATALOG.clear()
            _CATALOG_FAILED.clear()
        else:
            _CATALOG.pop(key, None)
            _CATALOG_FAILED.pop(key, None)


def blocked_reason(job: dict) -> str | None:
    """과금 전 판정(계획·승인·제출 공통). 모델 목록은 그 계정이 기억한 것으로 대조한다 — 기억이 있으면 「목록에 없는 모델」을
    막고, 실행 직전 갱신이 실패했다는 표지가 있으면 「목록을 읽지 못했습니다」로 막는다(미리 보기는 60초 동안). 기억도 표지도
    없으면 여기서는 대조하지 않는다 — 제출 직전(ForgeBackend.request)이 목록을 다시 읽고 이 판정을 한 번 더 한다."""
    model = models.get(job.get("model"))
    if model is None:
        return "Forge 에서 지원하지 않는 생성 모델입니다."
    if "@@" in str(job.get("prompt") or ""):
        return "프롬프트의 @@ 표기를 지운 뒤 다시 시도해 주세요."
    ctx = runner.forge_context()
    catalog = None
    key = None
    if ctx is not None:
        if not isinstance(ctx.get("account"), str) or not ctx["account"].strip():
            return "Forge 연결 설정을 확인해 주세요."
        key = (ctx["organization_id"], ctx["account"])
        catalog = cached_catalog(key, max_age=None)
    else:
        try:
            from . import bmk_design_patch_board as board
        except ImportError:
            import bmk_design_patch_board as board
        scope = board.current_scope() if board.server_mode() else None
        if scope is not None:
            key = (scope["org"], scope["account"])
            catalog = cached_catalog(key, max_age=None, failure_max_age=CATALOG_PREVIEW_TTL)
    if key is not None and catalog_failed(key, max_age=None if ctx is not None else CATALOG_PREVIEW_TTL):
        return _CATALOG_UNREADABLE
    limit = model.max_inputs
    if catalog is not None:
        available, why, limit = models.availability(model.name, catalog)
        if not available:
            return why
    if len(job.get("inputs") or []) > limit:
        return f"입력 이미지는 {limit}장까지 보낼 수 있습니다."
    if type(job.get("n")) is not int or not 1 <= job["n"] <= model.max_n:
        return f"{model.label} 은(는) 한 번에 {model.max_n}장까지 생성합니다."
    if model.kind != "gpt":
        if not model.qualities and job.get("quality") != models.FIXED_QUALITY:
            return "생성 품질 기록이 잘못되었습니다 — 반영을 다시 실행해 주세요."
        why = models.quality_problem(model.name, job.get("quality"))
        if why:
            # 잘못된 값 자체에는 토큰·주소가 들어 있을 수 있다.
            return f"{model.label} 의 품질 설정이 잘못되었습니다 — 반영을 다시 실행해 주세요."
    why = models.opts_problem(model.name, job.get("opts"))
    return why or models.size_problem(model.name, job.get("size"), job.get("opts"))


def _png_within(path, max_pixels: int, strict: bool = False):
    """입력 파일(경로 또는 읽을 수 있는 버퍼) → RGB 로 바꾸고 화소 상한을 넘을 때만 줄인 PNG → (바이트, 보낸 크기 (w, h)).
    한 변이 1px 로 고정되는 아주 긴 그림은 줄인 뒤에도 상한을 넘을 수 있다(지금까지의 동작 — 기존 모델의 바이트를 지키려고 그대로 둔다).
    strict 를 주면 그때 긴 변을 더 줄여 상한을 반드시 지킨다(입력 상한이 따로 있는 모델과 입력 예산 가드가 쓴다 — 가드는 줄였는데
    그대로면 끝나지 않는다)."""
    if hasattr(path, "seek"):
        path.seek(0)
    with Image.open(path) as source:
        im = source.convert("RGB")
    if im.width * im.height > max_pixels:
        scale = math.sqrt(max_pixels / (im.width * im.height))
        w, h = max(1, int(im.width * scale)), max(1, int(im.height * scale))
        if strict and w * h > max_pixels:
            w, h = (max(1, max_pixels // h), h) if w >= h else (w, max(1, max_pixels // w))
        im = im.resize((w, h), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return buf.getvalue(), im.size


def encode_inputs(input_paths: list[str], model: str | None = None, reduced: list | None = None) -> list[bytes]:
    """입력 파일 → PNG 바이트(순서 유지). RGB 변환 → 총 픽셀이 그 모델의 입력 상한(기본 2048²)을 넘을 때만 축소. torch 를 쓰지 않는다.

    model 을 주지 않으면 상한은 runner.MAX_INPUT_PIXELS 다. 표의 입력 상한이 기본값이고 입력 예산이 없는 모델(KV-1 전의 모델 전부)은
    model 을 주어도 바이트가 같다. 입력 상한이 따로 있는 모델은 한 변이 1px 로 고정되는 아주 긴 그림도 그 상한 안으로 줄인다. 입력 예산이 있는 모델(models.input_budget)은 인코딩한 합계가 예산을 넘으면 큰 입력부터 한 단계씩
    더 줄인다 — 고르는 순서와 바닥(2048²)은 models.shrink_pick·shrink_target 이 정한다. 예산 때문에 더 줄인 입력은 reduced(주었을 때)에
    {"index", "from": [w, h], "to": [w, h]}(from = 입력 상한만 적용한 크기)로 적는다.
    첫 입력을 요청 크기로 맞춰 보내는 모델(models.first_input_sized)은 예산을 넘어도 첫 입력을 줄이지 않는다(shrink_pick 이 고르지 않는다)."""
    cap = models.input_pixel_cap(model) if model is not None else runner.MAX_INPUT_PIXELS
    own_cap = model is not None and cap != models.INPUT_PIXELS  # 입력 상한이 따로 있는 모델 — 1px 로 고정되는 긴 그림도 상한 안으로
    images, sizes = [], []
    for path in input_paths:
        data, size = _png_within(path, cap, strict=own_cap)
        images.append(data)
        sizes.append(size)
    first = list(sizes)
    while model is not None:
        pick = models.shrink_pick(model, [(w * h, len(data)) for (w, h), data in zip(sizes, images)])
        if pick is None:
            break
        data, size = _png_within(input_paths[pick], models.shrink_target(sizes[pick][0] * sizes[pick][1]), strict=True)
        if size[0] * size[1] >= sizes[pick][0] * sizes[pick][1]:
            break  # 줄지 않았다 — 같은 입력을 같은 크기로 되풀이하지 않는다(strict 라 닿지 않는 길 · 안전띠)
        images[pick], sizes[pick] = data, size
    if reduced is not None:
        reduced.extend({"index": i, "from": list(first[i]), "to": list(sizes[i])} for i in range(len(sizes)) if sizes[i] != first[i])
    return images


def build_request(job: dict, images: list[bytes], *, organization_id: str, request_id: str, prompt_autopilot) -> dict:
    """Forge POST /api/image/generate 본문(fixture forge_api.json 의 generate.request 모양 — 그 밖의 키를 넣지 않는다)."""
    model = models.get(job["model"])
    if model is not None and model.kind != "gpt":
        body = {"checkpoint": model.checkpoint, "prompt": job["prompt"]}
        if model.kind == "seedream":
            body["image_size"] = f"{job['size'][0]}x{job['size'][1]}"
        elif model.kind == "ideogram":
            body["ideogram"] = {"operation": "auto", "quality": job["quality"], "magic_prompt": "off"}
        elif model.kind == "gemini":
            body["aspect_ratio"] = job["opts"]["aspect_ratio"]
            body["image_size"] = job["opts"]["image_size"]
            if "thinking_level" in model.opts:
                body["thinking_level"] = job["opts"]["thinking_level"]
        body.update(num_outputs=job["n"],
                    input_images=[["data:image/png;base64," + base64.b64encode(data).decode("ascii") for data in images]],
                    organization_id=organization_id, request_id=request_id, prompt_autopilot=prompt_autopilot)
        return body
    body = {"checkpoint": CHECKPOINTS[job["model"]], "prompt": job["prompt"], "quality": job["quality"],
            "size": f"{job['size'][0]}x{job['size'][1]}", "background": job["background"],
            "num_outputs": job["n"], "moderation": "low",
            "input_images": [["data:image/png;base64," + base64.b64encode(data).decode("ascii") for data in images]],
            "organization_id": organization_id, "request_id": request_id, "prompt_autopilot": prompt_autopilot}
    if job.get("complexity") is not None:
        body["complexity"] = job["complexity"]
    return body


def _encode_ideogram_inputs(input_paths, size, model=None, reduced=None):
    """Ideogram 계열의 입력 — 첫 입력(타깃 크롭)을 요청 크기로 맞춘 뒤 encode_inputs 로 넘긴다(크기 키를 보내지 않고 이 그림의
    크기로 받을 크기를 정한다). 요청 크기는 그 모델의 입력 상한 이하라(표가 그렇게 맞춰져 있다) 첫 입력은 다시 줄지 않는다."""
    if not input_paths:
        return encode_inputs(input_paths, model, reduced)
    with Image.open(input_paths[0]) as source:
        target = source.convert("RGB").resize(tuple(size), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    target.save(buf, "PNG")
    buf.seek(0)
    return encode_inputs([buf, *input_paths[1:]], model, reduced)


def _is_overload(exc):
    status = getattr(exc, "status", None)
    return (status == 429 or isinstance(status, int) and 500 <= status < 600
            or getattr(exc, "kind", None) in ("timeout", "connect") or getattr(exc, "_forge_overload", False))


def _pressure_error(message, *, overloaded=True, **kwargs):
    error = runner.CallError(message, **kwargs)
    error._forge_overload = overloaded
    return error


def _read_record(path):
    for attempt in range(3):
        try:
            with open(path, encoding="utf-8") as stream:
                return json.load(stream)
        except PermissionError:
            if attempt == 2:
                raise
            time.sleep(0.05)


def read_sidecar(root: str, cell_key: str, rep: int) -> dict:
    """파일이 없을 때만 빈 기록. 읽기 실패·손상은 제출 전에 막을 수 있게 올린다."""
    try:
        value = _read_record(runner._lpath(root, cell_key, rep, "forge"))
    except FileNotFoundError:
        return {"schema": SIDECAR_SCHEMA, "requests": []}
    if not isinstance(value, dict) or value.get("schema") != SIDECAR_SCHEMA or not isinstance(value.get("requests"), list):
        raise ValueError("Forge 제출 기록의 형식이 잘못되었습니다.")
    for row in value["requests"]:
        if (not isinstance(row, dict) or not isinstance(row.get("id"), str) or not _REQUEST_ID.fullmatch(row["id"])
                or type(row.get("attempt")) is not int or row["attempt"] < 1
                or row.get("state") not in ("open", "submitted", "failed", "rejected")
                or _timestamp(row.get("time")) is None
                or (("job_id" in row or row.get("state") == "submitted") and
                    (not isinstance(row.get("job_id"), str) or not _JOB_ID.fullmatch(row["job_id"])))):
            raise ValueError("Forge 제출 기록의 형식이 잘못되었습니다.")
    if ("job_id" in value and (not isinstance(value["job_id"], str) or not _JOB_ID.fullmatch(value["job_id"]))
            or "result_ids" in value and (not isinstance(value["result_ids"], list) or
                                         not all(isinstance(item, str) for item in value["result_ids"]))
            or "prompt_changed" in value and (not isinstance(value["prompt_changed"], list) or
                                             not all(type(item) is bool for item in value["prompt_changed"]))
            or "prompt_used" in value and (not isinstance(value["prompt_used"], list) or
                                          not all(item is None or isinstance(item, str) for item in value["prompt_used"]))):
        raise ValueError("Forge 결과 기록의 형식이 잘못되었습니다.")
    return value


def prompt_changed(root: str, call_id: str) -> list[bool]:
    """그 호출의 슬롯별 '서버가 프롬프트를 바꿈' 표지(보드 후보 응답이 읽는다). 기록이 없으면 []."""
    match = _CALL_ID.fullmatch(call_id or "")
    if match is None:
        return []
    try:
        flags = read_sidecar(root, match[1], int(match[2])).get("prompt_changed")
    except (OSError, ValueError, TypeError):
        return []
    return [flag is True for flag in flags] if isinstance(flags, list) else []


def prompt_used(root: str, call_id: str) -> list[str | None]:
    """그 호출에서 실제로 바뀐 슬롯의 서버 프롬프트 원문. 옛 기록·없는 기록은 []."""
    match = _CALL_ID.fullmatch(call_id or "")
    if match is None:
        return []
    try:
        texts = read_sidecar(root, match[1], int(match[2])).get("prompt_used")
    except (OSError, ValueError, TypeError):
        return []
    return texts if isinstance(texts, list) else []


def _normalized_prompt(text: str) -> str:
    text = unicodedata.normalize("NFC", text).replace("\r\n", "\n").replace("\r", "\n")
    return "\n".join(line.rstrip() for line in text.split("\n")).strip()


def progress(root: str) -> dict | None:
    """보드 GET pipeline/progress 의 forge 값 → {"queue": {"position", "total"} | None, "auth_wait": bool}."""
    rid = runner._rid(root)
    with _LOCK:
        rows = [v.copy() for (project, _), v in _PROGRESS.items() if project == rid]
    if not rows:
        return None
    queues = [row["queue"] for row in rows if row.get("queue") is not None]
    return {"queue": min(queues, key=lambda q: q["position"]) if queues else None,
            "auth_wait": any(row.get("auth_wait") for row in rows)}


def _nonce(root):
    path = runner.store.resolve_path(root, "cands/_forge.json")
    with _LOCK:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        try:
            record = _read_record(path)
        except FileNotFoundError:
            temporary = None
            try:
                with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="\n", delete=False,
                                                 dir=os.path.dirname(path), prefix="._forge-", suffix=".tmp") as stream:
                    temporary = stream.name
                    json.dump({"schema": "dp-forge-project/1", "nonce": secrets.token_hex(6)}, stream)
                    stream.flush()
                    os.fsync(stream.fileno())
                try:
                    os.link(temporary, path)  # 완성된 파일만 배타 공개. 다른 생성자가 이겼다면 그 값을 읽는다.
                except FileExistsError:
                    pass
                except OSError:
                    with open(temporary, "rb") as stream:
                        data = stream.read()
                    try:
                        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                    except FileExistsError:
                        pass
                    else:
                        with os.fdopen(fd, "wb") as stream:
                            stream.write(data)
                            stream.flush()
                            os.fsync(stream.fileno())
            finally:
                if temporary is not None:
                    os.unlink(temporary)
            record = _read_record(path)
        if (not isinstance(record, dict) or record.get("schema") != "dp-forge-project/1"
                or not isinstance(record.get("nonce"), str) or not re.fullmatch(r"[0-9a-f]{12}", record["nonce"])):
            raise ValueError("프로젝트 식별 기록을 읽을 수 없습니다")
        return record["nonce"]


def _timestamp(value):
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, TypeError, ValueError, OverflowError):
        return None


def _safe_message(value, fallback):
    """원격 오류는 자르기 전에 주소·경로 꼴을 검사한다. 일반 안내는 300자까지 그대로."""
    if not isinstance(value, str) or not value.strip() or _PRIVATE_TEXT.search(value):
        return fallback
    return value[:300]


class ForgeBackend:
    name = "forge"

    def __init__(self, ctx: dict):
        """ctx = runner.forge_context() — {"client", "token_of", "reject_token", "organization_id", "account", "root", "stop", "options"}."""
        self._ctx = ctx
        self._root = ctx["root"]
        self._semaphore = None
        self._recoveries = {}
        self._overload_failures = 0
        self._overload_stopped = False

    def __repr__(self) -> str:
        return "ForgeBackend()"

    def check(self) -> None:
        if (not callable(self._ctx.get("token_of")) or not callable(self._ctx.get("reject_token"))
                or not isinstance(self._ctx.get("account"), str) or not self._ctx["account"].strip()):
            raise runner.CallError("Forge 연결 설정을 확인해 주세요.", phase="blocked", retryable=False, maybe_billed=False)

    def _job_slots(self, job: dict) -> int:
        concurrency = self._ctx["options"]["concurrency"]
        slots = models.job_slots(job["model"], concurrency, job["n"])
        try:
            jobs = runner.store.load_manifest(self._root).get("jobs", [])
            return min([concurrency, slots] + [models.job_slots(j["model"], concurrency, j["n"]) for j in jobs])
        except (OSError, ValueError, TypeError, KeyError):
            return 1  # 뒤 작업의 모델·장 수를 확인할 수 없으므로 한 잡씩 실행한다.

    async def request(self, job: dict, input_paths: list[str], call_id: str) -> dict:
        """→ {"data": [{"url": "forge-job:<job_id>/<slot>", "b64": None}…], "credits": None, "usage": None, "ctx": {…}}."""
        phase, sent = "blocked", False
        try:
            self._check_overload()
            self.check()
            why = blocked_reason(job)
            model = models.get(job.get("model"))
            limit = model.max_inputs if model else MAX_INPUTS
            if why or len(input_paths) > limit:
                raise runner.CallError(why or f"입력 이미지는 {limit}장까지 보낼 수 있습니다.", phase="blocked",
                                       retryable=False, maybe_billed=False)
            phase = "request"
            if self._ctx["token_of"]() is None:
                raise runner.CallError("Forge 로그인 정보를 다시 받아야 합니다.", status=401, maybe_billed=False)
            if self._semaphore is None:
                self._semaphore = asyncio.Semaphore(self._job_slots(job))
            async with self._semaphore:
                self._stop()
                self._check_overload()
                catalog = await ensure_catalog((self._ctx["organization_id"], self._ctx["account"]), self._ctx["client"],
                                               self._ctx["token_of"], self._ctx["reject_token"], max_age=CATALOG_TTL)
                if catalog is None:
                    if self._ctx["token_of"]() is None:
                        raise runner.CallError("Forge 로그인 정보를 다시 받아야 합니다.", status=401, maybe_billed=False)
                    raise _pressure_error(_CATALOG_UNREADABLE, phase="blocked", retryable=False, maybe_billed=False)
                self._stop()
                self._check_overload()
                why = blocked_reason(job)
                available, unavailable, limit = models.availability(job["model"], catalog)
                why = why or (unavailable if not available else None)
                if why or max(len(input_paths), len(job.get("inputs") or [])) > limit:
                    raise runner.CallError(why or f"입력 이미지는 {limit}장까지 보낼 수 있습니다.", phase="blocked",
                                           retryable=False, maybe_billed=False)
                match = _CALL_ID.fullmatch(call_id)
                if match is None:
                    raise runner.CallError("생성 호출 식별자가 잘못되었습니다.", phase="blocked",
                                           retryable=False, maybe_billed=False)
                ck, rep = match[1], int(match[2])
                req = runner._read_json(runner._lpath(self._root, ck, rep, "req")) or {}
                attempt = int(req.get("attempt", 1))
                phase = "blocked"
                side = read_sidecar(self._root, ck, rep)
                last = side["requests"][-1] if side["requests"] else None
                resumed_job_id = None
                if (last and last.get("state") == "submitted"
                        and isinstance(last.get("job_id"), str) and _JOB_ID.fullmatch(last["job_id"])):
                    resumed_job_id = last["job_id"]
                elif not last or last.get("state") not in ("open", "submitted"):
                    last = {"id": f"dp-{_nonce(self._root)}-{call_id}-a{attempt}", "attempt": attempt,
                            "state": "open", "sent": False, "time": runner._now()}
                    side["requests"].append(last)
                    for key in ("job_id", "result_ids", "prompt_changed", "prompt_used"):
                        side.pop(key, None)
                    self._save(ck, rep, side)
                else:
                    self._save(ck, rep, side)
                t0 = time.monotonic()
                if resumed_job_id is not None:
                    # 이전 실행에서 job_id 를 이미 받아 사이드카에 기록했으나 resp.json 쓰기가 실패·중단된 경우:
                    # 재제출(POST)하지 않고 resp.json 만 복원한 뒤 기존 잡을 폴링한다.
                    job_id = resumed_job_id
                    phase, sent = "poll", True
                    side["job_id"] = job_id
                    runner._write_json(runner._lpath(self._root, ck, rep, "resp"), {
                        "call_id": call_id, "received": runner._now(), "backend": self.name,
                        "elapsed_s": 0.0, "credits": None, "usage": None,
                        "data": [{"slot": i, "kind": "url", "url": f"{URL_SCHEME}{job_id}/{i}"} for i in range(job["n"])]})
                else:
                    phase = "encode"
                    reduced = []
                    images = (await asyncio.to_thread(_encode_ideogram_inputs, input_paths, job["size"], job["model"], reduced)
                              if model.kind == "ideogram"
                              else await asyncio.to_thread(encode_inputs, input_paths, job["model"], reduced))
                    if reduced:  # 입력 예산 때문에 더 줄여 보낸 입력(KV-1 D689) — 예산이 있는 모델에서만 생긴다
                        last["inputs_reduced"] = reduced
                    body = build_request(job, images, organization_id=self._ctx["organization_id"], request_id=last["id"],
                                         prompt_autopilot=self._ctx["options"]["prompt_autopilot"])
                    phase, sent = "request", True
                    job_id = await self._submit(body, ck, rep, side)
                    phase = "poll"
                    last.pop("response_lost", None)
                    last["sent"] = True
                    last.update(state="submitted", job_id=job_id, time=runner._now())
                    side["job_id"] = job_id
                    side_error = None
                    try:
                        self._save(ck, rep, side)
                    except BaseException as exc:
                        side_error = exc
                    runner._write_json(runner._lpath(self._root, ck, rep, "resp"), {
                        "call_id": call_id, "received": runner._now(), "backend": self.name,
                        "elapsed_s": round(time.monotonic() - t0, 2), "credits": None, "usage": None,
                        "data": [{"slot": i, "kind": "url", "url": f"{URL_SCHEME}{job_id}/{i}"} for i in range(job["n"])]})
                    if side_error is not None:
                        raise side_error
                result = await self._poll(job_id, call_id, _timestamp(last["time"]))
                phase = "response"
                self._result(ck, rep, side, result, job["prompt"], recovery=False, model=job["model"])
                self._overload_failures = 0
                return {"data": [{"url": f"{URL_SCHEME}{job_id}/{i}", "b64": None} for i in range(len(result["images"]))],
                        "credits": None, "usage": None, "ctx": {"job_id": job_id, "images": result["images"]}}
        except runner._interrupt_types():
            raise
        except runner.CallError as exc:
            if _is_overload(exc):
                self._overload_failures += 1
                if self._overload_failures >= 2:
                    self._overload_stopped = True
            raise
        except BaseException:
            raise runner.CallError("Forge 생성 요청을 처리하지 못했습니다.", phase=phase,
                                   retryable=sent, maybe_billed=sent) from None
        finally:
            self._clear_progress(call_id)

    async def download(self, url: str, ctx=None) -> bytes:
        try:
            match = re.fullmatch(r"forge-job:([A-Za-z0-9_-]{1,128})/(\d+)", url or "")
            if match is None:
                raise runner.CallError("결과 식별자가 잘못되었습니다.", phase="download", retryable=False, maybe_billed=True)
            job_id, slot = match[1], int(match[2])
            self._stop()
            if isinstance(ctx, dict) and ctx.get("job_id") == job_id and isinstance(ctx.get("images"), list):
                images = ctx["images"]
            else:
                key = (asyncio.get_running_loop(), job_id)
                if key not in self._recoveries:
                    self._recoveries[key] = asyncio.create_task(self._recover_job(job_id))
                images = await self._recoveries[key]
            if slot >= len(images) or not isinstance(images[slot], str) or not images[slot]:
                raise runner.CallError("이 슬롯의 결과 이미지가 없습니다.", phase="download", retryable=False, maybe_billed=True)
            try:
                data = await self._ctx["client"].fetch_media(images[slot], limit=MEDIA_LIMIT)
            except ForgeError as exc:
                raise runner.CallError("Forge 결과 이미지를 받지 못했습니다.", status=exc.status, phase="download",
                                       retryable=exc.status != 413, maybe_billed=True) from None
            if not isinstance(data, bytes) or len(data) > MEDIA_LIMIT or runner._sniff_ext(data) is None:
                raise runner.CallError("결과 이미지의 형식 또는 크기가 잘못되었습니다.", phase="download",
                                       retryable=False, maybe_billed=True)
            return data
        except runner._interrupt_types():
            raise
        except runner.CallError as exc:
            if exc.phase == "download":
                raise
            raise runner.CallError(str(exc), status=exc.status, phase="download", retryable=exc.retryable,
                                   maybe_billed=True) from None
        except BaseException:
            raise runner.CallError("Forge 결과 이미지를 받지 못했습니다.", phase="download",
                                   retryable=True, maybe_billed=True) from None

    def _stop(self):
        if self._ctx["stop"]():
            raise runner._make_interrupt()

    def _check_overload(self):
        if self._overload_stopped:
            raise runner.CallError(_OVERLOADED, phase="blocked", retryable=True, maybe_billed=False)

    def _save(self, ck, rep, side):
        runner._write_json(runner._lpath(self._root, ck, rep, "forge"), side)

    def _set_progress(self, call_id, *, queue=None, auth_wait=False):
        with _LOCK:
            _PROGRESS[(runner._rid(self._root), call_id)] = {"queue": queue, "auth_wait": auth_wait}

    def _clear_progress(self, call_id):
        with _LOCK:
            _PROGRESS.pop((runner._rid(self._root), call_id), None)

    async def _submit(self, body, ck, rep, side):
        last = side["requests"][-1]
        # 직전 실행에서 POST 중 취소·크래시(sent=True) 또는 응답 유실(response_lost=True) 또는 구버전 open(sent 키 없음)이면
        # 이미 서버에 접수됐을 수 있으므로 최초 전송이 아닌 유실 보호 상태로 시작한다.
        response_lost = bool(last.get("response_lost")) or last.get("sent", True) is True
        overloaded = False
        for attempt in range(3):
            self._stop()
            token = self._ctx["token_of"]()
            if token is None:
                if response_lost:
                    break
                raise runner.CallError("Forge 로그인 정보를 다시 받아야 합니다.", status=401, maybe_billed=False)
            if not last.get("sent"):
                last["sent"] = True
                self._save(ck, rep, side)
            try:
                result = await self._ctx["client"].submit(token, body)
                job_id = result.get("job_id") if isinstance(result, dict) else None
                if isinstance(job_id, str) and _JOB_ID.fullmatch(job_id):
                    return job_id
            except runner._interrupt_types():
                raise
            except ForgeError as exc:
                overloaded = _is_overload(exc)
                if exc.reason == "unauthorized" or exc.status == 401:
                    self._ctx["reject_token"](token)
                    if response_lost:
                        break
                    last["sent"] = False
                    self._save(ck, rep, side)
                    raise runner.CallError("Forge 로그인 정보를 다시 받아야 합니다.", status=401, maybe_billed=False) from None
                if response_lost and (exc.reason == "forbidden" or
                        exc.status is not None and 400 <= exc.status < 500):
                    break
                if exc.reason == "forbidden" or exc.status == 403:
                    last["sent"] = False
                    self._save(ck, rep, side)
                    raise runner.CallError("디자인 패치 스튜디오 사용 권한이 없습니다. 담당자에게 문의해 주세요.",
                                           status=403, retryable=False, maybe_billed=False) from None
                if exc.status == 422:
                    last["sent"] = False
                    last["state"] = "rejected"
                    self._save(ck, rep, side)
                    raise runner.CallError(_safe_message(exc.detail, "생성 요청이 거절되었습니다."), status=422,
                                           retryable=False, maybe_billed=False) from None
                if exc.status is not None and 400 <= exc.status < 500:
                    last["sent"] = False
                    self._save(ck, rep, side)
                    raise runner.CallError(_safe_message(exc.detail, "Forge 생성 요청을 받지 못했습니다."), status=exc.status,
                                           maybe_billed=False) from None
            except runner.CallError:
                raise
            except Exception:
                pass  # 연결·해석 실패: 예외 본문은 버리고 같은 멱등 키로 다시 제출한다.
            if not response_lost or not last.get("response_lost"):
                response_lost = True
                last["response_lost"] = True
                self._save(ck, rep, side)
            if attempt < 2:
                await asyncio.sleep(SUBMIT_RETRY_DELAY)
        raise _pressure_error("Forge 생성 요청의 응답을 받지 못했습니다.", overloaded=overloaded, phase="request",
                              retryable=True, maybe_billed=True)

    async def _fresh_token(self, call_id, rejected=None):
        started = time.monotonic()
        while True:
            self._stop()
            token = self._ctx["token_of"]()
            if token is not None and token != rejected:
                self._set_progress(call_id)
                return token
            self._set_progress(call_id, auth_wait=True)
            left = AUTH_WAIT - (time.monotonic() - started)
            if left <= 0:
                raise runner.CallError("Forge 로그인 갱신을 기다리다 중단됐습니다.", status=401, phase="poll",
                                       retryable=True, maybe_billed=True)
            await asyncio.sleep(min(POLL_FAST, left))

    async def _poll(self, job_id, call_id, submitted=None, *, recovery=False):
        started = time.monotonic()
        deadline = (submitted if submitted is not None else time.time()) + DEADLINE_DEFAULT
        token = await self._fresh_token(call_id)
        while True:
            self._stop()
            try:
                token = self._ctx["token_of"]() or await self._fresh_token(call_id)
                result = await self._ctx["client"].job(token, job_id)
            except ForgeError as exc:
                if exc.reason == "unauthorized" or exc.status == 401:
                    self._ctx["reject_token"](token)
                    token = await self._fresh_token(call_id, token)
                    continue
                if exc.status != 413:
                    expired = recovery and exc.status == 404 and submitted is not None and time.time() - submitted >= 3600
                    raise _pressure_error("Forge 생성 결과를 조회하지 못했습니다.", overloaded=_is_overload(exc), status=exc.status,
                                          phase="download" if recovery else "poll", retryable=not expired,
                                          maybe_billed=True) from None
                result = {}  # 크기 상한 초과는 다음 주기에 재조회한다(D425).
            if not isinstance(result, dict):
                raise runner.CallError("Forge 생성 응답을 읽지 못했습니다.", phase="poll", retryable=True, maybe_billed=True)
            if result.get("status") in ("completed", "failed"):
                return result
            until = _timestamp(result.get("execution_deadline_at"))
            if until is not None:
                deadline = until + DEADLINE_GRACE
            position, total = result.get("queue_position"), result.get("queue_total")
            self._set_progress(call_id, queue={"position": position, "total": total} if type(position) is int else None)
            left = deadline - time.time()
            if left <= 0:
                raise _pressure_error("Forge 생성 결과를 기다리는 시간이 지났습니다.", phase="poll",
                                      retryable=True, maybe_billed=True)
            interval = POLL_SLOW if time.monotonic() - started >= POLL_SLOW_AFTER else POLL_FAST
            await asyncio.sleep(min(interval, left))

    def _result(self, ck, rep, side, result, prompt, *, recovery, model=None):
        images = result.get("images")
        if result.get("status") == "failed" or not isinstance(images, list) or not images:
            if side["requests"]:
                side["requests"][-1]["state"] = "failed"
            self._save(ck, rep, side)
            runner._remove(runner._lpath(self._root, ck, rep, "resp"))
            user = result.get("status") == "failed" and result.get("error_category") == "user"
            entry = models.get(model)
            remote_message = result.get("error_message")
            known_input = (result.get("status") == "failed" and entry is not None and isinstance(remote_message, str)
                           and any(text in remote_message for text in _INPUT_ERRORS.get(entry.kind, ())))
            user = user or known_input
            message = (_INPUT_ERROR if known_input else
                       _safe_message(remote_message, "" if recovery else "Forge 생성 결과에 이미지가 없습니다."))
            if recovery:
                message = "원격 생성이 실패로 끝났습니다(자동 복구 대상 아님 — 실패 재시도로 다시 생성)" + (" — " + message if message else "")
            raise runner.CallError(message,
                                   phase="download" if recovery else "response", retryable=recovery or not user,
                                   maybe_billed=recovery or not user)
        metadata = result.get("metadata") or []
        normalized = _normalized_prompt(prompt) if isinstance(prompt, str) else prompt
        side["prompt_changed"], side["prompt_used"] = [], []
        for i in range(len(images)):
            item = metadata[i] if i < len(metadata) else {}
            text = item.get("prompt_used") if isinstance(item, dict) else None
            changed = isinstance(text, str) and _normalized_prompt(text) != normalized
            side["prompt_changed"].append(changed)
            side["prompt_used"].append(text[:10000] if changed and not _UNRECORDABLE_PROMPT.search(text) else None)
        side["result_ids"] = [value for value in result.get("result_ids") or []
                              if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,256}", value)]
        self._save(ck, rep, side)

    async def _recover_job(self, job_id):
        call_id = None
        try:
            locations = []
            for ck in runner._ledger_cells(self._root):
                reps = {int(match[1]) for name in os.listdir(runner._ldir(self._root, ck))
                        if (match := re.fullmatch(r"r(\d+)\.(?:forge|resp)\.json", name))}
                locations.extend((ck, rep) for rep in sorted(reps))
            found = None
            prefix = f"{URL_SCHEME}{job_id}/"
            for ck, rep in locations:
                receipt = runner._read_json(runner._lpath(self._root, ck, rep, "resp"))
                if (not isinstance(receipt, dict) or "_corrupt" in receipt or receipt.get("backend") != self.name
                        or not isinstance(receipt.get("data"), list) or not any(
                            isinstance(row, dict) and isinstance(row.get("url"), str) and row["url"].startswith(prefix)
                            for row in receipt["data"])):
                    continue
                # 영수증이 가리킨 rep은 엄격하게 읽는다. 손상된 대상 기록을 다른 셀로 대신하지 않는다.
                side = read_sidecar(self._root, ck, rep)
                if side.get("job_id") == job_id and side["requests"]:
                    submitted = _timestamp(side["requests"][-1].get("time"))
                else:
                    submitted = _timestamp(receipt.get("received"))
                    side["job_id"] = job_id
                    if side["requests"]:
                        side["requests"][-1].update(state="submitted", job_id=job_id, time=receipt.get("received"))
                found = ck, rep, side, submitted
                break
            if found is None:
                for ck, rep in locations:
                    try:
                        side = read_sidecar(self._root, ck, rep)
                    except (OSError, ValueError, TypeError):
                        continue
                    if side.get("job_id") != job_id:
                        continue
                    submitted = _timestamp(side["requests"][-1].get("time")) if side["requests"] else None
                    found = ck, rep, side, submitted
                    break
            if found is None:
                raise runner.CallError("Forge 결과의 제출 기록을 찾지 못했습니다.", phase="download", retryable=True, maybe_billed=True)
            ck, rep, side, submitted = found
            call_id = runner.call_id_for(ck, rep)
            result = await self._poll(job_id, call_id, submitted, recovery=True)
            req = runner._read_json(runner._lpath(self._root, ck, rep, "req")) or {}
            self._result(ck, rep, side, result, req.get("prompt"), recovery=True, model=req.get("model"))
            return result["images"]
        finally:
            if call_id is not None:
                self._clear_progress(call_id)
