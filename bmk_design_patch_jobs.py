"""BMK Design Patch — 프로세스 안 작업 실행기(Forge 이식 F1, _proto/STUDIO_FORGE_F1_SPEC.md §3.3 D327·D338).

서버 모드에는 ComfyUI 큐가 없다. 반영·Export·초안·Run 이 하던 일을, 서버가 만든 **같은 템플릿**(board.pipeline_prompt →
pipeline.build_prompt — 승인·차단 판정까지 끝난 것)을 이 프로세스 안에서 차례로 실행해 대신한다. 각 노드는 노드 클래스의 FUNCTION
메서드를 그대로 부른다(로컬판과 같은 코드가 돈다 = 합성 결과·Export 해시·생성 조건 키가 같다).

- execute(prompt): 템플릿 하나를 끝까지(큐 없음). 노드 키 = pipeline.NODE_KEYS 값만, class_type = pipeline.CLASS 값만.
- JobRunner: 프로젝트당 직렬(FIFO) + 서버 전체 동시 실행 workers(F1 기본 1 — 노드·보드의 전역 자원이 '한 번에 하나'를 전제로 한다,
  D338). Export 는 계정당 한 번에 하나, 계정당 대기 작업 max_pending. 대기열·기록 모양은 ComfyUI /api/queue·/api/history/<id> 중
  Studio 가 읽는 부분과 같다(tools/fixtures/server_api.json — pipeline.js 의 place·record·endOf·paidReport 를 그대로 쓴다).
- routes(runner): POST jobs/prompt · GET·POST jobs/queue · GET jobs/history/{prompt_id}. 화면은 템플릿을 보내지 않는다 —
  {root, stage, expect?, approve?, only?, retry?} 만 보내고 서버가 board.pipeline_prompt 로 판정·템플릿을 만든다.

공용 자리(감독관) — 머리만. 구현은 F1 갈래 J.
"""

from __future__ import annotations

import asyncio
import contextvars
import copy
import inspect
import itertools
import json
import logging
import math
import os
import re
import secrets
import threading
import time
from collections import OrderedDict

try:
    from . import bmk_design_patch_board as board
    from . import bmk_design_patch_compat as compat
    from . import bmk_design_patch_pipeline as pl
    from . import bmk_design_patch_runner as backend
except ImportError:  # 단독 실행/테스트
    import bmk_design_patch_board as board
    import bmk_design_patch_compat as compat
    import bmk_design_patch_pipeline as pl
    import bmk_design_patch_runner as backend

API = board.API
logger = logging.getLogger(__name__)
_NUMBERS = itertools.count(1)
_NUMBER_LOCK = threading.Lock()
_STATE = contextvars.ContextVar("bmk_dp_job", default=None)
_PROMPT_ID = re.compile(r"j_[0-9a-f]{16}")


class QueueFull(Exception):
    """이 계정의 대기 작업 상한에 닿았다."""


class PostBusy(Exception):
    """같은 계정의 후보정이 이미 큐에 있다."""


def _node_classes():
    """실행할 때만 노드를 읽는다. 시험은 이 함수만 가짜 클래스 표로 바꿔 끼운다."""
    try:
        from . import bmk_design_patch as nodes
    except ImportError:  # 단독 실행/테스트
        import bmk_design_patch as nodes
    return nodes.NODE_CLASS_MAPPINGS


def _validate_prompt(prompt):
    if not isinstance(prompt, dict):
        raise ValueError("프롬프트는 노드 객체여야 합니다")
    kinds = {key: pl.CLASS[role] for role, key in pl.NODE_KEYS.items()}
    seen = set()
    for key, node in prompt.items():
        if key not in kinds or not isinstance(node, dict) or node.get("class_type") != kinds[key]:
            raise ValueError(f"허용하지 않는 노드 키·종류입니다: {key!r}")
        inputs = node.get("inputs")
        if not isinstance(inputs, dict) or any(not isinstance(k, str) for k in inputs):
            raise ValueError(f"노드 입력은 이름·값 객체여야 합니다: {key}")
        for value in inputs.values():
            if isinstance(value, (list, tuple)):
                if (not isinstance(value, list) or len(value) != 2 or not isinstance(value[0], str)
                        or value[0] not in seen or type(value[1]) is not int or value[1] < 0):
                    raise ValueError(f"연결은 앞선 노드와 0 이상 출력 번호여야 합니다: {key}")
        seen.add(key)


def _validation_args(fn, inputs):
    params = inspect.signature(fn).parameters
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return inputs
    return {k: v for k, v in inputs.items() if k in params and params[k].kind in
            (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)}


def _validate_scope(prompt):
    """서버 템플릿의 경로를 노드 실행 전에 검사한다(옛 설정·우회 입력도 같은 범위)."""
    if not compat.server_mode():
        return
    scope = board.current_scope()
    if scope is None:
        raise RuntimeError("서버 모드의 작업에는 계정 범위가 필요합니다")

    def path_value(value):
        if not isinstance(value, str):
            raise ValueError
        # 노드의 _strip_path 와 같은 앞뒤 공백·따옴표 처리. 검사는 실제로 읽을 경로로 한다.
        return value.strip().strip('"').strip("'").strip()

    try:
        project = prompt[pl.NODE_KEYS["project"]]["inputs"]
        base = path_value(project.get("base_dir"))
        if not base or _path(base) != _path(scope["input"]):
            raise ValueError
        root = _path(pl.store.project_root(base, project["project"]))
        for key, node in prompt.items():
            inputs = node["inputs"]
            if key != pl.NODE_KEYS["project"]:
                link = inputs.get("project")
                # 앞선 노드 여부·연결 꼴은 _validate_prompt 가 검사했다. 핸들은 출력 0으로만 잇는다.
                if not isinstance(link, list) or len(link) != 2 or link[1] != 0:
                    raise ValueError
            if any(isinstance(value, dict) for value in inputs.values()):
                raise ValueError
        for role, names in (("import", ("psd_path", "refs_dir", "glossary_path")), ("cand", ("path",))):
            inputs = prompt.get(pl.NODE_KEYS[role], {}).get("inputs", {})
            for name in names:
                value = path_value(inputs.get(name, ""))
                if value and os.path.commonpath((root, _path(value))) != root:
                    raise ValueError
    except (KeyError, TypeError, ValueError, OSError):
        raise ValueError("작업의 프로젝트·입력 경로가 계정 범위를 벗어났거나 잘못되었습니다") from None


def execute(prompt: dict, *, hidden: dict | None = None) -> dict:
    """템플릿 하나를 차례로 실행 → {"outputs": {노드 키: ui dict}}. 큐·스레드를 만들지 않는다(부르는 스레드에서 끝까지).
    실행 전 검사에 걸리면 ValueError, 노드가 낸 예외는 그대로 올리되 어느 노드였는지(node_id·node_type)를 예외에 붙인다.
    캐시 없음 — IS_CHANGED 를 부르지 않고 모든 노드를 실행한다(D343)."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        pass
    else:
        raise RuntimeError("execute 는 실행 중인 이벤트 루프 밖의 작업 스레드에서 불러야 합니다")
    _validate_prompt(prompt)  # 뒤쪽 노드가 잘못돼도 앞쪽 노드의 쓰기가 시작되지 않게
    _validate_scope(prompt)
    classes = _node_classes()
    state = _STATE.get()
    outputs = state["outputs"] if state is not None else {}
    results = {}
    try:
        for key, node in prompt.items():
            kind = node["class_type"]
            if state is not None:
                state["node"] = {"node_id": "", "node_type": ""}
            inputs = {}
            for name, value in node["inputs"].items():
                if isinstance(value, list):
                    previous, index = value
                    if index >= len(results[previous]):
                        raise ValueError(f"노드 출력 번호가 범위를 벗어났습니다: {previous}[{index}]")
                    value = results[previous][index]
                inputs[name] = value
            try:
                if state is not None:
                    state["node"] = {"node_id": key, "node_type": kind}
                    if state["closed"] or (state["draining"] and kind in (pl.CLASS["run"], pl.CLASS["draft"])):
                        raise compat.InterruptProcessingException()
                cls = classes[kind]
                for name in cls.INPUT_TYPES().get("hidden", {}):
                    inputs[name] = key if name == "unique_id" else (hidden or {}).get(name)
                validate = getattr(cls, "VALIDATE_INPUTS", None)
                if validate is not None:
                    valid = validate(**_validation_args(validate, inputs))
                    if valid is not True:
                        raise ValueError(str(valid))
                fn = getattr(cls(), cls.FUNCTION)
                result = asyncio.run(fn(**inputs)) if inspect.iscoroutinefunction(fn) else fn(**inputs)
                if isinstance(result, dict):
                    if "ui" in result:
                        ui = result["ui"]
                        try:
                            if not isinstance(ui, dict):
                                raise TypeError("ui 는 객체여야 합니다")
                            json.dumps(ui, allow_nan=False)
                        except (TypeError, ValueError, OverflowError):
                            logger.warning("Design Patch 작업 %s: JSON 으로 바꿀 수 없는 ui 를 생략합니다", key)
                        else:
                            outputs[key] = ui
                    result = result.get("result", ())
                if not isinstance(result, tuple):
                    raise ValueError("노드 결과는 튜플 또는 ui·result 객체여야 합니다")
                results[key] = result
            except (KeyboardInterrupt, SystemExit):
                raise
            except BaseException as exc:
                try:
                    exc.bmk_dp_node = {"node_id": key, "node_type": kind}
                except Exception:
                    pass  # 속성 대입을 막은 예외도 원래 종류·내용을 보존한다
                raise
    except (KeyboardInterrupt, SystemExit):
        raise
    except BaseException as exc:
        try:
            exc.bmk_dp_outputs = outputs
        except Exception:
            pass
        raise
    return {"outputs": outputs}


def _path(path):
    return os.path.normcase(os.path.realpath(path))


def _error_message(exc, scope):
    try:
        if compat.server_mode() and isinstance(exc, OSError):
            return board._public_os_error(exc, scope)
        message = str(exc)
    except BaseException:
        message = type(exc).__name__
    return board.public_error(message, scope)


def _public_outputs(outputs):
    """화면이 읽는 값만 새로 만든다. 실행 중 노드 사이에 넘기는 원본 ui 는 바꾸지 않는다."""
    fields = {
        "dp_export": ("outcome", "psd", "rev"),
        "dp_run": ("approved_now", "pending", "backend", "stopped_reason", "auth_held", "stop_note"),
        "dp_draft": ("approved_now", "pending", "backend", "stopped_reason", "auth_held"),
    }

    def number(value):
        return type(value) is int or (type(value) is float and math.isfinite(value))

    def safe(value):
        return (value is None or type(value) is bool or number(value)
                or (isinstance(value, str) and len(value) <= 256 and "/" not in value and "\\" not in value)
                or (isinstance(value, list) and all(number(v) for v in value)))

    def stop_note(value):
        if not isinstance(value, str):
            return None
        value = re.sub(r"[\x00-\x1f\x7f-\x9f]", "", value)
        if re.search(r"://|\\|[a-z]:/|data:", value, re.I):
            return None
        return value[:300]

    result = {}
    for key, ui in outputs.items():
        if key == "dp_post" and isinstance(ui, dict):
            def valid_key(k):
                return isinstance(k, str) and board._KEY_RE.fullmatch(k)

            post = {name: [k for k in ui.get(name, []) if valid_key(k)] for name in ("done", "reused", "recovered")}
            for name, field in (("failed", "error"), ("warnings", "text")):
                post[name] = [{"key": row["key"], field: board.public_error(
                    row[field] if safe(row[field]) and ":" not in row[field] else "후보정 기록을 확인해 주세요.")}
                              for row in ui.get(name, []) if isinstance(row, dict) and valid_key(row.get("key"))
                              and isinstance(row.get(field), str)]
            post["stopped_reason"] = ui.get("stopped_reason") if ui.get("stopped_reason") in ("drain", "overload") else None
            result[key] = post
            continue
        result[key] = {}
        name = "bmk_" + key
        rows = ui.get(name) if isinstance(ui, dict) else None
        if key not in fields or not isinstance(rows, list):
            continue
        kept = []
        for row in rows:
            if not isinstance(row, dict):
                kept.append({})
                continue
            item = {}
            for field in fields[key]:
                if field not in row and key != "dp_export":
                    continue
                value = row.get(field)
                if key == "dp_run" and field == "stop_note":
                    item[field] = stop_note(value)
                    continue
                if key == "dp_export" and field == "psd" and isinstance(value, str):
                    value = os.path.basename(value.replace("\\", "/")) or None
                if safe(value):
                    item[field] = value
            kept.append(item)
        result[key] = {name: kept}
    return result


def _record(outputs, exc=None, *, interrupted=False, node=None, scope=None):
    if compat.server_mode():
        outputs = _public_outputs(outputs)
    info = dict(node or getattr(exc, "bmk_dp_node", None) or {"node_id": "", "node_type": ""})
    if exc is None and not interrupted:
        record = {"status": {"status_str": "success", "completed": True, "messages": []}, "outputs": outputs}
    else:
        if not interrupted:
            info["exception_message"] = _error_message(exc, scope)
        name = "execution_interrupted" if interrupted else "execution_error"
        record = {"status": {"status_str": "error", "completed": False, "messages": [[name, info]]}, "outputs": outputs}
    try:
        # JSON 왕복으로 기록을 분리한다. 이후 deepcopy 가 노드 객체의 사용자 코드를 부르지 않는다.
        return json.loads(json.dumps(record, allow_nan=False))
    except BaseException:
        info = {k: v if type(v) is str else "" for k, v in ((k, info.get(k, "")) for k in ("node_id", "node_type"))}
        info["exception_message"] = _error_message(exc, scope) if exc is not None else "작업 출력을 JSON 으로 바꿀 수 없습니다"
        return {"status": {"status_str": "error", "completed": False, "messages": [["execution_error", info]]}, "outputs": {}}


def _apply_manifest(root):
    try:
        return pl.store.load_manifest(root)
    except Exception:
        return None  # 기록 보충용 읽기가 실패해도 노드 실행 결과는 보존한다.


def _apply_summary(before, after):
    try:
        jobs = after["jobs"]
        old_keys = {job["cell_key"] for job in before["jobs"]}
        new_keys = {job["cell_key"] for job in jobs}
        gone = old_keys - new_keys
        occupied = {job["crop_id"] for job in jobs}
        no_job = [crop["id"] for crop in after["crops"] if crop["id"] not in occupied]
        if not all(isinstance(cid, str) and board._CROP_ID_RE.fullmatch(cid) for cid in no_job):
            return None
        old_cands = sum(board._cell_of(cand)[0] in gone for cand in before["candidates"])
        return {"jobs": len(jobs), "new_jobs": len(new_keys - old_keys), "kept_jobs": len(old_keys & new_keys),
                "gone_jobs": len(gone), "old_cands": old_cands, "no_job": no_job}
    except (KeyError, TypeError, AttributeError, ValueError):
        return None


class JobRunner:
    """프로젝트당 직렬 작업 큐. scope = board.current_scope() 모양(작업 스레드가 그 범위를 건다)."""

    def __init__(self, *, workers: int = 1, keep: int = 200, max_pending: int = 8, forge=None):
        self._forge = forge  # bmk_design_patch_forge.ForgeAccounts | None — 유료 제출 전 확인과 실행 때의 Forge 문맥(F2)
        for name, value, minimum in (("workers", workers, 1), ("keep", keep, 0), ("max_pending", max_pending, 1)):
            if type(value) is not int or value < minimum:
                raise ValueError(f"{name} 는 {minimum} 이상 정수여야 합니다")
        self._keep = keep
        self._max_pending = max_pending
        self._condition = threading.Condition()
        self._pending = []
        self._running = {}
        self._history = {}
        self._closed = False
        self._threads = [threading.Thread(target=self._work, name=f"design-patch-{i}", daemon=True)
                         for i in range(workers)]
        for thread in self._threads:
            thread.start()

    def submit(self, scope: dict, root: str, stage: str, prompt: dict, backend_name: str | None = None, *, run=None) -> dict:
        """작업을 줄에 넣는다 → {"prompt_id": str, "number": int}."""
        home, project = _path(scope["home"]), _path(root)
        with self._condition:
            if self._closed:
                raise RuntimeError("작업 실행기가 닫혔습니다")
            if stage == "post" and self.post_busy(scope):
                raise PostBusy("대기 중이거나 실행 중인 후보정 작업이 있습니다.")
            if sum(j["home"] == home for j in self._pending) >= self._max_pending:
                raise QueueFull("대기 중인 작업이 너무 많습니다 — 앞 작업이 끝난 뒤 다시 하세요.")
            with _NUMBER_LOCK:
                number = next(_NUMBERS)
            prompt_id = "j_" + secrets.token_hex(8)
            job = {"number": number, "prompt_id": prompt_id, "stage": stage, "scope": copy.deepcopy(scope),
                   "home": home, "root": project, "raw_root": root, "prompt": copy.deepcopy(prompt), "outputs": {},
                   "node": {"node_id": "", "node_type": ""}, "closed": False, "draining": False}
            if backend_name is not None:
                job["backend"] = backend_name
            if run is not None:
                job["run"] = run
            self._pending.append(job)
            self._condition.notify_all()
            return {"prompt_id": prompt_id, "number": number}

    def post_busy(self, scope):
        home = _path(scope["home"])
        with self._condition:
            return any(j["home"] == home and j["stage"] == "post" for j in (*self._pending, *self._running.values()))

    def post_running(self, scope, root):
        home, project = _path(scope["home"]), _path(root)
        with self._condition:
            for job in self._running.values():
                if job["stage"] == "post" and job["home"] == home and job["root"] == project:
                    done, total = job.get("progress", (0, job["prompt"]["total"]))
                    return {"prompt_id": job["prompt_id"], "tool": job["prompt"]["tool"], "done": done, "total": total}
        return None

    def queue(self, scope: dict, root: str) -> dict:
        """{"queue_running": [[number, prompt_id, stage]], "queue_pending": […]} — 이 프로젝트 것 + 앞에 선 남의 작업은 [number, "", ""]."""
        home, project = _path(scope["home"]), _path(root)
        with self._condition:
            own = [j["number"] for j in [*self._running.values(), *self._pending]
                   if j["home"] == home and j["root"] == project]
            last = max(own, default=-1)

            def rows(jobs):
                out = []
                for job in sorted(jobs, key=lambda j: j["number"]):
                    if job["home"] == home and job["root"] == project:
                        out.append([job["number"], job["prompt_id"], job["stage"]])
                    elif job["number"] < last:
                        out.append([job["number"], "", ""])
                return out

            return {"queue_running": rows(self._running.values()), "queue_pending": rows(self._pending)}

    def delete(self, scope: dict, root: str, ids: list[str]) -> list[str]:
        """대기 중인 작업만 지운다 → 지운 prompt_id 목록(실행 중·끝난 것·남의 것은 건드리지 않음)."""
        home, project, wanted = _path(scope["home"]), _path(root), set(ids)
        with self._condition:
            deleted = [j["prompt_id"] for j in self._pending
                       if j["home"] == home and j["root"] == project and j["prompt_id"] in wanted]
            self._pending = [j for j in self._pending if j["prompt_id"] not in deleted]
            self._condition.notify_all()
            return deleted

    def history(self, scope: dict, root: str, prompt_id: str) -> dict:
        """{} (없음·아직) 또는 {prompt_id: {"status": {...}, "outputs": {...}}}."""
        home, project = _path(scope["home"]), _path(root)
        with self._condition:
            entry = self._history.get(home, {}).get(prompt_id)
            return {prompt_id: copy.deepcopy(entry[1])} if entry is not None and entry[0] == project else {}

    def close(self, timeout: float = 0.0) -> None:
        """새 호출을 멈추고 전체 timeout 동안 저장·끝 처리를 기다린다(대기는 기록 없이 버림)."""
        deadline = time.monotonic() + max(0.0, float(timeout))
        with self._condition:
            self._closed = True
            self._pending.clear()
            active = list(self._running.values())
            for job in active:
                job["draining"] = True
            self._condition.notify_all()
        for job in active:
            try:
                board.set_drain(job["raw_root"])
            except Exception:
                pass
        for thread in self._threads:
            if thread is not threading.current_thread():
                thread.join(max(0.0, deadline - time.monotonic()))
        with self._condition:
            for job in list(self._running.values()):
                job["closed"] = True
                self._finish(job, _record(job["outputs"], interrupted=True, node=job["node"], scope=job["scope"]))
            self._condition.notify_all()

    def _take(self):
        busy = {j["root"] for j in self._running.values()}
        exporting = {j["home"] for j in self._running.values() if j["stage"] == "export"}
        for index, job in enumerate(self._pending):
            blocked = job["root"] in busy or (job["stage"] == "export" and job["home"] in exporting)
            busy.add(job["root"])  # 막힌 앞 작업을 같은 프로젝트의 뒤 작업이 추월하지 않는다
            if not blocked:
                self._pending.pop(index)
                self._running[job["prompt_id"]] = job
                return job
        return None

    def _finish(self, job, record):
        """조건 잠금 안에서 한 번만 끝낸다(close 와 실행 끝의 경합 포함)."""
        pid = job["prompt_id"]
        if pid not in self._running:
            return
        snapshot = copy.deepcopy(record)
        history = self._history.setdefault(job["home"], OrderedDict())
        history[pid] = (job["root"], snapshot)
        while len(history) > self._keep:
            history.popitem(last=False)
        self._running.pop(pid, None)
        self._condition.notify_all()

    def _progress(self, job, value, total):
        with self._condition:
            if not job["closed"]:
                job["progress"] = (value, total)

    def _work(self):
        while True:
            with self._condition:
                while not self._closed:
                    job = self._take()
                    if job is not None:
                        break
                    self._condition.wait()
                else:
                    return
            try:
                self._run(job)
            except BaseException as exc:
                logger.warning("Design Patch 작업 스레드 복구: %s", type(exc).__name__)
                with self._condition:
                    try:
                        self._finish(job, _record(job["outputs"], exc, node=job["node"], scope=job["scope"]))
                    except BaseException as finish_exc:
                        logger.warning("Design Patch 작업 끝 처리 실패: %s", type(finish_exc).__name__)
                    finally:
                        self._running.pop(job["prompt_id"], None)
                        self._condition.notify_all()

    def _run(self, job):
        scope_token = progress_token = state_token = forge_token = None
        record = _record({}, RuntimeError("작업이 끝나기 전에 중단됐습니다"))
        try:
            scope_token = board.set_scope(job["scope"])
            progress_token = compat.set_progress_sink(lambda value, total: self._progress(job, value, total))
            state_token = _STATE.set(job)
            if job["closed"]:
                raise compat.InterruptProcessingException()
            if job.get("backend") is not None and job["backend"] != backend.backend_name(job["raw_root"]):
                raise RuntimeError("생성 백엔드 설정이 바뀌었습니다 — 계획을 다시 확인해 주세요")
            if self._forge is not None and not backend.mock_enabled(job["raw_root"]):
                ctx = {**self._forge.context(job["scope"]), "account": job["scope"]["account"],
                       "root": job["raw_root"], "stop": lambda: job["closed"], "draining": lambda: job["draining"]}
                forge_token = backend.set_forge(ctx)
                if job.get("stage") in ("apply", "run", "reroll"):
                    _refresh_catalog(ctx)
            before = _apply_manifest(job["raw_root"]) if job.get("stage") == "apply" and compat.server_mode() else None
            result = job["run"]() if "run" in job else execute(job["prompt"])
            after = _apply_manifest(job["raw_root"]) if before is not None else None
            record = _record(result["outputs"], node=job["node"], scope=job["scope"])
            if after is not None and record["status"]["status_str"] == "success":
                summary = _apply_summary(before, after)
                if summary is not None:
                    record["apply_summary"] = summary
        except BaseException as exc:
            if isinstance(exc, (KeyboardInterrupt, SystemExit)):
                logger.warning("Design Patch 작업의 프로세스 종료 예외를 오류로 기록합니다: %s", type(exc).__name__)
            interrupted = isinstance(exc, (compat.InterruptProcessingException, *backend._interrupt_types()))
            record = _record(getattr(exc, "bmk_dp_outputs", job["outputs"]), exc, interrupted=interrupted,
                             node=getattr(exc, "bmk_dp_node", None) or job["node"], scope=job["scope"])
        finally:
            try:
                if forge_token is not None:
                    backend.reset_forge(forge_token)
                if state_token is not None:
                    state_token.var.reset(state_token)
                if progress_token is not None:
                    progress_token.var.reset(progress_token)
                if scope_token is not None:
                    board.reset_scope(scope_token)
            finally:
                with self._condition:
                    self._finish(job, record)


def _refresh_catalog(ctx):
    try:
        from . import bmk_design_patch_forge_backend as forge_backend
    except ImportError:
        import bmk_design_patch_forge_backend as forge_backend
    key = (ctx["organization_id"], ctx["account"])
    catalog = asyncio.run(forge_backend.ensure_catalog(key, ctx["client"], ctx["token_of"], ctx["reject_token"], max_age=60.0))
    if catalog is None:
        if ctx["token_of"]() is None:
            forge_backend.forget_catalog(key)
        else:
            forge_backend.mark_catalog_failed(key)


def _forge_concurrency(root, concurrency):
    try:
        from . import bmk_design_patch_models as models
    except ImportError:
        import bmk_design_patch_models as models
    try:
        jobs = pl.store.load_manifest(root).get("jobs", [])
        return min([concurrency] + [models.job_slots(job["model"], concurrency, job["n"]) for job in jobs])
    except (OSError, ValueError, TypeError, KeyError):
        return concurrency


async def ensure_forge_access(forge, account):
    try:
        from .bmk_design_patch_forge import ForgeError, with_note
    except ImportError:
        from bmk_design_patch_forge import ForgeError, with_note
    try:
        await forge.ensure_access(account)
    except ForgeError as exc:
        if exc.reason == "unauthorized":
            raise board._Reject(401, "Forge 로그인 정보를 다시 받아야 합니다 — 잠시 뒤 자동으로 다시 시도합니다.",
                                reason="forge_auth") from None
        if exc.reason == "forbidden":
            raise board._Reject(403, "디자인 패치 스튜디오 사용 권한이 없습니다. 담당자에게 문의해 주세요.",
                                reason="no_access") from None
        raise board._Reject(503, with_note("Forge 에 연결하지 못했습니다 — 잠시 뒤 다시 시도해 주세요.", exc),
                            reason="forge_unreachable") from None


def routes(runner: JobRunner) -> tuple:
    """서버 진입점이 자기 앱에 붙일 (method, path, handler) 넷 — 보드 _ROUTES 에는 넣지 않는다(D334)."""
    def scope():
        value = board.current_scope()
        if value is None:
            raise board._Reject(401, board.NO_SESSION, reason="no_session")
        return value

    def prompt_id(value):
        if not isinstance(value, str) or _PROMPT_ID.fullmatch(value) is None:
            raise board._Reject(400, "작업 ID 형식이 잘못되었습니다")
        return value

    @board._guard
    async def submit(request):
        data = await board._body(request)
        if set(data) - {"root", "stage", "expect", "approve", "only", "retry"}:
            raise board._Reject(400, "작업 요청에 허용하지 않는 키가 있습니다")
        if any(not isinstance(value, str) for value in data.values()):
            raise board._Reject(400, "작업 요청의 root·stage·expect·approve·only·retry 는 문자열이어야 합니다")
        root = board._root_param(data.get("root"))
        account = scope()
        stage = data.get("stage")
        # 잘못된 retry(값·단계·빈 only)는 여기서 400 — 아래의 접근 확인·다시 생성 예약 정리(매니페스트를 바꾼다)보다 먼저
        board._retry_param(data.get("retry"), stage=stage, only=pl.strip_style(data.get("only") or ""))
        selected_backend = backend.backend_name(root) if stage in ("run", "draft", "reroll") else None
        forge = None
        if selected_backend is not None and selected_backend != backend.BACKEND_MOCK:
            forge = getattr(runner, "_forge", None)
            if stage not in ("run", "reroll") or selected_backend != backend.BACKEND_FORGE or forge is None:
                raise board._Reject(409, "서버 모드 생성 백엔드가 아직 연결되지 않았습니다(mock 만).", reason="no_backend")
            await ensure_forge_access(forge, account)
        if stage in ("run", "reroll") and board.server_mode():
            cancelled = await asyncio.to_thread(board.reset_rerolls_backend, root)
            if cancelled:
                raise board._Reject(409, f"생성 백엔드가 바뀌어 다시 생성 대기 {cancelled}건을 취소했습니다 — 계획을 다시 확인해 주세요.",
                                    reason="rerolls_reset", cancelled=cancelled)
        # retry("failed" — BL-46 D801): 이 제출 한 번만 실패한 호출을 다시 보낸다. 검증·해시 대조·템플릿은 board.pipeline_prompt 가 한다
        res = await asyncio.to_thread(board.pipeline_prompt, root, stage, data.get("approve"),
                                      data.get("only"), data.get("expect"), data.get("retry"))
        if forge is not None:
            limit = forge.context(account)["options"]["concurrency"]
            for node in res["prompt"].values():
                if node.get("class_type") == pl.CLASS["run"]:
                    node["inputs"]["concurrency"] = min(node["inputs"]["concurrency"], limit)
                    node["inputs"]["concurrency"] = await asyncio.to_thread(
                        _forge_concurrency, root, node["inputs"]["concurrency"])
        try:
            if selected_backend is None:
                result = runner.submit(account, root, stage, res["prompt"])
            else:
                result = runner.submit(account, root, stage, res["prompt"], selected_backend)
        except QueueFull as exc:
            raise board._Reject(409, str(exc), reason="queue_full") from None
        return board._json(result)

    @board._guard
    async def queue(request):
        root = board._root_param(request.query.get("root"))
        return board._json(runner.queue(scope(), root))

    @board._guard
    async def delete(request):
        data = await board._body(request)
        if set(data) - {"root", "delete"} or not isinstance(data.get("delete"), list):
            raise board._Reject(400, "대기 삭제 요청은 root·delete 목록이어야 합니다")
        root = board._root_param(data.get("root"))
        account = scope()
        ids = [prompt_id(value) for value in data["delete"]]
        return board._json({"deleted": runner.delete(account, root, ids)})

    @board._guard
    async def history(request):
        root = board._root_param(request.query.get("root"))
        account = scope()
        pid = prompt_id(request.match_info.get("prompt_id"))
        return board._json(runner.history(account, root, pid))

    return (("POST", f"{API}/jobs/prompt", submit), ("GET", f"{API}/jobs/queue", queue),
            ("POST", f"{API}/jobs/queue", delete), ("GET", f"{API}/jobs/history/{{prompt_id}}", history))
