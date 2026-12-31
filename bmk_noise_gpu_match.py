"""BMK Noise GPU Match.

샘플러가 단계마다 넣는 노이즈를 다른 GPU 에서 뽑은 것과 같게 맞춘다. 서버와 내 PC 의 GPU 가 달라서
같은 설정·같은 시드인데 결과가 조금씩 다를 때 쓴다.

배경
----
er_sde, euler_ancestral, dpmpp_2s_ancestral, lcm 처럼 이름에 sde/ancestral 이 붙거나 단계마다 노이즈를 새로 넣는
샘플러는 그 노이즈를 GPU 에서 뽑는다(처음 노이즈는 CPU 에서 뽑으므로 어디서나 같다). PyTorch 의 GPU 난수는 난수
하나를 스레드 하나가 맡고, 동시에 쓰는 스레드 수가 GPU 의 SM(연산 묶음) 개수로 정해진다. 그림이 커서 스레드가
모자라면 남은 칸을 "같은 스레드의 다음 난수"로 채우므로, 그 자리부터 GPU 종류마다 값이 달라진다.

    스레드 수 T = SM 개수 × 6 × 256
    칸 i 의 값 = 스레드(i mod T) 가 (i div T) 번째로 뽑은 난수

    GPU                       SM    T         채널 16 모델(Anima 등)에서 달라지기 시작하는 크기(정사각)
    RTX 4090                  128   196,608   약 886px
    RTX 5090                  170   261,120   약 1022px
    RTX PRO 6000 Blackwell    188   288,768   약 1075px

SDXL 처럼 채널이 4개인 모델은 이 두 배 크기(4090 기준 약 1773px)까지는 어느 GPU 에서나 같다. 배치로 여러 장을
한꺼번에 뽑으면 칸 수가 장수만큼 늘어나므로 더 작은 크기에서도 달라진다.

이 노드는 PyTorch 와 같은 난수 식(Philox4x32-10 + Box-Muller)을 고른 GPU 의 SM 개수로 계산한다. 작은 CUDA 커널로
계산해서 실제 난수와 비트까지 같다(RTX 4090 에서 확인). 커널을 쓸 수 없는 환경에서는 일반 텐서 계산으로 바꾸며,
이때 오차는 4e-6 이하다. 이 오차도 스텝이 쌓이면 작은 장식 모양을 바꿀 수 있어 커널 쪽을 먼저 쓴다.

옵션
----
- gpu      : 결과를 맞출 GPU. "이 PC 그대로"는 아무것도 바꾸지 않는다.
- sm_count : gpu 가 "직접 입력"일 때만 쓰는 SM 개수. 그 GPU 에서
             torch.cuda.get_device_properties(0).multi_processor_count 로 확인한다.

배선
----
    [모델·LoRA·패치 노드] → model → [이 노드] → [KSampler]
    모델에 붙는 방식이라 KSampler, SamplerCustom, 디테일러에서 모두 동작한다.

한계
----
- 노이즈만 맞춘다. 모델·LoRA 파일이나 ComfyUI 버전이 다르면 결과도 다르다. 어텐션 방식(--use-sage-attention 등)이나
  GPU 계산의 반올림 차이도 남으므로, 그림이 픽셀까지 같아지지는 않는다.
- 이름에 _gpu 가 붙은 샘플러(dpmpp_2m_sde_gpu 등)는 난수를 뽑는 방식이 달라 맞추지 못한다. _gpu 가 없는
  dpmpp_sde 계열은 CPU 에서 뽑아 원래 어디서나 같다. 이런 샘플러에서는 로그로 알리고 그대로 둔다.
- SM 하나가 1536 스레드를 쓰는 GPU 기준이다(RTX 30·40·50, RTX PRO). A100·H100 처럼 2048 스레드인 GPU 는
  sm_count 에 SM 개수 × 4/3 을 넣는다.

v1: 최초 구현.
"""

from __future__ import annotations

import logging
import math
import sys
import types

import torch

logger = logging.getLogger(__name__)

_TAG = "[ComfyUI_BMK_Nodes::NoiseGpuMatch]"
_KEY = "bmk_noise_gpu_match"

GPU_OFF, GPU_CUSTOM = "이 PC 그대로", "직접 입력"
GPU_SM = {
    "RTX PRO 6000 Blackwell (188)": 188,
    "RTX 5090 (170)": 170,
    "RTX 4090 (128)": 128,
}

_BLOCK, _BLOCKS_PER_SM = 256, 6
_CHUNK = 1 << 22                       # 한 번에 계산할 칸 수(메모리 사용량 제한)
_MASK = 0xFFFFFFFF
_M0, _M1, _W0, _W1 = 0xD2511F53, 0xCD9E8D57, 0x9E3779B9, 0xBB67AE85


# ─────────────────────────────────────────────────────────────────────────────
# 난수 계산 (Philox4x32-10 → Box-Muller)
# ─────────────────────────────────────────────────────────────────────────────
def _mulhilo(a: torch.Tensor, m: int):
    """32비트 × 32비트 = 64비트 곱의 (위 32비트, 아래 32비트). a 는 2^32 미만의 int64 텐서."""
    lo, hi = m & 0xFFFF, m >> 16
    al, ah = a & 0xFFFF, a >> 16
    ll = al * lo
    t = ah * lo + (ll >> 16)
    u = al * hi + (t & 0xFFFF)
    return ah * hi + (t >> 16) + (u >> 16), ((u & 0xFFFF) << 16) | (ll & 0xFFFF)


def _philox(counter: torch.Tensor, thread: torch.Tensor, seed: int):
    c0, c1, c2, c3 = counter & _MASK, counter >> 32, thread & _MASK, thread >> 32
    k0, k1 = seed & _MASK, (seed >> 32) & _MASK
    for _ in range(10):
        h0, l0 = _mulhilo(c0, _M0)
        h1, l1 = _mulhilo(c2, _M1)
        c0, c1, c2, c3 = h1 ^ c1 ^ k0, l1, h0 ^ c3 ^ k1, l0
        k0, k1 = (k0 + _W0) & _MASK, (k1 + _W1) & _MASK
    return c0, c1, c2, c3


def _box_muller(x: torch.Tensor, y: torch.Tensor):
    u = (x.double() * 2.0 ** -32 + 2.0 ** -33).float()
    v = (y.double() * 2.0 ** -32 + 2.0 ** -33) * (2.0 * math.pi)
    s = torch.sqrt(-2.0 * torch.log(u))
    return torch.sin(v).float() * s, torch.cos(v).float() * s


# PyTorch 의 normal_ 커널과 같은 식. __sincosf 는 CUDA 의 빠른 sin/cos 라서 torch.sin/cos 와 끝자리가 다르다.
_KERNEL_SRC = r"""
extern "C" __global__ void bmk_randn(float* out, const int n, const unsigned int seed_lo, const unsigned int seed_hi,
                                     const int offset, const int threads) {
  unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= (unsigned int)n) return;
  unsigned int nth = i / threads, k = nth % 4;
  unsigned int c0 = offset + nth / 4, c1 = 0, c2 = i % threads, c3 = 0, k0 = seed_lo, k1 = seed_hi;
  for (int r = 0; r < 10; r++) {
    unsigned long long p0 = (unsigned long long)c0 * 0xD2511F53u, p1 = (unsigned long long)c2 * 0xCD9E8D57u;
    c0 = (unsigned int)(p1 >> 32) ^ c1 ^ k0; c1 = (unsigned int)p1;
    c2 = (unsigned int)(p0 >> 32) ^ c3 ^ k1; c3 = (unsigned int)p0;
    k0 += 0x9E3779B9u; k1 += 0xBB67AE85u;
  }
  unsigned int x = k < 2 ? c0 : c2, y = k < 2 ? c1 : c3;
  float u = x * 2.3283064e-10f + (2.3283064e-10f / 2);
  float v = y * (2.3283064e-10f * 6.2831855f) + ((2.3283064e-10f * 6.2831855f) / 2);
  float s = sqrtf(-2.0f * logf(u)), sn, cs;
  __sincosf(v, &sn, &cs);
  out[i] = (k & 1) ? cs * s : sn * s;
}
"""
_kernels: dict = {}                    # GPU 번호 → 커널(쓸 수 없으면 None)


def _kernel(dev: torch.device):
    """dev 에서 쓸 난수 커널. PyTorch 에 들어 있는 NVRTC 로 처음 한 번만 컴파일한다(1초 이내)."""
    idx = torch.cuda.current_device() if dev.index is None else dev.index
    if idx not in _kernels:
        name = "torch.utils.cpp_extension"
        stub = None
        if name not in sys.modules:    # 이 모듈은 setuptools 를 불러오는데 포터블 파이썬에서는 실패할 수 있다. 필요한 값만 채운다.
            stub = sys.modules[name] = types.ModuleType(name)
            stub.COMMON_NVCC_FLAGS, stub.COMMON_HIPCC_FLAGS, stub.include_paths = [], [], lambda *a, **k: []
        try:
            with torch.cuda.device(idx):
                _kernels[idx] = torch.cuda._compile_kernel(_KERNEL_SRC, "bmk_randn")
        except Exception as e:
            _kernels[idx] = None
            logger.warning("%s 난수 커널을 쓸 수 없어 일반 계산으로 바꿉니다(오차 4e-6 이하): %s", _TAG, e)
        finally:
            if stub is not None and sys.modules.get(name) is stub:
                del sys.modules[name]
    return _kernels[idx]


class GpuRandn:
    """torch.Generator('cuda').manual_seed(seed) 뒤에 torch.randn 을 이어서 부르는 것과 같은 값을 낸다."""

    def __init__(self, seed: int, sm_count: int):
        self.seed = int(seed) & 0xFFFFFFFFFFFFFFFF
        self.threads = int(sm_count) * _BLOCKS_PER_SM * _BLOCK
        self.offset = 0

    def __call__(self, shape, device, dtype=torch.float32) -> torch.Tensor:
        n = math.prod(shape)
        dev = torch.device(device)
        dev = dev if dev.type == "cuda" else torch.device("cpu")
        out = torch.empty(n, dtype=torch.float32, device=dev)
        kernel = _kernel(dev) if dev.type == "cuda" and 0 < n < 2 ** 31 else None
        if kernel is not None:
            with torch.cuda.device(out.device):
                kernel(((n + _BLOCK - 1) // _BLOCK, 1, 1), (_BLOCK, 1, 1),
                       [out, n, self.seed & _MASK, self.seed >> 32, self.offset, self.threads])
        for a in range(0, n if kernel is None else 0, _CHUNK):
            i = torch.arange(a, min(a + _CHUNK, n), device=dev)
            nth = i // self.threads
            r = _philox(self.offset + nth // 4, i % self.threads, self.seed)
            z = torch.stack((*_box_muller(r[0], r[1]), *_box_muller(r[2], r[3])))
            out[a:a + i.numel()] = z.gather(0, (nth % 4)[None])[0]
        self.offset += max(0, n - 1) // (self.threads * 4) + 1
        return out.reshape(tuple(shape)).to(device=device, dtype=dtype)


# ─────────────────────────────────────────────────────────────────────────────
# 샘플러 연결
# ─────────────────────────────────────────────────────────────────────────────
def _native_sm(device) -> int:
    d = torch.device(device)
    return torch.cuda.get_device_properties(d).multi_processor_count if d.type == "cuda" else 0


def _make_wrapper(sm_count: int):
    """샘플링하는 동안만 ComfyUI 의 단계별 노이즈 함수를 바꾸고, 끝나면(오류 포함) 되돌린다."""

    def wrapper(executor, *args, **kwargs):
        import comfy.k_diffusion.sampling as kds

        original, state = kds.default_noise_sampler, {"used": False}

        def matched(x, seed=None):
            state["used"] = True
            if seed is None or x.dtype not in (torch.float32, torch.float16, torch.bfloat16):
                logger.warning("%s 시드가 없거나 지원하지 않는 자료형(%s)이라 이 PC 의 난수를 그대로 씁니다.", _TAG, x.dtype)
                return original(x, seed=seed)
            if _native_sm(x.device) == sm_count:
                return original(x, seed=seed)
            rng = GpuRandn(seed, sm_count)
            return lambda sigma, sigma_next: rng(x.shape, x.device, x.dtype)

        kds.default_noise_sampler = matched
        try:
            return executor(*args, **kwargs)
        finally:
            kds.default_noise_sampler = original
            if not state["used"]:
                logger.info("%s 이 샘플러는 맞출 수 있는 단계별 노이즈를 쓰지 않아 결과를 바꾸지 않았습니다.", _TAG)

    return wrapper


# ─────────────────────────────────────────────────────────────────────────────
# ComfyUI 노드
# ─────────────────────────────────────────────────────────────────────────────
class BMKNoiseGpuMatch:
    DESCRIPTION = (
        "샘플러가 단계마다 넣는 노이즈를 고른 GPU 에서 뽑은 것과 같게 맞춥니다. 서버와 내 PC 의 GPU 가 달라 "
        "같은 시드인데 결과가 다를 때 모델과 KSampler 사이에 연결하세요."
    )
    SEARCH_ALIASES = [
        "noise", "rng", "seed", "reproduce", "ancestral", "er_sde",
        "난수", "노이즈", "시드", "재현", "결과 다름",
    ]

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL", {"tooltip": "LoRA 와 다른 패치를 모두 거친 모델을 연결합니다."}),
                "gpu": ([*GPU_SM, GPU_CUSTOM, GPU_OFF], {
                    "default": next(iter(GPU_SM)),
                    "tooltip": "결과를 맞출 GPU 입니다. 괄호 안은 SM 개수입니다. "
                               "'이 PC 그대로'는 아무것도 바꾸지 않습니다."}),
                "sm_count": ("INT", {
                    "default": 188, "min": 1, "max": 4096,
                    "tooltip": "gpu 가 '직접 입력'일 때만 씁니다. 그 GPU 에서 "
                               "torch.cuda.get_device_properties(0).multi_processor_count 로 확인합니다."}),
            },
        }

    RETURN_TYPES = ("MODEL",)
    RETURN_NAMES = ("model",)
    OUTPUT_TOOLTIPS = ("노이즈를 맞춘 모델. KSampler 에 연결합니다.",)
    FUNCTION = "patch"
    CATEGORY = "BMK/Utils"

    def patch(self, model, gpu, sm_count):
        from comfy.patcher_extension import WrappersMP

        m = model.clone()
        m.remove_wrappers_with_key(WrappersMP.SAMPLER_SAMPLE, _KEY)
        sm = GPU_SM.get(gpu, sm_count if gpu == GPU_CUSTOM else 0)
        if sm:
            m.add_wrapper_with_key(WrappersMP.SAMPLER_SAMPLE, _KEY, _make_wrapper(sm))
        return (m,)


NODE_CLASS_MAPPINGS = {"BMKNoiseGpuMatch": BMKNoiseGpuMatch}
NODE_DISPLAY_NAME_MAPPINGS = {"BMKNoiseGpuMatch": "BMK Noise GPU Match"}
