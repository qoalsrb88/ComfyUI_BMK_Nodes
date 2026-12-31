"""ComfyUI_BMK_Nodes — 통합 로더 + 패키지 규약(정본).

이 파일이 패키지의 유일한 규약 정본입니다. 새 노드 제작·수정을 요청할 때
(사람이든 LLM이든) 이 파일 하나만 첨부하면 아래 규약에 맞춰 작업할 수 있도록
필요한 규칙을 전부 여기에 담습니다. 규약을 바꾸면 이 docstring 을 갱신하세요.

════════════════════════════════════════════════════════════════
패키지 규약 v2  (2026-07 — templete.txt 대체)
════════════════════════════════════════════════════════════════

1. 파일 / 모듈 구성
   - 1 기능 = 1 모듈(.py). 파일명은 bmk_<snake_case>.py
     (보조 클래스는 같은 모듈에 함께 두어도 됨. 예: bmk_flexible_tile_segs)
   - 모듈 최상단 docstring: 첫 줄 "BMK <노드명>" + 한 줄 요약,
     이어서 배경 / 옵션 설명 / 버전 이력(v2, v3 …)을 한국어로 서술.
   - NODE_CLASS_MAPPINGS / NODE_DISPLAY_NAME_MAPPINGS 는 파일 맨 아래.
   - 완성 후 이 파일의 _NODE_MODULES 에 모듈명 추가(알파벳 순).
   - 노드 없는 보조 모듈 bmk_<기능>_<역할>.py 는 그 기능의 노드 모듈이 import 하며 _NODE_MODULES 에 넣지 않음.

2. 노드 클래스 속성
   - 클래스명(=노드 ID, 매핑 키):  BMK<PascalCase>        예) BMKTabbedNotes
   - 표시 이름:                    "BMK <Title Case>"      (필요 시 이모지 접미)
   - CATEGORY:                     "BMK/<Sub>"
       현재 사용 중인 Sub: SEGS, Anima, Image, Text, Utils
       → 새 Sub 를 만들기 전에 기존 것 재사용을 먼저 검토.
   - DESCRIPTION (필수):           한국어 1~3문장. 프론트엔드 툴팁에 노출되고
                                   노드 검색에도 활용됨.
   - SEARCH_ALIASES (권장):        기능 동의어 + 한국어 용어 리스트.
       예) ["tabbed notes", "memo", "메모", "탭 노트"]
       ※ "bmk" 자체는 넣지 않음 — 표시 이름 접두어로 이미 검색됨.

3. 코드 스타일 (기존 모듈들과 통일)
   - from __future__ import annotations 로 시작.
   - 로깅: logger = logging.getLogger(__name__)
           _TAG = "[ComfyUI_BMK_Nodes::<NodeName>]"  접두 패턴 사용.
   - 외부 파일/상태에 의존하는 노드는 IS_CHANGED 를 정의하되,
     "출력에 영향을 주는 값만" 해시할 것 (불필요한 캐시 무효화 방지).
   - 다른 커스텀팩(Impact Pack 등) 의존 import 는 try/except 로 격리하고,
     실패 시 명확한 에러 메시지를 남길 것.

4. JS 프론트엔드 확장이 필요한 경우
   - 특정 BMK 노드와 짝이면 ./js/<모듈명과 동일>.js 로 명명.
     (독립 패치성 확장은 자유 이름. 예: wildcard_resize_patch.js)
   - 아래 "JS 확장 노출" 주석 블록에 한 줄 설명 추가.

5. 로더 동작 (이 파일이 보장하는 것)
   - 모듈 import 실패는 격리 — 다른 노드 로딩에 영향 없음.
   - 규약 위반은 시작 로그에 경고만 출력, 로딩은 차단하지 않음.
     (BMK_CONVENTION_CHECK=0 으로 점검 비활성화 가능)
   - 노드 ID 중복만은 즉시 RuntimeError.
   - _LEGACY_MODULES 목록은 규약 점검에서 제외
     (BMK 접두어 도입 이전에 만든 노드들 — 점진적으로 이관).
════════════════════════════════════════════════════════════════
"""

from __future__ import annotations

import importlib
import os
import traceback
from typing import Dict, List, Type


NODE_CLASS_MAPPINGS: Dict[str, Type] = {}
NODE_DISPLAY_NAME_MAPPINGS: Dict[str, str] = {}


# 새 노드 모듈은 여기에 추가 (알파벳 순).
# 각 모듈은 NODE_CLASS_MAPPINGS / NODE_DISPLAY_NAME_MAPPINGS 를 노출해야 함.
_NODE_MODULES = (
    "bmk_anima_lllite_segs_hook",
    "bmk_animagine_refine",
    "bmk_canvas_snap",
    "bmk_conditional_lora",
    "bmk_context_anima",
    "bmk_crop_stitch",
    "bmk_cyclic_seed",
    "bmk_design_patch",
    "bmk_flexible_tile_segs",
    "bmk_klein_reference_segs_hook",
    "bmk_load_image_crop",
    "bmk_nai_autosave",
    "bmk_nai_resolution",
    "bmk_nai_to_anima",
    "bmk_noise_gpu_match",
    "bmk_openai_input_files",
    "bmk_persistent_bridge",
    "bmk_pid_tiled_upscale",
    "bmk_prompt_from_image",
    "bmk_run_batch_grid",
    "bmk_run_cycle",
    "bmk_sam3_mask_layers",
    "bmk_save_meta",
    "bmk_scale_to_target",
    "bmk_segs_core_mask",
    "bmk_tabbed_notes",
    "bmk_tag_organizer",
    "bmk_tag_subtractor",
    "bmk_text_viewer_tabs",
    "bmk_upscale_with_model_tiled",
    "bmk_wavelet_tone_restore",
    "bmk_wildcard_prompt",
    # ── legacy (BMK 접두어 규약 이전) ──
    "novelai_metadata",
    "prompt_converter",
    "xy_plot",
)

# 규약 점검 제외 대상 (이관 완료 시 여기서 제거)
_LEGACY_MODULES = frozenset(
    {
        "novelai_metadata",
        "prompt_converter",
        "xy_plot",
    }
)

_convention_warnings: List[str] = []


def _check_conventions(
    module_name: str,
    class_mappings: Dict[str, Type],
    display_mappings: Dict[str, str],
) -> None:
    """규약 v2 준수 여부를 점검하고 위반 사항을 경고 목록에 수집.

    로딩을 절대 차단하지 않는다 — 시작 로그에서 드리프트를 눈에 띄게
    만드는 것이 목적. (BMK_CONVENTION_CHECK=0 으로 비활성화)
    """
    for node_id, cls in class_mappings.items():
        where = f"{module_name}.{node_id}"

        if not node_id.startswith("BMK"):
            _convention_warnings.append(
                f'{where}: 노드 ID가 "BMK" 접두어가 아님'
            )

        category = getattr(cls, "CATEGORY", "")
        if not str(category).startswith("BMK/"):
            _convention_warnings.append(
                f'{where}: CATEGORY "{category}" → 권장 "BMK/<Sub>"'
            )

        display = display_mappings.get(node_id, "")
        if display and not display.startswith("BMK "):
            _convention_warnings.append(
                f'{where}: 표시 이름 "{display}" → 권장 "BMK <Title Case>"'
            )

        if not getattr(cls, "DESCRIPTION", None):
            _convention_warnings.append(f"{where}: DESCRIPTION 누락(필수)")

        if not getattr(cls, "SEARCH_ALIASES", None):
            _convention_warnings.append(f"{where}: SEARCH_ALIASES 누락(권장)")


def _register_nodes_from_module(module_name: str) -> None:
    try:
        module = importlib.import_module(f".{module_name}", package=__name__)
    except Exception:
        print(f"[ComfyUI_BMK_Nodes] Failed to import module: {module_name}")
        traceback.print_exc()
        return

    class_mappings = getattr(module, "NODE_CLASS_MAPPINGS", {})
    display_mappings = getattr(module, "NODE_DISPLAY_NAME_MAPPINGS", {})

    if not isinstance(class_mappings, dict):
        print(
            f"[ComfyUI_BMK_Nodes] Ignored invalid NODE_CLASS_MAPPINGS "
            f"from module: {module_name}"
        )
        return

    if not isinstance(display_mappings, dict):
        print(
            f"[ComfyUI_BMK_Nodes] Ignored invalid NODE_DISPLAY_NAME_MAPPINGS "
            f"from module: {module_name}"
        )
        display_mappings = {}

    duplicate_ids = set(NODE_CLASS_MAPPINGS).intersection(class_mappings)
    if duplicate_ids:
        raise RuntimeError(
            "[ComfyUI_BMK_Nodes] Duplicate node class id(s): "
            + ", ".join(sorted(duplicate_ids))
        )

    if (
        module_name not in _LEGACY_MODULES
        and os.environ.get("BMK_CONVENTION_CHECK", "1") != "0"
    ):
        _check_conventions(module_name, class_mappings, display_mappings)

    NODE_CLASS_MAPPINGS.update(class_mappings)
    NODE_DISPLAY_NAME_MAPPINGS.update(display_mappings)


for _module_name in _NODE_MODULES:
    _register_nodes_from_module(_module_name)


# ─── JS 확장 노출 ───────────────────────────────────────────────
# ./js 폴더 내의 모든 *.js 파일이 ComfyUI 프론트엔드에 자동 로드됩니다.
# 현재 포함된 JS 확장:
#   - wildcard_resize_patch.js
#       Impact Pack의 ImpactWildcardProcessor / ImpactWildcardEncode 노드의
#       두 텍스트 영역(wildcard_text, populated_text) 사이 높이 비율을
#       슬라이더로 조절할 수 있게 해주는 프론트엔드 전용 패치.
#   - bmk_load_image_crop.js
#       BMKLoadImageCrop 노드용 확장. 종횡비 고정 드래그 크롭 + 90도 회전
#       편집 다이얼로그(스냅/수치 입력/설정 유지), 노드 내 원본↔크롭 프리뷰
#       토글, Reset Crop 버튼, 위젯 순서 정렬을 제공. 결과는 노드 위젯
#       (rotation/crop_*)에만 기록됩니다(비파괴적).
#       Free 모드는 극단 AR(1:4~4:1 초과)을 자동 클램프.
#   - node_badge_scale_patch.js
#       노드 상단 오버레이(ID/출처 뱃지 + 실행시간 표시)의 렌더링 크기를 설정
#       슬라이더(10~100%)로 일괄 축소하는 프론트엔드 전용 패치. 밀집 배치 시
#       위쪽 노드를 가리는 문제 완화. drawBadges / drawNode 래핑, 렌더링 외
#       영향 없음. 오버레이 적용 범위는 auto/all/off 설정으로 조절.
#   - bmk_context_anima.js
#       BMKContextAnima용 확장. 출력 라벨을 공백으로 바꿔 노드 가로폭을
#       절반 수준으로 축소하고, properties["bmk_ctx_schema"]에 스키마
#       버전을 각인 (훗날 포트 재배열 마이그레이션 기준값).
#   - bmk_group_zorder.js
#       겹친 그룹의 그리기 순서(z-order)를 조정하는 프론트엔드 전용 패치.
#       graph._groups 배열 순서가 곧 z-order이며, 히트 판정(getGroupOnPos)도
#       같은 순서를 뒤에서부터 훑으므로 겹친 영역의 선택 대상까지 바뀐다.
#       단축키 Ctrl+[ / Ctrl+] (+Shift 는 맨 뒤/맨 앞), 또는 그룹 빈 곳
#       우클릭 → Edit Group 서브메뉴. 노드에는 영향 없음.
#   - bmk_cyclic_seed.js
#       BMKCyclicSeed / BMKRunBatchGrid용 확장. Run 컨트롤러의 batch count를
#       두 노드의 batch_count 위젯에 큐 직전 동기화하고, cycle 모드에서
#       control_after_generate를 fixed로 강제. base_seed 난수 버튼
#       (New Fixed Random, 기본 NovelAI 32비트 대역) 제공.
#   - bmk_persistent_bridge.js
#       BMKPersistentBridge용 확장. 실행 결과의 저장본 목록을 node.properties에
#       기록해 재로드/재시작 후에도 프리뷰를 복원하고, mode에 맞는 프리뷰
#       (passthrough/saved → 저장본, custom → image 위젯 파일)를 표시. image
#       위젯이 사용자·마스크 에디터에 의해 바뀌면 mode를 custom으로 자동 전환.
#       slot 자동 발급(auto-…) 및 붙이기·복제 시 중복 이름 자동 변경.
#       BMKPersistentBridgeString 도 같은 파일에서 처리: 저장본(.txt) 읽기 전용
#       미리보기(서버 파일 우선, 없으면 properties 사본), "저장본 → 편집칸" 버튼,
#       custom_text 입력 시 custom 자동 전환, 탐색 모드(passthrough 유지) 토글,
#       미리보기/편집칸 높이 비율 드래그 조절, "편집칸 → 저장본(확정)" 버튼.
#       두 노드 공통: graphToPrompt 결과에서 bypass 된 상위의 입력을 빼 mute 와 같게
#       처리(상위 bypass = 고정) → 그룹 토글만으로 단계 제어. 노드별로 끌 수 있음.
#   - bmk_text_viewer_tabs.js
#       BMKTextViewerTabs용 확장. 여러 STRING 입력을 높이 고정 DOM 위젯 하나에
#       탭으로 표시(라벨 = 소스 노드 제목). 입력 슬롯을 뷰어 왼쪽 열에 겹쳐 두어
#       포트가 늘어도 노드가 길어지지 않음(widgets_start_y=0 + 투명 띠). 복사
#       (현재/전체), 줄바꿈, 탭 배치(fit/wrap/scroll), 변경 표시, 마지막 결과를
#       properties에 기억. 표시 텍스트는 widgets_values에 직렬화되지 않음.
#   - bmk_quick_free.js
#       모델 언로드 / 실행 캐시 비우기를 백엔드 /free 엔드포인트 직접 호출로
#       되살리는 프론트엔드 전용 패치. 커맨드 2개를 등록해 Settings →
#       Keybinding 에서 재지정 가능(기본 Alt+U / Alt+Shift+U)하고, 버튼은
#       상단 툴바(.comfyui-menu-right)에 마운트하되 실패 시 플로팅으로 폴백.
#       Vue 리렌더로 떨어지면 MutationObserver 가 재부착. 그래프 영향 없음.
#   - legacy_widget_width_patch.js
#       속성 패널을 연 뒤 커스텀/DOM 위젯 폭이 패널 폭에 고정되는 프론트엔드
#       버그(Comfy-Org/ComfyUI_frontend#12443) 우회 패치. 패널(WidgetLegacy)이
#       위젯에 쓴 width 를 그 draw 호출 동안에만 유지하고 곧바로 되돌린다.
#       BMK 외 노드(LoraManager 등)에도 적용. 상위 수정(PR #15331) 반영 시 삭제.
#   - topbar_overflow_patch.js
#       창 폭이 좁을 때 상단 바 확장 버튼이 서브그래프 탐색 영역(보기 모드 토글 +
#       뒤로가기 + 브레드크럼)을 0px 로 밀어내는 프론트엔드 1.53 레이아웃 우회 패치.
#       탐색 영역에 최소 폭을 예약하고, 넘치는 레거시 버튼 그룹(app.menu.element 직계)을
#       오른쪽부터 ⋯ 트레이로 옮긴다(DOM 그대로 이동, 공간이 생기면 원위치). 그래도
#       넘치면 액션바를 두 번째 줄로 내린다. 상위 수정 시 삭제.
#   - dropped_link_restore_patch.js
#       Autogrow 입력이 있는 노드(ByteDanceSeedreamNodeV3 등)에서 워크플로를 열 때
#       묶음 뒤 위젯 입력(model.seed 등)의 링크가 빠지는 프론트엔드 1.59 버그
#       (Comfy-Org/ComfyUI_frontend#10136 계열) 우회 패치. 로드 전에 저장본의 링크를
#       입력 이름으로 적어 두고, 로드 뒤 사라진 것만 원래 id 로 다시 잇는다.
#       BMK 외 노드에도 적용. 상위 수정 시 삭제.
#   - bmk_sam3_mask_layers.js
#       BMKSAM3MaskLayers용 확장. layers 입력(BMK_SAM3_LAYERS)을 행 편집기 DOM
#       위젯으로 그린다(± 전환, prompt, threshold/grow/blur 숫자 칸, on 토글, 드래그
#       순서 변경, 행 추가/삭제). 값은 JSON 문자열 하나로 직렬화된다. 실행 후 행별
#       감지 개수를 표시하고, 기본 이미지 프리뷰에서 레이어 장을 보면 그 행을 강조.
#   - bmk_save_meta.js
#       BMKSaveMeta용 refs 행/텍스트 편집기. 캔버스 노드 선택, KSampler 채우기,
#       로컬 resolve 미리보기와 실행 후 값을 표시한다. refs 원문만 저장하고
#       편집기 DOM·미리보기·실행 값은 직렬화하지 않는다.
#   - bmk_design_patch.js
#       BMKDesignPatchRun / BMKDesignPatchSpecDraft / BMKDesignPatchReview용 얇은 확장. Run: 드라이런 결과로
#       "승인 후 실행 (N건 ≈ $X)" 버튼(approve = pending_hash → Run 만 부분 실행), Drain 버튼, wave 자동 이어가기 토글.
#       BMKDesignPatchSpecDraft: 'VLM 초안 승인' 버튼(approve = pending_hash → Draft 만 부분 실행).
#       Review: Open Board 버튼(별도 창 Review Board — web_design_patch/ 를 BMK route 로 서빙)과 보드의
#       postMessage → Review 부분 실행 큐. 과금 판단은 서버(Run·Spec Draft)만 한다.
#   - bmk_tag_organizer.js
#       BMKTagOrganizer용 확장. 배열 세팅(arrangement) 청크 편집기 DOM 위젯: 줄마다 분류 색 청크를 끌어
#       순서·줄을 바꾸고, 펼쳐서 서브(멤버) 순서 바꾸기·다른 청크로·밖으로 새 청크, 숨기기, 커스텀 청크
#       (태그·패턴), 추정 규칙, 관리 툴 JSON 가져오기/내보내기. 결과는 숨긴 STRING 위젯 arrangement 에 JSON 으로
#       쓰고, /bmk/tag_organizer/preview 로 남는 태그는 밝게·뺀 태그는 흐리게 미리 본다. 상태 줄에 자동
#       인식한 입력 문법과 근거·입력 문법 경고, 미리보기에 주석(맨 위)·자연어 문장을 그린다. 편집기 맨 위의 시점·시선·포즈
#       칩은 숨긴 STRING 위젯 view·gaze·pose 에 쓴다. 부딪치는 시점은 켜는 순간 꺼지고(multiple views 를 켜면 함께), 지금
#       크롭·시점과 맞지 않는 시선·포즈 칩(preview 의 gaze_blocked·pose_blocked)은 숨긴다. 칩에는 그림을 붙이고,
#       시선은 방향 × looking·facing 격자, 포즈는 자세 묶음으로 놓는다(palette 의 gaze_grid·pose_groups, 없으면 한 줄).
#       시점 줄의 그림 단추는 크롭 틀·방향/높이 다이얼(퀵 세팅 그림)을 켜고 끄며, 그림은 framing 콤보와 view 위젯에 쓴다
#       (palette 의 framing_frame·view_dial 이 없으면 단추 없음, 켬 상태는 node.properties.bmk_to_stage).
#       이 파일은 노드에 붙이는 어댑터(위젯·서버 경로·캔버스)만 두고, 편집기 본체는 아래 모듈을 쓴다.
#   - tag_organizer/editor.js, model.js, glyphs.js(+ glyphs.json), stage.js, figure.js
#       청크 편집기 본체, 퀵 칩 그림, 퀵 세팅 그림. TagOrganizer 저장소 extension/editor/ 가 정본이고 그 저장소의 `python tagorg.py sync` 가
#       복사한다(여기서 직접 고치면 다음 동기화가 멈춘다). 확장으로 로드돼도 import 만으로는 아무 일도 하지 않는다.
#   - bmk_native_file_dialog.js
#       워크플로 저장 파일명 입력창(ComfyWorkflow.promptSave)과 열기(app.ui.loadFile)를 윈도우 기본
#       파일 창으로 바꾸는 패치. 창은 서버(bmk_native_file_dialog.py, /bmk/native_dialog/*)가 띄우고,
#       고른 폴더·이름을 원래 저장·열기 흐름에 넘긴다. 같은 PC 접속에서만 동작, 설정으로 끌 수 있음.
# 새 JS 확장을 추가할 때는 ./js 폴더에 파일만 넣으면 됩니다.
WEB_DIRECTORY = "./js"


# ─── 와일드카드 자동 리로드 ──────────────────────────────────────
# Impact Pack 와일드카드 파일(txt/yaml)을 감시하여, 변경 시 자동으로
# wildcard_load()를 호출합니다("Impact: Refresh Wildcard" 버튼과 동일).
# 부가 기능이므로 초기화 실패가 노드 등록에 영향을 주지 않도록 격리하고,
# 환경변수 BMK_WILDCARD_AUTORELOAD=0 으로 비활성화할 수 있습니다.
if os.environ.get("BMK_WILDCARD_AUTORELOAD", "1") != "0":
    try:
        from . import bmk_wildcard_autoreload

        bmk_wildcard_autoreload.start(interval=1.0)
    except Exception:
        print(
            "[ComfyUI_BMK_Nodes] Failed to start wildcard autoreload "
            "(node loading unaffected)."
        )
        traceback.print_exc()


# ─── 윈도우 기본 파일 창 ─────────────────────────────────────────
# 워크플로 저장·열기에 윈도우 파일 창을 띄우는 라우트(짝: js/bmk_native_file_dialog.js).
# 서버의 add_routes 전에 등록해야 /api 사본도 생긴다. 부가 기능이므로 실패를 격리한다.
try:
    from . import bmk_native_file_dialog

    bmk_native_file_dialog.register_routes()
except Exception:
    print(
        "[ComfyUI_BMK_Nodes] Failed to register native file dialog routes "
        "(node loading unaffected)."
    )
    traceback.print_exc()


# ─── 로드 결과 안내 로그 ─────────────────────────────────────────
print(
    f"[ComfyUI_BMK_Nodes] Loaded {len(NODE_CLASS_MAPPINGS)} node(s): "
    + ", ".join(sorted(NODE_CLASS_MAPPINGS.keys()))
)

_js_dir = os.path.join(os.path.dirname(__file__), "js")
if os.path.isdir(_js_dir):
    _js_files = sorted(f for f in os.listdir(_js_dir) if f.endswith(".js"))
    if _js_files:
        print(
            f"[ComfyUI_BMK_Nodes] Loaded {len(_js_files)} JS extension(s): "
            + ", ".join(_js_files)
        )

if _convention_warnings:
    print(
        f"[ComfyUI_BMK_Nodes] 규약 점검: 경고 {len(_convention_warnings)}건 "
        "(로딩에는 영향 없음, BMK_CONVENTION_CHECK=0 으로 끌 수 있음)"
    )
    for _w in _convention_warnings:
        print(f"[ComfyUI_BMK_Nodes]   - {_w}")


__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
