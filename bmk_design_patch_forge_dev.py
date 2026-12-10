"""Design Patch Studio — 개발용 가짜 Forge(서버 모드 F2 의 개발·시험 전용). 운영에서는 쓰지 않는다:
bmk_design_patch_server 가 --dev-handoff + --dev-parent-port 로 띄운 가짜 부모(8790)에만 붙는다.

FakeForge.handle 은 소켓을 쓰지 않는다 — bmk_design_patch_forge.ForgeClient(transport=fake.handle) 로 끼우면 시험이
네트워크 없이 돌고, mount() 가 같은 구현을 8790 의 HTTP 라우트로 내놓는다. 응답 모양 정본 = tools/fixtures/forge_api.json.

토큰: `dev:<계정>`(만료 없음) · `dev:<계정>:<만료 epoch 초>`. 사용자 id = `u_<계정>`, 조직 = org1(이름 「개발 조직」).
시나리오는 프롬프트 속 표지로 건다(여러 개 가능): [[fake:delay=초]] [[fake:queue=순번/전체]] [[fake:partial=장수]]
[[fake:fail=user|ailabs]] [[fake:changed]] [[fake:empty]]. 후보정도 선택적인 prompt 로 같은 지연·실패를 재현한다.
퇴역 모델은 BMK_DP_FAKE_RETIRED 환경 변수에 checkpoint 를 쉼표로 나열하거나 fake.retire(checkpoint, True/False) 로 바꾼다.
fake.requests 는 최근 요청의 키·checkpoint·입력 인덱스·공급자 호출 인덱스만 기록한다(토큰·입력 본문 없음).
"""

from __future__ import annotations

import asyncio
import base64
from collections import OrderedDict, deque
import copy
from datetime import datetime, timezone
import hashlib
import html
import io
import json
import math
import os
from pathlib import Path
import re
import secrets
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit
import uuid

from PIL import Image, ImageDraw, ImageFilter


_ACCOUNT = re.compile(r"[a-z0-9_-]{1,32}")
_TOKEN = re.compile(r"dev:([a-z0-9_-]{1,32})(?::([0-9]+))?")
_NAMESPACE = uuid.UUID("03e4c283-d946-5aa4-bd83-22dcd16574ce")
_BODY_LIMIT = 64 * 1024 * 1024
_IMAGE_TYPES = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP"}
_MAX_JOBS = 200
_MAX_UPLOADS = 16
_MAX_CALLS = 1000
_MAX_RENDERED = 32
_MAX_RENDERED_BYTES = 64 * 1024 * 1024
_POST_ROUTES = {"/api/image/upscale": "upscale", "/api/image/bg-removal": "bg_removal"}
_UPSCALE_MODELS = {
    "pid_upscale": ("PiD 1.5 업스케일", "comfyui", None, 4),
    "magnific_v2": ("Magnific Precision V2", "magnific", "v2", 16),
}
# 실제 목록처럼 자체 서버에서 도는 모델의 행은 checkpoint 에 모델 파일 경로를 싣는다(id 와 다르다). 요청은 id 로 온다.
_UPSCALE_FILES = {"pid_upscale": "upscale/pid_upscale_dev.safetensors"}


class _Validation(ValueError):
    pass


def _json(status, value):
    return status, {"Content-Type": "application/json", "Cache-Control": "no-store"}, json.dumps(
        value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


def _stamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat()


def _picture(data):
    with Image.open(io.BytesIO(data)) as picture:
        if picture.width * picture.height > 16 * 1024 * 1024:
            raise ValueError
        picture.load()
        return picture.convert("RGB"), picture.format


def _input_source(groups, *, size_out=None):
    """모든 입력의 실제 형식을 검사하고, 첫 그림만 작은 PNG로 보관한다. 작업 스레드에서 호출한다."""
    first = None
    for group in groups:
        for value in group:
            if not isinstance(value, str):
                raise _Validation("input_images")
            header, separator, encoded = value.partition(",")
            content_type = header.removeprefix("data:").removesuffix(";base64")
            if not separator or content_type not in _IMAGE_TYPES or header != f"data:{content_type};base64":
                raise _Validation("input_images")
            try:
                picture, image_format = _picture(base64.b64decode(encoded, validate=True))
                with picture:
                    if image_format != _IMAGE_TYPES[content_type]:
                        raise ValueError
                    if first is None:
                        if size_out is not None:
                            size_out[:] = picture.size
                        picture.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
                        picture.info.clear()
                        output = io.BytesIO()
                        picture.save(output, format="PNG")
                        first = output.getvalue()
            except Exception:
                raise _Validation("input_images") from None
    return first


def _png(size, label, seed, source=None):
    tint = tuple(hashlib.sha256(seed.encode("utf-8")).digest()[:3])
    picture = source.resize(size, Image.Resampling.LANCZOS) if source is not None else Image.new("RGB", size, tint)
    if source is not None:
        picture = Image.blend(picture, Image.new("RGB", size, tint), 0.18)
    draw = ImageDraw.Draw(picture)
    draw.rectangle((0, 0, min(size[0] - 1, 210), min(size[1] - 1, 23)), fill=(24, 24, 24))
    draw.text((6, 5), label, fill=(255, 255, 255))
    output = io.BytesIO()
    picture.save(output, format="PNG")
    return output.getvalue()


def _post_png(source, tool, settings, size):
    if tool == "upscale":
        result = source.resize(size, Image.Resampling.LANCZOS)
    else:
        width, height = size
        offset = settings["mask_offset"]
        x = min((width - 1) // 2, width // 8 - offset)
        y = min((height - 1) // 2, height // 8 - offset)
        mask = Image.new("L", size)
        draw = ImageDraw.Draw(mask)
        draw.ellipse((x, y, width - 1 - x, height - 1 - y), fill=255)
        draw.point((width // 2, height // 2), fill=255)
        if settings["mask_blur"]:
            mask = mask.filter(ImageFilter.GaussianBlur(settings["mask_blur"]))
        result = source
        result.putalpha(mask)
    result.info.clear()
    output = io.BytesIO()
    result.save(output, format="PNG")
    return output.getvalue()


def issue_token(account: str, ttl: float | None = None, *, clock=time.time) -> str:
    """개발 토큰. ttl 이 None 이면 만료 없는 `dev:<계정>`."""
    if not isinstance(account, str) or _ACCOUNT.fullmatch(account) is None:
        raise ValueError("개발 계정 이름 형식이 잘못되었습니다")
    if ttl is None:
        return "dev:" + account
    if type(ttl) not in (int, float) or not math.isfinite(ttl):
        raise ValueError("개발 토큰 수명이 잘못되었습니다")
    expiry = clock() + ttl
    if not math.isfinite(expiry) or expiry < 0:
        raise ValueError("개발 토큰 만료 시각이 잘못되었습니다")
    return f"dev:{account}:{int(expiry)}"


class FakeForge:
    def __init__(self, *, media_origin: str = "http://localhost:8790", clock=time.time):
        self.media_origin = media_origin.rstrip("/")
        self._clock = clock
        self._offset = 0.0
        self._lock = threading.RLock()
        self._fixture = json.loads((Path(__file__).parent / "tools" / "fixtures" / "forge_api.json").read_text(encoding="utf-8"))
        self.calls = deque(maxlen=_MAX_CALLS)
        self.requests = deque(maxlen=_MAX_CALLS)
        self.prompt_calls = deque(maxlen=_MAX_CALLS)
        self.guidance_off = False
        prompt = self._fixture["prompt"]
        self._prompt_routes = {prompt[key]["path"]: (prompt[key]["method"],)
                               for key in ("capabilities", "prepare", "assist", "models")}
        self._retired = set()
        for checkpoint in os.environ.get("BMK_DP_FAKE_RETIRED", "").split(","):
            if checkpoint.strip():
                self.retire(checkpoint.strip())
        self.query_calls = deque(maxlen=_MAX_CALLS)
        self.fault = None  # 전송 대역 전용: {path, times, status?, delay?, query?}.
        self._history_seed = {}
        self.jobs = {}
        self._states = {}
        self._assets = {}
        self._media = {}
        self._uploads = {}
        self._created = {}
        self._rendered = OrderedDict()
        self._rendered_bytes = 0

    def _now(self):
        return self._clock() + self._offset

    def advance(self, seconds):
        """대기 없이 개발 시계를 앞으로 옮긴다. 상태는 다음 조회에 반영된다."""
        if type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds < 0:
            raise ValueError("개발 시계 간격이 잘못되었습니다")
        with self._lock:
            self._offset += seconds

    def _error(self, name):
        error = self._fixture["errors"][name]
        return _json(error["status"], error["response"])

    def retire(self, checkpoint, retired=True):
        """목록에서만 빼거나 되살린다. 퇴역 모델 제출은 대체 모델로 접수되며 requests 에 남는다."""
        catalog = self._fixture["models"]["catalog"]["response"]
        if type(retired) is not bool or checkpoint not in [row["checkpoint"] for row in catalog["models"]]:
            raise ValueError("개발 퇴역 모델 설정이 잘못되었습니다")
        with self._lock:
            if retired:
                self._retired.add(checkpoint)
            else:
                self._retired.discard(checkpoint)

    def _catalog(self):
        result = copy.deepcopy(self._fixture["models"]["catalog"]["response"])
        # 정본에 이미 있는 업스케일 줄은 퇴역시키면 빠진 채로 둔다 — 아래 보충은 정본에 그 줄이 없을 때만.
        listed = {row["id"] for row in result["models"]}
        result["models"] = [row for row in result["models"] if row["checkpoint"] not in self._retired]
        result["models"].extend(
            dict(id=model, name=name, architecture="upscale", supported_modes=["upscale"], backend=backend,
                 checkpoint=_UPSCALE_FILES.get(model), max_input_images=None, variant=variant, max_scale=limit)
            for model, (name, backend, variant, limit) in _UPSCALE_MODELS.items() if model not in listed)
        result["count"] = len(result["models"])
        return result

    def _prompt_capabilities(self):
        spec = self._fixture["prompt"]["capabilities"]
        if self.guidance_off:
            return _json(200, spec["response_unavailable"])
        result = dict(spec["response"])
        rows = [{"id": key, "description": spec["description_format"].format(id=key)} for key in spec["skill_ids"]]
        # 실제 서버처럼 checkpoint 가 없는 프로필의 목록도 싣는다(catalogs ⊇ profiles 의 프로필).
        result["catalogs"] = {profile: rows for profile in (*result["profiles"].values(), "unlisted_profile")}
        return _json(200, result)

    def _prepare_prompt(self, data, record):
        checkpoint = data.get("checkpoint")
        brief = data.get("request_brief")
        entries = data.get("conversation")
        count = data.get("image_count", 0)
        mask = data.get("has_mask", False)
        selected = data.get("skill_ids")
        if not isinstance(checkpoint, str) or not checkpoint:
            raise _Validation("checkpoint")
        if not isinstance(brief, dict) or not isinstance(brief.get("request"), str) or not 1 <= len(brief["request"]) <= 6000:
            raise _Validation("request_brief")
        if not isinstance(entries, list) or not 1 <= len(entries) <= 200:
            raise _Validation("conversation")
        for entry in entries:
            if (not isinstance(entry, dict) or not isinstance(entry.get("entry_id"), str)
                    or entry.get("role") not in ("user", "question", "assistant")
                    or not isinstance(entry.get("text"), str) or len(entry["text"]) > 20000):
                raise _Validation("conversation")
        if type(count) is not int or not 0 <= count <= 100:
            raise _Validation("image_count")
        if type(mask) is not bool:
            raise _Validation("has_mask")
        if selected is not None and (not isinstance(selected, list) or len(selected) > 4
                                     or not all(isinstance(key, str) for key in selected)):
            raise _Validation("skill_ids")

        spec = self._fixture["prompt"]["prepare"]
        caps = self._fixture["prompt"]["capabilities"]
        if sum(len(entry["text"]) for entry in entries) > 64000:
            return _json(200, dict(spec["failed"], reason="conversation_over_length"))
        if self.guidance_off:
            return _json(200, dict(spec["failed"], reason="guidance_unavailable"))
        if checkpoint not in caps["response"]["profiles"]:
            return _json(200, spec["unsupported"])
        if selected is None:
            selected = ["scoped-component-edit"]
            record["classified"] = True
        elif len(set(selected)) != len(selected) or any(key not in caps["skill_ids"] for key in selected):
            return _json(200, spec["failed"])
        skills = [{"id": key, "body": f"# {key}\n\n- Guidance for {key}."} for key in selected]
        guidance = dict(spec["response"]["guidance"], skills=skills, mask="Edit within the mask." if mask else None)
        return _json(200, dict(spec["response"], profile=caps["response"]["profiles"][checkpoint],
                               selected_skill_ids=selected, guidance=guidance))

    @staticmethod
    def _assist_scenario(prompt):
        markers = re.findall(r"\[\[fake:assist=([^\]]*)\]\]", prompt)
        if any(value not in ("fail", "notjson", "nokeys", "token9", "plain", "korean", "long") for value in markers):
            raise _Validation("prompt")
        return markers[-1] if markers else None

    def _prompt_assist(self, data):
        spec = self._fixture["prompt"]["assist"]
        for key in ("mode", "system", "prompt", "model", "image"):
            if data.get(key) is not None and not isinstance(data[key], str):
                raise _Validation(key)
        if data.get("response_format") not in (None, "json_object"):
            raise _Validation("response_format")
        if data.get("feature") not in (None, "prompt_studio", "tag_studio"):
            raise _Validation("feature")
        prompt = data.get("prompt") or ""
        scenario = self._assist_scenario(prompt)
        meta = {"request_id": str(uuid.uuid4()), "processing_time": 0.01}
        if data.get("mode", "chat") != "chat":
            return _json(200, dict(spec["response_failed"], **meta, error_message="unsupported mode"))
        if scenario in ("fail", "notjson"):
            failed = dict(spec["response_failed"], **meta)
            if scenario == "fail":
                failed["error_message"] = "OpenRouter HTTP 503: upstream"
            return _json(200, failed)

        digest = hashlib.sha256(((data.get("system") or "") + "\n" + prompt).encode("utf-8")).hexdigest()[:8]
        if (scenario not in ("nokeys", "plain") and data.get("response_format") == "json_object"
                and "`style_note_en`" in (data.get("system") or "")):
            # 화풍 추출 요청(시스템 글이 style_note_en 을 요구) — 쓸 수 있는 화풍 글을 돌려준다(BL-61 ④). 그림마다 글이 달라지게
            # 그림 data 의 지문을 한 조각 넣는다(영문 소문자 · 쉼표 구 · 240자 이내).
            tag = hashlib.sha256((data.get("image") or "").encode("utf-8")).hexdigest()[:6]
            text = json.dumps({"style_note_en": f"clean thin ink line art, soft cel shading, flat matte color finish, sample {tag}",
                               "summary_ko": "가는 선화에 부드러운 셀 음영, 무광 채색 마감입니다."}, ensure_ascii=False)
            return _json(200, dict(spec["response"], **meta, text=text))
        body = "Apply the requested change to the target in @image1"
        if "@image2" in prompt:
            body += ", following the design reference @image2"
        body += f" (request {digest})."
        if scenario == "token9":
            body += " Include @image9."
        elif scenario == "korean":
            body = "요청한 수정을 @image1 의 대상에 적용합니다."
        elif scenario == "long":
            body = body.ljust(5000, "x")
        if scenario == "nokeys":
            text = '{"prompt": "x"}'
        elif scenario != "plain" and data.get("response_format") == "json_object":
            text = json.dumps({"body_en": body, "summary_ko": "요청한 수정을 @image1 의 대상에 적용합니다."}, ensure_ascii=False)
        else:
            text = body
        return _json(200, dict(spec["response"], **meta, text=text))

    def _model_input(self, name, spec, data, groups):
        """스튜디오의 요청 계약을 검사하되 입력 오류도 접수된 잡의 실패로 돌려준다."""
        limits = self._fixture["models"]["limits"][name]
        errors = spec["errors"]["input"]
        kind = "gemini" if limits.get("family") == "nano-banana" else "ideogram" if "ideogram" in spec["request"] else "seedream"
        inputs = [value for group in groups for value in group]
        used = inputs[:limits["max_inputs"]] if kind == "seedream" else inputs
        size = [1024, 1024]
        error = None
        forbidden = any(key in data for key in spec["never"])
        if kind == "gemini":
            gemini = self._fixture["models"]["limits"]["gemini"]
            ratio = data.get("aspect_ratio")
            # Forge는 잘못된 비율·해상도를 말없이 바꾸지만, 가짜는 스튜디오의 잘못된 요청을 잡으려고 실패시킨다.
            if (forbidden or not isinstance(ratio, str) or ratio not in gemini["ratios"]
                    or any(not isinstance(data.get(key), str) or data[key] not in choices
                           for key, choices in limits["opts"].items())
                    or len(inputs) > limits["max_inputs"]):
                error = "생성 요청이 올바르지 않습니다."
            else:
                scale = gemini["image_sizes"][data["image_size"]]
                size = [side * scale for side in gemini["ratio_sizes"][ratio]]
        elif kind == "seedream":
            if "background" in data:
                error = errors[1] + "."
            else:
                value = data.get("image_size")
                valid = isinstance(value, str) and re.fullmatch(r"[0-9]{1,7}x[0-9]{1,7}", value) is not None
                if valid:
                    size = list(map(int, value.split("x")))
                # 서버 자체의 창 — 같은 서버 모델을 스튜디오의 두 항목(2K·4K 창)이 나눠 쓰므로 스튜디오 항목의 창(area)과 다를 수 있다
                lo, hi = limits.get("server_area", limits["area"])
                if (forbidden or not valid or min(size) <= 0 or not lo <= size[0] * size[1] <= hi
                        or max(size) > limits["max_ratio"] * min(size)):
                    error = errors[0] + f" WxH 형식, {lo}~{hi}화소, 긴 변은 짧은 변의 {limits['max_ratio']}배 이하여야 합니다."
            if not data["prompt"].strip():
                error = errors[2] + "."
        else:
            options = data.get("ideogram", {})
            if (forbidden or not isinstance(options, dict) or set(options) - set(spec["ideogram_keys"])
                    or options.get("quality", limits["default_quality"]) not in ("very_low", *limits["qualities"])):
                error = errors[3] + " — 옵션이 올바르지 않습니다."
            elif len(inputs) > limits["max_inputs"]:
                error = errors[1] + "까지 보낼 수 있습니다."
            elif not 1 <= data.get("num_outputs", 1) <= limits["max_n"]:
                error = errors[2] + "."
            elif not data["prompt"].strip() or len(data["prompt"]) > 10000:
                error = errors[0] + "."
        first = None
        if error is None:
            original_size = []
            try:
                first = _input_source([used], size_out=original_size)
            except _Validation:
                if kind != "ideogram":
                    raise
                error = errors[5] + "."
            if kind == "ideogram" and original_size:
                size = original_size
                # 변의 배수가 정해진 항목(4.6): 첫 입력의 크기가 곧 받을 크기다 — 그 항목의 창 밖이면 스튜디오가 크기를 잘못 맞춘 것이다
                if "step" in limits and error is None:
                    lo, hi = limits["area"]
                    if (any(side % limits["step"] or not limits["min_side"] <= side <= limits["max_side"] for side in size)
                            or not lo <= size[0] * size[1] <= hi or max(size) > limits["max_ratio"] * min(size)):
                        error = errors[3] + " — 원본 크기가 올바르지 않습니다."
                        first = None
        failure = None
        if error is not None:
            failure = dict(self._fixture["job"]["failed_ailabs"], error_message=kind + ": " + error)
        return kind, first, tuple(size), failure, list(range(len(used))) if failure is None else []

    def _validate_id(self, value, field):
        rules = self._fixture["generate"]["request_rules"]
        if (not isinstance(value, str) or not 1 <= len(value) <= rules["request_id_max"]
                or re.fullmatch(rules["request_id_pattern"], value) is None):
            raise _Validation(field)

    @staticmethod
    def _org(account, organization):
        return organization == "org1" and not account.startswith("outsider")

    @staticmethod
    def _organization(organization):
        if (not isinstance(organization, str) or not 1 <= len(organization) <= 128
                or any(character.isspace() or ord(character) < 32 for character in organization)):
            raise _Validation("organization_id")
        return organization

    @staticmethod
    def _integer(query, name, default, minimum, maximum):
        value = query.get(name, [str(default)])
        if len(value) != 1 or re.fullmatch(r"[0-9]{1,12}", value[0]) is None:
            raise _Validation(name)
        number = int(value[0])
        if not minimum <= number <= maximum:
            raise _Validation(name)
        return number

    def _scenario(self, prompt):
        result = {"delay": 0.0, "queue": None, "partial": None, "fail": None, "changed": False, "empty": False}
        markers = re.findall(r"\[\[fake:([^\]]+)\]\]", prompt)
        for marker in markers:
            name, _, value = marker.partition("=")
            try:
                if name == "delay":
                    delay = float(value)
                    if not math.isfinite(delay) or not 0 <= delay <= 86400:
                        raise ValueError
                    result[name] = delay
                elif name == "queue":
                    position, total = map(int, value.split("/"))
                    if not 1 <= position <= total <= 1000000:
                        raise ValueError
                    result[name] = (position, total)
                elif name == "partial":
                    if not value.isascii() or not value.isdigit() or len(value) > 3:
                        raise ValueError
                    result[name] = int(value)
                elif name == "fail":
                    if value not in ("user", "ailabs"):
                        raise ValueError
                    result[name] = value
                elif name in ("changed", "empty"):
                    result[name] = True
            except (ValueError, OverflowError):
                raise _Validation("prompt") from None
        if result["queue"] and not any(marker.startswith("delay=") for marker in markers):
            result["delay"] = 6.0
        return result

    def _record_submission(self, data, checkpoint):
        record = {"keys": sorted(key if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", key) else "<invalid>"
                                 for key in data), "checkpoint": checkpoint, "provider_calls": []}
        self.requests.append(record)
        return record

    @staticmethod
    def _job_id(account, request_id):
        if not request_id:
            return str(uuid.uuid4())
        key = json.dumps({"user_id": "u_" + account, "request_id": request_id, "index": 0},
                         sort_keys=True, separators=(",", ":"))
        return str(uuid.uuid5(_NAMESPACE, key))

    def _reused(self, job_id, record):
        job = self._update_job(job_id)
        record.update(job_id=job_id, reused=True, effective_checkpoint=job["request_data"].get("checkpoint"))
        return _json(200, {"job_id": job_id, "job_ids": [job_id], "status": job["status"]})

    def _submit(self, account, data):
        fixture = self._fixture["generate"]
        rules = fixture["request_rules"]
        models = self._fixture["models"]
        checkpoint = data.get("checkpoint")
        model = next(((name, spec) for name, spec in models["requests"].items()
                      if spec["request"]["checkpoint"] == checkpoint), None)
        known = checkpoint in models["names"].values()
        record = self._record_submission(data, checkpoint if known else None)
        retired = known and checkpoint in self._retired
        prompt = data.get("prompt")
        if not isinstance(prompt, str) or (not prompt.strip() and model is None):
            raise _Validation("prompt")
        if not known:
            raise _Validation("checkpoint")
        organization = self._organization(data.get("organization_id"))
        if not self._org(account, organization):
            return self._error("org_denied")
        count = data.get("num_outputs", 1)
        ideogram = model is not None and "ideogram" in model[1]["request"] and not retired
        if type(count) is not int or (not ideogram and not rules["num_outputs"][0] <= count <= rules["num_outputs"][1]):
            raise _Validation("num_outputs")
        request_id = data.get("request_id")
        if "request_id" in data:
            self._validate_id(request_id, "request_id")
        groups = data.get("input_images", [[]])
        if (not isinstance(groups, list) or any(not isinstance(group, list)
                or (model is None and not retired and len(group) > rules["max_inputs_per_group"]) for group in groups)):
            raise _Validation("input_images")
        kind, failure = "gpt", None
        effective = checkpoint
        used = list(range(sum(map(len, groups))))
        if retired:
            # 목록에만 있는 대체 모델을 사용한다. 실제 공급자를 부르지는 않는다.
            effective = next(row["checkpoint"] for row in models["catalog"]["response"]["models"]
                             if row["checkpoint"] not in models["names"].values())
            kind = "fallback"
            original_size = []
            first = _input_source(groups, size_out=original_size)
            width, height = original_size or (1024, 1024)
            size = f"{width}x{height}"
        elif model is not None:
            kind, first, (width, height), failure, used = self._model_input(*model, data, groups)
            size = f"{width}x{height}"
        else:
            first = _input_source(groups)
            size = data.get("size", "1024x1024")
            if not isinstance(size, str) or re.fullmatch(r"[0-9]{1,4}x[0-9]{1,4}", size) is None:
                raise _Validation("size")
            width, height = map(int, size.split("x"))
            if not (1 <= width <= 3840 and 1 <= height <= 3840 and width * height <= 8294400):
                raise _Validation("size")
        record.update(effective_checkpoint=effective, retired=retired, input_count=sum(map(len, groups)), used_input_indices=used)
        scenario = self._scenario(prompt)
        job_id = self._job_id(account, request_id)
        if job_id in self.jobs:
            return self._reused(job_id, record)
        summary = {key: value for key, value in data.items() if key in fixture["request"] and key != "input_images"}
        summary.update(prompt=prompt, num_outputs=count, size=size)
        if kind != "gpt":
            # 새 경로는 검증하지 않은 옵션 값을 되비추지 않는다. 요청 키는 requests 에 따로 남긴다.
            summary = dict(checkpoint=effective, prompt=prompt, num_outputs=count, organization_id=organization)
            if request_id is not None:
                summary["request_id"] = request_id
            if kind == "seedream" and failure is None:
                summary["image_size"] = size
        autopilot = data.get("prompt_autopilot")
        state = dict(scenario, size=(width, height), source=first, changed=scenario["changed"] or "prompt_autopilot" not in data
                     or isinstance(autopilot, dict) and "candidate_prompt" in autopilot)
        if kind != "gpt":
            record["provider_calls"] = list(range(count if kind in ("seedream", "gemini") else 1)) if failure is None else []
            state.update(kind=kind, input_error=failure, changed=scenario["changed"], record=record)
        return self._new_job(account, job_id, "generate", summary, state, record)

    def _submit_post(self, account, data, tool):
        checkpoint = data.get("checkpoint")
        known = tool == "upscale" and isinstance(checkpoint, str) and checkpoint in _UPSCALE_MODELS
        record = self._record_submission(data, checkpoint if known else None)
        record["job_type"] = tool
        if "request_id" in data:
            self._validate_id(data["request_id"], "request_id")
        organization = data.get("organization_id")
        if organization is not None and not self._org(account, self._organization(organization)):
            return self._error("org_denied")
        groups = data.get("input_images")
        if (not isinstance(groups, list) or len(groups) != 1 or not isinstance(groups[0], list)
                or len(groups[0]) != 1 or not isinstance(groups[0][0], str)):
            raise _Validation("input_images")
        header, separator, encoded = groups[0][0].partition(",")
        if not separator or not re.fullmatch(r"data:image/[A-Za-z0-9][A-Za-z0-9.+-]*;base64", header):
            raise _Validation("input_images")
        if tool == "upscale":
            strings = {"checkpoint": None}
            integers = {"scale": (2, 1, 16)}
        else:
            strings = {"model": "RMBG-2.0", "model_node": "RMBG", "background": "Alpha"}
            integers = {"mask_offset": (0, -64, 64), "mask_blur": (0, 0, 64)}
        summary = {k: data[k] for k in ("request_id", "organization_id") if k in data}
        for key, default in strings.items():
            value = data.get(key, default)
            if not isinstance(value, str):
                raise _Validation(key)
            summary[key] = value
        for key, (default, lo, hi) in integers.items():
            value = data.get(key, default)
            if type(value) is not int or not lo <= value <= hi:
                raise _Validation(key)
            summary[key] = value
        prompt = data.get("prompt")
        state = self._scenario(prompt if isinstance(prompt, str) else "")
        job_id = self._job_id(account, data.get("request_id"))
        if job_id in self.jobs:
            return self._reused(job_id, record)

        source, size, error = None, None, None
        if tool == "upscale" and checkpoint not in _UPSCALE_MODELS:
            error = "알 수 없는 업스케일 모델입니다."
        else:
            try:
                source = base64.b64decode(encoded, validate=True)
                with _picture(source)[0] as picture:
                    size = tuple(side * summary.get("scale", 1) for side in picture.size)
                if Image.MAX_IMAGE_PIXELS and size[0] * size[1] > Image.MAX_IMAGE_PIXELS:
                    error = "후보정 결과가 개발용 이미지 처리 한도를 넘습니다."
            except Exception:
                error = "입력 데이터를 그림으로 읽을 수 없습니다."
        failure = dict(self._fixture["job"]["failed_user"], error_message=error) if error else None
        state.update(source=None if error else source, size=size, input_error=failure, changed=False)
        record.update(input_count=1, used_input_indices=[] if error else [0], provider_calls=[] if error else [0])
        return self._new_job(account, job_id, tool, summary, state, record)

    def _new_job(self, account, job_id, job_type, summary, state, record):
        now = self._now()
        job = copy.deepcopy(self._fixture["job"]["pending"])
        queue = state["queue"]
        job.update(id=job_id, user_id="u_" + account, job_type=job_type, created_at=_stamp(now), request_data=summary,
                   queue_position=queue[0] if queue else None, queue_total=queue[1] if queue else None)
        while len(self.jobs) >= _MAX_JOBS:
            oldest = next(iter(self.jobs))
            del self.jobs[oldest]
            del self._states[oldest]
            for key in list(self._rendered):
                if key[0] == oldest:
                    self._rendered_bytes -= len(self._rendered.pop(key))
        self.jobs[job_id] = job
        self._states[job_id] = dict(state, at=now, polls=0)
        record.update(job_id=job_id, reused=False)
        return _json(200, {"job_id": job_id, "job_ids": [job_id], "status": "pending"})

    def _update_job(self, job_id, poll=False):
        job = self.jobs[job_id]
        state = self._states[job_id]
        if job["status"] in ("completed", "failed"):
            return job
        now = max(state["at"], self._now())
        delay = state["delay"]
        post = job["job_type"] != "generate"
        if post and not delay and not poll:
            return job
        queued = state["queue"] is not None
        start = state["at"] + (delay / 2 if queued else 0)
        end = state["at"] + delay
        duration = end - start
        if duration > 0 and queued and now < start:
            job["queue_position"] = max(1, state["queue"][0] - state["polls"])
            if poll:
                state["polls"] += 1
            return job
        first_post_poll = post and not delay and job["status"] == "pending"
        job.update(status="processing", queue_position=None, queue_total=None,
                   started_at=_stamp(start), execution_deadline_at=None if post else _stamp(start + 1200))
        # 지연 표지가 없는 후보정도 첫 조회에서 processing 을 한 번 보여 준다.
        if now < end or first_post_poll:
            job["progress"] = max(1, min(99, int(100 * (now - start) / duration))) if duration else 1
            if job["job_type"] == "bg_removal" and not state["input_error"] and not state["fail"]:
                job["result_data"] = self._job_result(job_id)
            return job
        job.update(progress=100, completed_at=_stamp(end))
        if state.get("input_error") is not None:
            job.update(state["input_error"])
            return job
        if state["fail"]:
            job.update(copy.deepcopy(self._fixture["job"]["failed_" + state["fail"]]))
            if state.get("kind") == "seedream":
                job["error_message"] = "seedream: " + job["error_message"]
            return job
        job.update(status="completed", result_data=self._job_result(job_id))
        return job

    def _job_result(self, job_id):
        job, state = self.jobs[job_id], self._states[job_id]
        count = job["request_data"].get("num_outputs", 1)
        actual = 0 if state["empty"] else min(count, state["partial"] if state["partial"] is not None else count)
        metadata = [{} for _ in range(actual)]
        kind = state.get("kind")
        if kind in ("seedream", "ideogram", "gemini"):
            indices = list(range(actual))
            if kind in ("seedream", "gemini") and 1 < actual < count:
                indices[-1] = count - 1
            metadata = [{"call_index": index} for index in indices]
            if kind == "ideogram":
                for item in metadata:
                    item["prompt_used"] = job["request_data"]["prompt"]
            if kind != "gemini" and state["changed"] and actual:
                metadata[-1]["prompt_used"] = job["request_data"]["prompt"] + " (rewritten)"
            state["record"]["successful_calls"] = indices if kind in ("seedream", "gemini") else ([0] if actual else [])
        elif state["changed"] and actual:
            metadata = [{"arm": "control", "call_index": i} for i in range(actual)]
            metadata[-1].update(arm="autopilot", prompt_used=job["request_data"]["prompt"] + " (rewritten)")
        result = {"images": [f"{self.media_origin}/fake-media/{job_id}/{i}.png" for i in range(actual)],
                  "result_ids": [f"{job_id}:{i}" for i in range(actual)], "result_metadata": metadata,
                  "thumbnails": [{} for _ in range(actual)], "saved_id": job_id}
        if actual < count and kind not in ("seedream", "gemini"):
            result["warning"] = self._fixture["job"]["completed_partial"]["result_data"]["warning"]
        return result

    def _history(self, account, query):
        organization = query.get("organization_id", [None])[0]
        if organization is None:
            raise _Validation("organization_id")
        if not self._org(account, organization):
            return self._error("org_denied")
        limit = self._integer(query, "limit", 40, 1, 100)
        cursor = query.get("cursor", [""])[0]
        offset = 0
        if cursor:
            try:
                offset = json.loads(base64.b64decode(cursor, altchars=b"-_", validate=True))["offset"]
                if type(offset) is not int or offset < 0:
                    raise ValueError
            except Exception:
                raise _Validation("cursor") from None
        search = query.get("search", [""])[0]
        try:
            pattern = re.compile(search, re.I)
            since = datetime.fromisoformat(query["date_start"][0].replace("Z", "+00:00")) if query.get("date_start") else None
            if since is not None and since.tzinfo is None:
                raise ValueError
        except (ValueError, re.error):
            raise _Validation("search/date_start") from None
        view = query.get("view", ["summary"])[0]
        jobs = [self._update_job(key) for key, job in reversed(self.jobs.items())
                if self._org(job["user_id"].removeprefix("u_"), organization)]
        jobs = [job for job in jobs if job["status"] == "completed" and job["result_data"]["images"]]
        jobs.sort(key=lambda job: (self._states[job["id"]]["at"] + self._states[job["id"]]["delay"],
                                   self._states[job["id"]]["at"]), reverse=True)
        templates = self._fixture["history"]["response"]["items"]
        items = []
        for job in jobs:
            urls = job["result_data"]["images"]
            common = {"prompt": job["request_data"].get("prompt", ""), "created_at": job["created_at"],
                      "created_by": job["user_id"], "is_favorite": False, "generation_type": job["job_type"],
                      "batch_id": job["id"]}
            if len(urls) == 1:
                item = copy.deepcopy(templates[0])
                item.update(common, id=job["id"] + ":0", result_id=job["id"] + ":0", statement_id=job["id"],
                            result_index=0, result_url=urls[0], thumbnail_url=urls[0],
                            batch_position=0,
                            model_used=job["request_data"].get("checkpoint", job["request_data"].get("model")),
                            completed_at=job["completed_at"],
                            parameters=dict(zip(("width", "height"), self._states[job["id"]]["size"])), history_view=view)
            else:
                item = copy.deepcopy(templates[1])
                item.update(common, id=job["id"], num_outputs=len(urls), completed_at=job["completed_at"], items=[])
                for index, url in enumerate(urls):
                    child = copy.deepcopy(templates[1]["items"][min(index, 1)])
                    child.update(common, id=f"{job['id']}:{index}", result_url=url, batch_position=index,
                                 thumbnail_url=url if child["thumbnail_url"] is not None else None,
                                 model_used=job["request_data"]["checkpoint"])
                    item["items"].append(child)
            items.append(item)
        items.extend(copy.deepcopy(self._seed_history(account)))
        def selected(item):
            model = item.get("model_used") or (item.get("items") or [{}])[0].get("model_used")
            return (pattern.search(item["prompt"]) is not None
                    and (not query.get("user_id") or item.get("created_by") == query["user_id"][0])
                    and (not query.get("model_used") or model == query["model_used"][0])
                    and (not query.get("is_favorite") or item.get("is_favorite") is (query["is_favorite"][0] == "true"))
                    and (since is None or datetime.fromisoformat(item["created_at"]) >= since))
        items = [item for item in items if selected(item)]
        items.sort(key=lambda item: item.get("completed_at") or item["created_at"], reverse=True)
        more = offset + limit < len(items)
        next_cursor = base64.urlsafe_b64encode(json.dumps({"offset": offset + limit}).encode()).decode() if more else None
        return _json(200, {"items": items[offset:offset + limit], "limit": limit, "next_cursor": next_cursor, "has_more": more, "trace_id": uuid.uuid4().hex})

    def _seed_history(self, account):
        if account not in self._history_seed:
            try:
                from .bmk_design_patch_prompt import PROMPT_HEAD
            except ImportError:
                from bmk_design_patch_prompt import PROMPT_HEAD
            items = []
            for i, kind in enumerate(("generate", "generate", "generate", "upscale", "bg_removal", "generate")):
                ident = str(uuid.uuid5(_NAMESPACE, account + ":history:" + str(i)))
                stamp = _stamp(self._now() - (i + 1) * 86400)
                common = dict(created_by="u_teammate" if i == 1 else "u_" + account,
                              is_favorite=i % 2 == 0, generation_type=kind,
                              prompt=PROMPT_HEAD + " 개발 조각" if i == 2 else "개발 그림 [의상] " + str(i),
                              created_at=stamp, completed_at=stamp, batch_id=ident)
                children = []
                for pos in range(3 if i == 0 else 1):
                    path = f"/fake-media/seed-{ident}-{pos}.png"
                    self._media[path] = ("image/png", _png((320, 256), "FAKE HISTORY", f"{ident}:{pos}"))
                    child = copy.deepcopy(self._fixture["history"]["response"]["items"][0])
                    child.update(common, id=f"{ident}:{pos}", result_id=f"{ident}:{pos}", statement_id=ident,
                                 result_index=pos, batch_position=pos, result_url=self.media_origin + path,
                                 thumbnail_url=self.media_origin + path,
                                 model_used="gpt_image_26_sunburst" if i % 2 == 0 else "dev_model")
                    children.append(child)
                items.append(dict(common, id=ident, num_outputs=3, items=children) if len(children) > 1 else children[0])
            self._history_seed[account] = items
        return self._history_seed[account]

    def _account_assets(self, account):
        if account not in self._assets:
            assets = []
            for index, (name, folder) in enumerate((("레퍼런스 시트 A", "레퍼런스/의상"),
                                                    ("색상 시트 B", "레퍼런스/색상"), ("구도 시트 C", "구도"),
                                                    ("의상 시트 D", "레퍼런스/의상"), ("빈 폴더 시트 E", ""), ("외부 자료 F", "외부"))):
                asset = copy.deepcopy(self._fixture["assets"]["response"][0])
                asset_id = "a_" + uuid.uuid5(_NAMESPACE, f"{account}:asset:{index}").hex
                path = f"/fake-media/{asset_id}.png"
                png = _png((256, 256), f"FAKE FORGE ASSET {index + 1}", asset_id)
                self._media[path] = ("image/png", png)
                asset.update(id=asset_id, owner_id="u_" + account, name=name, folder_path=folder,
                             storage_key=f"org1/u_{account}/asset/{asset_id}.png", url=self.media_origin + path,
                             thumbnail_url=self.media_origin + path, width=256, height=256, size_bytes=len(png),
                             client_request_id=f"dev-asset-{index}", tags=[folder.split("/")[-1], "Costume", "개발", "시트"],
                             created_at=_stamp(self._now() - index * 3600))
                if index == 5:
                    asset.update(url="https://outside.example/image.png", thumbnail_url="https://outside.example/thumb.png")
                assets.append(asset)
            self._assets[account] = assets
        return self._assets[account]

    def _upload_url(self, account, data):
        content_type, size = data.get("content_type"), data.get("size_bytes")
        if not isinstance(content_type, str) or content_type not in _IMAGE_TYPES:
            raise _Validation("content_type")
        if type(size) is not int or not 1 <= size <= self._fixture["asset_upload"]["max_bytes"]:
            raise _Validation("size_bytes")
        if not isinstance(data.get("filename"), str) or not data["filename"] or data.get("kind", "asset") != "asset":
            raise _Validation("filename")
        key = f"org1/u_{account}/asset/{uuid.uuid4().hex}"
        signature = secrets.token_urlsafe(24)
        # 자료 등록 전까지의 임시 올리기만 보관한다. 오래된 서명·본문도 함께 버린다.
        while len(self._uploads) >= _MAX_UPLOADS:
            del self._uploads[next(iter(self._uploads))]
        self._uploads[key] = {"account": account, "content_type": content_type, "size_bytes": size,
                              "sig": signature, "data": None, "complete": False}
        return _json(200, {"upload_url": f"{self.media_origin}/fake-upload/{key}?" + urlencode({"sig": signature}),
                           "file_url": "", "s3_key": key})

    def _put(self, key, query, headers, body):
        upload = self._uploads.get(key)
        signature = query.get("sig", [""])
        if (upload is None or len(signature) != 1 or not signature[0].isascii()
                or not secrets.compare_digest(signature[0], upload["sig"])):
            return _json(403, {"detail": "Invalid upload signature"})
        if upload["complete"]:
            return _json(409, {"detail": "Upload already completed"})
        if (body is None or len(body) != upload["size_bytes"]
                or headers.get("content-type", "").split(";", 1)[0] != upload["content_type"]):
            raise _Validation("upload")
        try:
            picture, image_format = _picture(body)
            if image_format != _IMAGE_TYPES[upload["content_type"]]:
                raise ValueError
        except Exception:
            raise _Validation("upload") from None
        upload.update(data=body, size=picture.size)
        return 200, {"Content-Type": "application/octet-stream"}, b""

    def _asset_write(self, account, path, data):
        if not self._org(account, data.get("organization_id")):
            return self._error("org_denied")
        if path.endswith("/upload-url"):
            return self._upload_url(account, data)
        key = data.get("s3_key")
        if not isinstance(key, str):
            raise _Validation("s3_key")
        if path == "/api/library/assets":
            request_id = data.get("client_request_id")
            self._validate_id(request_id, "client_request_id")
            previous = self._created.get((account, request_id))
            if previous:
                if previous["storage_key"] != key:
                    conflict = self._fixture["asset_upload"]["create"]["conflict"]
                    return _json(conflict["status"], conflict["response"])
                return self._asset_response(previous)
        upload = self._uploads.get(key)
        if upload is None or upload["account"] != account or upload["data"] is None:
            raise _Validation("s3_key")
        if path.endswith("/uploads/complete"):
            upload["complete"] = True
            return _json(200, {"size_bytes": len(upload["data"]), "content_type": upload["content_type"]})
        if not upload["complete"]:
            raise _Validation("s3_key")
        if not isinstance(data.get("name"), str) or not data["name"].strip():
            raise _Validation("name")
        if data.get("content_type") != upload["content_type"]:
            raise _Validation("content_type")
        if any(type(data.get(key)) is not int or data[key] != value for key, value in zip(("width", "height"), upload["size"])):
            raise _Validation("dimensions")
        assets = self._account_assets(account)
        asset = copy.deepcopy(self._fixture["assets"]["response"][0])
        asset_id = "a_" + uuid.uuid4().hex
        suffix = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}[upload["content_type"]]
        media_path = f"/fake-media/{asset_id}{suffix}"
        self._media[media_path] = (upload["content_type"], upload["data"])
        asset.update(id=asset_id, owner_id="u_" + account, name=data["name"], folder_path="", storage_key=key,
                     url=self.media_origin + media_path, thumbnail_url=self.media_origin + media_path,
                     content_type=upload["content_type"], size_bytes=len(upload["data"]), tags=[],
                     width=upload["size"][0], height=upload["size"][1], client_request_id=request_id,
                     content_hash=hashlib.sha256(upload["data"]).hexdigest(), created_at=_stamp(self._now()), updated_at=_stamp(self._now()))
        assets.insert(0, asset)
        self._created[(account, request_id)] = asset
        del self._uploads[key]
        return self._asset_response(asset)

    def _asset_response(self, asset):
        return _json(200, {key: asset[key] for key in self._fixture["asset_upload"]["create"]["response"]})

    def _get_media(self, path):
        if path in self._media:
            content_type, data = self._media[path]
            return 200, {"Content-Type": content_type}, data
        match = re.fullmatch(r"/fake-media/([a-f0-9-]+)/([0-9]{1,2})\.png", path)
        if match and match[1] in self.jobs:
            job = self._update_job(match[1])
            slot = int(match[2])
            if job["result_data"] and slot < len(job["result_data"]["images"]):
                key = (match[1], slot)
                if key in self._rendered:
                    self._rendered.move_to_end(key)
                    return 200, {"Content-Type": "image/png"}, self._rendered[key]
                state = self._states[match[1]]
                source = _picture(state["source"])[0] if state["source"] is not None else None
                if job["job_type"] == "generate":
                    png = _png(state["size"], "FAKE FORGE", f"{match[1]}:{slot}", source)
                else:
                    with source:
                        png = _post_png(source, job["job_type"], job["request_data"], state["size"])
                if len(png) <= _MAX_RENDERED_BYTES:
                    while self._rendered and (len(self._rendered) >= _MAX_RENDERED
                                             or self._rendered_bytes + len(png) > _MAX_RENDERED_BYTES):
                        self._rendered_bytes -= len(self._rendered.popitem(last=False)[1])
                    self._rendered[key] = png
                    self._rendered_bytes += len(png)
                return 200, {"Content-Type": "image/png"}, png
        return _json(404, {"detail": "Not Found"})

    def _authenticated_account(self, authorization):
        bearer = re.fullmatch(r"Bearer (.+)", authorization, re.I) if isinstance(authorization, str) else None
        token = _TOKEN.fullmatch(bearer[1]) if bearer else None
        try:
            if token and (token[2] is None or int(token[2]) > self._now()):
                return token[1]
        except ValueError:
            pass
        return None

    @staticmethod
    def _prompt_log_copy(value):
        if isinstance(value, list):
            return [FakeForge._prompt_log_copy(item) for item in value]
        if not isinstance(value, dict):
            return value
        saved = {}
        for key, item in value.items():
            if key in ("image", "images"):
                raw = item if isinstance(item, str) else json.dumps(item, ensure_ascii=False, separators=(",", ":"))
                size = len(raw.encode("utf-8", errors="surrogatepass"))
                saved[key] = f"<image {size} bytes>"
            else:
                saved[key] = FakeForge._prompt_log_copy(item)
        return saved

    def _record_prompt(self, method, path, headers, body):
        spec = self._fixture["prompt"]
        authorization = next((v for k, v in headers.items() if k.lower() == "authorization"), None)
        data, saved, dropped = None, None, []
        if method.upper() == "POST" and isinstance(body, bytes) and len(body) <= _BODY_LIMIT:
            try:
                parsed = json.loads(body)
            except (ValueError, UnicodeError):
                parsed = None
            if isinstance(parsed, dict):
                if path == spec["assist"]["path"]:
                    keys = spec["assist"]["passed_keys"]
                    dropped = sorted(parsed.keys() - keys)
                else:
                    keys = spec["prepare"]["request"]
                data = {key: parsed[key] for key in keys if key in parsed}
                saved = self._prompt_log_copy(data)
        with self._lock:
            record = {"path": path, "account": self._authenticated_account(authorization),
                      "body": saved, "dropped": dropped, "classified": False}
            self.prompt_calls.append(record)
        return data, record

    async def handle(self, method: str, url: str, headers: dict, body: bytes | None = None,
                     timeout: float | None = None) -> tuple[int, dict, bytes]:
        """ForgeClient 의 전송 함수 모양. 모르는 경로는 404 {"detail": "Not Found"}."""
        try:
            parsed = urlsplit(url)
            query = parse_qs(parsed.query, keep_blank_values=True)
            with self._lock:
                self.calls.append((method.upper(), parsed.path))
                allowed = {"organization_id", "limit", "offset", "view", "cursor", "search", "user_id", "model_used", "is_favorite", "date_start"}
                bearer = next((v.removeprefix("Bearer ") for k, v in headers.items() if k.lower() == "authorization"), "")
                self.query_calls.append((method.upper(), parsed.path, {k: [
                    _TOKEN.sub("", v.replace(bearer, "") if bearer else v) for v in values] if k in allowed else []
                    for k, values in query.items()}))
                fault = self.fault
                if (fault and fault.get("times", 0) > 0 and fault.get("path") == parsed.path
                        and all(query.get(k) == [str(v)] for k, v in fault.get("query", {}).items())):
                    fault["times"] -= 1
                    fault = dict(fault)
                else:
                    fault = None
            prompt_request = None
            if fault:
                if parsed.path in self._prompt_routes:
                    # 지연 중 취소되거나 오류 응답으로 끝나도 한 번만 기록한다.
                    prompt_request = await asyncio.to_thread(self._record_prompt, method, parsed.path, headers, body)
                await asyncio.sleep(fault.get("delay", 0))
                if fault.get("status", 200) != 200:
                    return _json(fault["status"], {"detail": "Development fault"})
            # 이미지 작업과 상태 잠금 대기를 모두 이벤트 루프 밖에서 수행한다.
            return await asyncio.to_thread(self._handle, method, url, headers, body, prompt_request)
        except Exception:
            return _json(500, {"detail": "Internal Server Error"})

    def _handle(self, method, url, headers, body, prompt_request=None):
        try:
            with self._lock:
                parsed = urlsplit(url)
                path = parsed.path
                method = method.upper()
                headers = {key.lower(): value for key, value in headers.items()}
                query = parse_qs(parsed.query, keep_blank_values=True)
                routes = {"/auth/me": ("GET",), "/api/access/summary": ("GET",),
                          "/api/image/templates": ("GET",), **{p: ("POST",) for p in _POST_ROUTES},
                          "/api/image/generate": ("POST",), "/api/image/history": ("GET",),
                          "/api/library/assets": ("GET", "POST"), "/api/library/assets/upload-url": ("POST",),
                          "/api/library/assets/uploads/complete": ("POST",), **self._prompt_routes}
                if path in self._prompt_routes and prompt_request is None:
                    prompt_request = self._record_prompt(method, path, headers, body)
                allowed = routes.get(path)
                if path.startswith("/api/image/jobs/") or path.startswith("/fake-media/"):
                    allowed = ("GET",)
                elif path.startswith("/fake-upload/"):
                    allowed = ("PUT",)
                if allowed is None:
                    return _json(404, {"detail": "Not Found"})
                if method not in allowed:
                    return _json(405, {"detail": "Method Not Allowed"})
                if body is not None and (not isinstance(body, bytes) or len(body) > _BODY_LIMIT):
                    return _json(413, {"detail": "Request body too large"})
                if path.startswith("/fake-media/"):
                    return self._get_media(path)
                if path.startswith("/fake-upload/"):
                    return self._put(path[len("/fake-upload/"):], query, headers, body)
                if "authorization" not in headers and path == "/auth/me":
                    return _json(200, {"authenticated": False})
                account = self._authenticated_account(headers.get("authorization"))
                if account is None:
                    return self._error("invalid_token")
                if prompt_request is not None:
                    prompt = self._fixture["prompt"]
                    if path == prompt["capabilities"]["path"]:
                        return self._prompt_capabilities()
                    if path == prompt["models"]["path"]:
                        return _json(200, prompt["models"]["response"])
                    data, record = prompt_request
                    if data is None:
                        raise _Validation("body")
                    if path == prompt["prepare"]["path"]:
                        return self._prepare_prompt(data, record)
                    return self._prompt_assist(data)
                if path == "/auth/me":
                    return _json(200, {"authenticated": True, "user": {"id": "u_" + account,
                                      "email": account + "@example.com", "name": account, "picture": None}})
                if path == "/api/access/summary":
                    result = copy.deepcopy(self._fixture["access_summary"]["response"])
                    result["serviceWhitelist"]["designPatch"] = not account.startswith("noaccess")
                    if account.startswith("outsider"):
                        result["organizations"] = []
                    return _json(200, result)
                if path == "/api/image/templates":
                    return _json(200, self._catalog())
                if path.startswith("/api/image/jobs/"):
                    job_id = path[len("/api/image/jobs/"):]
                    if job_id not in self.jobs or self.jobs[job_id]["user_id"] != "u_" + account:
                        return self._error("job_not_found")
                    return _json(200, self._update_job(job_id, poll=True))
                if path == "/api/image/history":
                    return self._history(account, query)
                if path == "/api/library/assets" and method == "GET":
                    organization = self._organization(query.get("organization_id", [None])[0])
                    if not self._org(account, organization):
                        return self._error("org_denied")
                    limit = self._integer(query, "limit", 200, 1, 200)
                    offset = self._integer(query, "offset", 0, 0, 10**12 - 1)
                    assets = copy.deepcopy(self._account_assets(account)[offset:offset + limit])
                    for asset in assets:
                        for key in ("url", "thumbnail_url"):
                            if isinstance(asset.get(key), str) and asset[key].startswith(self.media_origin + "/"):
                                asset[key] = asset[key].split("?", 1)[0] + "?issued=" + str(self._now())
                    return _json(200, assets)
                try:
                    data = json.loads(body)
                    if not isinstance(data, dict):
                        raise ValueError
                except (ValueError, TypeError, UnicodeError):
                    raise _Validation("body") from None
                if path == "/api/image/generate":
                    return self._submit(account, data)
                if path in _POST_ROUTES:
                    return self._submit_post(account, data, _POST_ROUTES[path])
                return self._asset_write(account, path, data)
        except _Validation as error:
            result = copy.deepcopy(self._fixture["errors"]["validation"]["response"])
            result["detail"][0].update(loc=["body", str(error)], msg="Invalid value", type="value_error")
            return _json(422, result)
        except Exception:
            return _json(500, {"detail": "Internal Server Error"})


def _loopback_authority(value):
    if not isinstance(value, str) or not value or any(c.isspace() or ord(c) < 32 for c in value):
        raise ValueError
    parsed = urlsplit("//" + value)
    if (parsed.hostname not in ("localhost", "127.0.0.1", "::1") or parsed.username is not None
            or parsed.password is not None or parsed.path or parsed.query or parsed.fragment
            or parsed.netloc != value or value.endswith(":")):
        raise ValueError
    parsed.port
    return value.lower(), "[::1]" if parsed.hostname == "::1" else parsed.hostname


def _refresh_page(query, authority, host, config, fake):
    account = query.get("acct", "alice")
    if not isinstance(account, str) or _ACCOUNT.fullmatch(account) is None:
        raise ValueError
    ttl = FakeForge._integer({"ttl": [query.get("ttl", "120")]}, "ttl", 120, 5, 86400)
    every = FakeForge._integer({"every": [query.get("every", "60")]}, "every", 60, 2, 3600)
    silent = query.get("silent", "0")
    if silent not in ("0", "1"):
        raise ValueError
    token = issue_token(account, ttl, clock=fake._now)
    expiry = int(token.rsplit(":", 1)[1])
    origin = f"http://{host}:{config.port}"
    source = origin + "/?" + urlencode({"parent_origin": "http://" + authority})
    source += "#" + urlencode({"token": token, "organization_id": "org1"})
    script = (f"let expires = {expiry};\n"
              'const remaining = document.getElementById("remaining");\n'
              'function countdown() { remaining.textContent = "남은 시간: " + Math.max(0, expires - Math.floor(Date.now() / 1000)) + "초"; }\n'
              'countdown();\nsetInterval(countdown, 1000);\n')
    if silent != "1":
        # 검증된 값도 JSON 리터럴로 넣어 HTML/JavaScript 경계를 지킨다.
        encoded_origin = json.dumps(origin).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
        script += (f"const appOrigin = {encoded_origin};\nconst account = {json.dumps(account)};\n"
                   'const iframe = document.getElementById("studio");\n'
                   f"function refresh() {{\n  expires = Math.floor(Date.now() / 1000) + {ttl};\n"
                   '  const token = "dev:" + account + ":" + expires;\n'
                   '  iframe.contentWindow.postMessage({type: "design-patch-session", token, organization_id: "org1"}, appOrigin);\n'
                   '  countdown();\n}\n'
                   f"setInterval(refresh, {every * 1000});\n"
                   'window.addEventListener("message", function(event) {\n'
                   '  if (event.origin === appOrigin && event.source === iframe.contentWindow &&\n'
                   '      event.data && event.data.type === "design-patch-session-request") refresh();\n});\n')
    return ('<!doctype html><html lang="ko"><meta charset="utf-8"><title>Forge 개발</title>'
            '<body style="margin:0;background:#09090b;color:#e4e4e7"><header style="height:64px;display:flex;align-items:center;gap:24px">'
            '<strong>Forge 개발</strong><a style="color:#a1a1aa" href="?acct=alice">alice</a><a style="color:#a1a1aa" href="?acct=bob">bob</a>'
            '<small id="remaining">남은 시간: ' + str(ttl) + '초</small></header>'
            '<iframe id="studio" title="Design Patch Studio" style="display:block;border:0;width:100%;height:calc(100dvh - 64px)" '
            'sandbox="allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox" '
            'allow="clipboard-write" referrerpolicy="origin" src="' + html.escape(source, quote=True) + '"></iframe>'
            '<script>' + script + '</script></body></html>')


def mount(app, config, fake: FakeForge | None = None):
    """가짜 부모 앱(aiohttp)에 가짜 Forge API 라우트와 토큰 갱신 페이지(/refresh)를 붙인다 → FakeForge."""
    from aiohttp import web

    if not config.dev_handoff or config.dev_parent_port is None:
        raise ValueError("가짜 부모 페이지는 개발 모드·부모 포트가 필요합니다")
    if fake is None:
        fake = FakeForge(media_origin=f"http://localhost:{config.dev_parent_port}")

    async def refresh(request):
        try:
            authority, host = _loopback_authority(request.headers.get("Host"))
            if getattr(config, "forge", None) is None:
                return web.Response(status=400, text="토큰 갱신 페이지는 서버를 --forge-api 로 띄웠을 때만 씁니다")
            if any(len(request.query.getall(key)) != 1 for key in request.query):
                raise ValueError
            page = _refresh_page(request.query, authority, host, config, fake)
        except (ValueError, TypeError):
            return web.Response(status=400, text="개발 부모 페이지의 호스트·쿼리를 확인해 주세요")
        return web.Response(text=page, content_type="text/html", headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

    async def forward(request):
        try:
            _loopback_authority(request.headers.get("Host"))
        except ValueError:
            return web.Response(status=400, text="개발 부모 페이지는 루프백 호스트로 열어 주세요")
        try:
            body = await request.clone(client_max_size=_BODY_LIMIT + 1).read()
            response = await fake.handle(request.method, str(request.rel_url), dict(request.headers), body or None)
        except web.HTTPRequestEntityTooLarge:
            response = _json(413, {"detail": "Request body too large"})
        except Exception:
            response = _json(500, {"detail": "Internal Server Error"})
        status, headers, body = response
        return web.Response(status=status, headers=headers, body=body)

    app.router.add_get("/refresh", refresh)
    for path in ("/auth/me", "/api/access/summary", "/api/image/templates", "/api/image/generate", "/api/image/jobs/{job_id}",
                 *_POST_ROUTES, "/api/image/history", "/api/library/assets", "/api/library/assets/upload-url",
                 "/api/library/assets/uploads/complete", "/fake-media/{path:.+}", "/fake-upload/{key:.+}"):
        app.router.add_route("*", path, forward)
    app.router.add_route("*", "/{tail:.*}", forward)
    return fake
