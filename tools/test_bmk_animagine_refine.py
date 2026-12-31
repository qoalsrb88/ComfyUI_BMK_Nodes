# -*- coding: utf-8 -*-
r"""bmk_animagine_refine 자체 테스트(모델 없이 CPU 로 몇 초).

실행 (ComfyUI-Easy-Install 루트에서):
    python_embeded\python.exe -X utf8 -W ignore ComfyUI\custom_nodes\ComfyUI_BMK_Nodes\tools\test_bmk_animagine_refine.py

부위 프롬프트 파서, 타일 기하·가중치, 부위→타일 배정, 얼굴 크롭, 색 유지, 배경 복원을 검사한다.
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

print(f"통과 {PASSES} / 실패 {len(FAILS)}")
sys.exit(bool(FAILS))
