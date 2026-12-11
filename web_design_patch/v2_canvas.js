// BMK Design Patch Studio v2 — 캔버스 뷰포트 · 줌/팬 · Focus Dim · 8핸들/회전 · 2단 플로팅 바 · 실시간 후보/마스크 합성.
"use strict";

window.DPV2Canvas = (() => {
  const Data = window.DPV2Data;
  const Api = window.DPV2Api;
  const Store = window.DPV2Store;
  const MP = () => window.DPV2MaskPreview || null;

  const view = {
    imgW: 0,
    imgH: 0,
    zoom: 1,
    panX: 0,
    panY: 0,
    fitted: false,
    spaceDown: false,
    shiftDown: false,
    drag: null, // { type, ... }
    hoverRect: null,
    baseUrlLoaded: "",
    compUrlLoaded: "",
    lastOverlayUrl: "",
    cursorPt: null,
    cursorInViewport: false,
    maskRafId: 0,
    maskPreviewCache: null,
    maskCanvasState: null,
    maskImgPool: Object.create(null),
    maskScratch: Object.create(null),
    warpCache: null,
    autoOpenFailKey: "",
    brushOffNotifiedKey: "",
  };

  const $ = (id) => document.getElementById(id);

  // 선택된 후보를 메인 캔버스 위 실시간 오버레이로 투영할 주소·영역 계산
  function resolveCandidateOverlay(patch, cand) {
    if (!patch || !cand) return null;
    if (Store.state.viewFlags.beforeHeld) return null;
    const sc = patch.stateCrop || {};
    const region = Array.isArray(sc.region) && sc.region.length === 4 ? sc.region : patch.rect;
    if (!Array.isArray(region) || region.length !== 4) return null;
    const isPicked = !!(patch.target && Array.isArray(patch.target.pick_keys) && patch.target.pick_keys.includes(cand.key));
    const rel = isPicked
      ? (sc.region_url || cand.pick_url || cand.big_url || "")
      : (cand.pick_url || cand.big_url || "");
    if (!rel) return null;
    return { rel, rect: region, previewing: !isPicked };
  }

  function screenToImage(clientX, clientY) {
    const vp = $("canvas-viewport");
    if (!vp) return { x: 0, y: 0 };
    const b = vp.getBoundingClientRect();
    return {
      x: (clientX - b.left - view.panX) / Math.max(0.05, view.zoom),
      y: (clientY - b.top - view.panY) / Math.max(0.05, view.zoom),
    };
  }

  function applyTransform() {
    const tf = $("canvas-transform");
    if (!tf) return;
    tf.style.width = `${view.imgW}px`;
    tf.style.height = `${view.imgH}px`;
    tf.style.transform = `translate(${Math.round(view.panX)}px, ${Math.round(view.panY)}px) scale(${view.zoom})`;
    const zBtn = $("btn-zoom-fit");
    if (zBtn) zBtn.textContent = `${Math.round(view.zoom * 100)}%`;
    renderSplitView();
    renderOverlaySvg();
    updateBrushCursorRing();
  }

  function fitToViewport() {
    const vp = $("canvas-viewport");
    if (!vp || !view.imgW || !view.imgH) return;
    const vw = vp.clientWidth || 800;
    const vh = vp.clientHeight || 600;
    const topSafe = 32;
    const bottomSafe = 114; // 2단 하단 플로팅 바 여백
    const sideSafe = 66;    // 좌측 툴 레일 여백
    const s = Math.min((vw - sideSafe * 2) / view.imgW, (vh - topSafe - bottomSafe) / view.imgH, 1.0);
    view.zoom = Math.max(0.12, Math.min(4, s));
    view.panX = Math.round((vw - view.imgW * view.zoom) / 2);
    view.panY = Math.round(topSafe + (vh - topSafe - bottomSafe - view.imgH * view.zoom) / 2);
    view.fitted = true;
    applyTransform();
  }

  function zoomBy(factor, cx = null, cy = null) {
    const vp = $("canvas-viewport");
    if (!vp) return;
    const b = vp.getBoundingClientRect();
    const mx = cx === null ? b.width / 2 : cx - b.left;
    const my = cy === null ? b.height / 2 : cy - b.top;
    const next = Math.max(0.15, Math.min(6, view.zoom * factor));
    view.panX = mx - ((mx - view.panX) / view.zoom) * next;
    view.panY = my - ((my - view.panY) / view.zoom) * next;
    view.zoom = next;
    applyTransform();
  }

  function getBaseImage() {
    const img = $("canvas-base");
    return img && img.complete && img.naturalWidth ? img : null;
  }

  // ── 캔버스 베이스 / 합성 / 후보 라이브 오버레이 동기화 ──
  function syncCanvasImages() {
    const S = Store.state.S;
    if (!S || !S.canvas) return;
    const [w, h] = S.canvas.size || [0, 0];
    if (w && h && (w !== view.imgW || h !== view.imgH)) {
      view.imgW = w;
      view.imgH = h;
      const resEl = $("canvas-res-label");
      if (resEl) resEl.textContent = `${w} × ${h} px`;
      view.fitted = false;
    }

    const baseEl = $("canvas-base");
    const compEl = $("canvas-composite");
    const baseUrl = Api.apiUrl(S.canvas.base_url);
    const compUrl = Api.apiUrl(S.canvas.composite_url || S.canvas.base_url);
    if (baseEl && baseUrl && view.baseUrlLoaded !== baseUrl) {
      view.baseUrlLoaded = baseUrl;
      baseEl.onload = () => {
        if (!view.fitted) fitToViewport();
        Store.emit("base-image-loaded");
      };
      baseEl.src = baseUrl;
    }
    if (compEl && compUrl && view.compUrlLoaded !== compUrl) {
      view.compUrlLoaded = compUrl;
      compEl.src = compUrl;
    }

    if (!view.fitted && view.imgW && view.imgH) {
      requestAnimationFrame(() => fitToViewport());
    } else {
      applyTransform();
    }
    renderSplitView();
    renderCandidateOverlay();
    renderMaskPreview();
    renderFloatingBar();
    updateFooterInfo();
  }

  function renderSplitView() {
    const compEl = $("canvas-composite");
    const splitLine = $("split-line");
    if (!compEl || !splitLine) return;
    const vf = Store.state.viewFlags;
    if (vf.beforeHeld) {
      compEl.style.opacity = "0";
      compEl.style.clipPath = "";
      splitLine.classList.add("hidden");
      return;
    }
    compEl.style.opacity = "1";
    if (vf.splitOn) {
      const pct = Math.round(vf.splitRatio * 1000) / 10;
      compEl.style.clipPath = `inset(0 0 0 ${pct}%)`;
      const vp = $("canvas-viewport");
      if (vp) {
        const xScreen = view.panX + view.imgW * view.zoom * vf.splitRatio;
        splitLine.style.left = `${Math.round(xScreen)}px`;
      }
      splitLine.classList.remove("hidden");
    } else {
      compEl.style.clipPath = "";
      splitLine.classList.add("hidden");
    }
  }

  function renderCandidateOverlay() {
    const ovImg = $("cand-live-overlay");
    const badge = $("live-preview-badge");
    const badgeTxt = $("live-preview-text");
    if (!ovImg) return;

    const patch = Store.primaryPatch();
    const cand = Store.currentCandidate(patch);
    const info = resolveCandidateOverlay(patch, cand);

    if (!info || Store.state.viewFlags.splitOn) {
      ovImg.classList.add("hidden");
      if (badge) badge.classList.add("hidden");
      return;
    }

    const url = Api.apiUrl(info.rel);
    if (!url) {
      ovImg.classList.add("hidden");
      if (badge) badge.classList.add("hidden");
      return;
    }

    const [x1, y1, x2, y2] = info.rect;
    ovImg.style.left = `${x1}px`;
    ovImg.style.top = `${y1}px`;
    ovImg.style.width = `${Math.max(1, x2 - x1)}px`;
    ovImg.style.height = `${Math.max(1, y2 - y1)}px`;

    // 비파괴 스마트 필터 실시간 프리뷰 적용 (#C13-6② · #C24-6 · #C24-15: v2_mask_stack ON 이거나 파생본(cand.post.on)이 켜진 ★ 채택 후보는
    // 서버 합성본 #canvas-composite 가 이미 스택/파생본을 반영하므로, 미저장 변형 초안이나 화면 전용 색감(밝기/채도)이 없으면 중복 덮어쓰기를 숨긴다)
    const f = Store.getCandidateFilters(patch, cand);
    const hasLocalColor = !!(f.bright || f.sat);
    const touched = f._touched || {};
    const hasUnsavedTf = !!(touched.dx || touched.dy || touched.rot || touched.scale);
    const stackOn = Api.can("v2_mask_stack");
    const hasActivePost = !!(cand && cand.post && cand.post.on);
    // 3층 마스크 프리뷰(#mask-canvas)가 활성화된 ★ 후보는 #cand-live-overlay 를 숨겨 사각형 겹침·이중 합성을 방지한다
    if (!info.previewing && shouldShowMaskCanvas(Store.state.mask, patch, cand)) {
      ovImg.classList.add("hidden");
      if (badge) badge.classList.add("hidden");
      return;
    }
    if (!info.previewing && (stackOn || hasActivePost) && !hasLocalColor && !hasUnsavedTf) {
      ovImg.classList.add("hidden");
      if (badge) badge.classList.add("hidden");
      return;
    }

    const filters = [];
    if (f.bright !== 0) filters.push(`brightness(${1 + f.bright / 100})`);
    if (f.sat !== 0) filters.push(`saturate(${1 + f.sat / 100})`);
    if (!stackOn || info.previewing) {
      ovImg.style.opacity = f.colorEnabled ? String((f.opacity ?? 100) / 100) : "1";
    } else {
      ovImg.style.opacity = "1";
    }
    ovImg.style.filter = filters.length ? filters.join(" ") : "";

    if (f.transformEnabled && (hasUnsavedTf || !stackOn || info.previewing)
        && (f.dx || f.dy || f.rot || (f.scale && f.scale !== 100))) {
      ovImg.style.transform = `translate(${f.dx || 0}px, ${f.dy || 0}px) rotate(${f.rot || 0}deg) scale(${(f.scale || 100) / 100})`;
    } else {
      ovImg.style.transform = "";
    }

    if (view.lastOverlayUrl !== url) {
      view.lastOverlayUrl = url;
      ovImg.src = url;
    }
    ovImg.classList.remove("hidden");

    if (badge) {
      if (info.previewing) {
        badge.classList.remove("hidden");
        if (badgeTxt) badgeTxt.textContent = `${patch.name} · 후보 #${cand.n || 1} 미리보기 중`;
      } else {
        badge.classList.add("hidden");
      }
    }
  }

  // ── 다중 격자 스냅(1/16/32/64/128px) + 지정 비율 모델 자동 비율 흡착 ──
  function getActiveSnapStep(e = null) {
    if (e && (e.ctrlKey || e.metaKey)) return 1;
    const step = Number(Store.state.prefs.snapStep);
    if ([1, 16, 32, 64, 128].includes(step)) return step;
    return Store.state.prefs.snapGrid === false ? 1 : 128;
  }

  function activeModelInfo(patch = null) {
    const p = patch || Store.primaryPatch();
    if (p && p.modelInfo) return p.modelInfo;
    return Data.findModel(Store.projectPrepare().model);
  }

  function rndQ(v, q) {
    return Math.floor(v / q + 0.5) * q;
  }

  function placeRectWithStep(ax, ay, mx, my, w, h, bounds, step) {
    const RATIO = 3;
    const q = Math.max(1, step);
    const down = q > 1 ? (v) => Math.floor(v / q) * q || Math.floor(v) : Math.floor;
    const up = q > 1 ? (v) => Math.ceil(v / q) * q : Math.ceil;
    if (Math.max(w, h) > RATIO * Math.min(w, h)) {
      if (mx && my) {
        if (w > h) w = down(RATIO * h);
        else h = down(RATIO * w);
      } else if (mx) {
        w = w > h ? down(RATIO * h) : up(h / RATIO);
      } else {
        h = h > w ? down(RATIO * w) : up(w / RATIO);
      }
    }
    let [x0, x1] = mx < 0 ? [ax - w, ax] : [ax, ax + w];
    let [y0, y1] = my < 0 ? [ay - h, ay] : [ay, ay + h];
    if (mx > 0) x1 = Math.min(x1, bounds[0]);
    else if (mx < 0) x0 = Math.max(x0, 0);
    if (my > 0) y1 = Math.min(y1, bounds[1]);
    else if (my < 0) y0 = Math.max(y0, 0);
    if (x1 - x0 > RATIO * (y1 - y0)) {
      if (mx < 0) x0 = x1 - RATIO * (y1 - y0);
      else x1 = x0 + RATIO * (y1 - y0);
    } else if (y1 - y0 > RATIO * (x1 - x0)) {
      if (my < 0) y0 = y1 - RATIO * (x1 - x0);
      else y1 = y0 + RATIO * (x1 - x0);
    }
    return [Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1)];
  }

  function modelRatioParams(modelInfo) {
    const ratios = (modelInfo && Array.isArray(modelInfo.ratios)) ? modelInfo.ratios : [];
    const ratioSizes = (modelInfo && modelInfo.ratio_sizes && typeof modelInfo.ratio_sizes === "object" && Object.keys(modelInfo.ratio_sizes).length)
      ? modelInfo.ratio_sizes
      : Data.RATIO_SIZES;
    const tolerance = (modelInfo && typeof modelInfo.ratio_tolerance === "number") ? modelInfo.ratio_tolerance : 0.01;
    return { ratios, ratioSizes, tolerance };
  }

  function applyModelRatioSnap(rect, handle, bounds, step, modelInfo) {
    const { ratios, ratioSizes, tolerance } = modelRatioParams(modelInfo);
    if (!ratios.length) {
      return { rect, ratioMatched: null };
    }
    const G = window.DPLayoutGeom;
    const [x0, y0, x1, y1] = rect;
    const w = x1 - x0, h = y1 - y0;
    if (w <= 0 || h <= 0) return { rect, ratioMatched: null };
    const already = G ? G.ratioMatch(w, h, ratios, tolerance, ratioSizes) : null;
    if (already) return { rect, ratioMatched: already };

    // 가장 가까운 허용 비율 탐색
    let bestLabel = null, bestVal = 1, bestErr = Infinity;
    for (const label of ratios) {
      const sz = ratioSizes[label];
      if (!sz || !sz[0] || !sz[1]) continue;
      const val = sz[0] / sz[1];
      const err = Math.abs(Math.log((w / h) / val));
      if (err < bestErr) { bestErr = err; bestLabel = label; bestVal = val; }
    }
    if (!bestLabel) return { rect, ratioMatched: null };

    const mx = handle ? (handle.includes("e") ? 1 : handle.includes("w") ? -1 : 0) : 1;
    const my = handle ? (handle.includes("s") ? 1 : handle.includes("n") ? -1 : 0) : 1;
    const ax = mx < 0 ? x1 : x0;
    const ay = my < 0 ? y1 : y0;
    const maxW = mx < 0 ? ax : bounds[0] - ax;
    const maxH = my < 0 ? ay : bounds[1] - ay;
    const minSide = Math.min(step === 128 ? 128 : Math.max(32, step), maxW, maxH);

    // 주 축 기준으로 목표 비율에 맞는 정수 크기(가능하면 step 배수 우선, 아니면 1px 정밀) 계산
    let nw = w, nh = h;
    const snapQ = step >= 16 ? Math.min(step, 16) : 1;
    if (mx && !my) {
      nh = Math.max(minSide, Math.min(maxH, rndQ(w / bestVal, snapQ) || Math.round(w / bestVal)));
      nw = Math.max(minSide, Math.min(maxW, Math.round(nh * bestVal)));
    } else if (my && !mx) {
      nw = Math.max(minSide, Math.min(maxW, rndQ(h * bestVal, snapQ) || Math.round(h * bestVal)));
      nh = Math.max(minSide, Math.min(maxH, Math.round(nw / bestVal)));
    } else {
      // 모서리 드래그: 더 긴 축 유지하며 반대 축을 목표 비율에 맞춤
      if (w >= h * bestVal) {
        nw = Math.max(minSide, Math.min(maxW, w));
        nh = Math.max(minSide, Math.min(maxH, Math.round(nw / bestVal)));
        nw = Math.min(maxW, Math.round(nh * bestVal));
      } else {
        nh = Math.max(minSide, Math.min(maxH, h));
        nw = Math.max(minSide, Math.min(maxW, Math.round(nh * bestVal)));
        nh = Math.min(maxH, Math.round(nw / bestVal));
      }
    }
    let nx0 = mx < 0 ? ax - nw : ax;
    let ny0 = my < 0 ? ay - nh : ay;
    nx0 = Math.max(0, Math.min(bounds[0] - nw, nx0));
    ny0 = Math.max(0, Math.min(bounds[1] - nh, ny0));
    const cand = [Math.round(nx0), Math.round(ny0), Math.round(nx0 + nw), Math.round(ny0 + nh)];
    const matched = G ? G.ratioMatch(cand[2] - cand[0], cand[3] - cand[1], [bestLabel], tolerance, ratioSizes) : bestLabel;
    return matched ? { rect: cand, ratioMatched: matched } : { rect, ratioMatched: null };
  }

  async function fitPatchToModelRatio(patchOrId) {
    // #C43-2 · #C43-6 보강: 패치별 모델 설정을 읽지 못한 상태에서는 잘못된 기본 모델 비율로 좌표를 바꾸지 않는다
    if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
      Store.toast("패치별 모델 설정을 읽지 못해 비율을 맞출 수 없습니다 — 먼저 [다시 읽기]로 확인해 주세요.", "err");
      return { ok: false, reason: "crop_gen_unavailable" };
    }
    // 레이아웃 조회·잠금 확인·비율 계산·저장을 같은 쓰기 큐 슬롯(updateCropFresh) 안에서 수행한다
    const targetId = typeof patchOrId === "string"
      ? patchOrId
      : ((patchOrId && patchOrId.id) || (Store.primaryPatch() && Store.primaryPatch().id) || "");
    if (!targetId || !window.DPLayoutGeom) return { ok: false, reason: "no_patch" };
    try {
      const res = await Store.updateCropFresh(targetId, (p, lay) => {
        if (p.isFull) {
          return {
            abort: true,
            result: { ok: false, reason: "is_full", toast: `"${p.name}" 전체 화면 편집 영역은 캔버스 전체로 고정되어 모델 비율 맞춤을 사용할 수 없습니다.` },
          };
        }
        if (p.locked) {
          return {
            abort: true,
            result: { ok: false, reason: "locked", toast: `"${p.name}" 영역이 잠겨 있습니다 — 잠금을 해제한 뒤 비율을 맞춰 주세요.`, toastKind: "err" },
          };
        }
        const mi = p.modelInfo || Data.findModelExact(p.effectiveModel);
        const { ratios, ratioSizes, tolerance } = modelRatioParams(mi);
        if (!ratios.length) {
          return {
            abort: true,
            result: { ok: false, reason: "no_ratios", toast: "이 패치의 모델은 지정 비율 제한이 없습니다." },
          };
        }
        const layCanvas = (lay && Array.isArray(lay.canvas) && lay.canvas.length === 2)
          ? lay.canvas
          : ((Store.state.S && Store.state.S.canvas && Array.isArray(Store.state.S.canvas.size)) ? Store.state.S.canvas.size : [view.imgW, view.imgH]);
        const bounds = [Math.round(layCanvas[0] || view.imgW), Math.round(layCanvas[1] || view.imgH)];
        const curRect = p.rect.map(Math.round);
        const best = window.DPLayoutGeom.ratioFitRect(curRect, bounds, ratios, tolerance, ratioSizes);
        if (!best || !Array.isArray(best.rect)) {
          return {
            abort: true,
            result: { ok: false, reason: "cannot_fit", toast: `"${p.name}" 영역을 ${mi ? mi.label : p.effectiveModel} 지정 비율에 맞출 수 없습니다.`, toastKind: "err" },
          };
        }
        if (best.rect.every((v, i) => v === curRect[i])) {
          return {
            abort: true,
            result: { ok: true, ratio: best.ratio, unchanged: true, toast: `"${p.name}" 영역은 이미 모델 비율(${best.ratio})에 맞습니다.` },
          };
        }
        return {
          changes: { rect: best.rect },
          historyLabel: `비율 맞춤 (${p.name} · ${best.ratio})`,
          result: {
            ratio: best.ratio,
            rect: best.rect,
            toast: `"${p.name}" 영역을 ${mi ? mi.shortName : p.effectiveModel} 비율(${best.ratio})에 맞춰 넓혔습니다.`,
            toastKind: "ok",
          },
        };
      });
      if (res && res.toast) {
        Store.toast(res.toast, res.toastKind || undefined);
      } else if (res && !res.ok && res.error) {
        Store.toast(`비율 맞춤 실패: ${res.error}`, "err");
      }
      return res || { ok: false };
    } catch (err) {
      Store.toast(`비율 맞춤 실패: ${(err && err.message) || "서버에서 거절했습니다."}`, "err");
      return { ok: false, error: err && err.message };
    }
  }

  function snapMoveRect(origRect, dx, dy, bounds, step) {
    const G = window.DPLayoutGeom;
    if (G && (step === 128 || step === 1)) {
      return G.move(origRect, dx, dy, bounds, step === 128);
    }
    const [x0, y0, x1, y1] = origRect;
    const w = x1 - x0, h = y1 - y0;
    const q = step <= 1 ? 1 : Math.min(16, step);
    const nx = Math.min(Math.max(rndQ(x0 + dx, q), 0), Math.max(0, bounds[0] - w));
    const ny = Math.min(Math.max(rndQ(y0 + dy, q), 0), Math.max(0, bounds[1] - h));
    return [nx, ny, nx + w, ny + h];
  }

  function snapResizeRect(origRect, handle, dx, dy, bounds, step, keep, modelInfo = null, useRatioSnap = false) {
    const G = window.DPLayoutGeom;
    let rect;
    if (G && step === 128) {
      rect = G.resize(origRect, handle, dx, dy, bounds, true, keep);
    } else {
      const [x0, y0, x1, y1] = origRect;
      const w0 = x1 - x0, h0 = y1 - y0;
      const mx = handle.includes("e") ? 1 : handle.includes("w") ? -1 : 0;
      const my = handle.includes("s") ? 1 : handle.includes("n") ? -1 : 0;
      const minSide = step === 1 ? 32 : Math.max(32, step);
      const q = Math.max(1, step);
      const szFn = (raw) => Math.max(minSide, q > 1 ? rndQ(raw, q) : Math.round(raw));
      let w = mx ? szFn(w0 + mx * dx) : w0;
      let h = my ? szFn(h0 + my * dy) : h0;
      if (keep && mx && my) {
        if (Math.abs(w - w0) * h0 >= Math.abs(h - h0) * w0) h = szFn((w * h0) / Math.max(1, w0));
        else w = szFn((h * w0) / Math.max(1, h0));
      }
      rect = placeRectWithStep(mx < 0 ? x1 : x0, my < 0 ? y1 : y0, mx, my, w, h, bounds, q);
    }
    const rp = modelRatioParams(modelInfo);
    if (useRatioSnap && !keep && step > 1 && rp.ratios.length) {
      return applyModelRatioSnap(rect, handle, bounds, step, modelInfo);
    }
    const matched = G && rp.ratios.length
      ? G.ratioMatch(rect[2] - rect[0], rect[3] - rect[1], rp.ratios, rp.tolerance, rp.ratioSizes)
      : null;
    return { rect, ratioMatched: matched };
  }

  function snapNewRect(sx, sy, dx, dy, bounds, step, keep, modelInfo = null, useRatioSnap = false) {
    const G = window.DPLayoutGeom;
    let rect;
    if (G && step === 128) {
      rect = G.newRect(sx, sy, dx, dy, bounds, true, keep);
    } else {
      const qPos = step <= 1 ? 1 : Math.min(16, step);
      const qSz = Math.max(1, step);
      const minSide = step === 1 ? 32 : Math.max(32, step);
      const ax = Math.min(Math.max(rndQ(sx, qPos), 0), bounds[0]);
      const ay = Math.min(Math.max(rndQ(sy, qPos), 0), bounds[1]);
      let mx = dx >= 0 ? 1 : -1;
      let my = dy >= 0 ? 1 : -1;
      let w = Math.max(minSide, qSz > 1 ? rndQ(mx * dx, qSz) : Math.round(mx * dx));
      let h = Math.max(minSide, qSz > 1 ? rndQ(my * dy, qSz) : Math.round(my * dy));
      if (keep) w = h = Math.max(w, h);
      if ((mx > 0 ? bounds[0] - ax : ax) < minSide) mx = -mx;
      if ((my > 0 ? bounds[1] - ay : ay) < minSide) my = -my;
      rect = placeRectWithStep(ax, ay, mx, my, w, h, bounds, qSz);
    }
    const handle = `${dy >= 0 ? "s" : "n"}${dx >= 0 ? "e" : "w"}`;
    const rp = modelRatioParams(modelInfo);
    if (useRatioSnap && !keep && step > 1 && rp.ratios.length) {
      return applyModelRatioSnap(rect, handle, bounds, step, modelInfo);
    }
    const matched = G && rp.ratios.length
      ? G.ratioMatch(rect[2] - rect[0], rect[3] - rect[1], rp.ratios, rp.tolerance, rp.ratioSizes)
      : null;
    return { rect, ratioMatched: matched };
  }

  function estimateSvgTextWidth(str, fontSize) {
    let units = 0;
    for (const ch of String(str || "")) {
      const code = ch.charCodeAt(0);
      if (code >= 0xac00 && code <= 0xd7a3) units += 0.96;
      else if (code > 127) units += 0.9;
      else if (ch === " " || ch === "." || ch === "[" || ch === "]") units += 0.42;
      else units += 0.6;
    }
    return units * fontSize;
  }

  // ── SVG 오버레이 (Focus Dim · 8핸들 · 자동 크롭 틀 · 멀티타깃 focus_box · 이음새) ──
  function getHandles(rect) {
    const [x1, y1, x2, y2] = rect;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    return [
      { id: "nw", x: x1, y: y1 }, { id: "n", x: mx, y: y1 }, { id: "ne", x: x2, y: y1 },
      { id: "e", x: x2, y: my }, { id: "se", x: x2, y: y2 }, { id: "s", x: mx, y: y2 },
      { id: "sw", x: x1, y: y2 }, { id: "w", x: x1, y: my },
    ];
  }

  function renderOverlaySvg() {
    const svg = $("overlay-svg");
    if (!svg || !view.imgW || !view.imgH) return;
    svg.setAttribute("viewBox", `0 0 ${view.imgW} ${view.imgH}`);
    svg.innerHTML = "";
    if (!Store.state.viewFlags.guidesOn) return;

    const inv = 1 / Math.max(0.2, view.zoom);
    const strokeW = 1.8 * inv;
    const handleSz = 9 * inv;
    const fontSz = Math.round(12 * inv);
    const accent = Store.activeAccentHex();
    const isLight = Store.activeTheme().mode === "light";
    const onAccent = isLight ? "#ffffff" : "#09090b";

    const patches = Store.getPatches();
    const selIds = Store.state.selectedIds;
    const primary = Store.primaryPatch();

    // Focus Dim: 선택된 영역이 1개 이상일 때만 바깥쪽 어둡게! 선택 해제 또는 전체 화면 크롭(is_full · D781) 선택 시 0%
    const activeSel = patches.filter((p) => selIds.has(p.id) && !p.meta.hidden);
    const hasFullSelected = activeSel.some((p) => p.isFull);
    const dimAlpha = (Store.state.prefs.focusDimAlpha ?? 36) / 100;
    if (activeSel.length > 0 && dimAlpha > 0 && !hasFullSelected) {
      let d = `M 0 0 H ${view.imgW} V ${view.imgH} H 0 Z`;
      for (const p of activeSel) {
        const [x1, y1, x2, y2] = p.rect;
        d += ` M ${x1} ${y1} H ${x2} V ${y2} H ${x1} Z`;
      }
      svg.append(Data.svgEl("path", {
        d,
        fill: `rgba(0, 0, 0, ${dimAlpha})`,
        "fill-rule": "evenodd",
        "data-focus-dim": "1",
      }));
    }

    // 실제 이음새 선분 (x0/y0/x1/y1)
    if (Store.state.viewFlags.seamsOn && Store.state.seams && Array.isArray(Store.state.seams.segments)) {
      for (const seg of Store.state.seams.segments) {
        const col = seg.severity === "bad" ? "#ef4444" : "#f59e0b";
        svg.append(Data.svgEl("line", {
          x1: seg.x0, y1: seg.y0, x2: seg.x1, y2: seg.y1,
          stroke: col, "stroke-width": strokeW * 2.2, "stroke-linecap": "round",
        }));
      }
    }

    // 각 수정 영역 박스 · 라벨 · 자동 크롭 틀 · 멀티타깃 focus_box · 8방향 핸들
    for (const p of patches) {
      if (p.meta.hidden) continue;
      const isSel = selIds.has(p.id);
      const isPrimary = !!(primary && primary.id === p.id);
      const [x1, y1, x2, y2] = p.rect;
      const rw = Math.max(1, x2 - x1), rh = Math.max(1, y2 - y1);
      const col = p.isFull
        ? (isSel ? "#38bdf8" : "rgba(56, 189, 248, 0.55)")
        : (isSel ? accent : (p.anyPicked ? "#4ade80" : "#a1a1aa"));

      // AI 자동 크롭 확장 가이드 (전체 화면 크롭 제외)
      if (isSel && !p.isFull && Store.state.prefs.showAutoCrop) {
        const af = Data.computeAutoCropFrame(p.rect, view.imgW, view.imgH);
        svg.append(Data.svgEl("rect", {
          x: af.x, y: af.y, width: af.w, height: af.h,
          fill: "none", stroke: accent, "stroke-opacity": 0.45,
          "stroke-width": strokeW * 0.8, "stroke-dasharray": `${6 * inv} ${4 * inv}`,
        }));
      }

      // 주 박스 (내부는 항상 fill="none" — 원본 색감 무왜곡! 전체 화면 크롭은 내측 점선)
      const boxInset = p.isFull ? Math.min(2.5 * inv, rw / 8, rh / 8) : 0;
      svg.append(Data.svgEl("rect", Object.assign({
        x: x1 + boxInset, y: y1 + boxInset,
        width: Math.max(1, rw - boxInset * 2), height: Math.max(1, rh - boxInset * 2),
        fill: "none", stroke: col,
        "stroke-width": isSel ? strokeW * 1.35 : strokeW * 0.9,
      }, p.isFull ? { "stroke-dasharray": `${8 * inv} ${5 * inv}`, "data-full-crop": "1" } : {})));

      // 멀티타깃 focus_box 표시
      if (isPrimary && p.target && Array.isArray(p.target.focus_box) && p.target.focus_box.length === 4) {
        const [fx1, fy1, fx2, fy2] = p.target.focus_box;
        svg.append(Data.svgEl("rect", {
          x: x1 + fx1, y: y1 + fy1, width: Math.max(4, fx2 - fx1), height: Math.max(4, fy2 - fy1),
          fill: "none", stroke: "#38bdf8",
          "stroke-width": strokeW * 1.1, "stroke-dasharray": `${4 * inv} ${3 * inv}`,
        }));
      }

      // 상단 라벨 태그 (안 A: 선택 포인트 컬러 유지 + 시안처럼 [번호] [목적 컬러 아이콘 칩] [목적] 이름)
      const purp = Data.purposeInfo(p.meta.purpose);
      const themeMode = isLight ? "light" : "dark";
      const purpCol = Data.purposeColor(p.meta.purpose, themeMode);
      const numText = `${p.index}.`;
      const fullTag = p.isFull ? "[전체] " : "";
      const bodyText = `${fullTag}[${purp.short}] ${p.name}${p.locked ? " (잠금)" : ""}`;
      const padX = 7 * inv;
      const gap = 5 * inv;
      const labelH = 22 * inv;
      const icoBox = 16 * inv;
      const icoSz = 11.5 * inv;
      const numW = estimateSvgTextWidth(numText, fontSz);
      const bodyW = estimateSvgTextWidth(bodyText, fontSz);
      const labelW = Math.max(92 * inv, padX + numW + gap + icoBox + gap + bodyW + padX);
      const lx = p.isFull ? x1 + 6 * inv : x1;
      const ly = p.isFull ? y1 + 6 * inv : Math.max(0, y1 - labelH - 3 * inv);
      const labelFill = isSel ? (p.isFull ? "#38bdf8" : accent) : "rgba(14, 14, 18, 0.9)";
      const labelTextFill = isSel ? (p.isFull ? "#09090b" : onAccent) : "#f4f4f5";

      svg.append(Data.svgEl("rect", {
        x: lx, y: ly, width: labelW, height: labelH, rx: 4 * inv,
        fill: labelFill,
        stroke: isSel ? (p.isFull ? "#38bdf8" : accent) : col, "stroke-width": strokeW * 0.65,
      }));

      // 비선택 박스는 좌측 목적 컬러 악센트 바를 은은하게 표시
      if (!isSel) {
        svg.append(Data.svgEl("rect", {
          x: lx + 1 * inv, y: ly + 3 * inv, width: 2.5 * inv, height: labelH - 6 * inv, rx: 1.2 * inv,
          fill: p.isFull ? "#38bdf8" : purpCol,
        }));
      }

      // 1) 번호 (1.)
      const numX = lx + padX + (isSel ? 0 : 2 * inv);
      const numEl = Data.svgEl("text", {
        x: numX, y: ly + labelH * 0.7,
        fill: labelTextFill,
        "font-size": fontSz, "font-weight": "700",
      });
      numEl.textContent = numText;
      svg.append(numEl);

      // 2) 목적 시맨틱 컬러 아이콘 배지 (고대비 백킹 + 고유 컬러 벡터 아이콘)
      const icoBoxX = numX + numW + gap;
      const icoBoxY = ly + (labelH - icoBox) / 2;
      svg.append(Data.svgEl("rect", {
        x: icoBoxX, y: icoBoxY, width: icoBox, height: icoBox, rx: 3.5 * inv,
        fill: isSel
          ? (isLight && !p.isFull ? "#ffffff" : "rgba(9, 9, 11, 0.88)")
          : Data.hexToRgba(purpCol, 0.18),
        stroke: isSel ? "none" : Data.hexToRgba(purpCol, 0.55),
        "stroke-width": strokeW * 0.45,
      }));
      const iconStrokeCol = isSel
        ? Data.purposeColor(p.meta.purpose, isLight && !p.isFull ? "light" : "dark")
        : Data.purposeColor(p.meta.purpose, "dark");
      Data.appendSvgIcon(
        svg,
        purp.icon,
        icoBoxX + (icoBox - icoSz) / 2,
        icoBoxY + (icoBox - icoSz) / 2,
        icoSz,
        iconStrokeCol,
        2.2,
      );

      // 3) [전체] [목적] 영역 이름
      const bodyEl = Data.svgEl("text", {
        x: icoBoxX + icoBox + gap, y: ly + labelH * 0.7,
        fill: labelTextFill,
        "font-size": fontSz, "font-weight": "600",
      });
      bodyEl.textContent = bodyText;
      svg.append(bodyEl);

      // 주 선택 영역 8방향 리사이즈 핸들 (전체 화면 크롭 is_full 은 핸들 비활성 · D781)
      if (isPrimary && !p.locked && !p.isFull) {
        for (const hp of getHandles(p.rect)) {
          svg.append(Data.svgEl("rect", {
            x: hp.x - handleSz / 2, y: hp.y - handleSz / 2,
            width: handleSz, height: handleSz,
            fill: accent, stroke: onAccent, "stroke-width": strokeW * 0.75,
            "data-resize-handle": hp.id,
          }));
        }
      }
    }

    // 마스크 편집 창 경계 점선 및 미저장 변형 quad 가이드 표시
    const msActive = Store.state.mask;
    const primaryCand = primary ? Store.currentCandidate(primary) : null;
    const primaryPicked = !!(primary && primaryCand && (typeof Store.isCandidatePicked !== "function" || Store.isCandidatePicked(primary, primaryCand)));
    const vfNow = Store.state.viewFlags || {};
    const showMaskWindowOutline = !!(
      msActive && Array.isArray(msActive.win) && msActive.win.length === 4
      && primaryCand && primaryPicked && msActive.key === primaryCand.key
      && !vfNow.beforeHeld && !vfNow.splitOn
      && (
        isBrushTool(Store.state.tool)
        || Store.state.rightTab === "retouch"
        || (vfNow.maskViewMode && vfNow.maskViewMode !== "composite")
        || vfNow.maskOrigHeld || vfNow.maskOrigPinned || vfNow.maskShowBase || vfNow.maskDiff
      )
    );
    if (showMaskWindowOutline) {
      const [wx1, wy1, wx2, wy2] = msActive.win;
      svg.append(Data.svgEl("rect", {
        x: wx1, y: wy1, width: Math.max(1, wx2 - wx1), height: Math.max(1, wy2 - wy1),
        fill: "none", stroke: "#38bdf8", "stroke-opacity": 0.85,
        "stroke-width": strokeW * 1.05, "stroke-dasharray": `${6 * inv} ${4 * inv}`,
        class: "mask-win-outline", "data-mask-win": "1",
      }));
      const pf = Store.getCandidateFilters(primary, primaryCand);
      const mp = MP();
      const tq = computeUnsavedTransformTargetQuad(pf, msActive);
      if (Array.isArray(tq) && tq.length >= 8 && mp) {
        const pts = [0, 2, 4, 6].map((i) => `${tq[i]},${tq[i + 1]}`).join(" ");
        svg.append(Data.svgEl("polygon", {
          points: pts, fill: "none", stroke: accent, "stroke-opacity": 0.9,
          "stroke-width": strokeW * 1.1, "stroke-dasharray": `${4 * inv} ${3 * inv}`,
          "data-xform-quad": "1",
        }));
      }
    }

    // 드로잉 중인 새 사각형
    if (view.drag && view.drag.type === "draw-rect" && view.drag.tempRect && view.drag.moved) {
      const [x1, y1, x2, y2] = view.drag.tempRect;
      svg.append(Data.svgEl("rect", {
        x: x1, y: y1, width: Math.max(1, x2 - x1), height: Math.max(1, y2 - y1),
        fill: "none", stroke: accent,
        "stroke-width": strokeW * 1.4, "stroke-dasharray": `${5 * inv} ${4 * inv}`,
      }));
    }

    // 이동 · 크기조절 · 새 영역 드래그 중 실시간 치수 · 스냅 · 비율 배지 HUD
    const activeRect = (view.drag && view.drag.type === "draw-rect" && view.drag.moved && view.drag.tempRect)
      ? view.drag.tempRect
      : (view.drag && (view.drag.type === "move" || view.drag.type === "resize") && view.drag.moved && view.drag.patch)
        ? view.drag.patch.rect
        : null;
    if (activeRect) {
      const [rx1, ry1, rx2, ry2] = activeRect;
      const rw = Math.round(rx2 - rx1), rh = Math.round(ry2 - ry1);
      const step = view.drag.snapStep ?? getActiveSnapStep();
      const ratioTag = view.drag.ratioMatched ? ` · 비율 ${view.drag.ratioMatched} ✓` : "";
      const snapLabel = step <= 1 ? "1px 자유" : `스냅 ${step}px`;
      const hudText = `${rw} × ${rh} px · ${snapLabel}${ratioTag}`;
      const hudH = 22 * inv;
      const hudFont = Math.round(11 * inv);
      const hudW = Math.max(132 * inv, estimateSvgTextWidth(hudText, hudFont) + 20 * inv);
      const hx = Math.max(0, Math.min(view.imgW - hudW, (rx1 + rx2) / 2 - hudW / 2));
      const hy = ry2 + 6 * inv + hudH <= view.imgH ? ry2 + 6 * inv : Math.max(0, ry1 - hudH - 6 * inv);
      svg.append(Data.svgEl("rect", {
        x: hx, y: hy, width: hudW, height: hudH, rx: 4 * inv,
        fill: "rgba(9, 9, 11, 0.9)",
        stroke: view.drag.ratioMatched ? "#34d399" : accent,
        "stroke-width": strokeW * 0.75,
      }));
      const htxt = Data.svgEl("text", {
        x: hx + hudW / 2, y: hy + hudH * 0.68,
        fill: "#fafafa", "font-size": hudFont, "font-weight": "600",
        "text-anchor": "middle",
      });
      htxt.textContent = hudText;
      svg.append(htxt);
    }
  }

  // ── 2단 리치 플로팅 컨텍스트 바 (목업 100% 복원 + 목적 시맨틱 컬러) ──
  function renderFloatingBar() {
    const fb = $("floating-bar");
    if (!fb) return;
    const patch = Store.primaryPatch();
    const tool = Store.state.tool;
    if (!patch || isBrushTool(tool)) {
      fb.classList.add("hidden");
      return;
    }
    fb.classList.remove("hidden");

    const selList = Store.selectedPatches();
    const isMulti = selList.length > 1;
    // #C13-3: 생성 흐름 또는 AI 작성 중에는 플로팅 바의 목적·지시문·AI 작성 입력도 잠근다
    const specLocked = !!(Store.state.runFlowBusy || Store.state.assistBusy);
    const purpHost = $("fb-purposes");
    const themeMode = Store.activeTheme().mode;
    if (purpHost) {
      purpHost.innerHTML = "";
      const commonPurp = Store.getCommonOrMixed(selList, (p) => p.meta.purpose);
      const visiblePurps = typeof Data.visiblePurposes === "function"
        ? Data.visiblePurposes(Api.can)
        : Data.PURPOSES.filter((pr) => !pr.flag || Api.can(pr.flag));
      for (const pr of visiblePurps) {
        const pc = Data.purposeColor(pr.id, themeMode);
        const pSoft = Data.hexToRgba(pc, themeMode === "light" ? 0.13 : 0.18);
        const pBorder = Data.hexToRgba(pc, themeMode === "light" ? 0.55 : 0.62);
        const b = Data.el("button", {
          type: "button",
          className: "fb-purpose-chip" + (!commonPurp.mixed && commonPurp.value === pr.id ? " on" : ""),
          dataset: { purpose: pr.id },
          title: pr.hint,
          disabled: specLocked,
          style: `--p-col:${pc};--p-soft:${pSoft};--p-border:${pBorder};`,
          onClick: () => {
            if (Store.state.runFlowBusy || Store.state.assistBusy) return;
            if (!isMulti) {
              // #C13-11: 단일 선택 목적 변경은 즉시 저장 토스트 + Ctrl+Z 실행 취소를 함께 제공
              Store.applyQuickSpecChange(patch, "purpose", pr.id);
              return;
            }
            for (const sp of selList) {
              sp.meta.purpose = pr.id;
              Store.markFieldDirty(sp.meta, "purpose");
              if (!sp.meta.specLoaded && Api.can("v2_spec_edit")) Store.loadSpec(sp.id);
            }
            Store.emit("selection");
          },
        }, Data.el("span", { className: "fb-purpose-ico" }, Data.icon(pr.icon, 12)), pr.short);
        purpHost.append(b);
      }
      if (!Api.can("v2_full_edit") && !isMulti && patch.meta.purpose === "extract_solo") {
        purpHost.append(Data.el("span", {
          className: "fb-purpose-readonly",
          title: "단독 추출 (읽기 전용 · 기능이 꺼져 있어 목적을 바꾸지 않으면 그대로 유지됩니다)",
          text: "단독(유지)",
        }));
      }
    }

    // 부착된 레퍼런스 미니 칩 + '+ 참조' 버튼 (Wave 1-A · Codex #3: 반영 완료 시 /spec.images 순서로 번호 부여, 미반영 시 대표 우선·번호 보류)
    const refsHost = $("fb-refs");
    if (refsHost) {
      refsHost.innerHTML = "";
      const smartRefs = Api.can("v2_smart_refs");
      const files = (patch.refCrop && Array.isArray(patch.refCrop.files)) ? patch.refCrop.files : [];
      const sendAll = smartRefs && !!(patch.refCrop && patch.refCrop.send_all === true);
      const refPending = !!(patch.refCrop && patch.refCrop.status === "pending");
      const specReady = !!(patch.meta && patch.meta.specLoaded && !patch.meta.needsApplyForSpec);
      const useSpecRefs = smartRefs && specReady && !refPending && Array.isArray(patch.meta.specImages) && patch.meta.specImages.length > 0;
      const specRankByName = new Map();
      const specRoleByName = new Map();
      if (useSpecRefs) {
        let rank = 0;
        for (const im of patch.meta.specImages) {
          if (!im || im.role !== "ref" || !im.label) continue;
          rank += 1;
          if (!specRankByName.has(im.label)) {
            specRankByName.set(im.label, rank);
            specRoleByName.set(im.label, im.ref_role || "design");
          }
        }
      }
      const refSummary = (smartRefs && typeof Store.getPatchRefSummary === "function")
        ? Store.getPatchRefSummary(patch)
        : null;
      const sentNameSet = refSummary
        ? new Set((refSummary.sentFiles || []).map((f) => f && f.name).filter(Boolean))
        : null;
      // 표시 순서는 반영 완료 시 /spec.images 순서 우선, 미반영 시 Store 단일 출처(missing 제외 · pick 우선) 정렬
      const mainFile = (refSummary && refSummary.orderedFiles && refSummary.orderedFiles[0])
        || files.find((f) => f && !f.missing && f.role === "main")
        || files[0]
        || null;
      const orderedFiles = smartRefs
        ? files.slice().sort((a, b) => {
            const ra = specRankByName.has(a.name) ? specRankByName.get(a.name) : (a === mainFile ? 100 : (a.missing ? 300 : 200));
            const rb = specRankByName.has(b.name) ? specRankByName.get(b.name) : (b === mainFile ? 100 : (b.missing ? 300 : 200));
            return ra - rb;
          })
        : files;
      orderedFiles.slice(0, 3).forEach((rf, i) => {
        const thumb = Api.apiUrl(rf.thumb_url || "");
        const isMain = rf === mainFile && !rf.missing;
        const specRank = specRankByName.get(rf.name) || 0;
        const isUnsent = smartRefs
          ? (sentNameSet ? !sentNameSet.has(rf.name) : (useSpecRefs ? specRank === 0 : (!sendAll && !isMain)))
          : false;
        const effectiveRole = (smartRefs && specRank > 0 && specRoleByName.has(rf.name))
          ? specRoleByName.get(rf.name)
          : rf.ref_role;
        const roleMeta = smartRefs ? Data.refRoleInfo(effectiveRole) : null;
        const labelText = smartRefs
          ? (isUnsent ? "미전송" : (specRank > 0 ? `@참조${specRank}` : roleMeta.short))
          : `@참조${i + 1}`;
        const chipCls = "fb-ref-chip"
          + (isUnsent ? " is-unsent" : "")
          + (roleMeta && roleMeta.id !== "design" ? ` ${roleMeta.badgeClass}` : "");
        const chipTitle = smartRefs
          ? `${rf.name} (${roleMeta.label}${isUnsent ? " · 미전송" : (refPending ? " · 반영 대기" : "")})`
          : rf.name;
        const chip = Data.el("span", { className: chipCls, title: chipTitle },
          thumb ? Data.el("img", { src: thumb, alt: "" }) : null,
          roleMeta && roleMeta.id !== "design" ? Data.el("span", { className: `fb-ref-role-dot ${roleMeta.badgeClass}` }) : null,
          Data.el("span", { text: labelText }),
          Data.el("button", {
            type: "button", text: "×", title: "이 영역에서 연결 해제",
            onClick: async () => {
              if (window.DPV2Inspector && typeof window.DPV2Inspector.unlinkRefFromPatch === "function") {
                await window.DPV2Inspector.unlinkRefFromPatch(patch, rf.name);
              } else {
                try {
                  await Api.linkRef(Store.state.root, Store.state.R?.rev ?? null, {
                    op: "remove", crop_id: patch.id, name: rf.name,
                  });
                  Store.toast(`"${rf.name}" 연결을 해제했습니다.`);
                  await Store.refreshAll(true);
                } catch (err) {
                  Store.toast(`연결 해제 실패: ${err.message}`, "err");
                }
              }
            },
          }),
        );
        refsHost.append(chip);
      });
      refsHost.append(Data.el("button", {
        type: "button", className: "fb-mini-btn", title: "시트에서 레퍼런스 오려내 연결 (R)",
        onClick: () => window.DPV2Overlays && window.DPV2Overlays.openSheetOverlay(),
      }, Data.icon("scissors", 11), "+ 참조"));
    }

    // 우측 미니 액션 버튼들
    const cmpBtn = $("fb-compare-btn");
    if (cmpBtn) cmpBtn.classList.toggle("hidden", !patch.candidates.length);

    const settingsBusy = !!(Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy);
    const styleBusy = !!(Store.state.projectStyle && (Store.state.projectStyle.saving || Store.state.projectStyle.describing));
    const cropGenUnavail = typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable();
    const ratioBtn = $("fb-ratio-btn");
    if (ratioBtn) {
      const ratios = (patch.modelInfo && patch.modelInfo.ratios) || [];
      const ratioOff = !!(patch.cropGenRatio && patch.cropGenRatio.ok === false);
      // #C43-2 · Wave 2-A (D781): 패치별 모델 설정을 읽지 못한 상태 또는 전체 화면 크롭(is_full)에서는 비율 맞춤 버튼을 숨기고 잠근다
      ratioBtn.classList.toggle("hidden", isMulti || !ratios.length || patch.locked || patch.isFull || cropGenUnavail);
      ratioBtn.disabled = !!(patch.isFull || cropGenUnavail || settingsBusy || Store.state.cropGenBusy || Store.state.runFlowBusy || Store.state.assistBusy);
      ratioBtn.classList.toggle("ratio-warn", ratioOff);
      ratioBtn.textContent = ratioOff ? "모델 비율로 넓히기" : "비율 맞춤";
      ratioBtn.title = ratioOff
        ? `비율 안 맞음 — 가장 가까운 비율(${patch.cropGenRatio.nearest || "자동"})에 맞게 영역 넓히기`
        : "선택 모델의 지정 비율에 맞게 영역 틀 조정";
    }

    const lockBtn = $("fb-lock-btn");
    if (lockBtn) {
      lockBtn.innerHTML = "";
      lockBtn.append(Data.icon(patch.locked ? "lock" : "unlock", 12));
      lockBtn.title = patch.locked ? "잠금 해제" : "위치 잠금";
    }
    const delBtn = $("fb-del-btn");
    if (delBtn) {
      delBtn.innerHTML = "";
      delBtn.append(Data.icon("trash", 12));
    }
    const deselBtn = $("fb-deselect-btn");
    if (deselBtn) {
      deselBtn.innerHTML = "";
      deselBtn.append(Data.icon("x", 12));
    }

    // Row 2: 지시문 · AI 작성 · 모델 · 생성
    const inp = $("fb-instruction");
    const purp = Data.purposeInfo(patch.meta.purpose);
    if (inp) {
      if (document.activeElement !== inp) {
        inp.value = isMulti ? "" : (patch.meta.user_instruction_ko || "");
      }
      inp.placeholder = isMulti
        ? `${selList.length}개 영역 동시 선택 중 — 목적·모델 일괄 변경 또는 선택 생성`
        : (patch.isFull && patch.meta.purpose !== "extract_solo"
          ? "전체 화면에 적용할 광원·분위기·색감 통합 지시를 입력해 주세요"
          : purp.placeholder);
      inp.disabled = specLocked;
    }

    const aiBtn = $("fb-ai-btn");
    if (aiBtn) {
      aiBtn.innerHTML = "";
      aiBtn.append(Data.icon("sparkles", 13), Store.state.assistBusy ? "작성 중…" : "AI 작성");
      aiBtn.disabled = specLocked || !!Store.state.cropGenBusy || settingsBusy || styleBusy;
    }

    const mLabel = $("fb-model-label");
    const mBtn = $("fb-model-btn");
    if (mLabel) {
      if (Api.can("v2_crop_model") && !Store.state.CG) {
        mLabel.textContent = "설정 확인 필요";
      } else {
        const commonM = Store.getCommonOrMixed(selList, (p) => p.effectiveModel);
        mLabel.textContent = commonM.mixed
          ? `혼합 (${new Set(selList.map((p) => p.effectiveModel || "__broken__")).size}종)`
          : (patch.cropGenBroken ? "설정 오류" : (patch.modelInfo ? patch.modelInfo.shortName : patch.effectiveModel));
      }
    }
    if (mBtn) {
      const anyCustom = Api.can("v2_crop_model") && !cropGenUnavail && selList.some((p) => p.effectiveInherit && p.effectiveInherit.model === false);
      const anyUnavailable = cropGenUnavail || selList.some((p) => p.cropGenAvailable === false || p.cropGenBroken);
      mBtn.classList.toggle("is-custom", anyCustom);
      mBtn.classList.toggle("is-unavailable", anyUnavailable);
      // #C43-2 · #C43-9: crop_gen 첫 읽기 실패 또는 설정 저장 중에는 플로팅 바 모델 버튼도 잠근다
      mBtn.disabled = !!(cropGenUnavail || Store.state.cropGenBusy || settingsBusy || Store.state.runFlowBusy || Store.state.assistBusy);
      mBtn.title = cropGenUnavail
        ? "패치별 모델 설정을 읽지 못해 잠겨 있습니다 — 오른쪽 모델 카드에서 [다시 읽기]를 눌러 주세요."
        : ((Store.state.cropGenBusy || settingsBusy) ? "모델 설정을 저장하고 있습니다…" : "모델 · 옵션 선택");
    }
    const runBtn = $("fb-run-btn");
    if (runBtn) {
      runBtn.textContent = isMulti ? `${selList.length}개 생성` : "생성";
      runBtn.disabled = !!(Store.state.S && Store.state.S.running) || !!Store.state.runFlowBusy || !!Store.state.assistBusy || !!Store.state.cropGenBusy || settingsBusy || styleBusy;
    }
  }

  // ── 마스크 영역 시각화(합성/빨강/단독/흑백 + W/Q/D 비교) · 60fps 비파괴 스택 프리뷰 · 브러시 커서 링 ──
  const MASK_VIEW_MODES = ["composite", "red", "checker", "bw"];
  const MASK_VIEW_LABELS = { composite: "합성", red: "빨강", checker: "단독", bw: "흑백" };

  function isBrushTool(toolName) {
    return toolName === "brush" || toolName === "eraser" || toolName === "soften";
  }

  function clampMaskByte(v) {
    const mp = MP();
    return mp ? mp.quant(v) : Math.floor(Math.min(1, Math.max(0, v)) * 255 + 0.5);
  }

  function unionMaskRect(a, b) {
    const mp = MP();
    if (mp) return mp.unionRect(a, b);
    if (!a) return b ? b.slice() : null;
    if (!b) return a;
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  }

  function applyMaskStackPreviewRegion(src, w, h, params = {}, dirtyRect = null, dst = null) {
    const mp = MP();
    if (mp) return mp.applyMaskStackPreviewRegion(src, w, h, params, dirtyRect, dst, view.maskScratch);
    const out = (dst && dst.length === w * h) ? dst : new Float32Array(w * h);
    if (src) out.set(src);
    return { buf: out, rect: [0, 0, w, h] };
  }

  function applyMaskStackPreview(src, w, h, params = {}) {
    return applyMaskStackPreviewRegion(src, w, h, params, null, null).buf;
  }

  function hasStackDraft(f) {
    const mp = MP();
    if (mp) return mp.hasStackDraft(f);
    return !!(f && f._stackDraft && Object.keys(f._stackDraft).some((k) => f._stackDraft[k]));
  }

  function hasLocalStackFilters(f) {
    const mp = MP();
    if (mp) return mp.hasLocalStackFilters(f);
    return false;
  }

  function matchesSavedStack(stack, f) {
    const mp = MP();
    if (mp) return mp.matchesSavedStack(stack, f);
    return true;
  }

  function computeUnsavedTransformTargetQuad(f, ms = null) {
    if (!f || f.transformEnabled === false) return null;
    const touched = f._touched || {};
    if (!(touched.dx || touched.dy || touched.rot || touched.scale)) return null;
    const dx = Number(f.dx) || 0;
    const dy = Number(f.dy) || 0;
    const rot = Number(f.rot) || 0;
    const sc = Math.max(0.1, Math.min(4.0, (Number(f.scale) || 100) / 100));
    const mp = MP();
    if (ms && mp) {
      const baseQuad = (ms.info && Array.isArray(ms.info.base_quad) && ms.info.base_quad.length >= 8)
        ? ms.info.base_quad
        : mp.rectToQuad(ms.win);
      const layersQuad = (ms.layers && Array.isArray(ms.layers.quad) && ms.layers.quad.length >= 8)
        ? ms.layers.quad
        : ((ms.info && Array.isArray(ms.info.quad) && ms.info.quad.length >= 8) ? ms.info.quad : baseQuad);
      const targetQuad = mp.xformQuad(baseQuad, { dx, dy, rot, sx: sc, sy: sc });
      if (layersQuad && targetQuad) {
        for (let i = 0; i < 8; i++) {
          if (Math.abs(targetQuad[i] - layersQuad[i]) > 1e-3) return targetQuad;
        }
        return null;
      }
    }
    // 세션 미오픈 시 기준 서버 변형(_adjustBase / ms.adjust)과 비교해 [변형 초기화](40→0)도 감지한다
    const baseAdj = f._adjustBase || (ms && ms.adjust) || null;
    const baseDx = baseAdj && typeof baseAdj.dx === "number" ? baseAdj.dx : 0;
    const baseDy = baseAdj && typeof baseAdj.dy === "number" ? baseAdj.dy : 0;
    const baseRot = baseAdj && typeof baseAdj.rot === "number" ? baseAdj.rot : 0;
    const baseSx = baseAdj && typeof baseAdj.sx === "number" ? baseAdj.sx : 1;
    if (Math.abs(dx - baseDx) > 1e-3 || Math.abs(dy - baseDy) > 1e-3
        || Math.abs(rot - baseRot) > 1e-3 || Math.abs(sc - baseSx) > 1e-3) {
      return true;
    }
    return null;
  }

  function hasUnsavedTransformForPreview(f, ms = null) {
    return !!computeUnsavedTransformTargetQuad(f, ms);
  }

  function hasActiveMaskCompareFlag(vf) {
    return !!(vf && (vf.maskOrigHeld || vf.maskOrigPinned || vf.maskShowBase || vf.maskDiff));
  }

  function resolveEffectiveMask(ms, patch, curCand) {
    const f = Store.getCandidateFilters(patch, curCand);
    const stackOn = Api.can("v2_mask_stack");
    const entry = curCand ? Store.getMaskStackState(curCand.key) : null;
    const savedStack = (entry && entry.loaded) ? entry.stack : ms.stack;
    const expectedFinal = (entry && entry.loaded) ? entry.final : ms.final;
    const expectedSig = (expectedFinal && typeof expectedFinal.sig === "string") ? expectedFinal.sig : "";

    // #C24-6 · BL-30 ① · Codex #3: 저장된 상태(!dirty)이고 서명(finalSig === expectedSig)이 현재 서버 final 과 정확히 일치할 때만 finalPx 사용
    if (!ms.dirty && stackOn && expectedSig && ms.finalSig === expectedSig
        && ms.finalPx && ms.finalPx.length === ms.w * ms.h
        && !ms.finalStaleExhausted && !hasStackDraft(f) && matchesSavedStack(savedStack, f)) {
      ms._lastEffDirtyRect = null;
      return ms.finalPx;
    }

    const brushOn = f.brushEnabled !== false;
    const src = (brushOn || !ms.base) ? ms.m : ms.base;
    const edgeOn = f.edgeEnabled !== false;
    const opOn = f.colorEnabled !== false;
    const feather = edgeOn ? Math.max(0, Math.min(32, Number(f.feather) || 0)) : 0;
    const fadeTop = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeTop) || 0))) : 0;
    const fadeBottom = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeBottom) || 0))) : 0;
    const fadeLeft = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeLeft) || 0))) : 0;
    const fadeRight = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeRight) || 0))) : 0;
    const opacity = opOn ? Math.max(0, Math.min(100, Math.round(f.opacity ?? 100))) : 100;

    if (feather === 0 && fadeTop === 0 && fadeBottom === 0 && fadeLeft === 0 && fadeRight === 0 && opacity === 100) {
      ms._lastEffDirtyRect = brushOn && ms._dirtyRect ? ms._dirtyRect.slice() : null;
      ms._dirtyRect = null;
      return src;
    }

    const paramSig = [
      ms.key, ms.w, ms.h,
      brushOn ? "m" : "base",
      feather, fadeTop, fadeBottom, fadeLeft, fadeRight, opacity,
    ].join("|");
    const curSeq = brushOn ? (ms.editSeq || 0) : -1;
    const cache = view.maskPreviewCache;
    if (cache && cache.paramSig === paramSig && cache.buf.length === ms.w * ms.h) {
      if (cache.editSeq === curSeq) {
        ms._lastEffDirtyRect = null;
        return cache.buf;
      }
      // Codex #11: 브러시 획 증분 갱신 — 건드린 사각형 + ceil(3σ) 반경만 재계산
      if (brushOn && Array.isArray(ms._dirtyRect) && ms._dirtyRect.length === 4) {
        const res = applyMaskStackPreviewRegion(src, ms.w, ms.h, {
          edgeEnabled: true, feather, fadeTop, fadeBottom, fadeLeft, fadeRight,
          colorEnabled: true, opacity,
        }, ms._dirtyRect, cache.buf);
        cache.editSeq = curSeq;
        ms._dirtyRect = null;
        ms._lastEffDirtyRect = res.rect;
        return cache.buf;
      }
    }

    // BL-66: 슬라이더 드래그 중 대형 편집 창(예: 4096²)에서 매 프레임 결과 Float32Array 를 재할당하지 않고 캐시 버퍼를 안전 재사용한다
    const reuseBuf = (cache && cache.buf && cache.buf.length === ms.w * ms.h
      && cache.buf !== src && cache.buf !== ms.m && cache.buf !== ms.base && cache.buf !== ms.finalPx)
      ? cache.buf
      : null;
    const buf = applyMaskStackPreviewRegion(src, ms.w, ms.h, {
      edgeEnabled: true, feather, fadeTop, fadeBottom, fadeLeft, fadeRight,
      colorEnabled: true, opacity,
    }, null, reuseBuf).buf;
    view.maskPreviewCache = { paramSig, editSeq: curSeq, buf };
    ms._dirtyRect = null;
    ms._lastEffDirtyRect = null;
    return buf;
  }

  function shouldShowMaskCanvas(ms, patch, curCand) {
    if (!ms || !curCand || curCand.key !== ms.key) return false;
    // Codex #4: ★ 채택이 해제된 후보는 마스크 오버레이를 표시하지 않는다
    if (typeof Store.isCandidatePicked === "function" && !Store.isCandidatePicked(patch, curCand)) return false;
    const vf = Store.state.viewFlags || {};
    if (vf.beforeHeld || vf.splitOn) return false;
    const mode = vf.maskViewMode || "composite";
    const orig = !!(vf.maskOrigHeld || vf.maskOrigPinned);
    const diff = !!vf.maskDiff;
    const showBase = !!vf.maskShowBase;
    const pureBw = mode === "bw" && !orig && !diff;
    if (!pureBw && !ms.layers) return false;
    if (pureBw && (!ms.w || !ms.h)) return false;
    if (isBrushTool(Store.state.tool)) return true;
    if (mode !== "composite" || orig || diff || showBase) return true;
    const f = Store.getCandidateFilters(patch, curCand);
    if (hasStackDraft(f)) return true;
    if (hasUnsavedTransformForPreview(f, ms) && ms.layers) return true;
    if (Api.can("v2_mask_stack")) {
      const entry = Store.getMaskStackState(curCand.key);
      if (entry && entry.saving) return true;
      const savedStack = (entry && entry.loaded) ? entry.stack : ms.stack;
      if (!matchesSavedStack(savedStack, f)) return true;
      return false;
    }
    return hasLocalStackFilters(f);
  }

  function needsAutoMaskPreview(patch = null, cand = null) {
    const p = patch || Store.primaryPatch();
    const c = cand || Store.currentCandidate(p);
    if (!p || !c || !c.key) return false;
    if (typeof Store.isCandidatePicked === "function" && !Store.isCandidatePicked(p, c)) return false;
    const vf = Store.state.viewFlags || {};
    const mode = vf.maskViewMode || "composite";
    if (mode !== "composite" || hasActiveMaskCompareFlag(vf)) return true;
    if (isBrushTool(Store.state.tool)) return true;
    const f = Store.getCandidateFilters(p, c);
    const curMs = (Store.state.mask && Store.state.mask.key === c.key) ? Store.state.mask : null;
    if (hasStackDraft(f) || hasUnsavedTransformForPreview(f, curMs)) return true;
    // Codex #9: v2_mask_stack OFF 에서 후보별 로컬 경계/불투명도 필터가 남아 있으면 재선택 시 자동 복원
    if (!Api.can("v2_mask_stack") && hasLocalStackFilters(f)) return true;
    return false;
  }

  function syncMaskViewWithSelection() {
    const p = Store.primaryPatch();
    const c = Store.currentCandidate(p);
    const picked = !!(p && c && (typeof Store.isCandidatePicked !== "function" || Store.isCandidatePicked(p, c)));
    const vf = Store.state.viewFlags;
    if (!picked && vf) {
      let changed = false;
      if (vf.maskViewMode && vf.maskViewMode !== "composite") { vf.maskViewMode = "composite"; changed = true; }
      if (vf.maskOrigHeld) { vf.maskOrigHeld = false; changed = true; }
      if (vf.maskOrigPinned) { vf.maskOrigPinned = false; changed = true; }
      if (vf.maskShowBase) { vf.maskShowBase = false; changed = true; }
      if (vf.maskDiff) { vf.maskDiff = false; changed = true; }
      if (changed) syncMaskViewButtons();
    }
  }

  function syncMaskViewButtons() {
    const vf = Store.state.viewFlags || {};
    const mode = vf.maskViewMode || "composite";
    document.querySelectorAll("[data-mask-view]").forEach((b) => {
      const on = b.dataset.maskView === mode;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    const hudBtn = $("btn-hud-mask-view");
    if (hudBtn) {
      hudBtn.textContent = `보기: ${MASK_VIEW_LABELS[mode] || "합성"}`;
      hudBtn.classList.toggle("is-red", mode === "red");
      hudBtn.classList.toggle("is-checker", mode === "checker");
      hudBtn.classList.toggle("is-bw", mode === "bw");
      hudBtn.setAttribute("aria-pressed", mode !== "composite" ? "true" : "false");
    }
    const flagMap = {
      orig: !!(vf.maskOrigHeld || vf.maskOrigPinned),
      base: !!vf.maskShowBase,
      diff: !!vf.maskDiff,
    };
    document.querySelectorAll("[data-mask-flag]").forEach((b) => {
      const fk = b.dataset.maskFlag;
      const on = !!flagMap[fk];
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function syncToolButtons() {
    const toolName = Store.state.tool || "select";
    document.querySelectorAll(".tool-btn").forEach((b) => {
      const on = b.dataset.tool === toolName;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    document.querySelectorAll("[data-rt-tool]").forEach((b) => {
      const on = b.dataset.rtTool === toolName;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function syncMaskUndoButtons() {
    const ms = Store.state.mask;
    const p = Store.primaryPatch();
    const curCand = Store.currentCandidate(p);
    const active = !!(ms && curCand && ms.key === curCand.key && !ms.saving && !ms.reopening);
    const undoLen = active && Array.isArray(ms.undo) ? ms.undo.length : 0;
    const redoLen = active && Array.isArray(ms.redo) ? ms.redo.length : 0;
    for (const id of ["btn-hud-mask-undo", "btn-rt-mask-undo"]) {
      const el = $(id);
      if (el) {
        el.disabled = undoLen === 0;
        el.title = undoLen ? `브러시 획 되돌리기 (${undoLen}단계 · Ctrl+Z)` : "되돌릴 브러시 획이 없습니다";
      }
    }
    for (const id of ["btn-hud-mask-redo", "btn-rt-mask-redo"]) {
      const el = $(id);
      if (el) {
        el.disabled = redoLen === 0;
        el.title = redoLen ? `브러시 획 다시 실행 (${redoLen}단계 · Ctrl+Shift+Z)` : "다시 실행할 브러시 획이 없습니다";
      }
    }
  }

  function updateBrushCursorRing() {
    const ring = $("brush-cursor-ring");
    if (!ring) return;
    const tool = Store.state.tool;
    const brushActive = isBrushTool(tool);
    const vf = Store.state.viewFlags || {};
    const visible = brushActive && view.cursorInViewport && !!view.cursorPt
      && !vf.beforeHeld && !vf.splitOn
      && !view.spaceDown && !(view.drag && view.drag.type === "pan");
    if (!visible) {
      ring.classList.add("hidden");
      return;
    }
    const size = (Store.state.mask && typeof Store.state.mask.brushSize === "number")
      ? Store.state.mask.brushSize
      : ((Store.state.brushPrefs && Store.state.brushPrefs.size) || 48);
    const diameter = Math.max(4, Math.round(size * Math.max(0.05, view.zoom) * 10) / 10);
    const sx = view.panX + view.cursorPt.x * view.zoom;
    const sy = view.panY + view.cursorPt.y * view.zoom;
    const effTool = (tool === "soften" || view.shiftDown) ? "soften" : tool;
    ring.style.width = `${diameter}px`;
    ring.style.height = `${diameter}px`;
    ring.style.left = `${Math.round(sx * 10) / 10}px`;
    ring.style.top = `${Math.round(sy * 10) / 10}px`;
    ring.dataset.diameter = String(diameter);
    ring.dataset.tool = effTool;
    ring.classList.toggle("is-brush", effTool === "brush");
    ring.classList.toggle("is-eraser", effTool === "eraser");
    ring.classList.toggle("is-soften", effTool === "soften");
    ring.classList.remove("hidden");
  }

  function ensureMaskSessionForPreview(patch = null, cand = null, opts = {}) {
    const p = patch || Store.primaryPatch();
    const c = cand || Store.currentCandidate(p);
    if (!p || !c || !c.key) return null;
    if (typeof Store.isCandidatePicked === "function" && !Store.isCandidatePicked(p, c)) return null;
    if (typeof Store.isMaskSwitchAsking === "function" && Store.isMaskSwitchAsking()) return null;
    if (Store.state.mask && Store.state.mask.key === c.key) return Promise.resolve(Store.state.mask);
    // 다른 후보에 미저장 브러시 획이 남아 있는 동안은 자동 열기로 확인 상자를 중복 띄우지 않는다
    if (Store.state.mask && Store.state.mask.dirty && Store.state.mask.key !== c.key) return null;
    if (!opts.force && view.autoOpenFailKey === c.key) return null;
    const reqKey = c.key;
    const reqRoot = Store.state.root;
    // 명시적으로 방금 조회한 preloadedInfo 만 전달하고, 오래된 entry.lastInfo 로 최신 GET /mask 를 건너뛰지 않는다
    const preloaded = (opts && opts.preloadedInfo && opts.preloadedInfo.layers) ? opts.preloadedInfo : null;
    const openOpts = preloaded ? { preloadedInfo: preloaded, silent: !!opts.silent } : { silent: !!opts.silent };
    return Store.openMaskSession(reqKey, openOpts).then((res) => {
      if (res) {
        if (view.autoOpenFailKey === reqKey) view.autoOpenFailKey = "";
      } else {
        // Codex #6: 후보 전환으로 정상 취소된 열기 요청은 실패로 기록하지 않고, 동일 후보의 실제 로드 오류일 때만 기록한다
        const nowCand = Store.currentCandidate();
        const stillSame = Store.state.root === reqRoot && nowCand && nowCand.key === reqKey;
        const failed = typeof Store.getMaskOpenErrorKey === "function"
          ? Store.getMaskOpenErrorKey() === reqKey
          : stillSame;
        if (stillSame && failed) {
          view.autoOpenFailKey = reqKey;
        }
      }
      return res;
    });
  }

  function requirePickedMaskCandidate(silent = false, actionLabel = "마스크 보기") {
    const p = Store.primaryPatch();
    const cand = Store.currentCandidate(p);
    if (!cand) {
      if (!silent) Store.toast("먼저 생성된 후보가 있는 영역을 선택해 주세요.");
      return null;
    }
    if (typeof Store.isCandidatePicked === "function" && !Store.isCandidatePicked(p, cand)) {
      if (!silent) Store.toast(`먼저 ★ 채택한 후보에서만 ${actionLabel}를 사용할 수 있습니다.`);
      return null;
    }
    return { p, cand };
  }

  function setMaskViewMode(mode, opts = {}) {
    const next = MASK_VIEW_MODES.includes(mode) ? mode : "composite";
    if (!Store.state.viewFlags) Store.state.viewFlags = {};
    if (next !== "composite") {
      const target = requirePickedMaskCandidate(!!opts.silent, "마스크 보기");
      if (!target) {
        syncMaskViewButtons();
        return false;
      }
      Store.state.viewFlags.maskViewMode = next;
      view.autoOpenFailKey = "";
      ensureMaskSessionForPreview(target.p, target.cand, { force: true });
    } else {
      Store.state.viewFlags.maskViewMode = "composite";
    }
    syncMaskViewButtons();
    renderCandidateOverlay();
    renderMaskPreview();
    renderOverlaySvg();
    Store.emit("mask-view");
    return true;
  }

  function toggleRedMaskOverlay() {
    const cur = (Store.state.viewFlags && Store.state.viewFlags.maskViewMode) || "composite";
    const next = cur === "red" ? "composite" : "red";
    const ok = setMaskViewMode(next);
    if (ok) Store.toast(`마스크 보기: ${MASK_VIEW_LABELS[next]} (M)`);
    return ok;
  }

  function cycleMaskViewMode() {
    const cur = (Store.state.viewFlags && Store.state.viewFlags.maskViewMode) || "composite";
    const p = Store.primaryPatch();
    const cand = Store.currentCandidate(p);
    const picked = !!(p && cand && (typeof Store.isCandidatePicked !== "function" || Store.isCandidatePicked(p, cand)));
    // Codex #4: 미채택 상태에서 이미 red/checker/bw 라면 다음 순환이 막히지 않고 composite 로 탈출할 수 있게 한다
    const idx = MASK_VIEW_MODES.indexOf(cur);
    const next = (!picked && cur !== "composite") ? "composite" : MASK_VIEW_MODES[(idx + 1) % MASK_VIEW_MODES.length];
    const ok = setMaskViewMode(next);
    if (ok) {
      Store.toast(`마스크 보기: ${MASK_VIEW_LABELS[next]} (K)`);
    }
    return ok;
  }

  function toggleMaskCompareFlag(flag, opts = {}) {
    if (!["orig", "base", "diff"].includes(flag)) return false;
    if (!Store.state.viewFlags) Store.state.viewFlags = {};
    const vf = Store.state.viewFlags;
    const keyMap = { orig: "maskOrigPinned", base: "maskShowBase", diff: "maskDiff" };
    const k = keyMap[flag];
    const next = !vf[k];
    if (next) {
      const target = requirePickedMaskCandidate(!!opts.silent, "마스크 비교");
      if (!target) {
        syncMaskViewButtons();
        return false;
      }
      if (flag === "orig") vf.maskOrigHeld = false;
      vf[k] = true;
      view.autoOpenFailKey = "";
      ensureMaskSessionForPreview(target.p, target.cand, { force: true });
    } else {
      vf[k] = false;
      if (flag === "orig") vf.maskOrigHeld = false;
    }
    syncMaskViewButtons();
    renderCandidateOverlay();
    renderMaskPreview();
    renderOverlaySvg();
    Store.emit("mask-view");
    return true;
  }

  function setMaskOrigHeld(held) {
    if (!Store.state.viewFlags) Store.state.viewFlags = {};
    const next = !!held;
    if (next) {
      const target = requirePickedMaskCandidate(true, "원본 보기");
      if (!target) return false;
      ensureMaskSessionForPreview(target.p, target.cand, { force: false, silent: true });
    }
    if (Store.state.viewFlags.maskOrigHeld === next) return true;
    Store.state.viewFlags.maskOrigHeld = next;
    syncMaskViewButtons();
    renderCandidateOverlay();
    renderMaskPreview();
    return true;
  }

  function setShiftDown(down) {
    const next = !!down;
    if (view.shiftDown === next) return;
    view.shiftDown = next;
    if (isBrushTool(Store.state.tool)) {
      updateBrushCursorRing();
    }
  }

  function nudgeBrush(isUp, isShift = false) {
    if (!Store.state.brushPrefs) Store.state.brushPrefs = { size: 48, hard: 0.65, flow: 1 };
    if (isShift) {
      const curH = (Store.state.mask && typeof Store.state.mask.brushHard === "number")
        ? Store.state.mask.brushHard : Store.state.brushPrefs.hard;
      const nextH = Math.round(Math.min(1, Math.max(0, curH + (isUp ? 0.1 : -0.1))) * 100) / 100;
      Store.state.brushPrefs.hard = nextH;
      if (Store.state.mask) Store.state.mask.brushHard = nextH;
      const pct = Math.round(nextH * 100);
      for (const [inpId, valId] of [["hud-brush-hard", "hud-brush-hard-val"], ["rt-brush-hard", "rt-brush-hard-val"]]) {
        const el = $(inpId); if (el) el.value = String(pct);
        const vel = $(valId); if (vel) vel.textContent = `${pct}%`;
      }
    } else {
      const curS = (Store.state.mask && typeof Store.state.mask.brushSize === "number")
        ? Store.state.mask.brushSize : Store.state.brushPrefs.size;
      const nextS = Math.min(512, Math.max(4, Math.round(isUp ? Math.max(curS + 1, curS * 1.2) : Math.min(curS - 1, curS / 1.2))));
      Store.state.brushPrefs.size = nextS;
      if (Store.state.mask) Store.state.mask.brushSize = nextS;
      for (const [inpId, valId] of [["hud-brush-size", "hud-brush-size-val"], ["rt-brush-size", "rt-brush-size-val"]]) {
        const el = $(inpId); if (el) el.value = String(nextS);
        const vel = $(valId); if (vel) vel.textContent = `${nextS}px`;
      }
      updateBrushCursorRing();
    }
  }

  function scheduleMaskPreview() {
    if (typeof requestAnimationFrame !== "function") {
      renderMaskPreview();
      return;
    }
    if (view.maskRafId) return;
    view.maskRafId = requestAnimationFrame(() => {
      view.maskRafId = 0;
      renderMaskPreview();
    });
  }

  // ── 마스크 브러시 · 4모드 오버레이 · 비교(W/Q/D) · 3층 아핀 변형 · 비파괴 스택 60fps 실시간 프리뷰 ──
  function renderMaskPreview() {
    if (view.maskRafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(view.maskRafId);
      view.maskRafId = 0;
    }
    const mc = $("mask-canvas");
    if (!mc) return;
    const ms = Store.state.mask;
    const patch = Store.primaryPatch();
    const curCand = Store.currentCandidate(patch);
    if (!shouldShowMaskCanvas(ms, patch, curCand)) {
      mc.classList.add("hidden");
      view.maskCanvasState = null;
      return;
    }
    mc.classList.remove("hidden");
    const targetW = view.imgW || (ms.win ? ms.win[2] : ms.w);
    const targetH = view.imgH || (ms.win ? ms.win[3] : ms.h);
    const resized = mc.width !== targetW || mc.height !== targetH;
    if (resized) {
      mc.width = targetW;
      mc.height = targetH;
      view.maskCanvasState = null;
    }
    const ctx = mc.getContext("2d");
    const vf = Store.state.viewFlags || {};
    const mode = vf.maskViewMode || "composite";
    const isOrig = !!(vf.maskOrigHeld || vf.maskOrigPinned);
    const isShowBase = !!vf.maskShowBase;
    const isDiff = !!vf.maskDiff;
    mc.dataset.maskView = isDiff ? "diff" : (isOrig ? "orig" : (isShowBase ? `${mode}-base` : mode));

    const f = Store.getCandidateFilters(patch, curCand) || {};
    const effMask = resolveEffectiveMask(ms, patch, curCand);
    const effDirty = ms._lastEffDirtyRect || null;
    ms._lastEffDirtyRect = null;
    const [wx1, wy1] = ms.win;
    const layersSig = (ms.layers && ms.layers.sig) || "";
    const bright = (mode === "composite" && !isOrig && !isDiff) ? (Number(f.bright) || 0) : 0;
    const sat = (mode === "composite" && !isOrig && !isDiff) ? (Number(f.sat) || 0) : 0;
    const bMul = 1 + bright / 100;
    const sMul = 1 + sat / 100;
    const hasColorAdj = bright !== 0 || sat !== 0;
    const mp = MP();
    const targetQuadVal = computeUnsavedTransformTargetQuad(f, ms);
    const hasUnsavedTf = !!targetQuadVal;
    const tfSig = hasUnsavedTf ? `${f.dx || 0},${f.dy || 0},${f.rot || 0},${f.scale || 100}` : "";

    // 미저장 변형 시 목표 편집 창(targetWin)을 서버 edit_rect(quad_bbox(targetQuad), canvas)와 동일하게 계산해
    // 이동 전 ms.win 경계에서 패치가 잘리지 않게 하고 새로 포함된 픽셀에 기준 마스크 배경값을 적용한다
    let activeWin = ms.win;
    let activeEffMask = effMask;
    let activeBaseMask = ms.base;
    let activeRawMask = (f.brushEnabled === false && ms.base) ? ms.base : ms.m;
    if (hasUnsavedTf && Array.isArray(targetQuadVal) && mp && typeof mp.quadEditRect === "function") {
      const targetWin = mp.quadEditRect(targetQuadVal, mc.width, mc.height);
      if (!targetWin) {
        activeWin = [0, 0, 0, 0];
        activeBaseMask = new Float32Array(0);
        activeRawMask = new Float32Array(0);
        activeEffMask = new Float32Array(0);
      } else if (targetWin[0] !== ms.win[0] || targetWin[1] !== ms.win[1]
          || targetWin[2] !== ms.win[2] || targetWin[3] !== ms.win[3]) {
        activeWin = targetWin;
        const tw = targetWin[2] - targetWin[0];
        const th = targetWin[3] - targetWin[1];
        const bg = mp.inferBaseMaskBg(ms.base, ms.w, ms.h);
        activeBaseMask = mp.projectMaskToWin(ms.base, ms.win, targetWin, bg);
        activeRawMask = mp.projectMaskToWin(activeRawMask, ms.win, targetWin, bg);
        const edgeOn = f.edgeEnabled !== false;
        const opOn = f.colorEnabled !== false;
        const feather = edgeOn ? Math.max(0, Math.min(32, Number(f.feather) || 0)) : 0;
        const fadeTop = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeTop) || 0))) : 0;
        const fadeBottom = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeBottom) || 0))) : 0;
        const fadeLeft = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeLeft) || 0))) : 0;
        const fadeRight = edgeOn ? Math.max(0, Math.min(256, Math.round(Number(f.fadeRight) || 0))) : 0;
        const opacity = opOn ? Math.max(0, Math.min(100, Math.round(f.opacity ?? 100))) : 100;
        if (feather === 0 && fadeTop === 0 && fadeBottom === 0 && fadeLeft === 0 && fadeRight === 0 && opacity === 100) {
          activeEffMask = activeRawMask;
        } else {
          activeEffMask = applyMaskStackPreview(activeRawMask, tw, th, {
            edgeEnabled: true, feather, fadeTop, fadeBottom, fadeLeft, fadeRight,
            colorEnabled: true, opacity,
          });
        }
      }
    }
    const [awx1, awy1, awx2, awy2] = activeWin;
    const aww = awx2 - awx1;
    const awh = awy2 - awy1;

    const prevState = view.maskCanvasState;
    const stateKeyMatch = !resized && !hasUnsavedTf && !!effDirty && !!prevState
      && prevState.key === ms.key && prevState.mode === mode
      && prevState.orig === isOrig && prevState.showBase === isShowBase && prevState.diff === isDiff
      && prevState.layersSig === layersSig && prevState.bright === bright && prevState.sat === sat
      && prevState.tfSig === tfSig;

    // 1) 흑백 마스크 채널 단독 모드 (원본 W / 차이 D 가 꺼져 있을 때)
    if (mode === "bw" && !isOrig && !isDiff) {
      if (aww <= 0 || awh <= 0) {
        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, mc.width, mc.height);
        view.maskCanvasState = {
          key: ms.key, mode, orig: isOrig, showBase: isShowBase, diff: isDiff,
          layersSig, bright: 0, sat: 0, tfSig, bwImg: null,
        };
        return;
      }
      const bwSrc = (isShowBase && activeBaseMask) ? activeBaseMask : activeEffMask;
      const winImg = mp
        ? mp.ensureImageData(ctx, view.maskImgPool, "bw", aww, awh)
        : ctx.createImageData(aww, awh);
      if (stateKeyMatch && prevState.bwImg === winImg) {
        const [rx0, ry0, rx1, ry1] = effDirty;
        const rw = rx1 - rx0, rh = ry1 - ry0;
        if (rw > 0 && rh > 0) {
          if (mp) mp.fillBwRegion(bwSrc, aww, winImg.data, rx0, ry0, rx1, ry1);
          ctx.putImageData(winImg, awx1, awy1, rx0, ry0, rw, rh);
        }
      } else {
        ctx.fillStyle = "#000000";
        ctx.fillRect(0, 0, mc.width, mc.height);
        if (mp) {
          mp.fillBwRegion(bwSrc, aww, winImg.data, 0, 0, aww, awh);
        } else {
          const d = winImg.data;
          for (let i = 0; i < aww * awh; i++) {
            const v = clampMaskByte(bwSrc[i]);
            d[i * 4] = v; d[i * 4 + 1] = v; d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
          }
        }
        ctx.putImageData(winImg, awx1, awy1);
      }
      view.maskCanvasState = {
        key: ms.key, mode, orig: isOrig, showBase: isShowBase, diff: isDiff,
        layersSig, bright: 0, sat: 0, tfSig, bwImg: winImg,
      };
      return;
    }

    const [bx1, by1, bx2, by2] = ms.layers.box;
    const bw = bx2 - bx1, bh = by2 - by1;

    // 2) 미저장 변형(dx/dy/rot/scale)이 활성인 경우 3층 patch 를 relativeAffine 으로 아핀 변환(마스크·오버레이·차이 D 일관 지원!)
    let renderLayers = ms.layers;
    if (hasUnsavedTf && mp) {
      const baseQuad = (ms.info && Array.isArray(ms.info.base_quad) && ms.info.base_quad.length >= 8)
        ? ms.info.base_quad
        : mp.rectToQuad(ms.win);
      const layersQuad = (ms.layers && Array.isArray(ms.layers.quad) && ms.layers.quad.length >= 8)
        ? ms.layers.quad
        : ((ms.info && Array.isArray(ms.info.quad) && ms.info.quad.length >= 8) ? ms.info.quad : baseQuad);
      const targetQuad = Array.isArray(targetQuadVal) ? targetQuadVal : mp.xformQuad(baseQuad, {
        dx: Number(f.dx) || 0,
        dy: Number(f.dy) || 0,
        rot: Number(f.rot) || 0,
        sx: Math.max(0.1, Math.min(4.0, (Number(f.scale) || 100) / 100)),
        sy: Math.max(0.1, Math.min(4.0, (Number(f.scale) || 100) / 100)),
      });
      if (layersQuad && targetQuad) {
        const warped = mp.warpPatchLayer(ms.layers, layersQuad, targetQuad, view.warpCache);
        view.warpCache = warped.cache;
        if (warped.patch && warped.patch !== ms.layers.patch) {
          renderLayers = Object.assign({}, ms.layers, { patch: warped.patch });
        }
      }
    }

    // 3) 단일 ImageData 풀 재사용 + 더티 사각형 부분 합성/GPU 업로드
    const boxImg = mp
      ? mp.ensureImageData(ctx, view.maskImgPool, "box", bw, bh)
      : ctx.createImageData(bw, bh);
    const canPartial = stateKeyMatch && prevState.boxImg === boxImg;

    let sx0 = 0, sy0 = 0, sx1 = bw, sy1 = bh;
    if (canPartial) {
      sx0 = Math.max(0, (wx1 + effDirty[0]) - bx1);
      sy0 = Math.max(0, (wy1 + effDirty[1]) - by1);
      sx1 = Math.min(bw, (wx1 + effDirty[2]) - bx1);
      sy1 = Math.min(bh, (wy1 + effDirty[3]) - by1);
      if (sx1 <= sx0 || sy1 <= sy0) return;
    } else {
      ctx.clearRect(0, 0, mc.width, mc.height);
    }

    const viewOpts = {
      mode,
      orig: isOrig,
      showBase: isShowBase,
      diff: isDiff,
      rawMask: activeRawMask,
      hasColorAdj,
      bMul,
      sMul,
    };

    if (mp) {
      mp.composeRegion(renderLayers, activeWin, activeEffMask, activeBaseMask, boxImg.data, sx0, sy0, sx1, sy1, viewOpts);
    } else {
      const { under, patch: pData, over } = renderLayers;
      for (let by = sy0; by < sy1; by++) {
        const my = (by1 + by) - awy1;
        for (let bx = sx0; bx < sx1; bx++) {
          const i4 = (by * bw + bx) * 4;
          const mx = (bx1 + bx) - awx1;
          const a = (mx >= 0 && mx < aww && my >= 0 && my < awh) ? activeEffMask[my * aww + mx] : 0;
          const pa = (pData[i4 + 3] / 255) * a;
          const oa = over[i4 + 3] / 255;
          for (let c = 0; c < 3; c++) {
            const blend = under[i4 + c] + (pData[i4 + c] - under[i4 + c]) * pa;
            boxImg.data[i4 + c] = Math.round(blend * (1 - oa) + over[i4 + c] * oa);
          }
          boxImg.data[i4 + 3] = 255;
        }
      }
    }

    if (canPartial) {
      ctx.putImageData(boxImg, bx1, by1, sx0, sy0, sx1 - sx0, sy1 - sy0);
    } else {
      ctx.putImageData(boxImg, bx1, by1);
    }

    view.maskCanvasState = {
      key: ms.key, mode, orig: isOrig, showBase: isShowBase, diff: isDiff,
      layersSig, bright, sat, tfSig, boxImg,
    };
  }

  function paintMaskAt(pt, isErase, fromPt = null, strokeKind = null) {
    const vf = Store.state.viewFlags || {};
    // Codex #2: 원본/분할 비교로 마스크 캔버스가 숨겨진 상태에서는 보이지 않는 획 입력을 차단한다
    if (vf.beforeHeld || vf.splitOn) return;
    const ms = Store.state.mask;
    if (!ms || ms.reopening) return;
    const p = Store.primaryPatch();
    const curCand = Store.currentCandidate(p);
    if (typeof Store.isCandidatePicked === "function" && !Store.isCandidatePicked(p, curCand)) return;
    const f = Store.getCandidateFilters(p, curCand);
    if (f && f.brushEnabled === false && view.brushOffNotifiedKey !== ms.key) {
      view.brushOffNotifiedKey = ms.key;
      Store.toast("브러시 마스크 눈(👁)이 꺼져 있습니다 — 눈을 켜면 그린 내용이 보입니다.");
    }
    const mp = MP();
    const kind = strokeKind || (isErase ? "erase" : "revive");
    if (mp) {
      const rad = Math.max(1, (ms.brushSize || 48) / 2);
      const hard = ms.brushHard ?? 0.65;
      const flow = ms.brushFlow ?? 1;
      if (!ms.stroke) {
        if (fromPt) {
          mp.beginStroke(ms, kind, fromPt, rad, hard, flow);
          mp.moveStroke(ms, pt);
        } else {
          mp.beginStroke(ms, kind, pt, rad, hard, flow);
        }
      } else {
        mp.moveStroke(ms, pt);
      }
      scheduleMaskPreview();
      return;
    }
    const [wx1, wy1] = ms.win;
    const cx = pt.x - wx1, cy = pt.y - wy1;
    const rad = Math.max(2, ms.brushSize / 2);
    const hard = ms.brushHard ?? 0.65;
    const flow = ms.brushFlow ?? 1;
    const x0 = Math.max(0, Math.floor(cx - rad));
    const y0 = Math.max(0, Math.floor(cy - rad));
    const x1 = Math.min(ms.w - 1, Math.ceil(cx + rad));
    const y1 = Math.min(ms.h - 1, Math.ceil(cy + rad));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / rad;
        if (d > 1) continue;
        const falloff = d <= hard ? 1 : (1 - (d - hard) / Math.max(0.01, 1 - hard));
        const idx = y * ms.w + x;
        const w = falloff * flow;
        ms.m[idx] = isErase
          ? Math.max(0, ms.m[idx] * (1 - w))
          : Math.min(1, ms.m[idx] + (1 - ms.m[idx]) * w);
      }
    }
    ms._dirtyRect = unionMaskRect(ms._dirtyRect, [x0, y0, x1 + 1, y1 + 1]);
    ms.dirty = true;
    ms.editSeq = (ms.editSeq || 0) + 1;
    scheduleMaskPreview();
  }

  // ── 히트 테스트 (8핸들 · 모서리 바깥 회전 · 영역 본체) ──
  const HANDLE_CURSORS = {
    n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize",
    nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize",
  };

  function hitTest(pt) {
    const inv = 1 / Math.max(0.2, view.zoom);
    const sel = Store.primaryPatch();
    // Wave 2-A (D781): 전체 화면 크롭(is_full)은 리사이즈·회전 핸들을 비활성화한다
    if (sel && !sel.meta.hidden && !sel.locked && !sel.isFull) {
      for (const hp of getHandles(sel.rect)) {
        if (Math.abs(pt.x - hp.x) <= 12 * inv && Math.abs(pt.y - hp.y) <= 12 * inv) {
          return { type: "handle", patch: sel, handle: hp.id };
        }
      }
      const [x1, y1, x2, y2] = sel.rect;
      const outside = pt.x < x1 || pt.x > x2 || pt.y < y1 || pt.y > y2;
      if (outside) {
        const corners = [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }];
        for (const c of corners) {
          const dist = Math.hypot(pt.x - c.x, pt.y - c.y);
          if (dist > 11 * inv && dist <= 32 * inv) {
            return { type: "rotate", patch: sel };
          }
        }
      }
    }
    const allPatches = Store.getPatches();
    // 일반 로컬 영역을 전체 화면 크롭보다 먼저 판정해 전체 크롭이 상단 Z-Order 여도 로컬 영역 클릭 선택이 가려지지 않게 한다
    for (const p of allPatches) {
      if (p.meta.hidden || p.isFull) continue;
      const [x1, y1, x2, y2] = p.rect;
      if (pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2) {
        return { type: "body", patch: p };
      }
    }
    for (const p of allPatches) {
      if (p.meta.hidden || !p.isFull) continue;
      const [x1, y1, x2, y2] = p.rect;
      if (pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2) {
        return { type: "body", patch: p };
      }
    }
    return null;
  }

  function updateHoverCursor(pt) {
    const vp = $("canvas-viewport");
    if (!vp) return;
    vp.classList.remove("cursor-rotate");
    if (Store.state.tool !== "select" || view.spaceDown) {
      vp.style.cursor = "";
      return;
    }
    const hit = hitTest(pt);
    if (!hit) vp.style.cursor = "default";
    else if (hit.type === "handle") vp.style.cursor = HANDLE_CURSORS[hit.handle] || "pointer";
    else if (hit.type === "rotate") { vp.style.cursor = ""; vp.classList.add("cursor-rotate"); }
    else if (hit.patch.locked || hit.patch.isFull) vp.style.cursor = "pointer";
    else vp.style.cursor = "move";
  }

  function updateFooterInfo(pt = null) {
    const infoEl = $("canvas-cursor-info");
    if (infoEl) {
      const selList = Store.selectedPatches();
      const sel = Store.primaryPatch();
      if (selList.length > 1) {
        infoEl.textContent = `${selList.length}개 영역 동시 선택 중 (일괄 편집 가능 · Esc 선택 해제)`;
      } else if (sel) {
        const [x1, y1, x2, y2] = sel.rect;
        const cand = Store.currentCandidate(sel);
        const f = cand ? Store.getCandidateFilters(sel, cand) : null;
        const tfOffNote = (Api.can("v2_mask_stack") && cand && typeof Store.isCandidatePicked === "function" && Store.isCandidatePicked(sel, cand) && f && f.transformEnabled === false)
          ? " · 변형 눈 꺼짐"
          : "";
        infoEl.textContent = sel.isFull
          ? `선택: ${sel.name} (전체 ${x2 - x1}×${y2 - y1}px · 위치 고정${tfOffNote} · Esc로 해제)`
          : `선택: ${sel.name} (${x2 - x1}×${y2 - y1}px${tfOffNote} · 빈 배경 클릭 또는 Esc로 해제)`;
      } else {
        infoEl.textContent = "선택 해제됨 (원본 전체 밝게 보기) · 클릭해 선택하거나 M으로 추가";
      }
    }
    const coordEl = $("canvas-coords");
    if (coordEl && pt) {
      const cx = Math.max(0, Math.min(view.imgW || 9999, Math.round(pt.x)));
      const cy = Math.max(0, Math.min(view.imgH || 9999, Math.round(pt.y)));
      coordEl.textContent = `${cx}, ${cy}`;
    }
  }

  function syncBrushSlidersUi() {
    const ms = Store.state.mask;
    const bp = Store.state.brushPrefs || { size: 48, hard: 0.65, flow: 1 };
    const sz = (ms && typeof ms.brushSize === "number") ? ms.brushSize : (bp.size || 48);
    const hd = Math.round(((ms && typeof ms.brushHard === "number") ? ms.brushHard : (bp.hard ?? 0.65)) * 100);
    const fl = Math.round(((ms && typeof ms.brushFlow === "number") ? ms.brushFlow : (bp.flow ?? 1)) * 100);
    for (const [id, vid, val, txt] of [
      ["hud-brush-size", "hud-brush-size-val", sz, `${sz}px`],
      ["rt-brush-size", "rt-brush-size-val", sz, `${sz}px`],
      ["hud-brush-hard", "hud-brush-hard-val", hd, `${hd}%`],
      ["rt-brush-hard", "rt-brush-hard-val", hd, `${hd}%`],
      ["hud-brush-flow", "hud-brush-flow-val", fl, `${fl}%`],
      ["rt-brush-flow", "rt-brush-flow-val", fl, `${fl}%`],
    ]) {
      const el = $(id); if (el) el.value = String(val);
      const vel = $(vid); if (vel) vel.textContent = txt;
    }
  }

  function setTool(toolName) {
    if (toolName === "sheet") {
      if (window.DPV2Overlays) window.DPV2Overlays.openSheetOverlay();
      return;
    }
    const showHud = isBrushTool(toolName);
    if (showHud) {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (cand && typeof Store.isCandidatePicked === "function" && !Store.isCandidatePicked(p, cand)) {
        if (Store.state.mask && !Store.state.mask.dirty) Store.closeMaskSession();
        Store.toast("먼저 ★ 채택한 후보에서만 브러시 마스크를 편집할 수 있습니다.");
        return;
      }
    }
    Store.state.tool = toolName;
    syncToolButtons();
    const vp = $("canvas-viewport");
    if (vp) vp.className = `canvas-viewport mode-${toolName}`;
    const hud = $("brush-hud");
    if (hud) hud.classList.toggle("hidden", !showHud);
    const lbl = $("brush-mode-label");
    if (lbl) {
      lbl.textContent = toolName === "eraser"
        ? "마스크 지우개"
        : (toolName === "soften" ? "흐리기 브러시" : "살리기 브러시");
    }
    syncBrushSlidersUi();
    syncMaskViewButtons();
    syncMaskUndoButtons();
    if (showHud) {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      // #C07-5 · #C13-7 · #C24-7: 마스크 편집 세션은 ★ 채택된 현재 후보와 일치할 때만 연다
      if (!cand) {
        if (Store.state.mask && !Store.state.mask.dirty) Store.closeMaskSession();
        Store.toast("먼저 생성된 후보가 있는 영역을 선택해 주세요.");
      } else if (!Store.state.mask || Store.state.mask.key !== cand.key) {
        // 재오픈 시 오래된 lastInfo 로 최신 편집 마스크 조회를 건너뛰지 않도록 항상 최신 GET /mask 경로로 연다
        // (진행 중인 loadMaskStack 이나 layers.sig 3층 버퍼 재사용은 Store.openMaskSession 이 처리)
        Store.openMaskSession(cand.key, {});
      }
    }
    renderFloatingBar();
    renderMaskPreview();
    renderOverlaySvg();
    updateBrushCursorRing();
    Store.emit("tool");
  }

  function bindEvents() {
    const vp = $("canvas-viewport");
    if (!vp) return;

    vp.addEventListener("pointerdown", (e) => {
      if (e.button === 1 || Store.state.tool === "pan" || view.spaceDown) {
        view.drag = { type: "pan", sx: e.clientX, sy: e.clientY, panX: view.panX, panY: view.panY };
        vp.classList.add("panning");
        updateBrushCursorRing();
        vp.setPointerCapture(e.pointerId);
        return;
      }
      if (e.button !== 0) return;

      const pt = screenToImage(e.clientX, e.clientY);

      if (Store.state.tool === "rect") {
        view.drag = {
          type: "draw-rect",
          x0: pt.x,
          y0: pt.y,
          tempRect: [pt.x, pt.y, pt.x + 1, pt.y + 1],
          moved: false,
          snapped: Store.state.prefs.snapGrid !== false && !(e.ctrlKey || e.metaKey),
        };
        vp.setPointerCapture(e.pointerId);
        return;
      }

      if (isBrushTool(Store.state.tool)) {
        const vf = Store.state.viewFlags || {};
        // Codex #2: 원본/분할 비교 중에는 보이지 않는 마스크 붓 입력을 차단한다
        if (vf.beforeHeld || vf.splitOn) {
          Store.toast("원본/분할 비교 중에는 마스크를 칠할 수 없습니다 — 비교를 끈 뒤 편집해 주세요.");
          return;
        }
        const curPatch = Store.primaryPatch();
        const curCand = Store.currentCandidate(curPatch);
        if (curCand && typeof Store.isCandidatePicked === "function" && !Store.isCandidatePicked(curPatch, curCand)) {
          Store.toast("먼저 ★ 채택한 후보에서만 브러시 마스크를 편집할 수 있습니다.");
          return;
        }
        if (!curCand || !Store.state.mask || Store.state.mask.key !== curCand.key) {
          if (curCand) {
            Store.openMaskSession(curCand.key, {});
            Store.toast("선택한 후보의 마스크를 불러오는 중입니다 — 잠시 후 다시 칠해 주세요.");
          } else {
            if (Store.state.mask && !Store.state.mask.dirty) Store.closeMaskSession();
            Store.toast("후보가 생성된 영역을 먼저 선택한 뒤 브러시를 사용해 주세요.");
          }
          return;
        }
        if (Store.state.mask.reopening) {
          Store.toast("변형에 맞춰 마스크 편집 창을 다시 여는 중입니다 — 잠시 후 다시 칠해 주세요.");
          return;
        }
        const strokeKind = (Store.state.tool === "soften" || e.shiftKey)
          ? "soften"
          : (Store.state.tool === "eraser" ? "erase" : "revive");
        view.drag = { type: "mask", strokeKind, lastPt: pt };
        view.cursorInViewport = true;
        view.cursorPt = pt;
        updateBrushCursorRing();
        paintMaskAt(pt, strokeKind === "erase", null, strokeKind);
        vp.setPointerCapture(e.pointerId);
        return;
      }

      // 선택 · 이동 · 크기 · 회전 도구 (V)
      const hit = hitTest(pt);
      if (!hit) {
        // 버그 2 영구 해결: 빈 배경 클릭 시 선택 완전 해제 → Focus Dim 꺼지고 밝은 원본 표시!
        Store.clearSelection();
        return;
      }

      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        Store.selectPatch(hit.patch.id, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey });
        return;
      }
      if (!Store.state.selectedIds.has(hit.patch.id) || Store.state.selectedIds.size > 1) {
        Store.selectPatch(hit.patch.id);
      }
      if (hit.patch.locked || hit.patch.isFull) return;

      if (hit.type === "rotate") {
        const [x1, y1, x2, y2] = hit.patch.rect;
        const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
        // #C15-3: 회전 손잡이는 영역 공통 filters 가 아니라 활성 후보별 초안(getCandidateFilters)에 쓴다
        const cand = Store.currentCandidate(hit.patch);
        const filters = Store.getCandidateFilters(hit.patch, cand);
        const isPicked = !!(cand && (typeof Store.isCandidatePicked !== "function" || Store.isCandidatePicked(hit.patch, cand)));
        // BL-24: 변형 눈이 꺼져 있는 상태에서는 회전 핸들 드래그를 막고 안내한다
        if (Api.can("v2_mask_stack") && isPicked && filters.transformEnabled === false) {
          Store.toast("변형 층 눈(👁)이 꺼져 있습니다 — 후보정 탭에서 변형 눈을 켠 뒤 회전해 주세요.");
          return;
        }
        if (!Api.can("v2_mask_stack")) filters.transformEnabled = true;
        if (isPicked) ensureMaskSessionForPreview(hit.patch, cand, { silent: true });
        view.drag = {
          type: "rotate",
          patch: hit.patch,
          cand,
          filters,
          startAngle: Math.atan2(pt.y - cy, pt.x - cx),
          origRot: filters.rot || 0,
        };
        vp.setPointerCapture(e.pointerId);
        return;
      }

      view.drag = {
        type: hit.type === "handle" ? "resize" : "move",
        patch: hit.patch,
        handle: hit.handle || null,
        startPt: pt,
        origRect: hit.patch.rect.slice(),
        moved: false,
      };
      vp.setPointerCapture(e.pointerId);
    });

    vp.addEventListener("pointerenter", (e) => {
      view.cursorInViewport = true;
      view.cursorPt = screenToImage(e.clientX, e.clientY);
      updateBrushCursorRing();
    });

    vp.addEventListener("pointerleave", () => {
      view.cursorInViewport = false;
      view.cursorPt = null;
      updateBrushCursorRing();
    });

    vp.addEventListener("pointermove", (e) => {
      const pt = screenToImage(e.clientX, e.clientY);
      view.cursorInViewport = true;
      view.cursorPt = pt;
      updateFooterInfo(pt);
      updateBrushCursorRing();

      if (!view.drag) {
        updateHoverCursor(pt);
        return;
      }
      const dg = view.drag;

      if (dg.type === "pan") {
        view.panX = dg.panX + (e.clientX - dg.sx);
        view.panY = dg.panY + (e.clientY - dg.sy);
        applyTransform();
        return;
      }

      if (dg.type === "draw-rect") {
        const step = getActiveSnapStep(e);
        dg.snapStep = step;
        const dist = Math.hypot(pt.x - dg.x0, pt.y - dg.y0);
        if (dist >= 6 / Math.max(0.2, view.zoom)) dg.moved = true;
        if (!dg.moved) return;
        // R2-6: 새 영역은 항상 프로젝트 기본 모델을 상속하므로, 직전 선택 패치의 개별 모델이 아니라 프로젝트 기본 모델 기준으로 비율 스냅한다
        const projModel = Store.projectPrepare().model;
        const mi = Data.findModelExact(projModel) || Data.findModel(projModel);
        const useRatio = Store.state.prefs.snapRatio !== false;
        if (view.imgW && view.imgH) {
          const res = snapNewRect(dg.x0, dg.y0, pt.x - dg.x0, pt.y - dg.y0, [view.imgW, view.imgH], step, e.shiftKey, mi, useRatio);
          dg.tempRect = res.rect;
          dg.ratioMatched = res.ratioMatched;
        } else {
          const x1 = Math.max(0, Math.min(view.imgW, dg.x0));
          const y1 = Math.max(0, Math.min(view.imgH, dg.y0));
          const x2 = Math.max(0, Math.min(view.imgW, pt.x));
          const y2 = Math.max(0, Math.min(view.imgH, pt.y));
          dg.tempRect = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
          dg.ratioMatched = null;
        }
        renderOverlaySvg();
        return;
      }

      if (dg.type === "mask") {
        paintMaskAt(pt, dg.strokeKind === "erase", dg.lastPt, dg.strokeKind);
        dg.lastPt = pt;
        return;
      }

      if (dg.type === "rotate" && dg.patch && dg.filters) {
        const [x1, y1, x2, y2] = dg.patch.rect;
        const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
        const deg = ((Math.atan2(pt.y - cy, pt.x - cx) - dg.startAngle) * 180) / Math.PI;
        dg.filters.rot = Math.max(-45, Math.min(45, Math.round((dg.origRot + deg) * 2) / 2));
        const curCand = Store.currentCandidate(dg.patch);
        if (typeof Store.markTransformDraftTouched === "function") {
          Store.markTransformDraftTouched(dg.patch, curCand, ["rot"]);
        } else {
          if (!dg.filters._touched) dg.filters._touched = {};
          dg.filters._touched.rot = true;
        }
        renderCandidateOverlay();
        scheduleMaskPreview();
        renderOverlaySvg();
        Store.emit("filters");
        return;
      }

      if ((dg.type === "move" || dg.type === "resize") && dg.patch) {
        const dx = pt.x - dg.startPt.x;
        const dy = pt.y - dg.startPt.y;
        const step = getActiveSnapStep(e);
        dg.snapStep = step;
        const bounds = [view.imgW, view.imgH];
        let next;
        if (dg.type === "move") {
          next = snapMoveRect(dg.origRect, dx, dy, bounds, step);
          dg.ratioMatched = null;
        } else {
          const mi = activeModelInfo(dg.patch);
          const useRatio = Store.state.prefs.snapRatio !== false;
          const res = snapResizeRect(dg.origRect, dg.handle, dx, dy, bounds, step, e.shiftKey, mi, useRatio);
          next = res.rect;
          dg.ratioMatched = res.ratioMatched;
        }
        dg.patch.rect[0] = next[0]; dg.patch.rect[1] = next[1]; dg.patch.rect[2] = next[2]; dg.patch.rect[3] = next[3];
        dg.moved = true;
        renderOverlaySvg();
        updateFooterInfo(pt);
      }
    });

    const finishPointerDrag = async (e) => {
      if (!view.drag) return;
      const dg = view.drag;
      view.drag = null;
      vp.classList.remove("panning");
      try { vp.releasePointerCapture(e.pointerId); } catch (_) {}

      if (dg.type === "mask") {
        const mp = MP();
        if (mp && Store.state.mask && Store.state.mask.stroke) {
          mp.endStroke(Store.state.mask);
        }
        renderMaskPreview();
        syncMaskUndoButtons();
        updateBrushCursorRing();
        Store.emit("mask-undo");
        return;
      }

      if (dg.type === "pan") {
        updateBrushCursorRing();
        return;
      }

      if (dg.type === "rotate") {
        renderOverlaySvg();
        renderMaskPreview();
        return;
      }

      if (dg.type === "draw-rect" && dg.moved && dg.tempRect) {
        const [x1, y1, x2, y2] = dg.tempRect;
        renderOverlaySvg();
        if (x2 - x1 >= 24 && y2 - y1 >= 24) {
          await Store.addCrop([x1, y1, x2, y2]);
          setTool("select");
        }
        return;
      }

      if ((dg.type === "move" || dg.type === "resize") && dg.moved && dg.patch) {
        const label = dg.type === "move" ? `영역 이동 (${dg.patch.name})` : `영역 크기 조절 (${dg.patch.name})`;
        try {
          await Store.updateCrop(dg.patch.id, { rect: dg.patch.rect.slice() }, label);
        } catch (err) {
          Store.toast(`${label} 실패: ${(err && err.message) || "서버에서 거절했습니다."}`, "err");
          await Store.loadLayout();
          await Store.refreshAll(true);
        }
      }
    };
    vp.addEventListener("pointerup", finishPointerDrag);
    vp.addEventListener("pointercancel", finishPointerDrag);

    // 커서 중심 휠 줌
    vp.addEventListener("wheel", (e) => {
      e.preventDefault();
      zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX, e.clientY);
    }, { passive: false });

    // 분할 비교선 드래그
    const splitLine = $("split-line");
    if (splitLine) {
      let spDrag = false;
      splitLine.addEventListener("pointerdown", (e) => {
        spDrag = true;
        splitLine.setPointerCapture(e.pointerId);
        e.stopPropagation();
      });
      splitLine.addEventListener("pointermove", (e) => {
        if (!spDrag) return;
        const pt = screenToImage(e.clientX, e.clientY);
        Store.state.viewFlags.splitRatio = Math.max(0.02, Math.min(0.98, pt.x / Math.max(1, view.imgW)));
        renderSplitView();
      });
      splitLine.addEventListener("pointerup", () => { spDrag = false; });
    }

    // 툴 레일 아이콘 채우기 & 클릭 바인딩
    const toolIcons = {
      select: ["cursor", "V"],
      rect: ["rectTool", "M"],
      brush: ["brush", "B"],
      eraser: ["eraser", "E"],
      soften: ["soften", "F"],
      pan: ["hand", "H"],
      sheet: ["scissors", "R"],
    };
    document.querySelectorAll(".tool-btn").forEach((b) => {
      const def = toolIcons[b.dataset.tool];
      if (def) {
        b.innerHTML = "";
        b.append(Data.icon(def[0], 16), Data.el("kbd", { text: def[1] }));
      }
      b.addEventListener("click", () => setTool(b.dataset.tool));
    });

    // 줌 버튼
    const zIn = $("btn-zoom-in"), zOut = $("btn-zoom-out"), zFit = $("btn-zoom-fit");
    if (zIn) zIn.addEventListener("click", () => zoomBy(1.2));
    if (zOut) zOut.addEventListener("click", () => zoomBy(1 / 1.2));
    if (zFit) zFit.addEventListener("click", fitToViewport);

    // 브러시 HUD
    const hudSz = $("hud-brush-size"), hudHd = $("hud-brush-hard"), hudFl = $("hud-brush-flow");
    if (hudSz) hudSz.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("hud-brush-size-val").textContent = `${v}px`;
      if (Store.state.brushPrefs) Store.state.brushPrefs.size = v;
      if (Store.state.mask) Store.state.mask.brushSize = v;
      const rtSz = $("rt-brush-size");
      if (rtSz) { rtSz.value = String(v); $("rt-brush-size-val").textContent = `${v}px`; }
      updateBrushCursorRing();
    });
    if (hudHd) hudHd.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("hud-brush-hard-val").textContent = `${v}%`;
      if (Store.state.brushPrefs) Store.state.brushPrefs.hard = v / 100;
      if (Store.state.mask) Store.state.mask.brushHard = v / 100;
      const rtHd = $("rt-brush-hard");
      if (rtHd) { rtHd.value = String(v); $("rt-brush-hard-val").textContent = `${v}%`; }
    });
    if (hudFl) hudFl.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("hud-brush-flow-val").textContent = `${v}%`;
      if (Store.state.brushPrefs) Store.state.brushPrefs.flow = v / 100;
      if (Store.state.mask) Store.state.mask.brushFlow = v / 100;
      const rtFl = $("rt-brush-flow");
      if (rtFl) { rtFl.value = String(v); $("rt-brush-flow-val").textContent = `${v}%`; }
    });
    const hudMaskView = $("btn-hud-mask-view");
    if (hudMaskView) hudMaskView.addEventListener("click", () => cycleMaskViewMode());
    document.querySelectorAll("[data-mask-flag]").forEach((btn) => {
      btn.addEventListener("click", () => toggleMaskCompareFlag(btn.dataset.maskFlag));
    });
    const hudUndo = $("btn-hud-mask-undo");
    if (hudUndo) hudUndo.addEventListener("click", () => { if (Store.undoMaskStroke) Store.undoMaskStroke(); });
    const hudRedo = $("btn-hud-mask-redo");
    if (hudRedo) hudRedo.addEventListener("click", () => { if (Store.redoMaskStroke) Store.redoMaskStroke(); });
    const hudSave = $("btn-hud-save-mask");
    if (hudSave) hudSave.addEventListener("click", () => Store.saveMaskSession());
    const hudDone = $("btn-hud-done-mask");
    if (hudDone) hudDone.addEventListener("click", () => setTool("select"));

    // 라이브 후보 프리뷰 즉시 채택 버튼 (#C07-4 · #C21-6: 다중 채택 보존 + 연속 클릭 중복 잠금)
    const livePick = $("btn-live-pick");
    if (livePick) livePick.addEventListener("click", async () => {
      const patch = Store.primaryPatch();
      const cand = Store.currentCandidate(patch);
      if (!patch || !patch.target || !cand) return;
      if (Store.isPickBusy(patch.id, patch.target.tid, cand.key)) return;
      livePick.disabled = true;
      try {
        await Store.pickCandidateGuarded({
          crop_id: patch.id,
          tid: patch.target.tid,
          key: cand.key,
          mode: "add",
          successToast: `${patch.name}에 후보 #${cand.n || 1}을 확정 적용했습니다 ★`,
        });
      } finally {
        livePick.disabled = false;
      }
    });

    // 플로팅 바 컨트롤 바인딩 (BL-60 ①②: 화풍 추출/저장 잠금 · 지시문 포커스 시점 seen 고정)
    let focusedFbInstPatchId = null;
    const isStyleBusy = () => !!(Store.state.projectStyle && (Store.state.projectStyle.saving || Store.state.projectStyle.describing));
    const fbInp = $("fb-instruction");
    if (fbInp) {
      fbInp.addEventListener("focus", () => {
        const p = Store.primaryPatch();
        if (p && p.meta) {
          focusedFbInstPatchId = p.id;
          if (typeof Store.captureFieldFocusSeen === "function") Store.captureFieldFocusSeen(p.meta, "instruction");
        }
      });
      fbInp.addEventListener("blur", () => {
        const target = (focusedFbInstPatchId && Store.getPatch(focusedFbInstPatchId)) || Store.primaryPatch();
        focusedFbInstPatchId = null;
        if (target && target.meta) {
          if (typeof Store.releaseFieldFocusSeen === "function") Store.releaseFieldFocusSeen(target.meta, "instruction");
          const dirtyInst = !!((target.meta.dirtyFields && target.meta.dirtyFields.instruction)
            || (target.meta.dirtySpec && (!target.meta.dirtyFields || (!target.meta.dirtyFields.purpose && !target.meta.dirtyFields.aiAuto))));
          if (!dirtyInst && target.id === Store.state.primaryId) {
            const isMulti = Store.selectedPatches().length > 1;
            fbInp.value = isMulti ? "" : (target.meta.user_instruction_ko || "");
          }
        }
      });
      fbInp.addEventListener("input", (e) => {
        if (Store.state.runFlowBusy || Store.state.assistBusy) return;
        const p = Store.primaryPatch();
        if (!p) return;
        p.meta.user_instruction_ko = e.target.value;
        Store.markFieldDirty(p.meta, "instruction");
        const rt = $("inp-instruction");
        if (rt && document.activeElement !== rt) rt.value = e.target.value;
        if (window.DPV2Inspector && typeof window.DPV2Inspector.renderRefLimitBanner === "function") {
          const sel = Store.selectedPatches();
          window.DPV2Inspector.renderRefLimitBanner(p, sel, sel.length > 1);
        }
      });
    }
    const fbAi = $("fb-ai-btn");
    if (fbAi) fbAi.addEventListener("click", () => {
      if (Store.state.runFlowBusy || Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy || isStyleBusy()) return;
      if (window.DPV2Inspector) window.DPV2Inspector.runAssistForSelection();
    });
    const fbModel = $("fb-model-btn");
    if (fbModel) fbModel.addEventListener("click", (e) => {
      if (Store.state.runFlowBusy || Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy) return;
      if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) return;
      if (window.DPV2Inspector) window.DPV2Inspector.openModelPopover(e.currentTarget);
    });
    const fbRun = $("fb-run-btn");
    if (fbRun) fbRun.addEventListener("click", () => {
      if (Store.state.runFlowBusy || Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy || isStyleBusy()) return;
      if (window.DPV2Inspector) window.DPV2Inspector.runSelectedGeneration(true);
    });
    const fbCmp = $("fb-compare-btn");
    if (fbCmp) fbCmp.addEventListener("click", () => window.DPV2Overlays && window.DPV2Overlays.openCompareOverlay());
    const fbRatio = $("fb-ratio-btn");
    if (fbRatio) fbRatio.addEventListener("click", async () => {
      const p = Store.primaryPatch();
      if (!p) return;
      await fitPatchToModelRatio(p.id);
    });
    const fbLock = $("fb-lock-btn");
    if (fbLock) fbLock.addEventListener("click", async () => {
      const p = Store.primaryPatch();
      if (!p) return;
      await Store.updateCrop(p.id, { locked: !p.locked }, p.locked ? `잠금 해제 (${p.name})` : `잠금 (${p.name})`);
    });
    const fbDel = $("fb-del-btn");
    if (fbDel) fbDel.addEventListener("click", async () => {
      const p = Store.primaryPatch();
      if (!p) return;
      const ok = await Data.askDialogConfirm(`"${p.name}" 수정 영역을 삭제할까요?`, { ok: "삭제", cancel: "취소", danger: true });
      if (ok) await Store.deleteCrop(p.id);
    });
    const fbDesel = $("fb-deselect-btn");
    if (fbDesel) fbDesel.addEventListener("click", () => Store.clearSelection());

    // 플로팅 바에 레퍼런스 드롭 허용
    const fb = $("floating-bar");
    if (fb) {
      fb.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("text/dps-ref-file")) {
          e.preventDefault();
          fb.classList.add("drop-hover");
        }
      });
      fb.addEventListener("dragleave", () => fb.classList.remove("drop-hover"));
      fb.addEventListener("drop", async (e) => {
        fb.classList.remove("drop-hover");
        const refName = e.dataTransfer?.getData("text/dps-ref-file");
        const p = Store.primaryPatch();
        if (refName && p && window.DPV2Inspector) {
          e.preventDefault();
          await window.DPV2Inspector.linkRefToPatches(refName, Store.selectedPatches());
        }
      });
    }

    // 바깥 어둡게 슬라이더
    const dimSlider = $("input-focus-dim");
    if (dimSlider) {
      dimSlider.addEventListener("input", (e) => {
        const val = Number(e.target.value);
        Store.savePrefs({ focusDimAlpha: val });
        renderOverlaySvg();
      });
    }

    // 격자 · 비율 스냅 설정 팝오버 (1px / 16px / 32px / 64px / 128px + 모델 지정 비율 자동 스냅)
    const renderSnapPopover = () => {
      const listEl = $("snap-step-list");
      const curStep = getActiveSnapStep();
      if (listEl) {
        listEl.innerHTML = "";
        for (const item of Data.SNAP_STEPS) {
          const isOn = curStep === item.val;
          listEl.append(Data.el("button", {
            type: "button",
            className: "sp-item" + (isOn ? " on" : ""),
            onClick: (e) => {
              e.stopPropagation();
              Store.savePrefs({ snapStep: item.val, snapGrid: item.val > 1 });
              updateSnapButton();
              renderSnapPopover();
              Store.toast(item.val <= 1
                ? "격자 스냅: 1px 자유 조절"
                : `격자 스냅: ${item.val}px 배수 (${item.tag})`);
            },
          },
            Data.el("div", { className: "sp-item-main" },
              Data.el("strong", { text: item.label }),
              Data.el("small", { text: item.desc }),
            ),
            Data.el("span", { className: "sp-tag", text: item.tag }),
          ));
        }
      }
      const chkRatio = $("chk-snap-ratio");
      if (chkRatio) chkRatio.checked = Store.state.prefs.snapRatio !== false;
      const hint = $("snap-ratio-hint");
      if (hint) {
        const mi = activeModelInfo();
        const hasRatios = !!(mi && Array.isArray(mi.ratios) && mi.ratios.length);
        hint.textContent = hasRatios
          ? `현재 모델(${mi.shortName}) 지원 비율 ${mi.ratios.length}종에 자동 흡착`
          : "나노바나나 등 지정 비율 모델 선택 시 허용 비율(1% 오차)로 자동 흡착";
      }
    };

    const updateSnapButton = () => {
      const btn = $("btn-toggle-snap");
      if (!btn) return;
      const step = getActiveSnapStep();
      const mi = activeModelInfo();
      const hasRatios = !!(mi && Array.isArray(mi.ratios) && mi.ratios.length);
      const ratioOn = hasRatios && Store.state.prefs.snapRatio !== false && step > 1;
      btn.classList.toggle("on", step > 1);
      btn.innerHTML = "";
      const txt = step <= 1
        ? "1px 자유 ▾"
        : (ratioOn ? `스냅 ${step}px·비율 ▾` : `스냅 ${step}px ▾`);
      btn.append(Data.icon("gridSnap", 12), txt);
    };

    const positionSnapPopover = () => {
      const pop = $("snap-popover"), btn = $("btn-toggle-snap");
      if (!pop || !btn) return;
      const r = btn.getBoundingClientRect();
      const pr = pop.getBoundingClientRect();
      const pw = pr.width || 276, ph = pr.height || 290;
      const left = Math.max(12, Math.min(window.innerWidth - pw - 12, r.right - pw));
      const top = Math.max(54, r.top - ph - 8);
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(top)}px`;
    };

    const snapBtn = $("btn-toggle-snap");
    const snapPop = $("snap-popover");
    if (snapBtn && snapPop) {
      updateSnapButton();
      snapBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const willOpen = snapPop.classList.contains("hidden");
        snapPop.classList.toggle("hidden", !willOpen);
        if (willOpen) {
          renderSnapPopover();
          positionSnapPopover();
          requestAnimationFrame(positionSnapPopover);
        }
      });
      const chkRatio = $("chk-snap-ratio");
      if (chkRatio) chkRatio.addEventListener("change", (e) => {
        Store.savePrefs({ snapRatio: e.target.checked });
        updateSnapButton();
        renderSnapPopover();
      });
      snapPop.addEventListener("click", (e) => e.stopPropagation());
      document.addEventListener("click", (e) => {
        if (!snapPop.classList.contains("hidden") && !snapPop.contains(e.target) && !snapBtn.contains(e.target)) {
          snapPop.classList.add("hidden");
        }
      });
    }

    // 리사이즈 대응
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => {
        if (view.imgW && view.imgH) applyTransform();
      }).observe(vp);
    }

    Store.subscribe((reason) => {
      if (reason === "state") {
        syncMaskViewWithSelection();
        syncCanvasImages();
        updateSnapButton();
        if (needsAutoMaskPreview()) ensureMaskSessionForPreview();
      } else if (reason === "selection" || reason === "prefs" || reason === "filters") {
        renderOverlaySvg();
        renderCandidateOverlay();
        renderSplitView();
        renderFloatingBar();
        updateFooterInfo();
        updateSnapButton();
        if (snapPop && !snapPop.classList.contains("hidden")) renderSnapPopover();
        if (reason === "filters") {
          scheduleMaskPreview();
        } else if (reason === "selection") {
          view.brushOffNotifiedKey = "";
          syncMaskViewWithSelection();
          if (needsAutoMaskPreview()) {
            ensureMaskSessionForPreview();
          }
          syncMaskViewButtons();
          syncMaskUndoButtons();
          renderMaskPreview();
          updateBrushCursorRing();
        }
      } else if (reason === "mask") {
        view.maskPreviewCache = null;
        view.maskCanvasState = null;
        view.warpCache = null;
        renderCandidateOverlay();
        renderMaskPreview();
        renderOverlaySvg();
        syncMaskViewButtons();
        syncMaskUndoButtons();
        updateBrushCursorRing();
      } else if (reason === "mask-stack") {
        view.maskPreviewCache = null;
        view.maskCanvasState = null;
        view.warpCache = null;
        renderCandidateOverlay();
        renderMaskPreview();
        renderOverlaySvg();
        syncMaskViewButtons();
      } else if (reason === "mask-switch-done") {
        syncMaskViewWithSelection();
        if (needsAutoMaskPreview()) ensureMaskSessionForPreview();
        syncMaskViewButtons();
        syncMaskUndoButtons();
        renderMaskPreview();
        renderOverlaySvg();
        updateBrushCursorRing();
      } else if (reason === "mask-view") {
        syncMaskViewButtons();
        renderCandidateOverlay();
        renderMaskPreview();
        renderOverlaySvg();
      } else if (reason === "mask-undo") {
        syncMaskUndoButtons();
      } else if (reason === "tool") {
        syncToolButtons();
        updateBrushCursorRing();
      } else if (reason === "style") {
        // BL-60 ①: 화풍 추출·저장 시작/종료 시 플로팅 바의 [생성]·[AI 작성] 잠금 상태를 즉시 동기화한다
        renderFloatingBar();
      }
    });
    syncToolButtons();
    syncMaskViewButtons();
    syncMaskUndoButtons();
  }

  // 화살표 키 미세 이동 (현재 snapStep 연동 · Ctrl 1px · #C08-8 패치별 독립 디바운스 · #C11-5① 이동 전 원본 좌표 보존)
  const nudgeTimers = new Map();
  const nudgeOriginals = new Map();
  function nudgeSelectedPatch(dx, dy, stepOrSnap = 16) {
    const selList = Store.selectedPatches();
    if (selList.length !== 1) return false;
    const p = selList[0];
    if (!p || p.locked || p.isFull || !view.imgW || !view.imgH) return false;
    const step = typeof stepOrSnap === "number" ? stepOrSnap : (stepOrSnap ? getActiveSnapStep() : 1);
    const bounds = [view.imgW, view.imgH];
    const next = snapMoveRect(p.rect, dx, dy, bounds, step);
    if (next.every((v, i) => v === p.rect[i])) return true;
    const id = p.id, name = p.name;
    if (!nudgeOriginals.has(id)) {
      nudgeOriginals.set(id, p.rect.slice());
    }
    p.rect[0] = next[0]; p.rect[1] = next[1]; p.rect[2] = next[2]; p.rect[3] = next[3];
    renderOverlaySvg();
    updateFooterInfo();
    const rectCopy = next.slice();
    const prevTimer = nudgeTimers.get(id);
    if (prevTimer) clearTimeout(prevTimer);
    nudgeTimers.set(id, setTimeout(() => {
      nudgeTimers.delete(id);
      const origRect = nudgeOriginals.get(id);
      nudgeOriginals.delete(id);
      Store.updateCrop(id, { rect: rectCopy }, `영역 이동 (${name})`, false, origRect ? { rect: origRect } : null)
        .catch(async (err) => {
          // #C13-8②: 서버에서 이동이 거절되면 화면 좌표를 서버 값으로 복원한다
          Store.toast(`영역 이동 실패: ${(err && err.message) || "서버에서 이동을 거절했습니다."}`, "err");
          await Store.loadLayout();
          await Store.refreshAll(true);
        });
    }, 280));
    return true;
  }

  return {
    view,
    resolveCandidateOverlay,
    applyMaskStackPreview,
    applyMaskStackPreviewRegion,
    resolveEffectiveMask,
    isBrushTool,
    fitToViewport,
    zoomBy,
    setTool,
    syncToolButtons,
    setMaskViewMode,
    toggleRedMaskOverlay,
    cycleMaskViewMode,
    toggleMaskCompareFlag,
    setMaskOrigHeld,
    setShiftDown,
    nudgeBrush,
    syncMaskViewButtons,
    syncMaskUndoButtons,
    ensureMaskSessionForPreview,
    updateBrushCursorRing,
    getBaseImage,
    syncCanvasImages,
    renderOverlaySvg,
    renderSplitView,
    renderCandidateOverlay,
    renderMaskPreview,
    scheduleMaskPreview,
    paintMaskAt,
    renderFloatingBar,
    nudgeSelectedPatch,
    snapResizeRect,
    snapNewRect,
    fitPatchToModelRatio,
    getActiveSnapStep,
    bindEvents,
  };
})();
