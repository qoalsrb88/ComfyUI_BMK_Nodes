// BMK Design Patch Studio v2 — 마스크 시각화 · 60fps 비파괴 스택 프리뷰 · 선형 보간/흐리기 브러시 · 획 Undo(50) · 아핀 변형 순수 엔진.
// v1 mask_edit.js · tools/fixtures/mask_rules.json · 서버 bmk_design_patch_mask.py apply_stack()과 1:1 수치 정합.
// 외부 주소·사내 정보·DOM 필수 의존 0 (순수 JS 연산부는 Node 단위 테스트에서 직접 실행 가능).
"use strict";

window.DPV2MaskPreview = (() => {
  const UNDO_MAX = 50;
  const SOFTEN_TILE = 64;
  const OPS_MAX = 200;
  const MASK_VIEW_MODES = ["composite", "red", "checker", "bw"];
  const MASK_VIEW_LABELS = {
    composite: "합성",
    red: "빨강",
    checker: "단독",
    bw: "흑백",
  };

  const gaussianKernelCache = new Map();
  const PYRAMID_AREA_MIN = 65536; // 256×256 이하는 100% 정확 분리 가우시안, 대형 창·큰 페더는 위상 정렬 멀티스케일 가우시안(BL-66)
  const DEFAULT_SCRATCH_MAX_LEN = 2097152; // 기본 내부 스크래치 1개 버퍼 상한(2M float = 8MB)
  const defaultStackScratch = {};
  const QUANT_LUT = new Float32Array(256);
  for (let i = 0; i < 256; i++) QUANT_LUT[i] = i / 255;

  // ── 1. 공용 마스크 수학 (mask_rules.json 1:1 정합) ──
  function smooth(t) {
    const c = Math.min(1, Math.max(0, t));
    return c * c * (3 - 2 * c);
  }

  function quant(m) {
    return Math.floor(Math.min(1, Math.max(0, m)) * 255 + 0.5);
  }

  // 경계 페이드 배수 f = 1 − (1 − smoothstep((d + 0.5) / w))·t
  function fade(side, rect, w, x, y, a = null, b = null) {
    const [x0, y0, x1, y1] = rect;
    let d, p;
    if (side === "top") { d = y - y0; p = x - x0; }
    else if (side === "bottom") { d = (y1 - 1) - y; p = x - x0; }
    else if (side === "left") { d = x - x0; p = y - y0; }
    else { d = (x1 - 1) - x; p = y - y0; }
    const t = a === null
      ? 1
      : Math.min(1, Math.max(0, Math.min((p - (a - w)) / w, (b + w - p) / w)));
    return 1 - (1 - smooth((d + 0.5) / w)) * t;
  }

  function fadeBounds(side, crop, w, win, a = null, b = null) {
    const [x0, y0, x1, y1] = crop;
    const lo = a === null ? -Infinity : a - w;
    const hi = a === null ? Infinity : b + w + 1;
    let r;
    if (side === "top") r = [x0 + lo, -Infinity, x0 + hi, y0 + w];
    else if (side === "bottom") r = [x0 + lo, y1 - w, x0 + hi, Infinity];
    else if (side === "left") r = [-Infinity, y0 + lo, x0 + w, y0 + hi];
    else r = [x1 - w, y0 + lo, Infinity, y0 + hi];
    return [
      Math.max(win[0], r[0]),
      Math.max(win[1], r[1]),
      Math.min(win[2], r[2]),
      Math.min(win[3], r[3]),
    ];
  }

  // 전체 페더 1D 가우시안 커널: 반경 ceil(3σ), 정규화 합 = 1
  function kernel(sigma) {
    const r = Math.ceil(3 * sigma);
    const k = new Float64Array(2 * r + 1);
    const denom = 2 * sigma * sigma;
    let sum = 0;
    for (let i = -r; i <= r; i++) {
      const v = Math.exp(-(i * i) / denom);
      k[i + r] = v;
      sum += v;
    }
    for (let i = 0; i < k.length; i++) k[i] /= sum;
    return k;
  }

  function getGaussianKernel(sigma) {
    const key = Math.round(sigma * 100);
    let cached = gaussianKernelCache.get(key);
    if (cached) return cached;
    const k = kernel(sigma);
    const r = (k.length - 1) >> 1;
    cached = { r, k };
    if (gaussianKernelCache.size > 64) gaussianKernelCache.clear();
    gaussianKernelCache.set(key, cached);
    return cached;
  }

  // 분리 가우시안 가로/세로 탭 (BORDER_REPLICATE · 대칭 커널 합산)
  function hrow(src, w, k, y, x0, x1, pad, dst) {
    const r = (k.length - 1) >> 1;
    const n = x1 - x0;
    const o = y * w;
    for (let j = 0; j < n + 2 * r; j++) {
      const gx = x0 - r + j;
      pad[j] = src[o + (gx < 0 ? 0 : (gx >= w ? w - 1 : gx))];
    }
    const kr = k[r];
    for (let x = 0; x < n; x++) {
      let s = kr * pad[x + r];
      for (let i = 1; i <= r; i++) {
        s += k[r + i] * (pad[x + r - i] + pad[x + r + i]);
      }
      dst[o + x0 + x] = s;
    }
  }

  function vrows(src, w, h, k, x0, y0, x1, y1, acc, dst) {
    const r = (k.length - 1) >> 1;
    const n = x1 - x0;
    const kr = k[r];
    for (let y = y0; y < y1; y++) {
      const c = y * w + x0;
      for (let x = 0; x < n; x++) acc[x] = kr * src[c + x];
      for (let i = 1; i <= r; i++) {
        const a = (y - i < 0 ? 0 : y - i) * w + x0;
        const b = (y + i >= h ? h - 1 : y + i) * w + x0;
        const ki = k[r + i];
        for (let x = 0; x < n; x++) acc[x] += ki * (src[a + x] + src[b + x]);
      }
      for (let x = 0; x < n; x++) dst[c + x] = acc[x];
    }
  }

  function feather(m, w, h, sigma) {
    const k = kernel(sigma);
    const tmp = new Float64Array(w * h);
    const pad = new Float64Array(w + k.length - 1);
    for (let y = 0; y < h; y++) hrow(m, w, k, y, 0, w, pad, tmp);
    const out = new m.constructor(m.length);
    vrows(tmp, w, h, k, 0, 0, w, h, new Float64Array(w), out);
    return out;
  }

  // 붓 도장 세기: r <= R*hard → 1, r >= R → 0, 사이 1 - smoothstep
  function stamp(R, hard, r) {
    if (r <= R * hard) return 1;
    if (r >= R) return 0;
    return 1 - smooth((r - R * hard) / (R - R * hard));
  }

  // 붓 연산: erase / revive / soften
  function op(kind, m, s, k, blur) {
    if (kind === "erase") return m * (1 - s * k);
    if (kind === "revive") return m + (1 - m) * s * k;
    return m + (blur - m) * s * k;
  }

  function unionRect(a, b) {
    if (!a) return b ? b.slice() : null;
    if (!b) return a;
    return [
      Math.min(a[0], b[0]),
      Math.min(a[1], b[1]),
      Math.max(a[2], b[2]),
      Math.max(a[3], b[3]),
    ];
  }

  // ── 2. 서버 apply_stack() 정본 동일 비파괴 필터 스택 엔진 (ROI 증분 · 스크래치 재사용) ──
  function makeFadeRamp(width) {
    const ramp = new Float64Array(width);
    for (let d = 0; d < width; d++) {
      const t = (d + 0.5) / width;
      ramp[d] = t * t * (3 - 2 * t);
    }
    return ramp;
  }

  function ensureScratchF32(scratch, key, len) {
    if (!scratch || (scratch === defaultStackScratch && len > DEFAULT_SCRATCH_MAX_LEN)) {
      return new Float32Array(len);
    }
    let buf = scratch[key];
    if (!buf || buf.length < len) {
      buf = new Float32Array(len);
      scratch[key] = buf;
    }
    return buf;
  }

  function ensureScratchF64(scratch, key, len) {
    if (!scratch || (scratch === defaultStackScratch && len > DEFAULT_SCRATCH_MAX_LEN)) {
      return new Float64Array(len);
    }
    let buf = scratch[key];
    if (!buf || buf.length < len) {
      buf = new Float64Array(len);
      scratch[key] = buf;
    }
    return buf;
  }

  function ensureScratchI32(scratch, key, len) {
    if (!scratch || (scratch === defaultStackScratch && len > DEFAULT_SCRATCH_MAX_LEN)) {
      return new Int32Array(len);
    }
    let buf = scratch[key];
    if (!buf || buf.length < len) {
      buf = new Int32Array(len);
      scratch[key] = buf;
    }
    return buf;
  }

  function chooseBlurScale(w, h, sigma) {
    if (w * h <= PYRAMID_AREA_MIN || sigma < 2.5) return 1;
    let s = sigma >= 16 ? 8 : (sigma >= 8 ? 4 : 2);
    while (s > 1 && (Math.ceil(w / s) < 16 || Math.ceil(h / s) < 16)) s >>= 1;
    return s;
  }

  // 순서: 4면 smoothstep 페이드 → ceil(3σ) 분리 가우시안 BORDER_REPLICATE → 불투명도 → 8비트 양자화
  // dirtyRect(win 로컬 [x0,y0,x1,y1]) 지정 시 ROI ± ceil(3σ)만 계산해 dst 에 기록 (원본 src 절대 불변).
  // BL-66: (1) 페더=0 시 inBuf 없는 1-pass 직결, (2) 대형 창(>256²)·페더≥2.5 시 위상 정렬 박스 다운샘플 → 분산 보정 분리 가우시안 → 2단 바이리니어 업샘플.
  function applyMaskStackPreviewRegion(src, w, h, params = {}, dirtyRect = null, dst = null, scratch = null) {
    const n = w * h;
    const out = (dst && dst.length === n) ? dst : new Float32Array(n);
    if (!src || n <= 0) return { buf: out, rect: null };

    const edgeOn = params.edgeEnabled !== false;
    const fTop = edgeOn ? Math.min(Math.max(0, Math.min(256, Math.round(Number(params.fadeTop) || 0))), Math.floor(h / 2)) : 0;
    const fBottom = edgeOn ? Math.min(Math.max(0, Math.min(256, Math.round(Number(params.fadeBottom) || 0))), Math.floor(h / 2)) : 0;
    const fLeft = edgeOn ? Math.min(Math.max(0, Math.min(256, Math.round(Number(params.fadeLeft) || 0))), Math.floor(w / 2)) : 0;
    const fRight = edgeOn ? Math.min(Math.max(0, Math.min(256, Math.round(Number(params.fadeRight) || 0))), Math.floor(w / 2)) : 0;
    const sigma = edgeOn ? Math.max(0, Math.min(32, Number(params.feather) || 0)) : 0;
    const opOn = params.colorEnabled !== false;
    const opacity = opOn ? Math.max(0, Math.min(100, Math.round(params.opacity ?? 100))) : 100;
    const opScale = opacity / 100;
    const op255 = opScale * 255;
    const blurR = sigma > 0 ? Math.ceil(3 * sigma) : 0;

    let ox0 = 0, oy0 = 0, ox1 = w, oy1 = h;
    if (Array.isArray(dirtyRect) && dirtyRect.length === 4) {
      ox0 = Math.max(0, Math.floor(dirtyRect[0]) - blurR);
      oy0 = Math.max(0, Math.floor(dirtyRect[1]) - blurR);
      ox1 = Math.min(w, Math.ceil(dirtyRect[2]) + blurR);
      oy1 = Math.min(h, Math.ceil(dirtyRect[3]) + blurR);
      if (ox1 <= ox0 || oy1 <= oy0) return { buf: out, rect: null };
    }
    const ow = ox1 - ox0;
    const oh = oy1 - oy0;

    const topRamp = fTop > 0 ? makeFadeRamp(fTop) : null;
    const bottomRamp = fBottom > 0 ? makeFadeRamp(fBottom) : null;
    const leftRamp = fLeft > 0 ? makeFadeRamp(fLeft) : null;
    const rightRamp = fRight > 0 ? makeFadeRamp(fRight) : null;

    // 1) 페더=0 고속 1-pass 직결 (중간 버퍼 할당·복사 0)
    if (sigma <= 0) {
      const rightStart = w - fRight;
      for (let ly = 0; ly < oh; ly++) {
        const gy = oy0 + ly;
        let yMul = 1;
        if (topRamp && gy < fTop) yMul *= topRamp[gy];
        if (bottomRamp && gy >= h - fBottom) yMul *= bottomRamp[h - 1 - gy];
        const rowOff = gy * w + ox0;
        const mul255 = yMul * op255;
        if (!leftRamp && !rightRamp) {
          for (let lx = 0; lx < ow; lx++) {
            const q = src[rowOff + lx] * mul255 + 0.5;
            out[rowOff + lx] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
          }
        } else {
          for (let lx = 0; lx < ow; lx++) {
            const gx = ox0 + lx;
            let m = mul255;
            if (leftRamp && gx < fLeft) m *= leftRamp[gx];
            if (rightRamp && gx >= rightStart) m *= rightRamp[w - 1 - gx];
            const q = src[rowOff + lx] * m + 0.5;
            out[rowOff + lx] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
          }
        }
      }
      return { buf: out, rect: [ox0, oy0, ox1, oy1] };
    }

    const workScratch = scratch || defaultStackScratch;
    const scale = chooseBlurScale(w, h, sigma);

    // 2) 대형 창·페더≥2.5 고속 멀티스케일 경로 (전체·부분 ROI 동일 블록 위상 정렬)
    if (scale > 1) {
      if (Array.isArray(dirtyRect) && dirtyRect.length === 4) {
        const roiPad = scale * 2;
        ox0 = Math.max(0, ox0 - roiPad);
        oy0 = Math.max(0, oy0 - roiPad);
        ox1 = Math.min(w, ox1 + roiPad);
        oy1 = Math.min(h, oy1 + roiPad);
      }
      const ow2 = ox1 - ox0;
      const oh2 = oy1 - oy0;
      const ix0 = Math.floor(Math.max(0, ox0 - blurR - scale) / scale) * scale;
      const iy0 = Math.floor(Math.max(0, oy0 - blurR - scale) / scale) * scale;
      const ix1 = Math.min(w, Math.ceil(Math.min(w, ox1 + blurR + scale) / scale) * scale);
      const iy1 = Math.min(h, Math.ceil(Math.min(h, oy1 + blurR + scale) / scale) * scale);
      const iw = ix1 - ix0;
      const ih = iy1 - iy0;
      const sw = Math.ceil(iw / scale);
      const sh = Math.ceil(ih / scale);
      // 2a) 행 순차 스캔(캐시 친화) 4면 페이드 합체 박스 다운샘플 + Codex #A14-7 4변 가상 경계 1블록 확장 (BORDER_REPLICATE + 반블록 외삽 보간 정합)
      const extL = ix0 === 0 ? 1 : 0;
      const extR = ix1 === w ? 1 : 0;
      const extT = iy0 === 0 ? 1 : 0;
      const extB = iy1 === h ? 1 : 0;
      const gw = sw + extL + extR;
      const gh = sh + extT + extB;
      const gn = gw * gh;
      const smallIn = ensureScratchF32(workScratch, "smallIn", gn);
      const sumRow = ensureScratchF32(workScratch, "downSumRow", sw);
      const fullSx = (iw / scale) | 0;
      const rightStart = w - fRight;
      const hasLRFade = !!(leftRamp || rightRamp);

      const evalFadedPx = (gx, gy) => {
        let v = src[gy * w + gx];
        if (topRamp && gy < fTop) v *= topRamp[gy];
        if (bottomRamp && gy >= h - fBottom) v *= bottomRamp[h - 1 - gy];
        if (leftRamp && gx < fLeft) v *= leftRamp[gx];
        if (rightRamp && gx >= rightStart) v *= rightRamp[w - 1 - gx];
        return v;
      };
      const fillVirtualEdgeRow = (gy, dstRowOff) => {
        let yMul = 1;
        if (topRamp && gy < fTop) yMul *= topRamp[gy];
        if (bottomRamp && gy >= h - fBottom) yMul *= bottomRamp[h - 1 - gy];
        const rowOff = gy * w;
        if (extL) smallIn[dstRowOff] = evalFadedPx(0, gy);
        for (let sx = 0; sx < sw; sx++) {
          const gx0 = ix0 + sx * scale;
          const gx1 = gx0 + scale <= ix1 ? gx0 + scale : ix1;
          let s = 0;
          for (let gx = gx0; gx < gx1; gx++) {
            let v = src[rowOff + gx] * yMul;
            if (leftRamp && gx < fLeft) v *= leftRamp[gx];
            if (rightRamp && gx >= rightStart) v *= rightRamp[w - 1 - gx];
            s += v;
          }
          smallIn[dstRowOff + extL + sx] = s / (gx1 - gx0);
        }
        if (extR) smallIn[dstRowOff + extL + sw] = evalFadedPx(w - 1, gy);
      };
      if (extT) fillVirtualEdgeRow(0, 0);
      if (extB) fillVirtualEdgeRow(h - 1, (extT + sh) * gw);

      for (let sy = 0; sy < sh; sy++) {
        const gy0 = iy0 + sy * scale;
        const gy1 = gy0 + scale <= iy1 ? gy0 + scale : iy1;
        const cntY = gy1 - gy0;
        const dstRow = (sy + extT) * gw;
        sumRow.fill(0, 0, sw);
        let lSum = 0;
        let rSum = 0;

        for (let gy = gy0; gy < gy1; gy++) {
          let yMul = 1;
          if (topRamp && gy < fTop) yMul *= topRamp[gy];
          if (bottomRamp && gy >= h - fBottom) yMul *= bottomRamp[h - 1 - gy];
          const rowBase = gy * w + ix0;
          if (extL) {
            let lv = src[gy * w] * yMul;
            if (leftRamp && 0 < fLeft) lv *= leftRamp[0];
            if (rightRamp && 0 >= rightStart) lv *= rightRamp[w - 1];
            lSum += lv;
          }
          if (extR) {
            const rx = w - 1;
            let rv = src[gy * w + rx] * yMul;
            if (leftRamp && rx < fLeft) rv *= leftRamp[rx];
            if (rightRamp && rx >= rightStart) rv *= rightRamp[0];
            rSum += rv;
          }
          if (!hasLRFade) {
            if (scale === 8) {
              for (let sx = 0, o = rowBase; sx < fullSx; sx++, o += 8) {
                sumRow[sx] += (src[o] + src[o + 1] + src[o + 2] + src[o + 3]
                  + src[o + 4] + src[o + 5] + src[o + 6] + src[o + 7]) * yMul;
              }
            } else if (scale === 4) {
              for (let sx = 0, o = rowBase; sx < fullSx; sx++, o += 4) {
                sumRow[sx] += (src[o] + src[o + 1] + src[o + 2] + src[o + 3]) * yMul;
              }
            } else {
              for (let sx = 0, o = rowBase; sx < fullSx; sx++, o += 2) {
                sumRow[sx] += (src[o] + src[o + 1]) * yMul;
              }
            }
            if (fullSx < sw) {
              let tail = 0;
              for (let gx = ix0 + fullSx * scale, o = gy * w + gx; gx < ix1; gx++, o++) tail += src[o];
              sumRow[fullSx] += tail * yMul;
            }
          } else {
            for (let sx = 0; sx < sw; sx++) {
              const gx0 = ix0 + sx * scale;
              const gx1 = gx0 + scale <= ix1 ? gx0 + scale : ix1;
              let s = 0;
              const rowOff = gy * w;
              for (let gx = gx0; gx < gx1; gx++) {
                let v = src[rowOff + gx] * yMul;
                if (leftRamp && gx < fLeft) v *= leftRamp[gx];
                if (rightRamp && gx >= rightStart) v *= rightRamp[w - 1 - gx];
                s += v;
              }
              sumRow[sx] += s;
            }
          }
        }
        const invBlock = 1 / (scale * cntY);
        if (extL) smallIn[dstRow] = lSum / cntY;
        for (let sx = 0; sx < fullSx; sx++) smallIn[dstRow + extL + sx] = sumRow[sx] * invBlock;
        if (fullSx < sw) {
          const tailCntX = ix1 - (ix0 + fullSx * scale);
          smallIn[dstRow + extL + fullSx] = sumRow[fullSx] / (tailCntX * cntY);
        }
        if (extR) smallIn[dstRow + extL + sw] = rSum / cntY;
      }

      // 2b) 확장 축소 격자(gw×gh) 분리 가우시안 — 가장자리 가상 셀(±scale/2)이 원본 끝 픽셀 복제(BORDER_REPLICATE)를 그대로 이어받는다
      const sigmaSmall = Math.sqrt(Math.max(0.01, sigma * sigma - 0.25 * (scale * scale - 1))) / scale;
      const gSmall = getGaussianKernel(sigmaSmall);
      const sr = gSmall.r;
      const sk = gSmall.k;
      const skr = sk[sr];
      const smallTmp = ensureScratchF32(workScratch, "smallTmp", gn);
      const smallOut = ensureScratchF32(workScratch, "smallOut", gn);
      const pad = ensureScratchF32(workScratch, "smallPad", gw + 2 * sr);

      for (let sy = 0; sy < gh; sy++) {
        const ro = sy * gw;
        const first = smallIn[ro];
        const last = smallIn[ro + gw - 1];
        for (let i = 0; i < sr; i++) pad[i] = first;
        pad.set(smallIn.subarray(ro, ro + gw), sr);
        for (let i = 0; i < sr; i++) pad[sr + gw + i] = last;
        for (let sx = 0; sx < gw; sx++) {
          const c = sx + sr;
          let acc = skr * pad[c];
          for (let i = 1; i <= sr; i++) acc += sk[sr + i] * (pad[c - i] + pad[c + i]);
          smallTmp[ro + sx] = acc;
        }
      }

      const accSmall = ensureScratchF64(workScratch, "accSmall", gw);
      for (let sy = 0; sy < gh; sy++) {
        const centerRow = sy * gw;
        for (let sx = 0; sx < gw; sx++) accSmall[sx] = skr * smallTmp[centerRow + sx];
        for (let i = 1; i <= sr; i++) {
          const rU = (sy - i < 0 ? 0 : sy - i) * gw;
          const rD = (sy + i >= gh ? gh - 1 : sy + i) * gw;
          const ki = sk[sr + i];
          for (let sx = 0; sx < gw; sx++) accSmall[sx] += ki * (smallTmp[rU + sx] + smallTmp[rD + sx]);
        }
        for (let sx = 0; sx < gw; sx++) smallOut[centerRow + sx] = accSmall[sx];
      }

      // 2c) 2단 분리 바이리니어 업샘플 + 불투명도 + 8비트 양자화 (smallOut → out)
      const cx = ensureScratchF64(workScratch, "upCx", gw);
      if (extL) cx[0] = -scale * 0.5;
      for (let sx = 0; sx < sw; sx++) {
        const gx0 = ix0 + sx * scale;
        const gx1 = gx0 + scale <= ix1 ? gx0 + scale : ix1;
        cx[extL + sx] = (gx0 + gx1) * 0.5;
      }
      if (extR) cx[extL + sw] = w + scale * 0.5;

      const cy = ensureScratchF64(workScratch, "upCy", gh);
      if (extT) cy[0] = -scale * 0.5;
      for (let sy = 0; sy < sh; sy++) {
        const gy0 = iy0 + sy * scale;
        const gy1 = gy0 + scale <= iy1 ? gy0 + scale : iy1;
        cy[extT + sy] = (gy0 + gy1) * 0.5;
      }
      if (extB) cy[extT + sh] = h + scale * 0.5;

      const rowY = ensureScratchF32(workScratch, "upRowY", gw);
      const fastFullRow = (ox0 === ix0 && ox1 === ix1 && fullSx >= 2);
      const halfScale = scale >> 1;
      let x0Arr = null, x1Arr = null, fxArr = null;
      const tailStartLx = fastFullRow ? ((fullSx - 1) * scale + halfScale) : 0;
      const tailLen = fastFullRow ? Math.max(0, ow2 - tailStartLx) : ow2;
      if (tailLen > 0) {
        x0Arr = ensureScratchI32(workScratch, "upX0", tailLen);
        x1Arr = ensureScratchI32(workScratch, "upX1", tailLen);
        fxArr = ensureScratchF32(workScratch, "upFx", tailLen);
        let curSx = 0;
        for (let ti = 0; ti < tailLen; ti++) {
          const px = ox0 + tailStartLx + ti + 0.5;
          while (curSx + 1 < gw && cx[curSx + 1] <= px) curSx++;
          if (px <= cx[0] || gw === 1) {
            x0Arr[ti] = 0; x1Arr[ti] = 0; fxArr[ti] = 0;
          } else if (px >= cx[gw - 1]) {
            x0Arr[ti] = gw - 1; x1Arr[ti] = gw - 1; fxArr[ti] = 0;
          } else {
            x0Arr[ti] = curSx; x1Arr[ti] = curSx + 1;
            fxArr[ti] = (px - cx[curSx]) / (cx[curSx + 1] - cx[curSx]);
          }
        }
      }

      let curSy = 0;
      for (let ly = 0; ly < oh2; ly++) {
        const gy = oy0 + ly;
        const py = gy + 0.5;
        while (curSy + 1 < gh && cy[curSy + 1] <= py) curSy++;
        let y0, y1, fy;
        if (py <= cy[0] || gh === 1) { y0 = 0; y1 = 0; fy = 0; }
        else if (py >= cy[gh - 1]) { y0 = gh - 1; y1 = gh - 1; fy = 0; }
        else { y0 = curSy; y1 = curSy + 1; fy = (py - cy[curSy]) / (cy[curSy + 1] - cy[curSy]); }
        const fy1 = 1 - fy;
        const r0 = y0 * gw;
        const r1 = y1 * gw;
        if (y0 === y1) {
          for (let sx = 0; sx < gw; sx++) rowY[sx] = smallOut[r0 + sx] * op255;
        } else {
          const m0 = fy1 * op255;
          const m1 = fy * op255;
          for (let sx = 0; sx < gw; sx++) rowY[sx] = smallOut[r0 + sx] * m0 + smallOut[r1 + sx] * m1;
        }
        const outRow = gy * w + ox0;
        if (fastFullRow) {
          // 왼쪽 반블록(0 .. halfScale-1): extL=1 이면 가상 셀 cx[0]=-scale/2 와 첫 셀 cx[1]=+scale/2 사이를 정확히 선형 보간
          const leadEnd = halfScale < ow2 ? halfScale : ow2;
          if (extL) {
            const aL = rowY[0];
            const dL = rowY[1] - aL;
            const invS = 1 / scale;
            for (let lx = 0; lx < leadEnd; lx++) {
              const q = aL + dL * ((lx + 0.5 + halfScale) * invS) + 0.5;
              out[outRow + lx] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
            }
          } else {
            const q0 = rowY[0] + 0.5;
            const v0 = !(q0 > 0.5) ? 0 : (q0 >= 255 ? 1 : QUANT_LUT[q0 | 0]);
            for (let lx = 0; lx < leadEnd; lx++) out[outRow + lx] = v0;
          }
          const midBlocks = Math.min(fullSx - 1, Math.max(0, ((ow2 - halfScale) / scale) | 0));
          let o = outRow + halfScale;
          if (scale === 8) {
            for (let sx = 0; sx < midBlocks; sx++) {
              const a = rowY[extL + sx];
              const d = rowY[extL + sx + 1] - a;
              let q = a + d * 0.0625 + 0.5;
              out[o] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.1875 + 0.5;
              out[o + 1] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.3125 + 0.5;
              out[o + 2] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.4375 + 0.5;
              out[o + 3] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.5625 + 0.5;
              out[o + 4] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.6875 + 0.5;
              out[o + 5] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.8125 + 0.5;
              out[o + 6] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.9375 + 0.5;
              out[o + 7] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              o += 8;
            }
          } else if (scale === 4) {
            for (let sx = 0; sx < midBlocks; sx++) {
              const a = rowY[extL + sx];
              const d = rowY[extL + sx + 1] - a;
              let q = a + d * 0.125 + 0.5;
              out[o] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.375 + 0.5;
              out[o + 1] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.625 + 0.5;
              out[o + 2] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.875 + 0.5;
              out[o + 3] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              o += 4;
            }
          } else {
            for (let sx = 0; sx < midBlocks; sx++) {
              const a = rowY[extL + sx];
              const d = rowY[extL + sx + 1] - a;
              let q = a + d * 0.25 + 0.5;
              out[o] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              q = a + d * 0.75 + 0.5;
              out[o + 1] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
              o += 2;
            }
          }
          for (let ti = 0; ti < tailLen; ti++) {
            const a = rowY[x0Arr[ti]];
            const q = a + (rowY[x1Arr[ti]] - a) * fxArr[ti] + 0.5;
            out[outRow + tailStartLx + ti] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
          }
        } else {
          for (let ti = 0; ti < tailLen; ti++) {
            const a = rowY[x0Arr[ti]];
            const q = a + (rowY[x1Arr[ti]] - a) * fxArr[ti] + 0.5;
            out[outRow + ti] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
          }
        }
      }
      return { buf: out, rect: [ox0, oy0, ox1, oy1] };
    }

    // 3) 소형 창(≤256²) 또는 미세 페더(<2.5): 서버 apply_stack() 1:1 정확 ceil(3σ) 분리 가우시안
    const gauss = getGaussianKernel(sigma);
    const ix0 = Math.max(0, ox0 - blurR);
    const iy0 = Math.max(0, oy0 - blurR);
    const ix1 = Math.min(w, ox1 + blurR);
    const iy1 = Math.min(h, oy1 + blurR);
    const iw = ix1 - ix0;
    const ih = iy1 - iy0;

    // 3a) 입력 ROI 추출 + 4면 smoothstep 페이드
    const inBuf = ensureScratchF32(workScratch, "inBuf", iw * ih);
    for (let ly = 0; ly < ih; ly++) {
      const gy = iy0 + ly;
      let yMul = 1;
      if (topRamp && gy < fTop) yMul *= topRamp[gy];
      if (bottomRamp && gy >= h - fBottom) yMul *= bottomRamp[h - 1 - gy];
      const srcRow = gy * w;
      const inRow = ly * iw;
      if (yMul === 1 && !leftRamp && !rightRamp) {
        inBuf.set(src.subarray(srcRow + ix0, srcRow + ix1), inRow);
      } else {
        for (let lx = 0; lx < iw; lx++) {
          const gx = ix0 + lx;
          let v = src[srcRow + gx] * yMul;
          if (leftRamp && gx < fLeft) v *= leftRamp[gx];
          if (rightRamp && gx >= w - fRight) v *= rightRamp[w - 1 - gx];
          inBuf[inRow + lx] = v;
        }
      }
    }

    // 3b) 가로 1D 분리 가우시안 (BORDER_REPLICATE · pad 버퍼로 내부 분기 제거)
    const { r, k } = gauss;
    const tmp = ensureScratchF32(workScratch, "tmpBuf", ow * ih);
    const pad = ensureScratchF32(workScratch, "exactPad", ow + 2 * r);
    const kr = k[r];
    const leftPad = Math.max(0, r - ox0);
    const rightPad = Math.max(0, (ox0 + ow + r) - w);
    const copyStart = Math.max(0, ox0 - r);
    const copyEnd = Math.min(w, ox0 + ow + r);
    const copyLen = copyEnd - copyStart;
    for (let ly = 0; ly < ih; ly++) {
      const inRow = ly * iw;
      const tmpRow = ly * ow;
      if (leftPad > 0) {
        const first = inBuf[inRow + (0 - ix0)];
        for (let i = 0; i < leftPad; i++) pad[i] = first;
      }
      if (copyLen > 0) {
        pad.set(inBuf.subarray(inRow + (copyStart - ix0), inRow + (copyEnd - ix0)), leftPad);
      }
      if (rightPad > 0) {
        const last = inBuf[inRow + ((w - 1) - ix0)];
        const baseR = leftPad + copyLen;
        for (let i = 0; i < rightPad; i++) pad[baseR + i] = last;
      }
      for (let lx = 0; lx < ow; lx++) {
        const c = lx + r;
        let acc = kr * pad[c];
        for (let i = 1; i <= r; i++) acc += k[r + i] * (pad[c - i] + pad[c + i]);
        tmp[tmpRow + lx] = acc;
      }
    }

    // 3c) 세로 1D 분리 가우시안 (행 우선 캐시 친화 누적 + 불투명도 + 8비트 양자화)
    const accRow = ensureScratchF64(workScratch, "accRow", ow);
    for (let ly = 0; ly < oh; ly++) {
      const gy = oy0 + ly;
      const centerRow = (gy - iy0) * ow;
      for (let lx = 0; lx < ow; lx++) accRow[lx] = kr * tmp[centerRow + lx];
      for (let i = 1; i <= r; i++) {
        const gyU = gy - i < 0 ? 0 : gy - i;
        const gyD = gy + i >= h ? h - 1 : gy + i;
        const rowU = (gyU - iy0) * ow;
        const rowD = (gyD - iy0) * ow;
        const ki = k[r + i];
        for (let lx = 0; lx < ow; lx++) accRow[lx] += ki * (tmp[rowU + lx] + tmp[rowD + lx]);
      }
      const outRow = gy * w + ox0;
      for (let lx = 0; lx < ow; lx++) {
        const q = accRow[lx] * op255 + 0.5;
        out[outRow + lx] = !(q > 0.5) ? 0 : (q >= 255 ? 1 : QUANT_LUT[q | 0]);
      }
    }
    return { buf: out, rect: [ox0, oy0, ox1, oy1] };
  }

  function applyMaskStackPreview(src, w, h, params = {}) {
    return applyMaskStackPreviewRegion(src, w, h, params, null, null, defaultStackScratch).buf;
  }

  function hasStackDraft(f) {
    return !!(f && f._stackDraft && Object.keys(f._stackDraft).some((k) => f._stackDraft[k]));
  }

  function hasLocalStackFilters(f) {
    if (!f) return false;
    return f.brushEnabled === false
      || f.edgeEnabled === false
      || f.colorEnabled === false
      || (Number(f.feather) || 0) > 0
      || (Number(f.fadeTop) || 0) > 0
      || (Number(f.fadeBottom) || 0) > 0
      || (Number(f.fadeLeft) || 0) > 0
      || (Number(f.fadeRight) || 0) > 0
      || (f.opacity !== undefined && Math.round(f.opacity) !== 100);
  }

  function matchesSavedStack(stack, f) {
    if (!f) return true;
    const offSet = new Set(Array.isArray(stack && stack.off) ? stack.off : []);
    const edge = (stack && stack.edge && typeof stack.edge === "object") ? stack.edge : {};
    const fadeObj = (edge.fade && typeof edge.fade === "object") ? edge.fade : {};
    const sFeather = typeof edge.feather === "number" ? edge.feather : 0;
    const sTop = typeof fadeObj.top === "number" ? Math.round(fadeObj.top) : 0;
    const sBottom = typeof fadeObj.bottom === "number" ? Math.round(fadeObj.bottom) : 0;
    const sLeft = typeof fadeObj.left === "number" ? Math.round(fadeObj.left) : 0;
    const sRight = typeof fadeObj.right === "number" ? Math.round(fadeObj.right) : 0;
    const sOp = typeof (stack && stack.opacity) === "number" ? Math.round(stack.opacity) : 100;
    return (f.brushEnabled !== false) === !offSet.has("brush")
      && (f.edgeEnabled !== false) === !offSet.has("edge")
      && (f.colorEnabled !== false) === !offSet.has("opacity")
      && Math.abs((Number(f.feather) || 0) - sFeather) < 0.05
      && Math.round(Number(f.fadeTop) || 0) === sTop
      && Math.round(Number(f.fadeBottom) || 0) === sBottom
      && Math.round(Number(f.fadeLeft) || 0) === sLeft
      && Math.round(Number(f.fadeRight) || 0) === sRight
      && Math.round(f.opacity ?? 100) === sOp;
  }

  // ── 3. 브러시 스트로크 엔진 (R/4 선형 보간 · Soften 온디맨드 타일 블러 · 50단계 획 Undo/Redo) ──
  function grabRect(src, w, r) {
    const rw = r[2] - r[0];
    const rh = r[3] - r[1];
    const v = new Float32Array(rw * rh);
    for (let y = r[1]; y < r[3]; y++) {
      v.set(src.subarray(y * w + r[0], y * w + r[2]), (y - r[1]) * rw);
    }
    return v;
  }

  function putRect(dst, w, r, v) {
    const rw = r[2] - r[0];
    for (let y = r[1]; y < r[3]; y++) {
      dst.set(v.subarray((y - r[1]) * rw, (y - r[1] + 1) * rw), y * w + r[0]);
    }
  }

  function ensureHistoryFields(ms) {
    if (!ms) return;
    if (!Array.isArray(ms.undo)) ms.undo = [];
    if (!Array.isArray(ms.redo)) ms.redo = [];
    if (!Array.isArray(ms.droppedOps)) ms.droppedOps = [];
  }

  function pushMaskHistory(ms, r, prevVals, label) {
    ensureHistoryFields(ms);
    ms.undo.push({ r: r.slice(), v: prevVals, label: label || "붓" });
    ms.redo = [];
    if (ms.undo.length > UNDO_MAX) {
      const dropped = ms.undo.shift();
      ms.droppedOps.push(dropped.label || "붓");
    }
    ms.ops = buildMaskOpsList(ms);
  }

  function buildMaskOpsList(ms) {
    ensureHistoryFields(ms);
    const labels = ms.droppedOps.concat(ms.undo.map((e) => e.label || "붓"));
    const parts = [];
    for (const l of labels) {
      const last = parts[parts.length - 1];
      if (l === "붓" && last && last.n) last.n += 1;
      else parts.push(l === "붓" ? { n: 1 } : { l });
    }
    return parts.map((x) => (x.n ? `붓 ${x.n}획` : x.l));
  }

  function formatMaskOpsText(ms) {
    const list = buildMaskOpsList(ms);
    const txt = list.length ? list.join(" · ") : "붓 편집";
    return txt.length > OPS_MAX ? txt.slice(0, OPS_MAX - 1) + "…" : txt;
  }

  function buffersEqualF32(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (Math.abs(a[i] - b[i]) > 1e-6) return false;
    }
    return true;
  }

  function blurSoftenTiles(ms, st, r) {
    const w = ms.w, h = ms.h;
    const tw = Math.ceil(w / SOFTEN_TILE);
    const rad = (st.k.length - 1) >> 1;
    for (let ty = Math.floor(r[1] / SOFTEN_TILE); ty * SOFTEN_TILE < r[3]; ty++) {
      for (let tx = Math.floor(r[0] / SOFTEN_TILE); tx * SOFTEN_TILE < r[2]; tx++) {
        if (st.done[ty * tw + tx]) continue;
        st.done[ty * tw + tx] = 1;
        const x0 = tx * SOFTEN_TILE;
        const y0 = ty * SOFTEN_TILE;
        const x1 = Math.min(w, (tx + 1) * SOFTEN_TILE);
        const y1 = Math.min(h, (ty + 1) * SOFTEN_TILE);
        const yMin = Math.max(0, y0 - rad);
        const yMax = Math.min(h, y1 + rad);
        for (let y = yMin; y < yMax; y++) {
          if (st.hdone[y * tw + tx]) continue;
          st.hdone[y * tw + tx] = 1;
          hrow(st.snap, w, st.k, y, x0, x1, st.pad, st.hb);
        }
        vrows(st.hb, w, h, st.k, x0, y0, x1, y1, st.acc, st.blur);
      }
    }
  }

  function stampDabOnSession(ms, st, cx, cy) {
    const w = ms.w, h = ms.h;
    const R = st.R;
    const x0 = Math.max(0, Math.floor(cx - R));
    const y0 = Math.max(0, Math.floor(cy - R));
    const x1 = Math.min(w, Math.ceil(cx + R));
    const y1 = Math.min(h, Math.ceil(cy + R));
    if (x1 <= x0 || y1 <= y0) return null;
    const r = [x0, y0, x1, y1];
    if (st.blur) blurSoftenTiles(ms, st, r);
    const kind = st.kind;
    const hard = st.hard;
    const flow = st.flow;
    const blur = st.blur;
    const m = ms.m;
    for (let y = y0; y < y1; y++) {
      const dy = y + 0.5 - cy;
      const row = y * w;
      for (let x = x0; x < x1; x++) {
        const dist = Math.hypot(x + 0.5 - cx, dy);
        const s = stamp(R, hard, dist);
        if (!s) continue;
        const idx = row + x;
        m[idx] = op(kind, m[idx], s, flow, blur ? blur[idx] : 0);
      }
    }
    st.box = unionRect(st.box, r);
    return r;
  }

  // kind: "revive" | "erase" | "soften", pt: { x, y } (캔버스 좌표)
  function beginStroke(ms, kind, pt, radius, hard, flow) {
    if (!ms || !ms.m || ms.reopening) return null;
    ensureHistoryFields(ms);
    const R = Math.max(1, Number(radius) || 24);
    const hVal = Math.max(0, Math.min(1, Number(hard ?? 0.65)));
    const fVal = Math.max(0.05, Math.min(1, Number(flow ?? 1)));
    const normKind = kind === "erase" ? "erase" : (kind === "soften" ? "soften" : "revive");
    const w = ms.w, h = ms.h;
    const k = normKind === "soften" ? kernel(Math.max(0.5, R / 4)) : null;
    const tw = Math.ceil(w / SOFTEN_TILE);
    ms.stroke = {
      kind: normKind,
      R,
      hard: hVal,
      flow: fVal,
      snap: ms.m.slice(),
      k,
      blur: k ? new Float32Array(w * h) : null,
      hb: k ? new Float32Array(w * h) : null,
      hdone: k ? new Uint8Array(tw * h) : null,
      done: k ? new Uint8Array(tw * Math.ceil(h / SOFTEN_TILE)) : null,
      pad: k ? new Float64Array(SOFTEN_TILE + k.length - 1) : null,
      acc: k ? new Float64Array(SOFTEN_TILE) : null,
      last: null,
      carry: 0,
      box: null,
    };
    return moveStroke(ms, pt);
  }

  function moveStroke(ms, pt) {
    if (!ms || !ms.stroke || !ms.win) return null;
    const st = ms.stroke;
    const x = pt.x - ms.win[0];
    const y = pt.y - ms.win[1];
    let r = null;
    if (!st.last) {
      r = stampDabOnSession(ms, st, x, y);
    } else {
      const [lx, ly] = st.last;
      const d = Math.hypot(x - lx, y - ly);
      // mask_rules.json 규격: 도장 간격 = R/4 (지름 4~7px 도 0.5~0.875px 간격 유지, 0 방어만 0.25)
      const gap = Math.max(0.25, st.R / 4);
      if (d > 0) {
        let t = gap - st.carry;
        for (; t <= d; t += gap) {
          const frac = t / d;
          r = unionRect(r, stampDabOnSession(ms, st, lx + (x - lx) * frac, ly + (y - ly) * frac));
        }
        st.carry = d - (t - gap);
      }
    }
    st.last = [x, y];
    if (r) {
      ms._dirtyRect = unionRect(ms._dirtyRect, r);
      ms.dirty = true;
      ms.editSeq = (ms.editSeq || 0) + 1;
    }
    return r;
  }

  function endStroke(ms) {
    if (!ms || !ms.stroke) return null;
    const st = ms.stroke;
    ms.stroke = null;
    if (st.box && st.box[2] > st.box[0] && st.box[3] > st.box[1]) {
      const label = st.kind === "soften" ? "흐리기 붓" : "붓";
      pushMaskHistory(ms, st.box, grabRect(st.snap, ms.w, st.box), label);
      return { committed: true, rect: st.box.slice(), label };
    }
    return { committed: false, rect: null };
  }

  function recordWholeMaskOp(ms, label, mutateFn) {
    if (!ms || !ms.m || !ms.w || !ms.h) return null;
    if (ms.stroke) endStroke(ms);
    const r = [0, 0, ms.w, ms.h];
    const prev = grabRect(ms.m, ms.w, r);
    mutateFn();
    if (buffersEqualF32(prev, ms.m)) return null;
    pushMaskHistory(ms, r, prev, label || "마스크 변경");
    ms._dirtyRect = null;
    ms.dirty = !buffersEqualF32(ms.m, ms.start);
    ms.editSeq = (ms.editSeq || 0) + 1;
    return r;
  }

  function stepStrokeHistory(ms, back) {
    if (!ms || !ms.m || ms.reopening) return null;
    if (ms.stroke) endStroke(ms);
    ensureHistoryFields(ms);
    const from = back ? ms.undo : ms.redo;
    if (!from.length) return null;
    const entry = from.pop();
    const cur = grabRect(ms.m, ms.w, entry.r);
    putRect(ms.m, ms.w, entry.r, entry.v);
    entry.v = cur;
    (back ? ms.redo : ms.undo).push(entry);
    ms.ops = buildMaskOpsList(ms);
    ms._dirtyRect = unionRect(ms._dirtyRect, entry.r);
    ms.dirty = ms.start ? !buffersEqualF32(ms.m, ms.start) : (ms.undo.length > 0 || ms.droppedOps.length > 0);
    ms.editSeq = (ms.editSeq || 0) + 1;
    return entry.r.slice();
  }

  // ── 4. 변형 아핀 기하 (v1 mask_edit.js 1:1 이식) ──
  function xformQuad(q, { dx = 0, dy = 0, rot = 0, sx = 1, sy = 1 } = {}) {
    if (!Array.isArray(q) || q.length < 8) return null;
    if (!dx && !dy && !rot && sx === 1 && sy === 1) return q.slice(0, 8);
    const a = (rot * Math.PI) / 180;
    const c = Math.cos(a), s = Math.sin(a);
    const ex = [q[2] - q[0], q[3] - q[1]];
    const ey = [q[6] - q[0], q[7] - q[1]];
    const cx = q[0] + (ex[0] + ey[0]) / 2 + dx;
    const cy = q[1] + (ex[1] + ey[1]) / 2 + dy;
    const x = [sx * (c * ex[0] - s * ex[1]), sx * (s * ex[0] + c * ex[1])];
    const y = [sy * (c * ey[0] - s * ey[1]), sy * (s * ey[0] + c * ey[1])];
    const tl = [cx - (x[0] + y[0]) / 2, cy - (x[1] + y[1]) / 2];
    return [
      tl[0], tl[1],
      tl[0] + x[0], tl[1] + x[1],
      tl[0] + x[0] + y[0], tl[1] + x[1] + y[1],
      tl[0] + y[0], tl[1] + y[1],
    ];
  }

  // Canvas 2D 순서 [a, b, c, d, e, f] = M(to) * M(from)^-1
  function relativeAffine(from, to) {
    if (!Array.isArray(from) || !Array.isArray(to) || from.length < 8 || to.length < 8) return null;
    const x = from[2] - from[0], y = from[3] - from[1];
    const u = from[6] - from[0], v = from[7] - from[1];
    const det = x * v - y * u;
    if (Math.abs(det) < 1e-10) return null;
    const X = to[2] - to[0], Y = to[3] - to[1];
    const U = to[6] - to[0], V = to[7] - to[1];
    const a = (X * v - U * y) / det;
    const b = (Y * v - V * y) / det;
    const c = (U * x - X * u) / det;
    const d = (V * x - Y * u) / det;
    return [a, b, c, d, to[0] - a * from[0] - c * from[1], to[1] - b * from[0] - d * from[1]];
  }

  function quadBounds(q) {
    const xs = [q[0], q[2], q[4], q[6]];
    const ys = [q[1], q[3], q[5], q[7]];
    return [
      Math.floor(Math.min(...xs)) - 1,
      Math.floor(Math.min(...ys)) - 1,
      Math.ceil(Math.max(...xs)) + 1,
      Math.ceil(Math.max(...ys)) + 1,
    ];
  }

  function rectToQuad(rect) {
    if (!Array.isArray(rect) || rect.length < 4) return null;
    const [x0, y0, x1, y1] = rect;
    return [x0, y0, x1, y0, x1, y1, x0, y1];
  }

  // 오프스크린 캔버스에서 3층 patch를 relativeAffine으로 변환해 재사용 Uint8ClampedArray로 반환
  function warpPatchLayer(layers, fromQuad, toQuad, cache) {
    if (!layers || !layers.patch || !fromQuad || !toQuad) return { patch: layers && layers.patch, cache };
    if (toQuad.every((v, i) => Math.abs(v - fromQuad[i]) < 1e-6)) {
      return { patch: layers.patch, cache };
    }
    const aff = relativeAffine(fromQuad, toQuad);
    if (!aff || typeof document === "undefined" || typeof document.createElement !== "function") {
      return { patch: layers.patch, cache };
    }
    const [bx, by, bx2, by2] = layers.box;
    const w = bx2 - bx, h = by2 - by;
    // Canvas2D 오프스크린 drawImage 미지원 환경(예: Node 단위 테스트)용 순수 JS 역아핀 폴백
    const useCpuFallback = (() => {
      if (typeof document === "undefined" || typeof document.createElement !== "function") return true;
      if (cache && cache.cpuFallback) return true;
      if (cache && cache.ctx && typeof cache.ctx.drawImage === "function") return false;
      try {
        const probe = document.createElement("canvas");
        const pCtx = probe && typeof probe.getContext === "function" ? probe.getContext("2d") : null;
        return !(pCtx && typeof pCtx.drawImage === "function" && typeof pCtx.setTransform === "function" && typeof pCtx.getImageData === "function");
      } catch (_) {
        return true;
      }
    })();
    if (useCpuFallback) {
      let st = (cache && cache.cpuFallback && cache.layers === layers && cache.w === w && cache.h === h)
        ? cache
        : { cpuFallback: true, layers, w, h, quad: null, patch: new Uint8ClampedArray(layers.patch.length) };
      if (!st.quad || toQuad.some((v, i) => Math.abs(v - st.quad[i]) > 1e-6)) {
        st.patch.fill(0);
        const a = aff[0], b = aff[1], c = aff[2], d = aff[3];
        const tx = aff[4] + a * bx + c * by - bx;
        const ty = aff[5] + b * bx + d * by - by;
        const det = a * d - b * c;
        if (Math.abs(det) > 1e-10) {
          const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
          const src = layers.patch;
          const nb = quadBounds(toQuad);
          const x0 = Math.max(0, nb[0] - bx), y0 = Math.max(0, nb[1] - by);
          const x1 = Math.min(w, nb[2] - bx), y1 = Math.min(h, nb[3] - by);
          for (let y = y0; y < y1; y++) {
            const dy = (y + 0.5) - ty;
            for (let x = x0; x < x1; x++) {
              const dx = (x + 0.5) - tx;
              const sx = Math.floor(ia * dx + ic * dy);
              const sy = Math.floor(ib * dx + id * dy);
              if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
              const si = (sy * w + sx) * 4;
              const di = (y * w + x) * 4;
              st.patch[di] = src[si];
              st.patch[di + 1] = src[si + 1];
              st.patch[di + 2] = src[si + 2];
              st.patch[di + 3] = src[si + 3];
            }
          }
        }
        st.quad = toQuad.slice();
      }
      return { patch: st.patch, cache: st };
    }
    let st = cache;
    if (!st || st.cpuFallback || st.layers !== layers || st.w !== w || st.h !== h) {
      const source = document.createElement("canvas");
      const dest = document.createElement("canvas");
      source.width = dest.width = w;
      source.height = dest.height = h;
      const sCtx = source.getContext("2d", { willReadFrequently: true });
      const dCtx = dest.getContext("2d", { willReadFrequently: true });
      if (!sCtx || !dCtx || typeof dCtx.drawImage !== "function") {
        return { patch: layers.patch, cache: null };
      }
      const sImg = sCtx.createImageData(w, h);
      sImg.data.set(layers.patch);
      sCtx.putImageData(sImg, 0, 0);
      const sb = quadBounds(fromQuad);
      const sourceRect = [
        Math.max(0, sb[0] - bx),
        Math.max(0, sb[1] - by),
        Math.min(w, sb[2] - bx),
        Math.min(h, sb[3] - by),
      ];
      st = {
        layers, w, h, source, dest, ctx: dCtx,
        quad: null, rect: null, sourceRect,
        patch: new Uint8ClampedArray(layers.patch.length),
      };
    }
    if (!st.quad || toQuad.some((v, i) => Math.abs(v - st.quad[i]) > 1e-6)) {
      st.ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (st.rect) {
        const [px0, py0, px1, py1] = st.rect;
        st.ctx.clearRect(px0, py0, px1 - px0, py1 - py0);
        for (let y = py0; y < py1; y++) st.patch.fill(0, (y * w + px0) * 4, (y * w + px1) * 4);
      }
      const nb = quadBounds(toQuad);
      const x0 = Math.max(0, nb[0] - bx);
      const y0 = Math.max(0, nb[1] - by);
      const x1 = Math.min(w, nb[2] - bx);
      const y1 = Math.min(h, nb[3] - by);
      st.rect = (x1 > x0 && y1 > y0) ? [x0, y0, x1, y1] : null;
      if (st.rect) {
        st.ctx.save();
        st.ctx.beginPath();
        st.ctx.rect(x0, y0, x1 - x0, y1 - y0);
        st.ctx.clip();
        st.ctx.setTransform(
          aff[0], aff[1], aff[2], aff[3],
          aff[4] + aff[0] * bx + aff[2] * by - bx,
          aff[5] + aff[1] * bx + aff[3] * by - by
        );
        const [sx0, sy0, sx1, sy1] = st.sourceRect;
        const sw = sx1 - sx0, sh = sy1 - sy0;
        if (sw > 0 && sh > 0) st.ctx.drawImage(st.source, sx0, sy0, sw, sh, sx0, sy0, sw, sh);
        st.ctx.restore();
        const data = st.ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
        const stride = (x1 - x0) * 4;
        for (let y = y0; y < y1; y++) {
          st.patch.set(data.subarray((y - y0) * stride, (y - y0 + 1) * stride), (y * w + x0) * 4);
        }
      }
      st.quad = toQuad.slice();
    }
    return { patch: st.patch, cache: st };
  }

  // ── 5. 단일 ImageData 재사용 합성 엔진 (합성 / 빨강+빗금 / 체커보드 단독 / 흑백 / 원본 W / 기준 Q / 차이 D) ──
  function applyColorAdjustRgb(r, g, b, bMul, sMul) {
    let nr = r * bMul, ng = g * bMul, nb = b * bMul;
    if (sMul !== 1) {
      const lum = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb;
      nr = lum + (nr - lum) * sMul;
      ng = lum + (ng - lum) * sMul;
      nb = lum + (nb - lum) * sMul;
    }
    return [
      nr < 0 ? 0 : (nr > 255 ? 255 : nr),
      ng < 0 ? 0 : (ng > 255 ? 255 : ng),
      nb < 0 ? 0 : (nb > 255 ? 255 : nb),
    ];
  }

  function ensureImageData(ctx, pool, key, w, h) {
    if (!pool || !ctx || w <= 0 || h <= 0) return ctx ? ctx.createImageData(Math.max(1, w), Math.max(1, h)) : null;
    let item = pool[key];
    if (!item || item.width !== w || item.height !== h) {
      item = ctx.createImageData(w, h);
      pool[key] = item;
    }
    return item;
  }

  function quadEditRect(quad, canvasW, canvasH) {
    const b = quadBounds(quad);
    if (!b) return null;
    const W = Math.max(0, Math.round(Number(canvasW) || 0));
    const H = Math.max(0, Math.round(Number(canvasH) || 0));
    const x0 = Math.max(0, b[0]);
    const y0 = Math.max(0, b[1]);
    const x1 = Math.min(W, b[2]);
    const y1 = Math.min(H, b[3]);
    return (x1 > x0 && y1 > y0) ? [x0, y0, x1, y1] : null;
  }

  function inferBaseMaskBg(baseMask, w, h) {
    if (!baseMask || !w || !h || baseMask.length < w * h) return 1;
    const eps = 0.5 / 255;
    if (baseMask[0] > eps || baseMask[w - 1] > eps
        || baseMask[(h - 1) * w] > eps || baseMask[h * w - 1] > eps) {
      return 1;
    }
    return 0;
  }

  function projectMaskToWin(srcMask, srcWin, dstWin, fillBg = 1) {
    if (!srcMask || !Array.isArray(srcWin) || !Array.isArray(dstWin) || srcWin.length < 4 || dstWin.length < 4) {
      return srcMask;
    }
    const [sx0, sy0, sx1, sy1] = srcWin;
    const [dx0, dy0, dx1, dy1] = dstWin;
    if (sx0 === dx0 && sy0 === dy0 && sx1 === dx1 && sy1 === dy1) return srcMask;
    const sw = sx1 - sx0, sh = sy1 - sy0;
    const dw = dx1 - dx0, dh = dy1 - dy0;
    if (dw <= 0 || dh <= 0) return new Float32Array(0);
    const out = new Float32Array(dw * dh);
    if (fillBg !== 0) out.fill(fillBg);
    const ix0 = Math.max(sx0, dx0), iy0 = Math.max(sy0, dy0);
    const ix1 = Math.min(sx1, dx1), iy1 = Math.min(sy1, dy1);
    if (ix1 > ix0 && iy1 > iy0 && sw > 0 && sh > 0) {
      const len = ix1 - ix0;
      for (let y = iy0; y < iy1; y++) {
        const sOff = (y - sy0) * sw + (ix0 - sx0);
        const dOff = (y - dy0) * dw + (ix0 - dx0);
        out.set(srcMask.subarray(sOff, sOff + len), dOff);
      }
    }
    return out;
  }

  // layers: { box, under, patch, over } (patch 는 변형된 patch 일 수도 있음)
  // outData: Uint8ClampedArray (크기 = bw * bh * 4, 풀 버퍼 재사용)
  // [sx0, sy0, sx1, sy1]: box 로컬 더티 사각형
  function composeRegion(layers, win, effMask, baseMask, outData, sx0, sy0, sx1, sy1, viewOpts = {}) {
    const [bx1, by1, bx2, by2] = layers.box;
    const bw = bx2 - bx1;
    const [wx1, wy1, wx2, wy2] = win;
    const ww = wx2 - wx1;
    const wh = wy2 - wy1;
    const { under, patch: pData, over } = layers;

    const mode = viewOpts.mode || "composite";
    const isOrig = !!viewOpts.orig;
    // W(원본 홀드)가 켜진 동안에는 차이(D)보다 원본 합성이 우선한다
    const isDiff = !!viewOpts.diff && !isOrig;
    const isBase = !!viewOpts.showBase && !!baseMask;
    const isRed = mode === "red" && !isOrig && !isDiff;
    const isChecker = mode === "checker" && !isOrig && !isDiff;
    const hasColorAdj = !!viewOpts.hasColorAdj && !isOrig && !isDiff && mode === "composite";
    const bMul = viewOpts.bMul ?? 1;
    const sMul = viewOpts.sMul ?? 1;
    const activeMask = isBase ? baseMask : effMask;
    const rawMask = viewOpts.rawMask || activeMask;

    for (let by = sy0; by < sy1; by++) {
      const cy = by1 + by;
      const my = cy - wy1;
      const rowOff = by * bw;
      for (let bx = sx0; bx < sx1; bx++) {
        const i4 = (rowOff + bx) * 4;
        const pAlpha = pData[i4 + 3];
        const cx = bx1 + bx;
        const mx = cx - wx1;
        const inWin = mx >= 0 && mx < ww && my >= 0 && my < wh;
        const j = my * ww + mx;
        const mv = (inWin && activeMask) ? quant(activeMask[j]) / 255 : 0;
        const pa = isOrig ? 0 : (pAlpha / 255) * mv;
        if (isDiff) {
          // 원본과 차이(D): 현재 유효 마스크(pa)가 적용된 합성 결과와 원본(under) 차이를 2배 증폭 표시
          const dr = Math.abs(pData[i4] - under[i4]) * pa * 2;
          const dg = Math.abs(pData[i4 + 1] - under[i4 + 1]) * pa * 2;
          const db = Math.abs(pData[i4 + 2] - under[i4 + 2]) * pa * 2;
          outData[i4] = dr >= 255 ? 255 : Math.round(dr);
          outData[i4 + 1] = dg >= 255 ? 255 : Math.round(dg);
          outData[i4 + 2] = db >= 255 ? 255 : Math.round(db);
          outData[i4 + 3] = 255;
          continue;
        }
        let pr = pData[i4], pg = pData[i4 + 1], pb = pData[i4 + 2];
        if (hasColorAdj) {
          const rgb = applyColorAdjustRgb(pr, pg, pb, bMul, sMul);
          pr = rgb[0]; pg = rgb[1]; pb = rgb[2];
        }
        if (isChecker) {
          // 마스크 단독 체커보드 뷰: 편집 창(inWin) 내부(또는 변형 패치 영역)만 체커보드 위에 패치+마스크 표시, 창 밖은 투명 유지
          if (!inWin && pa === 0) {
            outData[i4] = 0;
            outData[i4 + 1] = 0;
            outData[i4 + 2] = 0;
            outData[i4 + 3] = 0;
            continue;
          }
          const ck = (((cx >> 3) + (cy >> 3)) & 1) ? 187 : 238;
          outData[i4] = Math.round(ck + (pr - ck) * pa);
          outData[i4 + 1] = Math.round(ck + (pg - ck) * pa);
          outData[i4 + 2] = Math.round(ck + (pb - ck) * pa);
          outData[i4 + 3] = 255;
          continue;
        }
        const oa = over[i4 + 3] / 255;
        let r = (under[i4] + (pr - under[i4]) * pa) * (1 - oa) + over[i4] * oa;
        let g = (under[i4 + 1] + (pg - under[i4 + 1]) * pa) * (1 - oa) + over[i4 + 1] * oa;
        let b = (under[i4 + 2] + (pb - under[i4 + 2]) * pa) * (1 - oa) + over[i4 + 2] * oa;
        if (isRed && pAlpha) {
          const a = 0.5 * pa;
          r = r * (1 - a) + 255 * a;
          g *= 1 - a;
          b *= 1 - a;
          if (!isBase && inWin && baseMask) {
            // 빗금은 불투명도/페이드 감소가 아닌 '기준 마스크보다 브러시로 실제 지운 영역'에만 표시
            const bv = quant(baseMask[j]) / 255;
            const rv = rawMask ? quant(rawMask[j]) / 255 : mv;
            if (bv - rv > 0.5 / 255 && ((cx + cy) & 7) < 3) {
              r = r * 0.3 + 105;
              g = g * 0.3 + 105;
              b = b * 0.3 + 105;
            }
          }
        }
        outData[i4] = Math.round(r);
        outData[i4 + 1] = Math.round(g);
        outData[i4 + 2] = Math.round(b);
        outData[i4 + 3] = 255;
      }
    }
  }

  function fillBwRegion(maskBuf, w, outData, rx0, ry0, rx1, ry1) {
    for (let y = ry0; y < ry1; y++) {
      const row = y * w;
      for (let x = rx0; x < rx1; x++) {
        const idx = row + x;
        const v = quant(maskBuf[idx]);
        const i4 = idx * 4;
        outData[i4] = v;
        outData[i4 + 1] = v;
        outData[i4 + 2] = v;
        outData[i4 + 3] = 255;
      }
    }
  }

  return {
    UNDO_MAX,
    SOFTEN_TILE,
    MASK_VIEW_MODES,
    MASK_VIEW_LABELS,
    smooth,
    smoothstep: smooth,
    quant,
    clampMaskByte: quant,
    fade,
    fadeBounds,
    kernel,
    getGaussianKernel,
    hrow,
    vrows,
    feather,
    stamp,
    op,
    unionRect,
    applyMaskStackPreviewRegion,
    applyMaskStackPreview,
    hasStackDraft,
    hasLocalStackFilters,
    matchesSavedStack,
    grabRect,
    putRect,
    ensureHistoryFields,
    buildMaskOpsList,
    formatMaskOpsText,
    beginStroke,
    moveStroke,
    endStroke,
    recordWholeMaskOp,
    stepStrokeHistory,
    xformQuad,
    relativeAffine,
    quadBounds,
    quadEditRect,
    inferBaseMaskBg,
    projectMaskToWin,
    rectToQuad,
    warpPatchLayer,
    applyColorAdjustRgb,
    ensureImageData,
    composeRegion,
    fillBwRegion,
  };
})();
