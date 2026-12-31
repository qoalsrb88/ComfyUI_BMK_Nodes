# 결정 기록

한 줄에 결정 하나. 날짜 · 결정 · 이유(근거).
100줄을 넘거나 마일스톤이 완료되면 이전 기록을 `docs/archive/decisions-<단계>.md`로 `git mv`하고 현재 유효한 핵심 결정만 남긴다.

- 2026-07 · 패키지 규약 v2의 유일한 정본을 `__init__.py` docstring으로 단일화 · 구 `templete.txt` 대체 및 새 노드 제작 시 단일 파일 참조 일관성 확보
- 2026-08-13 · `BMKTabbedNotes` 사용자 노트 저장소를 `ComfyUI/user/bmk_notes/`(또는 `BMK_NOTES_DIR`)로 분리하고 저장소 `notes/`를 `.gitignore`로 차단 · 노드팩 업데이트 시 데이터 보존 및 개인 노트 유출 방지
- 2026-10-26 · `bmk_tag_organizer_core.py`·`tag_organizer_data/`·`js/tag_organizer/`는 별도 `TagOrganizer` 저장소 정본(`sync` 복사본)으로 유지 · 이중 수정으로 인한 드리프트 방지
- 2026-12-14 · 3-Tier 컨텍스트 관리 구조(`AGENTS.md` + `STATE.md` + `docs/archive/`) 채택 · 장기 AI 협업 시 Context Rot 방지
- 2026-12-31 · `BMK Animagine Refine` 은 타일을 하나씩 완성하지 않고 매 스텝 예측을 가중 평균하며, 색차만 원본에 맞춘다 · 이음매 제거, 은색 장식이 금색으로 바뀌는 디자인 변화 방지
- 2026-12-31 · 단계별 노이즈를 다른 GPU 것과 맞추는 기능은 기존 노드의 옵션이 아니라 독립 노드 `BMK Noise GPU Match`(MODEL → MODEL)로 둔다. 샘플링하는 동안만 `default_noise_sampler` 를 바꾸고 바로 되돌리며, 난수는 PyTorch 와 같은 식의 CUDA 커널로 계산한다 · 어느 KSampler 에도 붙일 수 있고 다른 샘플러에 새지 않음, `torch.sin/cos` 로 계산하면 끝자리 오차(4e-6)가 스텝마다 쌓여 그림이 달라짐
