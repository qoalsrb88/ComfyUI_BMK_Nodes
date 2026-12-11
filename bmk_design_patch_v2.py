"""서버 모드의 크롭별 지시문 편집·프롬프트 미리보기."""

import asyncio
import json
import ntpath
import os
from datetime import datetime, timezone

try:
    from . import bmk_design_patch_board as board
    from . import bmk_design_patch_prompt as dprompt
    from . import bmk_design_patch_store as store
except ImportError:
    import bmk_design_patch_board as board
    import bmk_design_patch_prompt as dprompt
    import bmk_design_patch_store as store


_REQUIRED = ("root", "crop_id", "seen", "crop_sig")
_FIELDS = ("purpose", "user_instruction_ko", "ai_auto", "use_project_style")


def _crop(root, m, crop_id):
    if not isinstance(crop_id, str) or not board._CROP_ID_RE.fullmatch(crop_id):
        raise board._Reject(400, "crop_id 형식이 잘못되었습니다")
    crop = board._crop(m, crop_id)
    if crop is None:
        layout = board._layout_or_none(root)
        if layout and board._crop(layout, crop_id):
            raise board._Reject(409, "먼저 반영이 필요합니다", reason="apply_needed")
        raise board._Reject(404, "크롭이 없습니다")
    return crop


def _inputs(root, m, crop, ov):
    prepare = board._route_settings(root, m)["settings"]["prepare"]
    models = board.pl._models()
    try:
        model = models.effective_gen(prepare, store.crop_gen_entries(root).get(crop["id"]))["model"]
    except ValueError as exc:
        raise board._Reject(422, str(exc)) from exc
    refs_dir = (m.get("source") or {}).get("refs_dir") or ""
    spec = dprompt.spec_from_manifest(crop, None, refs_dir, store.project_glossary(root, m), ov)
    roles = dprompt.v2_roles(spec, root)  # Prepare 처럼 표기(ref_style)를 채우기 전의 스펙으로
    if "ref_style" not in (ov or {}):  # Prepare 와 같게: 스펙에 없으면 실행 설정의 표기
        spec["ref_style"] = prepare["ref_style"]
    return model, spec, roles, dprompt.render(spec)


def full_fields(root, m, crop) -> dict:
    """전체 화면 크롭의 응답에 더하는 키(Wave 2 묶음 2-A D756·D758) — {"is_full": true, "request_size": [W, H], "low_res_warn": bool}
    (+ request_problem). 그 밖의 크롭은 빈 dict(응답에 키가 없다). 요청 크기 = Prepare 가 그 크롭에 요청할 크기(효과 모델·옵션)."""
    if crop.get("is_full") is not True:
        return {}
    prepare = board._route_settings(root, m)["settings"]["prepare"]
    models = board.pl._models()
    try:
        eff = models.effective_gen(prepare, store.crop_gen_entries(root).get(crop["id"]))
        x0, y0, x1, y1 = crop["rect"]
        return {"is_full": True, **models.full_request(eff["model"], x1 - x0, y1 - y0, prepare["size_rule"], eff["opts"],
                                                       gpt_size=store.gpt_output_size)}
    except (ValueError, OSError, KeyError):
        return {"is_full": True}  # 생성 설정을 읽지 못함 — 크기 정보 없이


def _read_link(root, crop_id):
    """레퍼런스 연결 파일(refs.json)에서 이 크롭의 연결만 뽑은 글. 다른 크롭의 연결 편집은 넣지 않는다 — 넣으면 남의 편집 때문에
    이 크롭에서 쓰던 글·AI 작성 결과가 낡은 판으로 버려진다. 파일이 없는 것과 이 크롭의 연결이 없는 것은 같은 값이다(다른 크롭의
    첫 연결로 파일이 생겨도 그대로). 파일이 있는데 읽지 못하면 파일 지문 전체."""
    path = os.path.join(root, store._REFS_FILE)
    if not os.path.exists(path):
        return "null", None, {}
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
        link = (doc.get("links") or {}).get(crop_id)
        return json.dumps(link, ensure_ascii=False, sort_keys=True), link, doc
    except (OSError, ValueError, AttributeError):
        return json.dumps(store._file_fp(path)), None, {}


def _linked(root, crop_id):
    return _read_link(root, crop_id)[0]


def _token(vlm, root, crop_id, roles, *, crop=None):
    """화면이 본 판의 표지 = 스펙 파일 지문 + 레퍼런스 구성 지문. 스펙 파일이 그대로여도 연결된 그림이 바뀌면(다른 창의 레퍼런스 편집·
    반영) 화면이 보던 @imageN 이 다른 그림이 된다 — 그 판에서 쓴 글을 저장하지 않게 표지에 함께 넣는다."""
    # 이 크롭의 레퍼런스 연결(refs.json)도 넣는다 — 연결을 바꿨지만 아직 반영 전이면 매니페스트의 구성은 그대로라 roles 만으로는 모른다.
    linked, link, doc = _read_link(root, crop_id)
    material = [*roles, ["refs_link", linked]]
    if crop is not None and crop.get("is_full") is True:  # 같은 ID 가 전체 화면 크롭으로 바뀐 판에서 쓴 글을 저장하지 않게(본문 틀이 다르다)
        material.append(["is_full", True])
    if isinstance(doc.get("files"), dict) and doc["files"]:
        if link is None and crop is None:
            crop = board._crop(store.load_manifest(root), crop_id)
        names = link.get("files", []) if isinstance(link, dict) else (crop or {}).get("refs_auto", [])
        tagged = {}
        for name in names if isinstance(names, list) else []:
            if isinstance(name, str):
                role = board.drefs.ref_role_of(doc, name)
                if role != board.drefs.REF_ROLE_DEFAULT:
                    tagged[name] = role
        if tagged:
            material.append(["refs_roles", json.dumps(tagged, ensure_ascii=False, sort_keys=True)])
    return vlm._spec_seen(vlm._spec_path(root, crop_id)) + "." + dprompt._roles_hash(material)[:12]


def spec_view(root: str, crop_id: str) -> dict:
    """계정 범위 검사가 끝난 프로젝트에서 저장 시점의 토큰과 편집 미리보기를 읽는다."""
    return spec_view_and_unreadable(root, crop_id)[0]


def spec_view_and_unreadable(root: str, crop_id: str) -> tuple[dict, bool]:
    """spec_view 와 같은 응답 + 「프로젝트 스펙(_project.json)이 있는데 읽지 못함 + 이 크롭이 프로젝트 화풍을 따름」 여부(D826 — v2_state 의
    style_unreadable 과 같은 값). 응답에는 싣지 않는다(사유 코드 키 없음 — 명세 §15.7 3번). AI 작성 라우트가 그동안 작성을 막는 데 쓴다(BL-71)."""
    vlm = board._vlm()
    with store.manifest_lock(root):
        m = store.load_manifest(root)
        crop = _crop(root, m, crop_id)
        ov, error = vlm._load_spec(root, crop_id)
        error = error or vlm._targets_error(ov)
        if error:
            raise board._Reject(422, error)
        model, spec, roles, rendered = _inputs(root, m, crop, ov)
        project, unreadable = dprompt.read_style_project(root, vlm)
        seen = _token(vlm, root, crop_id, roles, crop=crop)
        full = full_fields(root, m, crop)
    # 전체 화면 크롭(D762)은 _v2 가 없어도 기본 지시로 본다 — 늘 본문 경로(템플릿 상태가 없다)
    v2 = dprompt.v2_effective(dprompt.v2_of(ov), bool(full))
    style = dprompt.v2_effective_style(project, spec, v2)
    # 프로젝트 스펙을 읽지 못하는 동안 프로젝트 화풍을 따르는 AI 작성본은 쓰지 않는다(D826 — 반영·crop_gen 과 같은 판정)
    unreadable = unreadable and dprompt.v2_follows_project_style(spec, v2)
    state = dprompt.v2_state(v2, model, roles, len(rendered["images"]), style_note=style, is_full=bool(full),
                             style_unreadable=unreadable)
    send_all = crop.get("refs_send_all") is True
    if send_all:
        problem = dprompt.send_all_problem(p for t in spec["targets"] for p in t["refs"])
        if problem:
            state.update(state="blocked", why=problem)
    prompt = ""
    if state["state"] == "template":
        prompt = dprompt.apply_role_legend(rendered, spec.get("ref_roles"), spec=spec)["prompt"]
    elif state["state"] == "body":
        try:
            prompt = dprompt.render_body(spec, state["body"], template=dprompt.body_template(v2, bool(full)))["prompt"]
        except ValueError as exc:
            state.update(state="blocked", why=str(exc))
    images = []
    for i, (path, role) in enumerate(dprompt.v2_images(spec), 1):
        images.append({"token": f"@image{i}", "role": role,
                       "label": crop["name"] if role == "canvas" else ntpath.basename(path)})
        if role == "ref" and path in spec.get("ref_roles", {}):
            images[-1]["ref_role"] = spec["ref_roles"][path]
    return {"ok": True, "crop_id": crop_id, "seen": seen, "crop_sig": vlm.crop_signature(crop),
            "v2": None if v2 and "invalid" in v2 else v2, "images": images,
            "state": state["state"], "why": state["why"], "prompt_en": "" if state["state"] == "blocked" else prompt,
            "input_hash": state["input_hash"], "model": model, **({"send_all": True} if send_all else {}),
            **({"project_style": style} if style else {}), **full}, unreadable


def _validate(data):
    unknown = data.keys() - {*_REQUIRED, *_FIELDS, "raw_prompt_override"}
    if unknown:
        raise board._Reject(400, "모르는 키: " + ", ".join(sorted(unknown)))
    for key in _REQUIRED:
        if not isinstance(data.get(key), str):
            raise board._Reject(400, f"{key}는 필수 문자열입니다")
    if "purpose" in data and data["purpose"] not in dprompt.PURPOSES:
        raise board._Reject(400, "purpose 값이 잘못되었습니다")
    if "user_instruction_ko" in data:
        problem = dprompt.text_problem(data["user_instruction_ko"], dprompt.INSTRUCTION_MAX, "지시문")
        if problem:
            raise board._Reject(400, problem)
    for key in ("ai_auto", "use_project_style"):
        if key in data and type(data[key]) is not bool:
            raise board._Reject(400, f"{key}는 true/false여야 합니다")
    if data.get("raw_prompt_override") is not None and not isinstance(data["raw_prompt_override"], str):
        raise board._Reject(400, "raw_prompt_override는 문자열 또는 null이어야 합니다")


def _manual_prompt(raw, v2, model, roles, image_count, is_full=False):
    if raw is None or not raw.strip():
        return None
    problem = dprompt.body_problem(raw, image_count)
    if problem:
        raise board._Reject(400, problem)
    body = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
    fingerprint = dprompt.v2_input_hash(v2, model, roles, manual=True, is_full=is_full)
    prompt = {"source": "manual", "body_en": body, "summary_ko": "", "input_hash": fingerprint}
    previous = v2.get("prompt") or {}
    if all(previous.get(k) == v for k, v in prompt.items()) and previous.get("written_at"):
        return previous
    return {**prompt, "written_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}


def _save(root, data, *, full_edit=False):
    """full_edit = 기능 플래그 v2_full_edit(D778): 꺼져 있으면 목적을 extract_solo 로 「새로 바꾸는」 저장만 400 — 이미 그 목적인 크롭의
    지시문·AI 자동·직접 입력은 그대로 저장한다."""
    vlm = board._vlm()
    crop_id = data["crop_id"]

    def decide(cur):
        if vlm.crop_signature(crop) != data["crop_sig"]:
            raise vlm.SpecConflict("크롭이 바뀌었습니다 — 다시 읽기")
        error = vlm._targets_error(cur)
        if error:
            raise board._Reject(422, error)
        model, _, roles, rendered = _inputs(root, m, crop, cur)
        if _token(vlm, root, crop_id, roles, crop=crop) != data["seen"]:
            raise vlm.SpecConflict("스펙이나 레퍼런스 연결이 다른 곳에서 바뀌었습니다 — 다시 읽기")
        if (data.get("purpose") == dprompt.SOLO_PURPOSE and not full_edit
                and (dprompt.v2_of(cur) or {}).get("purpose") != dprompt.SOLO_PURPOSE):
            raise board._Reject(400, "단독 인물 추출 기능이 꺼져 있어 이 목적으로 바꿀 수 없습니다")
        fields = {key: data[key] for key in _FIELDS if key in data}
        new = dprompt.v2_update(cur, **fields) if fields else cur
        if "raw_prompt_override" in data:
            v2 = dprompt.v2_of(new) or {}
            prompt = _manual_prompt(data["raw_prompt_override"], v2, model, roles, len(rendered["images"]),
                                    crop.get("is_full") is True)
            new = dprompt.v2_update(new, prompt=prompt)
        return vlm.MergeResult(new, new != cur, [], False, False, [])

    with store.manifest_lock(root):
        m = store.load_manifest(root)
        crop = _crop(root, m, crop_id)
        try:
            vlm.write_spec(root, crop_id, decide)
        except vlm.SpecConflict as exc:
            raise board._Reject(409, str(exc), reason="stale") from None
        except ValueError as exc:
            raise board._Reject(422, str(exc)) from None
        return spec_view(root, crop_id)


def routes() -> tuple:
    @board._guard
    async def get(request):
        root = await asyncio.to_thread(board._root_param, request.query.get("root"))
        return board._json(await asyncio.to_thread(spec_view, root, request.query.get("crop_id")))

    @board._guard
    async def post(request):
        data = await board._body(request)
        _validate(data)
        root = await asyncio.to_thread(board._root_param, data["root"])
        return board._json(await asyncio.to_thread(_save, root, data, full_edit=board._full_edit_enabled(request)))

    path = board.API + "/spec"
    return (("GET", path, get), ("POST", path, post))
