# -*- coding: utf-8 -*-
r"""bmk_noise_gpu_match 자체 테스트(몇 초). CUDA 가 있으면 이 PC 의 실제 난수와도 비교한다.

실행 (ComfyUI-Easy-Install 루트에서):
    python_embeded\python.exe -X utf8 -W ignore ComfyUI\custom_nodes\ComfyUI_BMK_Nodes\tools\test_bmk_noise_gpu_match.py
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_HERE = Path(__file__).resolve()
sys.path.insert(0, str(_HERE.parents[3]))  # .../ComfyUI
sys.argv = sys.argv[:1]
import torch  # noqa: E402

spec = importlib.util.spec_from_file_location("bmk_noise_gpu_match", _HERE.parents[1] / "bmk_noise_gpu_match.py")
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


# ── Philox 기준값 (Random123 공개 검증값: 카운터 0, 키 0) ──
z = torch.zeros(1, dtype=torch.int64)
check([int(v) for v in mod._philox(z, z, 0)] == [0x6627E8D5, 0xE169C58D, 0xBC57AC4C, 0x9B00DBD8], "philox 기준값(0)")
f = torch.full((1,), 0x7FFFFFFFFFFFFFFF, dtype=torch.int64)
check(all(0 <= int(v) <= 0xFFFFFFFF for v in mod._philox(f, f, 0xFFFFFFFFFFFFFFFF)), "philox 32비트 범위")

# ── SM 개수에 따라 달라지는 자리 ──
a, b = mod.GpuRandn(7, 128), mod.GpuRandn(7, 188)
x, y = a((1, 16, 1, 40000), "cpu").flatten(), b((1, 16, 1, 40000), "cpu").flatten()
check(torch.equal(x[:196608], y[:196608]), "스레드 한계 안쪽은 GPU 와 상관없이 같다")
check(not torch.equal(x[196608:], y[196608:]), "한계를 넘으면 달라진다")
check(abs(float(y.mean())) < 0.01 and abs(float(y.std()) - 1) < 0.01, "평균 0, 표준편차 1")
p, q = mod.GpuRandn(7, 128), mod.GpuRandn(7, 188)
check(all(torch.equal(p((4, 128, 128), "cpu"), q((4, 128, 128), "cpu")) for _ in range(3)), "작은 그림은 이어 뽑아도 같다")
big, mod._CHUNK = mod.GpuRandn(7, 128)((640000,), "cpu"), 100000
check(torch.equal(big, mod.GpuRandn(7, 128)((640000,), "cpu")), "나눠 계산해도 같다")
mod._CHUNK = 1 << 22

# ── 이 PC 의 실제 난수와 비교 ──
if torch.cuda.is_available():
    sm = mod._native_sm("cuda")
    for seed in (0, 8576647, 2 ** 32 + 5, 2 ** 63 + 11):
        for shape in ((1, 4, 128, 128), (1, 16, 1, 216, 216), (3, 16, 160, 160), (2, 16, 512, 300)):
            g, e, c, same, err = torch.Generator("cuda"), mod.GpuRandn(seed, sm), mod.GpuRandn(seed, sm), True, 0.0
            g.manual_seed(seed)
            for _ in range(4):
                real = torch.randn(shape, device="cuda", generator=g)
                same = same and torch.equal(real, e(shape, "cuda"))
                err = max(err, float((real.cpu() - c(shape, "cpu")).abs().max()))
            check(same, f"커널 = 실제 GPU 난수(비트까지) seed={seed} shape={shape}")
            check(err < 1e-5, f"일반 계산 = 실제 GPU 난수 seed={seed} shape={shape} 오차={err:.1e}")
    k188, t188 = mod.GpuRandn(3, 188)((746496,), "cuda").cpu(), mod.GpuRandn(3, 188)((746496,), "cpu")
    check(float((k188 - t188).abs().max()) < 1e-5, "다른 SM 개수에서도 커널과 일반 계산이 같다")
    check("torch.utils.cpp_extension" not in sys.modules, "컴파일용으로 채운 모듈을 남기지 않는다")
else:
    print("CUDA 가 없어 실제 난수 비교는 건너뜀")

# ── 모델 연결: 샘플링 동안만 바뀌고 반드시 되돌아온다 ──
import comfy.k_diffusion.sampling as kds  # noqa: E402
from comfy.patcher_extension import WrapperExecutor, WrappersMP  # noqa: E402

ORIG = kds.default_noise_sampler
lat = torch.zeros((1, 16, 1, 216, 216))


def run(sm, fn):
    return WrapperExecutor.new_executor(fn, [mod._make_wrapper(sm)]).execute()


got = run(188, lambda: kds.default_noise_sampler(lat, seed=5)(None, None))
check(torch.equal(got, mod.GpuRandn(5, 188)(lat.shape, "cpu")), "샘플러가 맞춘 노이즈를 받는다")
check(kds.default_noise_sampler is ORIG, "끝나면 되돌린다")


def boom():
    raise ValueError("시험")


try:
    run(188, boom)
    check(False, "오류가 그대로 전달돼야 한다")
except ValueError:
    check(kds.default_noise_sampler is ORIG, "오류가 나도 되돌린다")
check(run(188, lambda: 3) == 3, "단계별 노이즈를 안 쓰는 샘플러는 그대로 통과")
half = run(188, lambda: kds.default_noise_sampler(lat.half(), seed=5)(None, None))
check(half.dtype == torch.float16 and torch.equal(half, got.half()), "자료형 유지")


class FakeModel:
    def __init__(self, w=None):
        self.w = dict(w or {})

    def clone(self):
        return FakeModel(self.w)

    def remove_wrappers_with_key(self, t, k):
        self.w.pop((t, k), None)

    def add_wrapper_with_key(self, t, k, f):
        self.w.setdefault((t, k), []).append(f)


node, base = mod.BMKNoiseGpuMatch(), FakeModel()
m1 = node.patch(base, "RTX 4090 (128)", 1)[0]
m2 = node.patch(m1, "RTX PRO 6000 Blackwell (188)", 1)[0]
key = (WrappersMP.SAMPLER_SAMPLE, mod._KEY)
check(not base.w and len(m2.w[key]) == 1, "원본 모델을 건드리지 않고, 두 번 연결하면 마지막 것만 남는다")
check(key not in node.patch(m2, mod.GPU_OFF, 188)[0].w, "이 PC 그대로 = 아무것도 안 함")
check(key in node.patch(base, mod.GPU_CUSTOM, 144)[0].w, "직접 입력")
check(list(mod.BMKNoiseGpuMatch.INPUT_TYPES()["required"]) == ["model", "gpu", "sm_count"], "위젯 순서")

print(f"통과 {PASSES}건, 실패 {len(FAILS)}건")
sys.exit(bool(FAILS))
