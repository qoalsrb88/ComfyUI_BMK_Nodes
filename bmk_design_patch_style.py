"""서버 모드의 프로젝트 화풍(Wave 1 묶음 1-B): specs/_project.json 의 _v2_style 을 읽고, 직접 고치고, 레퍼런스 그림에서 뽑는다.

- 저장 자리와 읽기 도우미의 정본은 bmk_design_patch_prompt(V2_STYLE_KEY · STYLE_EXTRACTOR · v2_style_of · project_style_note · style_v) —
  반영·생성 쪽(로컬판 공용)은 그쪽만 쓰고 이 모듈을 import 하지 않는다.
- 같은 파일의 최상위 style_note(로컬판 Spec Draft 의 값)는 읽지도 쓰지도 않는다.
- 라우트는 서버 설정 smart_refs 가 켜진 앱에만 붙는다(bmk_design_patch_server.make_app) — 꺼진 서버에서는 404 다.
"""

import time


def routes(accounts=None, *, limit: tuple | None = None, model: str | None = None, timeout: float = 90.0,
           clock=time.monotonic) -> tuple:
    """GET /style · POST /style · POST /style/describe 의 (method, path, handler) 목록.
    accounts = 이 앱의 Forge 계정(없으면 None — 읽기·직접 편집만 되고 추출은 409 no_backend), limit = 작성 라우트 처리기의 limit
    (bmk_design_patch_assist.limiter() 의 결과 — 지시문 작성과 한도를 나눠 쓴다 · None 이면 이 라우트만의 한도), model = 작성 모델(None = Forge 기본)."""
    return ()
