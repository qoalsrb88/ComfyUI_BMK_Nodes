# BMK Animagine Refine 가이드

이미 완성에 가까운 그림을 Animagine-XL 3.1 화풍으로 다시 칠하고, 얼굴을 따로 크게 그려 합성하는 노드입니다.
Anima 용 타일 i2i 워크플로우(타일 분할 → 태깅 → LLLite → Detailer → 얼굴 Detailer)를 SDXL 용으로 노드 두 개에 담았습니다.
모듈: `bmk_animagine_refine.py` · 예제: `guide/bmk_animagine_refine_example_workflow.json`

```
Load Image ───────────────image─┐
BMK Animagine Loader ──────pipe─┴▶ BMK Animagine Refine ─ image    ─▶ Save Image
(체크포인트·LoRA 3칸·컨트롤넷 2종)                          ├ faces    ─▶ 얼굴 원본 | 결과
                                                          ├ tile_map ─▶ 타일과 감지한 부위
                                                          └ info     ─▶ 실제로 쓴 값, 타일별 프롬프트
```

## 처음 쓸 때

1. 예제 워크플로우를 열고 원본 이미지를 고릅니다.
2. `character_prompt` 에 인물 설명을, `part_prompts` 에 부위별 설명을 적습니다.
3. `preset` 은 **충실**로 시작합니다. 화풍이 약하면 균형, 실루엣까지 풀고 싶으면 자유로 올립니다.
4. `tile_map` 에서 부위가 제대로 잡혔는지 봅니다. 엉뚱한 곳이 잡히면 검색어를 바꾸거나 `part_threshold` 를 올립니다.

위젯이 많아서 자주 쓰는 것만 보이게 접어 두었습니다. 맨 아래 **고급 설정 펼치기** 버튼으로 나머지를 엽니다.
`preset` 을 **직접 설정**으로 바꾸면 강도 위젯 7개가 바로 나타납니다.

## 부위별 프롬프트

```
[face] light smile, closed mouth, purple eyes, looking at viewer
[weapon | sword, sword sheath] sheathed katana, dark brown wrapped hilt, bronze fittings
[feet | foot, sandal] black open-toe sandals, neon green soles, toes
[hand] detailed fingers
```

- `[이름 | SAM3 검색어, 검색어] 프롬프트`. 검색어를 생략하면 이름이 검색어가 됩니다. 검색어는 영어 명사가 잘 잡힙니다.
- 부위가 타일에 충분히 걸칠 때만 그 타일의 프롬프트에 들어갑니다. 얼굴 태그가 발 타일에 들어가 발에 얼굴이 생기는 일을 막습니다.
- `[face]` 는 얼굴 패스에도 쓰입니다. 눈 색처럼 바뀌면 안 되는 특징을 여기에 적습니다.
- `auto_tag` 를 켜면 WD 태거가 타일마다 보이는 것을 보탭니다. 원하지 않는 태그는 `tag_exclude` 에 적습니다.

## preset 과 실측

2336×3504 전신 1장, RTX 4090, 28 steps, 타일 12개 + 얼굴 1개 기준입니다.

| preset | 전신 denoise / 타일 / 라인 / 종료 | 얼굴 denoise / 타일 / 라인 | 시간 | 관찰 |
|---|---|---|---|---|
| 충실(기본) | 0.40 / 0.60 / 0.50 / 0.90 | 0.50 / 0.45 / 0.60 | 110~166초 | 장식·무늬가 거의 그대로. 얼굴과 붓질은 Animagine 인상으로 바뀜 |
| 균형 | 0.50 / 0.50 / 0.40 / 0.80 | 0.60 / 0.35 / 0.60 | 137초 | 충실과 비슷하지만 버클·금속 장식의 모양이 조금 바뀜 |
| 자유 | 0.62 / 0.40 / 0.25 / 0.65 | 0.70 / 0.25 / 0.55 | 126초 | 선이 가장 날카롭고 대비가 큼. 엠블럼·귀걸이·매듭 모양이 눈에 띄게 바뀜 |
| 얼굴만 | 전신 패스 없음 | 0.50 / 0.45 / 0.60 | 27초 | 얼굴 크롭 바깥은 원본 픽셀 그대로(`scale` 1 기준). 이미 완성한 그림의 얼굴만 바꿀 때 |

얼굴 인상은 네 preset 모두 비슷하게 좋습니다. 디자인이 정해진 캐릭터는 충실이 유리합니다.

## 색 유지와 배경 정리

- `color_keep`(기본 0.8): 색상·채도만 원본에 맞춥니다. 명암과 붓질은 새로 그린 것을 씁니다.
  이 값이 없으면 초록 구슬이 청동색으로, 은색 버클이 금색으로 바뀌는 일이 잦았습니다. 얼굴 안쪽은 절반만 맞춥니다.
  화풍 LoRA 의 색감까지 살리려면 0.3 이하로 낮춥니다.
- `keep_background`: 흰 배경 그림에서만 동작합니다. 먼 배경과 윤곽 밖의 옅은 번짐을 원본으로 되돌립니다.

## 업스케일

`scale` 이 출력 배율이고, 그 크기에서 바로 그립니다. `upscale_model` 을 연결하면 먼저 그 모델로 키웁니다(없으면 lanczos).
타일 수가 늘어난 만큼 시간이 늘어납니다. 실측은 아래와 같습니다.

| 입력 → 출력 | 배율 | 시간 | 관찰 |
|---|---|---|---|
| 2336×3504 → 같음 | 1.0 | 110~166초 | 작은 장식(보석, 귀걸이 고리)의 모양이 조금 바뀜 |
| 2336×3504 → 3504×5256 | 1.5 | 208초 | **작은 장식의 모양이 1.0 보다 원본에 더 가깝다.** 최종본은 이 배율을 권한다 |

## 새 화풍 LoRA

`models/loras` 에 넣고 Loader 의 `lora_3` 에서 고른 뒤, 트리거 단어를 `style_prompt` 맨 앞에 적습니다.
기본 `style_prompt` 에는 `lora_1` 기본값(dcjamm3rdhighres)의 트리거가 들어 있으므로, 그 LoRA 를 빼면 단어도 지웁니다.
LoRA 를 더 많이 쌓거나 블록별로 조절하려면 외부 로더의 MODEL·CLIP 을 Loader 의 선택 입력에 연결합니다.

## 문제가 생기면

| 증상 | 조치 |
|---|---|
| 장식 모양이 바뀜 | 충실로 낮추거나, 직접 설정에서 `body_denoise` ↓ `body_line_cn` ↑. 부위 프롬프트에 그 장식을 적음 |
| 눈 색·표정이 다름 | `[face]` 에 눈 색과 입 모양을 적음. 그래도 다르면 `face_denoise` ↓ |
| 얼굴을 못 찾음 | `face_mask` 에 직접 그린 마스크를 연결 |
| 없는 부위가 넓게 잡힘 | `part_threshold` ↑(0.3 에서는 무기가 화면의 25% 로 잘못 잡힌 적이 있음) |
| 메모리 부족 | `tile_size` 1024, `face_size` 1280 |

## 테스트

`python_embeded\python.exe -X utf8 -W ignore ComfyUI\custom_nodes\ComfyUI_BMK_Nodes\tools\test_bmk_animagine_refine.py`
(모델 없이 CPU 로 몇 초. 파서·타일·부위 배정·얼굴 크롭·색 유지·배경 복원)
