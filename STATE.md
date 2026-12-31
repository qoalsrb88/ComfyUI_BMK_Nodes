# 현재 작업 상태 (Working Memory — 덮어쓰기 전용, ≤ 100줄)

- **갱신:** 2027-01-01 · **브랜치/커밋:** `main` (`b2dd135` 다음의 `BMK Noise GPU Match` 추가 커밋)
- **현재 단계:** 운영·유지보수 중인 ComfyUI 커스텀 노드 팩 (과거 worktree·브랜치 정리 완료)

## 방금 끝난 일
- `BMK Noise GPU Match` 추가(`bmk_noise_gpu_match.py`): er_sde·euler_ancestral 등이 단계마다 넣는 노이즈를 고른 GPU(SM 개수)의 것과 같게 맞춘다. RTX 4090 실제 난수와 비트까지 같음, 8189 GPU 에서 같은 GPU 를 고르면 원래 그림과 픽셀까지 같음. 테스트 `tools/test_bmk_noise_gpu_match.py`. 실사용 서버에는 다시 켜야 나타난다.
- `BMK Animagine Loader` · `BMK Animagine Refine` 추가(`bmk_animagine_refine.py`, `js/bmk_animagine_refine.js`): Animagine-XL 3.1 전신 타일 i2i + 얼굴 별도 패스 + 부위별 프롬프트 + 색 유지. 8189 GPU 에서 실제 이미지로 확인, 단위 테스트 통과. 사용법과 실측은 `guide/bmk_animagine_refine_guide.md`.
- 위 두 노드를 8188(전체 커스텀 노드 환경)에서 실사용 검증: 충실·균형·자유·얼굴만 정상, 충실 1.5배 결과는 8189 전체 노드 환경과 픽셀까지 같음. 화면 표시 문제 2건 수정(접은 위젯의 입력 점이 노드 밖에 찍힘, 화면 모드를 바꾸면 숨김 상태가 남음). 가이드에 1.5배 실측·Nodes 2.0 안내 추가.
- `BMK Animagine Refine` 에 눈만 다시 뽑기 추가(`eye_redraw`, `eye_seed`, `eye_negative` — 맨 뒤 선택 입력). 전신·얼굴 결과를 노드 인스턴스가 들고 있다가 눈 관련 값만 바뀌면 다시 쓴다. 8189 GPU 확인: 꺼 두면 이전 결과와 픽셀까지 같고, 켜면 눈 둘레만 바뀌며 1.5배에서 약 20초. 실사용 서버에는 다시 켜야 반영된다.
- 과거 오케스트레이션 worktree 34개 + 미등록 잔존 폴더 8개를 로컬 `_삭제대기`(`2026-12-14_183417`·`2026-12-14_184342`)로 안전 이동 및 `git worktree prune` 완료, 병합·통합 완료 로컬 브랜치 44개 정리(유지: `feat/ui-v2-shell`, `gemini/v2-c46`).
- `ai-hub scaffold`로 3-Tier 컨텍스트 구조(`GEMINI.md`, `STATE.md`, `docs/decisions.md`, `docs/archive/`, `.gitignore` 보강) 도입 및 `AGENTS.md`에 저장소 지도·검증 명령·3-Tier 규칙 통합(`25e94ec`).
- 직전 마일스톤(`6ceb31a`): Design Patch UX v2 Wave 2-B 화면 + Track S 3D 번들 홈 화면 통합(`#A16`·`#A17`) 및 BL-70~73 반영을 `main`에 병합 완료.

## 바로 할 다음 작업 (우선순위 순)
0. `BMK Animagine Refine` 개선 후보(미승인): `face_size` 자동. 새 화풍 LoRA 를 쓰게 되면 `lora_3` 에 넣고 preset 강도를 다시 잰다.
1. `feat/ui-v2-shell` (`87dd496`, `#A18` 실사용 피드백 4건 + BL-74·BL-75 통합) 마무리 및 `main` 병합 검토.
2. `gemini/v2-c46` (`27c2d1f`, `#C46 2~7번` 플래그 무관 후속 보강)의 `main` 미반영분 선별 이식 또는 폐기 결정.
3. (선택) 로컬 `_삭제대기`(`2026-12-14_183417`·`2026-12-14_184342`) 확인 후 직접 비워 디스크 용량 회수.

## 열린 결정 / 주의사항
- `bmk_tag_organizer_core.py`, `tag_organizer_data/`, `js/tag_organizer/`는 별도 `TagOrganizer` 저장소 정본(`python tagorg.py sync`) — 이 저장소에서 직접 수정 금지.
- 프롬프트·태그 처리 및 Design Patch 서버·Forge·VLM 경로 변경 시 타 계열 교차 리뷰(필요 시 `/audit fidelity`) 필수.
- 커밋 전 `git config user.email`이 개인 GitHub noreply(`44153849+qoalsrb88@users.noreply.github.com`)인지 유지 확인.

## 이번 작업에서 읽을 파일 (Progressive Disclosure)
- `AGENTS.md` — 프로젝트 불변 규칙, 모델 분업, 검증 명령
- `__init__.py` — 패키지 규약 v2 정본 및 등록 노드 목록(`_NODE_MODULES`)
- `README.md` — 전체 노드 목록, Tag Organizer·Tabbed Notes 운영 개요
- `guide/bmk_design_patch_guide.md` — Design Patch 노드 체인·서버 모드 가이드
- `docs/decisions.md` — 주요 아키텍처·운영 결정 기록
