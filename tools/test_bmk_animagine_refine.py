# -*- coding: utf-8 -*-
r"""bmk_animagine_refine 자체 테스트(모델 없이 CPU 로 몇 초).

실행 (ComfyUI-Easy-Install 루트에서):
    python_embeded\python.exe -X utf8 -W ignore ComfyUI\custom_nodes\ComfyUI_BMK_Nodes\tools\test_bmk_animagine_refine.py

부위 프롬프트 파서, 타일 기하·가중치, 부위→타일 배정, 얼굴 크롭, 색 유지, 배경 복원, 위젯 순서,
눈만 다시 뽑기(전신·얼굴 결과 재사용)를 검사한다.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_HERE = Path(__file__).resolve()
sys.path.insert(0, str(_HERE.parents[3]))  # .../ComfyUI
sys.argv = [sys.argv[0], "--cpu"]
import comfy.options  # noqa: E402

comfy.options.enable_args_parsing()
import torch  # noqa: E402

spec = importlib.util.spec_from_file_location("bmk_animagine_refine", _HERE.parents[1] / "bmk_animagine_refine.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

FAILS, PASSES = [], 0


def check(cond, msg):
    global PASSES
    if cond:
        PASSES += 1
    else:
        FAILS.append(msg)
        print("FAIL", msg)


# ── 부위 프롬프트 ──
p = mod.parse_part_prompts("# 메모\n[face] blue eyes,\n light smile\n\n[weapon | sword, sword sheath] katana\n[hand]")
check([x["name"] for x in p] == ["face", "weapon", "hand"], "부위 이름")
check(p[0]["prompt"] == "blue eyes, light smile", "여러 줄 이어 붙이기")
check(p[1]["queries"] == ["sword", "sword sheath"] and p[0]["queries"] == ["face"], "검색어 분리와 기본값")
check(p[2]["prompt"] == "", "빈 프롬프트 허용")
check(mod.parse_part_prompts("") == [] and mod.parse_part_prompts(None) == [], "빈 입력")
try:
    mod.parse_part_prompts("blue eyes")
    check(False, "머리말 없는 줄은 오류")
except ValueError:
    check(True, "")
check(mod._join("a, ", "", None, " b,") == "a, b", "프롬프트 잇기")

# ── 타일 ──
check(all(set(v) == set(mod._STRENGTH_KEYS) for v in mod._PRESETS.values()), "프리셋마다 강도 7개가 모두 있음")
for W, H, T, O in ((2304, 3520, 1216, 256), (512, 512, 1216, 256), (1216, 1216, 1216, 256), (3328, 4992, 1216, 320), (1280, 2048, 1024, 64)):
    tiles = mod.make_tiles(W, H, T, O)
    total = torch.zeros(H // 8, W // 8)
    for t in tiles:
        check(0 <= t["x"] and t["x"] + t["w"] <= W // 8 and 0 <= t["y"] and t["y"] + t["h"] <= H // 8, f"타일이 캔버스 안 {W}x{H}")
        total[t["y"]:t["y"] + t["h"], t["x"]:t["x"] + t["w"]] += t["weight"]
    check(float(total.min()) > 0.4, f"빈틈 없이 덮음 {W}x{H} (최소 가중치 {float(total.min()):.3f})")
    check(len({(t["w"], t["h"]) for t in tiles}) == 1, "타일 크기가 모두 같음")
s = mod.axis_starts(440, 152, 32)
check(s[0] == 0 and s[-1] == 440 - 152 and all(b - a <= 152 - 32 for a, b in zip(s, s[1:])), "겹침이 overlap 이상")

# ── 부위 배정 ──
face, foot, tiny = (torch.zeros(1000, 1000, dtype=torch.bool) for _ in range(3))
face[100:300, 100:300] = True
foot[800:900, 100:200] = True
tiny[0:10, 495:505] = True
parts = [{"name": n, "prompt": n, "queries": [n]} for n in ("foot", "face", "tiny", "none")]
masks = {"face": face, "foot": foot, "tiny": tiny}
names = lambda box: [q["name"] for q in mod.tile_parts(parts, masks, box)]  # noqa: E731
check(names((0, 0, 500, 500)) == ["face", "tiny"], "많이 걸친 부위가 앞, 작은 부위도 절반이 들어오면 포함")
check(names((0, 500, 500, 1000)) == ["foot"], "아래 타일은 발만")
check(names((500, 500, 1000, 1000)) == [], "아무 부위도 없는 타일")
check(names((290, 0, 790, 500)) == ["tiny"], "살짝 걸친 부위는 제외")

# ── 얼굴 크롭 ──
b = mod.face_boxes(face, 2.6, 1000, 1000)
check(len(b) == 1 and b[0][2] == 520 and b[0][0] >= 0 and b[0][1] >= 0, "얼굴 크롭이 캔버스 안")
check(mod.face_boxes(None, 2.6, 1000, 1000) == [], "얼굴 없음")
two = face.clone()
two[600:700, 700:800] = True
check(len(mod.face_boxes(two, 2.0, 1000, 1000)) == 2, "얼굴 둘")
m = mod.face_blend_mask(256)
check(float(m[128, 128]) == 1 and float(m[0].max()) < 0.01 and float(m[:, -1].max()) < 0.01, "합성 마스크 가장자리는 0")

# ── 얼굴만 다시 그릴 때 바깥 픽셀 보존 ──
img = torch.rand(1, 300, 200, 3)
new = torch.zeros_like(img)
kept = mod.keep_outside(new, img, [(64, 64, 128)], 256, 384)  # 256×384 좌표의 크롭 → 200×300 이미지
check(torch.equal(kept[:, :48], img[:, :48]) and torch.equal(kept[:, 152:], img[:, 152:]), "크롭 위아래는 원본과 같음")
check(torch.equal(kept[:, :, :48], img[:, :, :48]) and torch.equal(kept[:, :, 152:], img[:, :, 152:]), "크롭 좌우는 원본과 같음")
check(float(kept[0, 100, 100].abs().max()) == 0, "크롭 가운데는 새 그림")
check(torch.equal(mod.keep_outside(new, img, [], 256, 384), img), "얼굴이 없으면 원본 그대로")

# ── 색 유지 ──
torch.manual_seed(0)
src = torch.zeros(1, 128, 128, 3)
src[..., 0], src[..., 1], src[..., 2] = 0.6, 0.6, 0.6  # 은색
gold = torch.zeros(1, 128, 128, 3)
gold[..., 0], gold[..., 1], gold[..., 2] = 0.75, 0.6, 0.3
gold = (gold + 0.1 * torch.rand(1, 128, 128, 1)).clamp(0, 1)  # 새로 그린 명암
fixed = mod.keep_color(gold, src, 1.0, 3)
luma = lambda t: (t * torch.tensor([0.299, 0.587, 0.114])).sum(-1)  # noqa: E731
check(float((fixed.amax(-1) - fixed.amin(-1)).mean()) < 0.02, "금색으로 바뀐 은색이 돌아옴")
d = luma(fixed) - luma(gold)
check(float(d.std()) < 0.01, "붓질(잔 명암)은 그대로")
check(torch.equal(mod.keep_color(gold, src, 0.0, 3), gold), "0 이면 그대로")
half = mod.keep_color(gold, src, 1.0, 3, face=torch.ones(128, 128, dtype=torch.bool))
sat = lambda t: float((t.amax(-1) - t.amin(-1)).mean())  # noqa: E731
check(sat(fixed) < sat(half) < sat(gold), "얼굴 안쪽은 절반만")

# ── 배경 복원 ──
src = torch.ones(1, 256, 256, 3)
src[:, 96:160, 96:160] = 0.2
out = src.clone()
out[:, 0:20, 0:20] = 0.5      # 멀리 떨어진 얼룩
out[:, 96:160, 162:170] = 0.93  # 윤곽 밖의 옅은 번짐
out[:, 96:160, 86:92] = 0.1    # 새로 뻗은 머리카락
out[:, 96:160, 96:160] = 0.3
r = mod.restore_background(out, src, margin=24)
check(float(r[0, 10, 10, 0]) == 1, "먼 얼룩 제거")
check(float(r[0, 128, 167, 0]) > 0.99, "옅은 번짐 제거")
check(abs(float(r[0, 128, 89, 0]) - 0.1) < 1e-3, "새로 뻗은 어두운 획은 유지")
check(abs(float(r[0, 128, 128, 0]) - 0.3) < 1e-3, "인물 안쪽은 그대로")
dark = torch.full((1, 64, 64, 3), 0.3)
check(torch.equal(mod.restore_background(dark * 0.9, dark, 8), dark * 0.9), "흰 배경이 아니면 그대로")

# ── 위젯 순서: 저장된 워크플로우가 위치로 값을 읽으므로 새 위젯은 맨 뒤에만 붙인다 ──
types = mod.BMKAnimagineRefine.INPUT_TYPES()
check(list(types["required"]) == [
    "pipe", "image", "style_prompt", "character_prompt", "part_prompts", "negative", "preset", "scale", "face_pass", "seed",
    "body_denoise", "body_tile_cn", "body_line_cn", "cn_end", "face_denoise", "face_tile_cn", "face_line_cn", "color_keep",
    "steps", "cfg", "sampler", "scheduler", "tile_size", "tile_overlap", "face_size", "face_crop", "face_source",
    "part_detector", "part_threshold", "auto_tag", "tag_threshold", "tag_exclude", "keep_background", "canny_low", "canny_high",
], "필수 입력의 이름과 순서")
check(list(types["optional"]) == ["upscale_model", "face_mask", "eye_redraw", "eye_seed", "eye_negative"], "선택 입력의 이름과 순서")
check(types["optional"]["eye_redraw"][1]["default"] is False, "눈 다시 뽑기는 기본으로 꺼짐")
check(types["optional"]["eye_seed"][1]["control_after_generate"] not in (True, "control_after_generate"),
      "눈 시드의 제어 위젯 이름이 seed 의 것과 다름")

# ── 눈만 다시 뽑기 ── 모델 대신 시드로 정해지는 단색을 그리는 가짜로 바꿔 흐름만 본다
calls = []


def fake_redraw(pipe, image, tiles, prompts, negative, s, denoise, tile_cn, line_cn, seed):
    calls.append({"seed": seed, "negative": negative, "text": prompts[0], "size": image.shape[1]})
    return (image * 0.5 + (seed % 97) / 97 * 0.5).clamp(0, 1)


def fake_detect(ckpt, image, parts, threshold=0.5):
    H, W = image.shape[1:3]
    found = {}
    for q in parts:
        m = torch.zeros(H, W, dtype=torch.bool)
        if q["name"] == "face":
            m[H // 4:H // 4 + 160, W // 2 - 80:W // 2 + 80] = True
        elif q["name"] == "eye" and has_eyes:
            m[int(H * 0.5):int(H * 0.55), int(W * 0.35):int(W * 0.45)] = True
        found[q["name"]] = m
    return found


mod.redraw, mod.detect_parts, has_eyes = fake_redraw, fake_detect, True
base = {k: v[1].get("default", v[0][0] if isinstance(v[0], list) else None)
        for k, v in types["required"].items() if k not in ("pipe", "image")}
base.update(auto_tag="None", negative="bad", seed=10, face_size=768, keep_background=False)
pipe, photo = mod._Pipe(label="가짜"), torch.rand(1, 768, 512, 3)
node = mod.BMKAnimagineRefine()
first = node.run(pipe, photo, **base)
check([c["seed"] for c in calls] == [10, 11], "꺼져 있으면 전신과 얼굴만 그림")
calls.clear()
eye = node.run(pipe, photo, eye_redraw=True, eye_seed=50, eye_negative="red pupils", **base)
check([c["seed"] for c in calls] == [51], "켜면 전신·얼굴은 다시 그리지 않고 눈만 그림")
check(calls[0]["negative"] == "bad, red pupils" and "face focus" in calls[0]["text"], "눈 전용 부정 프롬프트")
moved = (eye[0] != first[0]).any(-1)[0]
ys, xs = torch.where(moved)
fx, fy, fs = mod.face_boxes(fake_detect("", photo, [{"name": "face"}])["face"], base["face_crop"], 512, 768)[0]
check(bool(moved.any()) and int(ys.min()) > fy + 0.4 * fs and int(ys.max()) < fy + 0.65 * fs
      and int(xs.min()) > fx + 0.25 * fs and int(xs.max()) < fx + 0.55 * fs, "눈 자리만 바뀜")
check(float((eye[0] - first[0]).abs().max()) > 0.05, "눈은 실제로 바뀜")
check(eye[0].shape == first[0].shape and eye[1].shape == first[1].shape and eye[2].shape == first[2].shape, "출력 크기는 같음")
check(not torch.equal(eye[1], first[1]) and not torch.equal(eye[2], first[2]), "faces 와 tile_map 에도 반영")
calls.clear()
again = node.run(pipe, photo, eye_redraw=True, eye_seed=60, **base)
back = node.run(pipe, photo, eye_redraw=False, eye_seed=60, **base)
check([c["seed"] for c in calls] == [61], "시드만 바꾸면 눈만 다시, 끄면 아무것도 그리지 않음")
check(torch.equal(back[0], first[0]) and torch.equal(back[1], first[1]) and torch.equal(back[2], first[2]), "끄면 처음 그림으로 돌아옴")
same = node.run(pipe, photo, eye_redraw=True, eye_seed=10, **base)
check(float((same[0] - first[0]).abs().max()) < 0.02, "eye_seed 가 seed 와 같으면 지금 얼굴과 같은 눈")

for name, args in {
    "그림": (pipe, photo * 0.9, {}), "seed": (pipe, photo, {"seed": 11}), "부위 프롬프트": (pipe, photo, {"part_prompts": "[face] smile"}),
    "모델": (mod._Pipe(label="가짜"), photo, {}), "얼굴 마스크": (pipe, photo, {"face_mask": torch.ones(1, 768, 512)}),
}.items():
    node.run(pipe, photo, **base)
    calls.clear()
    node.run(args[0], args[1], eye_redraw=True, eye_seed=50, **{**base, **args[2]})
    check(len(calls) == 3, f"{name} 이(가) 바뀌면 전신부터 다시 그림")

calls.clear()
two = torch.cat([photo, photo * 0.8])
node.run(pipe, two, **base)
check(len(calls) == 4 and len(node._drawn) == 2, "배치 두 장")
calls.clear()
node.run(pipe, two, eye_redraw=True, eye_seed=50, **base)
check(len(calls) == 2, "배치도 장마다 눈만 다시")
node.run(pipe, photo, **base)
check(len(node._drawn) == 1, "줄어든 배치의 결과는 버림")

has_eyes = False
calls.clear()
none = node.run(pipe, photo, eye_redraw=True, eye_seed=50, **base)
check(not calls and torch.equal(none[0], first[0]) and "눈을 찾지 못해" in none[3], "눈이 없으면 그대로 두고 알림")
off = node.run(pipe, photo, eye_redraw=True, eye_seed=50, **{**base, "face_pass": False})
check("얼굴 패스 결과가 없어" in off[3], "face_pass 가 꺼져 있으면 알림")

has_eyes = True
solo = {**base, "preset": "얼굴만"}
first = node.run(pipe, photo[:, :767, :511], **solo)  # 캔버스(64 배수)와 크기가 다른 입력
eye = node.run(pipe, photo[:, :767, :511], eye_redraw=True, eye_seed=50, **solo)
moved = (eye[0] != first[0]).any(-1)[0]
check(bool(moved.any()) and float(moved.float().mean()) < 0.05, "'얼굴만' 에서도 눈 자리만 바뀜")

w = mod.soften_eyes(torch.nn.functional.pad(torch.ones(100, 200, dtype=torch.bool), (400, 400, 450, 450)))
check(w.shape == (1, 1000, 1000, 1) and float(w[0, 500, 500, 0]) > 0.99 and float(w[0, 400, 500, 0]) == 0, "눈 마스크는 조금만 넓힘")

print(f"통과 {PASSES} / 실패 {len(FAILS)}")
sys.exit(bool(FAILS))
