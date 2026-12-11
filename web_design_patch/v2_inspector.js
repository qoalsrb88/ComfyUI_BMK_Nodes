// BMK Design Patch Studio v2 — 좌측 동시 도크(레이어+보관함) · 스플리터/드래그 도킹 · 우측 3탭 인스펙터 · 2열 모델 가이드 · 실행 도크.
"use strict";

window.DPV2Inspector = (() => {
  const Data = window.DPV2Data;
  const Api = window.DPV2Api;
  const Store = window.DPV2Store;
  const Canvas = window.DPV2Canvas;

  const $ = (id) => document.getElementById(id);
  let popoverAnchor = null;
  let refRolePopoverAnchor = null;
  let refRolePopoverFile = "";
  let refRolePopoverScope = ""; // "vault" | "attached"
  let refRolePopoverPatchId = "";
  let refRolePopoverOpenedAt = 0;
  let groupApplyPopoverAnchor = null;
  let groupApplyPopoverId = "";
  let groupApplyPopoverOpenedAt = 0;
  let draggedPatchId = null;
  let lastAutoOpenRawKey = "";
  const expandedFailureMoreKeys = new Set();
  let lastRenderedFailureIds = [];
  let lastRetryMismatchSig = "";
  let useStyleBusy = false;
  let fullAddBusy = false;
  let focusedInstPatchId = null;
  let focusedRawPatchId = null;

  // BL-71 (#C113 §15.4 2절 · 민규 확정 1-A·3-A): 사유 코드 없이 서버 고정 문구 기준으로 _project.json 읽기 불가 막힘을 판정한다
  const PROJECT_STYLE_UNREADABLE_PREFIX = "프로젝트 설정 파일(_project.json)을 읽지 못해";

  function isProjectStyleUnreadableSpec(patch) {
    if (!patch || !patch.meta) return false;
    const m = patch.meta;
    if (m.needsApplyForSpec || m.specState !== "blocked") return false;
    const why = String(m.specWhy || "").trim();
    return !!why && why.includes(PROJECT_STYLE_UNREADABLE_PREFIX);
  }

  // Wave 2-A·2-C (#C103 · D780 · D781 · Codex #A15-4 · BL-72 ①): 전체 화면 편집 빈 지시문 판정 · 단독 추출 불변 표지(solo:true) RMBG CTA 판정
  // 이전 AI 작성본(promptSource === "assist")이 body_en 에 남아 있어도 한국어 지시문을 비우면 서버가 stale/blocked 및 400 no_instruction 처리하므로
  // 수동 원문(promptSource === "manual") 또는 사용자가 직접 편집 중인 원문(rawDirty)만 유효한 직접 입력 원문으로 인정하되,
  // BL-72 ①: 이미 저장된 전체 화면 영역이 미수정 상태에서 서버 판정 state === "body" + 유효 작성본을 가진 경우는 생성 진행을 허용한다.
  function hasFullManualRaw(patch) {
    if (!patch || !patch.meta) return false;
    const m = patch.meta;
    const raw = String(m.body_en || "").trim();
    if (!raw) return false;
    return m.promptSource === "manual" || !!m.rawDirty || !!(m.dirtyFields && m.dirtyFields.raw);
  }

  function hasFullServerBody(patch) {
    if (!patch || !patch.meta) return false;
    const m = patch.meta;
    if (m.needsApplyForSpec || !m.specLoaded || m.specState !== "body") return false;
    if (m.dirtySpec || m.rawDirty) return false;
    const df = m.dirtyFields;
    if (df && (df.instruction || df.purpose || df.aiAuto || df.raw)) return false;
    return !!(String(m.body_en || "").trim() || String(m.prompt_en || "").trim());
  }

  function isFullEmptyInstruction(patch) {
    if (!patch || !patch.isFull || !patch.meta) return false;
    if (isProjectStyleUnreadableSpec(patch)) return false;
    const inst = String(patch.meta.user_instruction_ko || "").trim();
    if (inst) return false;
    if (hasFullManualRaw(patch)) return false;
    return !hasFullServerBody(patch);
  }

  function isFullMissingInstForAssist(patch) {
    if (!patch || !patch.isFull || !patch.meta) return false;
    if (isProjectStyleUnreadableSpec(patch)) return false;
    const inst = String(patch.meta.user_instruction_ko || "").trim();
    if (inst) return false;
    // bmk_design_patch_assist.py:399 — correct·add 목적은 body_en 유무와 무관하게 한국어 지시문이 비면 400 no_instruction
    if (patch.meta.purpose === "correct" || patch.meta.purpose === "add") return true;
    return patch.meta.specState === "blocked" && !hasFullManualRaw(patch);
  }

  function focusFullInstructionInput(patch, opts = {}) {
    if (!patch) return;
    if (Store.state.primaryId !== patch.id || Store.state.selectedIds.size > 1) {
      Store.selectPatch(patch.id);
    }
    if (Store.state.rightTab !== "instruct") {
      setActiveTab("instruct");
    }
    if (!opts.preferInstruction && patch.meta && !patch.meta.aiAuto) {
      const det = $("raw-prompt-details");
      if (det) det.open = true;
      const rawEl = $("inp-raw-prompt");
      if (rawEl && typeof rawEl.focus === "function") {
        rawEl.focus();
        pulseCard("#prompt-card");
        return;
      }
    }
    const instEl = $("inp-instruction");
    if (instEl && typeof instEl.focus === "function") instEl.focus();
    pulseCard("#prompt-card");
  }

  function isCandidateBgRemovalApplied(cand) {
    if (!cand || typeof cand !== "object") return false;
    if (cand.post && cand.post.on === true && cand.post.tool === "bg_removal") return true;
    const candView = Store.getPostprocessCand(cand.key);
    if (candView && candView.post && candView.post.on === true && candView.post.tool === "bg_removal") return true;
    return false;
  }

  function getSoloRmbgCtaTarget(patch, activeCand, allowFallbackPicked = false) {
    if (!patch) return null;
    // BL-72 ③: v2_full_edit 기능이 꺼져 있으면 solo:true 채택 후보의 배경 제거 CTA 버튼을 노출하지 않는다
    if (!Api.can("v2_full_edit") || !Api.can("v2_postprocess")) return null;
    let cand = activeCand || null;
    if ((!cand || !Store.isCandidatePicked(patch, cand)) && allowFallbackPicked && Array.isArray(patch.candidates)) {
      cand = patch.candidates.find((c) => Store.isCandidatePicked(patch, c)) || null;
    }
    if (!cand) return null;
    // #C78 §9-2 · §12.2 6번: 반드시 GET /state 후보 줄의 불변 표지 solo === true 로만 판정(스펙 purpose 미참조)
    if (cand.solo !== true) return null;
    if (!Store.isCandidatePicked(patch, cand)) return null;
    if (isCandidateBgRemovalApplied(cand)) return null;
    return cand;
  }

  function renderSoloRmbgCta(hostEl, patch, activeCand, btnId, allowFallbackPicked = false) {
    if (!hostEl) return;
    const targetCand = getSoloRmbgCtaTarget(patch, activeCand, allowFallbackPicked);
    if (!targetCand) {
      hostEl.classList.add("hidden");
      hostEl.innerHTML = "";
      return;
    }
    hostEl.classList.remove("hidden");
    hostEl.innerHTML = "";
    const pp = Store.state.postprocess || {};
    const flowBusy = !!(
      Store.state.runFlowBusy
      || Store.state.assistBusy
      || Store.state.freeApplyBusy
      || Store.state.cropGenBusy
      || Store.state.pipelineSettingsBusy
      || (Store.state.S && Store.state.S.running)
    );
    const ppBusy = !!(pp.busy || pp.submitting || pp.running);
    const candView = Store.getPostprocessCand(targetCand.key);
    const bgCan = (candView && candView.can && candView.can.bg_removal) || null;
    const blockedWhy = (bgCan && bgCan.ok === false && bgCan.why) ? String(bgCan.why) : "";
    const btnText = pp.submitting
      ? "승인 확인 중…"
      : (pp.running ? "배경 제거 진행 중…" : "배경 제거 (RMBG 2.0) 실행");
    hostEl.append(
      Data.el("div", { className: "solo-rmbg-head" },
        Data.el("span", { className: "block-label", text: "★ 단독 추출 후보 → 배경 제거 직결" }),
        Data.el("span", { className: "solo-rmbg-pill", text: "RMBG 2.0" }),
      ),
      blockedWhy
        ? Data.el("div", { className: "solo-rmbg-warn", text: `${blockedWhy} (Seedream 5.5 · 4K 또는 GPT 2.6 사용 권장)` })
        : Data.el("div", { className: "solo-rmbg-desc", text: "단색 배경을 투명 알파로 분리합니다 (배경 제거 활성 시 자동 마스크 자동 제외)" }),
      Data.el("button", {
        type: "button",
        id: btnId,
        className: "btn-solo-rmbg",
        text: btnText,
        disabled: !!(ppBusy || flowBusy || blockedWhy),
        title: blockedWhy || "Forge 사용량이 잡힙니다 — 기존 후보정 승인 상자를 거쳐 실행합니다",
        onClick: () => {
          Store.runPostprocess({
            tool: "bg_removal",
            keys: [targetCand.key],
            opts: { mask_offset: 0, mask_blur: 0 },
          });
        },
      }),
    );
  }

  function syncFullEditHeaderButton(patches) {
    const canFull = Api.can("v2_full_edit");
    const addRectBtn = $("btn-add-rect");
    let fullBtn = $("btn-add-full");
    if (!canFull) {
      if (fullBtn) {
        if (typeof fullBtn.remove === "function") fullBtn.remove();
        else if (fullBtn.parentNode && typeof fullBtn.parentNode.removeChild === "function") fullBtn.parentNode.removeChild(fullBtn);
        if (fullBtn.classList) fullBtn.classList.add("hidden");
      }
      return;
    }
    if (!fullBtn && addRectBtn && addRectBtn.parentNode) {
      fullBtn = Data.el("button", {
        type: "button",
        id: "btn-add-full",
        className: "mini-btn full-edit-btn",
        text: "+ 전체 편집",
      });
      addRectBtn.parentNode.append(fullBtn);
    }
    if (!fullBtn) return;
    if (fullBtn.classList) fullBtn.classList.remove("hidden");
    if (!fullBtn.dataset.boundFullAdd) {
      fullBtn.dataset.boundFullAdd = "1";
      fullBtn.addEventListener("click", async () => {
        if (!Api.can("v2_full_edit") || fullAddBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
        const curPatches = Store.getPatches();
        if (curPatches.some((x) => x.isFull)) {
          Store.toast("이미 전체 화면 편집 영역이 추가되어 있습니다 (프로젝트당 최대 1개).");
          renderPatchList();
          return;
        }
        const doAddCurrentFull = async () => {
          if (fullAddBusy) return;
          fullAddBusy = true;
          renderPatchList();
          try {
            const res = await Store.addFullCrop();
            if (res && res.ok) {
              Store.toast("전체 화면 편집 영역을 추가했습니다 — 수정 지시문을 입력해 주세요.", "ok");
            }
          } catch (err) {
            Store.toast(`전체 화면 영역 추가 실패: ${(err && err.message) || "요청 실패"}`, "err");
          } finally {
            fullAddBusy = false;
            renderPatchList();
          }
        };
        // Wave 2-B (#C106 §13.2 3번 · D757 · D781): v2_psd_reimport && v2_full_edit 동시 ON + 로컬 ★ ≥ 1 일 때만 2선택 모달
        const localPickedCount = curPatches.filter((x) => x && !x.isFull && x.anyPicked).length;
        if (Api.can("v2_psd_reimport") && localPickedCount > 0
            && window.DPV2Reimport && typeof window.DPV2Reimport.openFullEditChoiceModal === "function") {
          window.DPV2Reimport.openFullEditChoiceModal({
            localPickedCount,
            onAddCurrent: () => { doAddCurrentFull(); },
          });
          return;
        }
        await doAddCurrentFull();
      });
    }
    const hasFull = Array.isArray(patches) && patches.some((x) => x.isFull);
    const locked = !!(hasFull || fullAddBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy);
    fullBtn.disabled = locked;
    fullBtn.textContent = fullAddBusy ? "추가 중…" : "+ 전체 편집";
    fullBtn.title = hasFull
      ? "이미 전체 화면 편집 영역이 추가되어 있습니다 (프로젝트당 최대 1개)"
      : "전체 캔버스 [0, 0, W, H] 광원·무드 통합 편집 영역을 추가합니다";
  }

  // Wave 1-B (#C99 · D745 · BL-60 ②): 프로젝트 화풍 바 로컬 편집 상태 (409 stale·폴링 재조회 시 미저장 입력 보호)
  const styleEditor = {
    lastRoot: "",
    expanded: false,
    mode: "", // "" | "extract" | "edit"
    dirty: false,
    editBaseSeen: null, // Codex #1: 편집 시작 시점의 서버 seen 고정 (폴링 뒤 다른 창 저장분 무확인 덮어쓰기 차단)
    focusBaseSeen: null, // BL-60 ②: 포커스 시점(화면에 실제로 보고 있던 판)의 서버 seen 고정
    draftEn: "",
    draftKo: "",
    alertMsg: "",
    alertKind: "",
    staleConflict: false,
    selectedRef: "",
  };

  function getStyleBusyInfo() {
    const ps = Store.state.projectStyle || {};
    if (ps.describing) return { busy: true, describing: true, saving: false };
    if (ps.saving) return { busy: true, describing: false, saving: true };
    return { busy: false, describing: false, saving: false };
  }

  function syncStyleEditorRoot() {
    const curRoot = Store.state.root || "";
    if (styleEditor.lastRoot !== curRoot) {
      styleEditor.lastRoot = curRoot;
      styleEditor.expanded = false;
      styleEditor.mode = "";
      styleEditor.dirty = false;
      styleEditor.editBaseSeen = null;
      styleEditor.focusBaseSeen = null;
      styleEditor.draftEn = "";
      styleEditor.draftKo = "";
      styleEditor.alertMsg = "";
      styleEditor.alertKind = "";
      styleEditor.staleConflict = false;
      styleEditor.selectedRef = "";
    }
  }

  // BL-60 ②: 화풍 영문·한국어 요약 입력 칸에 포커스를 둔 시점의 서버 seen 을 고정한다.
  // 포커스 중 폴링으로 다른 창 저장분이 도착해도 입력 칸 DOM 은 갱신되지 않으므로, 첫 입력 시점의 최신 seen 이 아닌
  // 포커스 당시 판으로 editBaseSeen 을 고정해 무확인 덮어쓰기를 차단한다.
  function captureStyleFocusSeen() {
    syncStyleEditorRoot();
    if (styleEditor.dirty || styleEditor.focusBaseSeen) return;
    const ps = Store.state.projectStyle || {};
    if (ps.loaded || ps.attemptedOnce) {
      const seen = (typeof ps.seen === "string" && ps.seen)
        ? ps.seen
        : ((typeof ps.lastLoadedSeen === "string" && ps.lastLoadedSeen) ? ps.lastLoadedSeen : "null");
      styleEditor.focusBaseSeen = seen;
    } else {
      styleEditor.focusBaseSeen = "null";
    }
  }

  // Codex #1 · #3 · BL-60 ②: 첫 입력 시점의 화면 두 값(영문·한국어 요약)과 포커스(또는 편집 시작) 시점의 서버 기준 seen 을 함께 고정한다
  function beginStyleDraftEdit(field, value) {
    syncStyleEditorRoot();
    const ps = Store.state.projectStyle || {};
    let justBegan = false;
    if (!styleEditor.dirty) {
      justBegan = true;
      const enInp = $("inp-ps-note-en");
      const koInp = $("inp-ps-summary-ko");
      styleEditor.draftEn = enInp ? enInp.value : (ps.style_note_en || "");
      styleEditor.draftKo = koInp ? koInp.value : (ps.summary_ko || "");
      const baseSeen = (typeof ps.seen === "string" && ps.seen)
        ? ps.seen
        : ((typeof ps.lastLoadedSeen === "string" && ps.lastLoadedSeen) ? ps.lastLoadedSeen : null);
      const fallbackBase = (ps.loaded || ps.attemptedOnce) ? baseSeen : null;
      styleEditor.editBaseSeen = styleEditor.focusBaseSeen || fallbackBase;
      styleEditor.focusBaseSeen = null;
      styleEditor.dirty = true;
    }
    if (field === "en") styleEditor.draftEn = value;
    else if (field === "ko") styleEditor.draftKo = value;
    if (!styleEditor.staleConflict) {
      styleEditor.alertMsg = "";
      styleEditor.alertKind = "";
    }
    // BL-60 ②: 포커스 중 다른 창이 저장해 이미 seen 이 바뀐 상태에서 첫 입력이 시작되면 즉시 충돌 복구 UI 를 표시한다
    if (justBegan && styleEditor.editBaseSeen && ps.loaded
        && typeof ps.seen === "string" && ps.seen && ps.seen !== styleEditor.editBaseSeen) {
      renderProjectStyleCard();
    }
  }

  function hasUnsavedProjectStyleDraft() {
    syncStyleEditorRoot();
    return !!(Api.can("v2_smart_refs") && styleEditor.dirty);
  }

  function pulseCard(sel) {
    const el = document.querySelector(sel);
    if (!el) return;
    el.classList.remove("pulse-flash");
    void el.offsetWidth;
    el.classList.add("pulse-flash");
  }

  function setActiveTab(tab) {
    Store.state.rightTab = tab;
    document.querySelectorAll(".itab").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
    const p1 = $("pane-instruct"), p2 = $("pane-compare"), p3 = $("pane-retouch");
    if (p1) p1.classList.toggle("hidden", tab !== "instruct");
    if (p2) p2.classList.toggle("hidden", tab !== "compare");
    if (p3) p3.classList.toggle("hidden", tab !== "retouch");
    if (tab === "retouch") {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (p && cand && Store.isCandidatePicked(p, cand)) {
        const entry = Store.getMaskStackState(cand.key);
        const alreadyLoaded = !!(entry && entry.loaded && !entry.error);
        Store.loadMaskStack(p.id, cand.key, false);
        // loadMaskStack 이 새 조회를 수행하면 그 신선한 info 로 자동 세션을 연다.
        // 이미 로드된 캐시가 있고 세션이 닫혀 있으면 오래된 lastInfo 대신 최신 GET /mask 로 재확인한다(3층 PNG 는 sig 일치 시 재사용).
        if ((!Store.state.mask || Store.state.mask.key !== cand.key)
            && (alreadyLoaded || !Api.can("v2_mask_stack"))
            && Canvas && typeof Canvas.ensureMaskSessionForPreview === "function") {
          Canvas.ensureMaskSessionForPreview(p, cand, { silent: true });
        }
      }
      if (Api.can("v2_postprocess")) {
        Store.loadPostprocess(false);
      }
    }
    renderInspector();
  }

  function isRefWriteLocked() {
    return !!(
      Store.state.refWriteBusy
      || Store.state.runFlowBusy
      || Store.state.assistBusy
      || Store.state.freeApplyBusy
    );
  }

  function closeRefRolePopover() {
    const pop = $("ref-role-popover");
    if (pop) pop.classList.add("hidden");
    refRolePopoverAnchor = null;
    refRolePopoverFile = "";
    refRolePopoverScope = "";
    refRolePopoverPatchId = "";
  }

  function closeGroupApplyPopover() {
    const pop = $("ref-group-apply-popover");
    if (pop) pop.classList.add("hidden");
    groupApplyPopoverAnchor = null;
    groupApplyPopoverId = "";
  }

  function openGroupApplyPopover(anchorEl, group) {
    const pop = $("ref-group-apply-popover");
    if (!pop || !Api.can("v2_smart_refs") || !group || !group.id) return;
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return;
    }
    if (!pop.classList.contains("hidden") && groupApplyPopoverAnchor === anchorEl && groupApplyPopoverId === group.id) {
      closeGroupApplyPopover();
      return;
    }
    closeRefRolePopover();
    groupApplyPopoverAnchor = anchorEl;
    groupApplyPopoverId = group.id;
    groupApplyPopoverOpenedAt = Date.now();
    const selCount = Store.selectedPatches().length;
    pop.innerHTML = "";
    pop.append(
      Data.el("div", { className: "rrp-head" },
        Data.el("span", { className: "rrp-file", text: group.name, title: group.name }),
        Data.el("span", { className: "rrp-sub", text: selCount ? `${selCount}개 영역` : "영역 미선택" }),
      ),
      Data.el("button", {
        type: "button",
        className: "rrp-item",
        role: "menuitem",
        disabled: selCount === 0,
        dataset: { groupApplyMode: "append", groupId: group.id },
        onClick: (e) => {
          e.stopPropagation();
          closeGroupApplyPopover();
          applyGroupToSelectedUi(group, "append");
        },
      },
        Data.el("div", { className: "rrp-body" },
          Data.el("div", { className: "rrp-title-row" },
            Data.el("span", { className: "rrp-title", text: "기존 연결에 추가 (기본)" }),
          ),
          Data.el("div", { className: "rrp-desc", text: "현재 연결과 대표는 유지하고 그룹에 없던 파일만 뒤에 붙입니다." }),
        ),
      ),
      Data.el("button", {
        type: "button",
        className: "rrp-item danger",
        role: "menuitem",
        disabled: selCount === 0,
        dataset: { groupApplyMode: "replace", groupId: group.id },
        onClick: (e) => {
          e.stopPropagation();
          closeGroupApplyPopover();
          applyGroupToSelectedUi(group, "replace");
        },
      },
        Data.el("div", { className: "rrp-body" },
          Data.el("div", { className: "rrp-title-row" },
            Data.el("span", { className: "rrp-title", text: "기존 연결 교체…" }),
          ),
          Data.el("div", { className: "rrp-desc", text: "확인 후 선택한 영역의 레퍼런스를 이 그룹 파일로 바꿉니다." }),
        ),
      ),
    );
    pop.classList.remove("hidden");
    positionRefRolePopover(pop, anchorEl);
  }

  function positionRefRolePopover(pop, anchorEl) {
    if (!pop || !anchorEl || typeof anchorEl.getBoundingClientRect !== "function") return;
    const rect = anchorEl.getBoundingClientRect();
    const popW = pop.offsetWidth || 248;
    const popH = pop.offsetHeight || 196;
    const margin = 8;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    let left = rect.left;
    if (left + popW > vw - margin) left = Math.max(margin, rect.right - popW);
    if (left < margin) left = margin;
    let top = rect.bottom + 4;
    if (top + popH > vh - margin && rect.top - popH - 4 >= margin) {
      top = rect.top - popH - 4;
    } else if (top + popH > vh - margin) {
      top = Math.max(margin, vh - popH - margin);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  // Wave 1-A (Q5 확정) · Wave 1-B (D742): 좌측 보관함 · 우측 연결 목록 공용 3선택 역할 팝오버 + 화풍 추출 액션
  function openRefRolePopover(anchorEl, fileName, currentRole, opts = {}) {
    const pop = $("ref-role-popover");
    if (!pop || !Api.can("v2_smart_refs") || !fileName) return;
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 작업이 끝난 뒤 역할을 변경해 주세요.");
      return;
    }
    if (!pop.classList.contains("hidden") && refRolePopoverAnchor === anchorEl && refRolePopoverFile === fileName) {
      closeRefRolePopover();
      return;
    }
    const curRole = Data.normalizeRefRole(currentRole);
    refRolePopoverAnchor = anchorEl;
    refRolePopoverFile = fileName;
    refRolePopoverScope = (opts && opts.scope)
      || (anchorEl && typeof anchorEl.closest === "function" && anchorEl.closest("#attached-refs-list") ? "attached" : "vault");
    refRolePopoverPatchId = refRolePopoverScope === "attached" ? (Store.state.primaryId || "") : "";
    refRolePopoverOpenedAt = Date.now();
    pop.innerHTML = "";
    pop.append(Data.el("div", { className: "rrp-head" },
      Data.el("span", { className: "rrp-file", text: fileName, title: fileName }),
      Data.el("span", { className: "rrp-sub", text: "파일 역할" }),
    ));
    for (const r of Data.REF_ROLES) {
      const isCur = r.id === curRole;
      pop.append(Data.el("button", {
        type: "button",
        className: "rrp-item" + (isCur ? " on" : ""),
        role: "menuitemradio",
        "aria-checked": isCur ? "true" : "false",
        dataset: { refRole: r.id },
        onClick: (e) => {
          e.stopPropagation();
          closeRefRolePopover();
          if (isCur) return;
          changeRefRole(fileName, r.id);
        },
      },
        Data.el("span", { className: `rrp-dot ${r.badgeClass}` }),
        Data.el("div", { className: "rrp-body" },
          Data.el("div", { className: "rrp-title-row" },
            Data.el("span", { className: "rrp-title", text: r.label }),
            isCur ? Data.el("span", { className: "rrp-check", text: "✓" }) : null,
          ),
          Data.el("div", { className: "rrp-desc", text: r.desc }),
        ),
      ));
    }
    if (!opts.missing) {
      const ps = Store.state.projectStyle || {};
      const styleBusy = !!(ps.describing || ps.saving);
      pop.append(
        Data.el("div", { className: "rrp-sep" }),
        Data.el("button", {
          type: "button",
          className: "rrp-style-extract",
          role: "menuitem",
          disabled: styleBusy,
          dataset: { styleExtractFile: fileName },
          title: "이 이미지에서 프로젝트 공통 화풍 문구를 추출합니다 (POST /style/describe)",
          onClick: (e) => {
            e.stopPropagation();
            closeRefRolePopover();
            triggerExtractProjectStyle(fileName, { force: false });
          },
        }, Data.icon("sparkles", 12), Data.el("span", { text: "프로젝트 화풍 추출" })),
      );
    }
    // Wave 1-C (D738): 보관함 파일 보류·삭제 및 연결 파일 보류 액션 (그룹 소속 시 사전 안내 + groups_dropped 토스트)
    if (refRolePopoverScope === "vault" && !opts.missing) {
      const poolList = (Store.state.R && Array.isArray(Store.state.R.pool)) ? Store.state.R.pool : [];
      const poolItem = poolList.find((x) => x && x.name === fileName) || null;
      const canManagePool = !!(poolItem && poolItem.origin === "pool" && !poolItem.outside_edit);
      const lockedTip = !poolItem
        ? "현재 보관함에서 관리할 수 없는 파일입니다."
        : (poolItem.outside_edit
            ? "외부에서 수정된 파일은 보관함에서 보류·삭제할 수 없습니다."
            : "이 프로젝트 보관함이 만든 미연결 파일만 보류·삭제할 수 있습니다.");
      pop.append(
        Data.el("div", { className: "rrp-sep" }),
        Data.el("button", {
          type: "button",
          className: "rrp-manage-btn",
          role: "menuitem",
          disabled: !canManagePool,
          dataset: { poolHoldFile: fileName },
          title: canManagePool ? "이 파일을 _보류 폴더로 옮깁니다 (그룹에서도 빠집니다)" : lockedTip,
          onClick: (e) => {
            e.stopPropagation();
            closeRefRolePopover();
            holdPoolFileUi(fileName);
          },
        }, Data.icon("archive", 12), Data.el("span", { text: "보류 폴더로 이동…" })),
        Data.el("button", {
          type: "button",
          className: "rrp-manage-btn danger",
          role: "menuitem",
          disabled: !canManagePool,
          dataset: { poolDeleteFile: fileName },
          title: canManagePool ? "이 파일을 보관함에서 삭제(휴지통 이동)합니다 (그룹에서도 빠집니다)" : lockedTip,
          onClick: (e) => {
            e.stopPropagation();
            closeRefRolePopover();
            deletePoolFileUi(fileName);
          },
        }, Data.icon("trash", 12), Data.el("span", { text: "보관함에서 삭제…" })),
      );
    } else if (refRolePopoverScope === "attached" && !opts.missing && refRolePopoverPatchId) {
      const targetPatch = Store.getPatch(refRolePopoverPatchId);
      if (targetPatch) {
        pop.append(
          Data.el("div", { className: "rrp-sep" }),
          Data.el("button", {
            type: "button",
            className: "rrp-manage-btn",
            role: "menuitem",
            dataset: { linkHoldFile: fileName },
            title: "이 파일을 _보류 폴더로 옮깁니다 (영역 연결과 그룹에서도 빠집니다)",
            onClick: (e) => {
              e.stopPropagation();
              closeRefRolePopover();
              holdLinkedRefForPatch(targetPatch, fileName);
            },
          }, Data.icon("archive", 12), Data.el("span", { text: "이 파일 보류로 이동…" })),
        );
      }
    }
    pop.classList.remove("hidden");
    positionRefRolePopover(pop, anchorEl);
  }

  // Wave 1-A (D717 · #C94 §12.2 3절 · Q6 확정):
  // 파일 역할 저장(POST /refs/pool set_role) 후 비-기본 역할(style/pose_guide)이면
  // 해당 파일이 연결돼 있고 2장 이상인 모든 영역의 send_all 을 rev 이어 쓰기로 자동 활성화한다.
  async function changeRefRole(fileName, nextRole) {
    if (!Api.can("v2_smart_refs") || !fileName) return;
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 작업이 끝난 뒤 역할을 변경해 주세요.");
      return;
    }
    const roleId = Data.normalizeRefRole(nextRole);
    const roleMeta = Data.refRoleInfo(roleId);
    const doWrite = async () => {
      let rev = Store.state.R ? (Store.state.R.rev ?? null) : null;
      let roleSaved = false;
      let autoEnabledCount = 0;
      let roleErr = null;
      let autoErr = null;
      let roleRes = null;
      try {
        roleRes = await Api.setRefRole(Store.state.root, rev, fileName, roleId);
        if (roleRes && roleRes.unsupported) {
          return { unsupported: true, error: roleRes.error, roleSaved: false, autoEnabledCount: 0, roleErr: null, autoErr: null, roleRes };
        }
        roleSaved = true;
        if (roleRes && Object.prototype.hasOwnProperty.call(roleRes, "rev")) {
          rev = roleRes.rev;
          if (Store.state.R) Store.state.R.rev = rev;
        }
      } catch (e) {
        roleErr = e;
        return { unsupported: false, roleSaved: false, autoEnabledCount: 0, roleErr, autoErr: null, roleRes: null };
      }
      if (roleId !== "design") {
        const refCrops = (Store.state.R && Array.isArray(Store.state.R.crops)) ? Store.state.R.crops : [];
        const targets = refCrops.filter((c) => (
          c
          && c.send_all !== true
          && Array.isArray(c.files)
          && c.files.length >= 2
          && c.files.some((f) => f && f.name === fileName)
        ));
        for (const crop of targets) {
          try {
            const r2 = await sendLinkOp(rev, { op: "set_send_all", crop_id: crop.id, send_all: true });
            if (r2 && r2.cancelled) continue;
            if (r2 && typeof r2.rev === "number") {
              rev = r2.rev;
              if (Store.state.R) Store.state.R.rev = rev;
            }
            autoEnabledCount += 1;
          } catch (e) {
            autoErr = e;
            break;
          }
        }
      }
      return { unsupported: false, roleSaved, autoEnabledCount, roleErr, autoErr, roleRes, lastRev: typeof rev === "number" ? rev : null };
    };
    const res = await (typeof Store.trackRefWrite === "function"
      ? Store.trackRefWrite(doWrite(), { isNoWrite: (v) => !!(v && v.unsupported), cropIds: null })
      : doWrite());
    if (res.unsupported) {
      Store.toast(res.error || "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다.");
      return;
    }
    Store.invalidateAllSpecs();
    const failErr = res.roleErr || res.autoErr || null;
    const okShift = !!(res.roleSaved && !failErr);
    const refSync = typeof Store.refreshAfterRefWrite === "function"
      ? Store.refreshAfterRefWrite(okShift
        ? { expectedRefsRev: res.lastRev, cropIds: null, allowSelfShift: true }
        : (failErr ? { failedWriteInfo: { kind: "ref_role", reason: (failErr.data && failErr.data.reason) || "write_failed", error: failErr.message || "요청 실패" } } : {}))
      : Store.refreshAll(true);
    if (res.roleSaved) {
      if (typeof Store.notifyRoleDropped === "function") Store.notifyRoleDropped(res.roleRes);
      if (res.autoErr) {
        Store.toast(
          `"${fileName}" 역할을 [${roleMeta.label}](으)로 바꿨지만 다중 전송 자동 설정 중 오류가 발생했습니다: ${res.autoErr.message}`,
          "err"
        );
      } else if (res.autoEnabledCount > 0) {
        Store.toast(
          `"${fileName}" 역할 → [${roleMeta.label}] 변경 (${res.autoEnabledCount}개 영역 다중 전송 자동 켜짐)`,
          "ok"
        );
      } else {
        Store.toast(`"${fileName}" 역할 → [${roleMeta.label}] 변경`, "ok");
      }
    } else if (res.roleErr) {
      Store.toast(`레퍼런스 역할 변경 실패: ${res.roleErr.message}`, "err");
    }
    await refSync;
  }

  // Wave 1-A (D744 · D746 · Q4 §12.5 ④): 다중 참조 전송 토글 (이미 같은 상태인 영역은 skip 해 미고정 영역 보호)
  async function toggleSendAllForPatches(patches, nextOn) {
    if (!Api.can("v2_smart_refs")) return;
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 작업이 끝난 뒤 전송 설정을 변경해 주세요.");
      return;
    }
    const want = !!nextOn;
    const list = (patches || []).filter((p) => {
      if (!p || !p.refCrop) return false;
      const curOn = p.refCrop.send_all === true;
      const fileCount = Array.isArray(p.refCrop.files) ? p.refCrop.files.length : 0;
      if (curOn === want) return false;
      if (want && fileCount < 2) return false;
      return true;
    });
    if (!list.length) return;
    const doWrites = async () => {
      let rev = Store.state.R ? (Store.state.R.rev ?? null) : null;
      let changed = 0;
      let err = null;
      try {
        for (const p of list) {
          const r = await Api.setSendAll(Store.state.root, rev, p.id, want);
          if (r && r.unsupported) {
            return { unsupported: true, error: r.error, changed, err: null };
          }
          if (r && typeof r.rev === "number") {
            rev = r.rev;
            if (Store.state.R) Store.state.R.rev = rev;
          }
          if (p.meta) p.meta.specLoaded = false;
          changed += 1;
        }
      } catch (e) {
        err = e;
      }
      return { unsupported: false, changed, err, lastRev: typeof rev === "number" ? rev : null };
    };
    const targetCropIds = list.map((p) => p.id);
    const res = await (typeof Store.trackRefWrite === "function"
      ? Store.trackRefWrite(doWrites(), { isNoWrite: (v) => !!(v && v.unsupported), cropIds: targetCropIds })
      : doWrites());
    if (res.unsupported) {
      Store.toast(res.error || "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다.");
      return;
    }
    Store.invalidateAllSpecs();
    const okShift = !!(res.changed > 0 && !res.err);
    const refSync = typeof Store.refreshAfterRefWrite === "function"
      ? Store.refreshAfterRefWrite(okShift
        ? { expectedRefsRev: res.lastRev, cropIds: targetCropIds, allowSelfShift: true }
        : (res.err ? { failedWriteInfo: { kind: "ref_send_all", reason: (res.err.data && res.err.data.reason) || "write_failed", error: res.err.message || "요청 실패" } } : {}))
      : Store.refreshAll(true);
    if (res.err) {
      Store.toast(`다중 참조 전송 설정 실패: ${res.err.message}`, "err");
    } else if (res.changed > 0) {
      const label = want ? "모든 연결 참조 전송 켜짐" : "대표 레퍼런스 1장만 전송";
      Store.toast(
        res.changed > 1 ? `${res.changed}개 영역: ${label}` : `${list[0].name}: ${label}`,
        "ok"
      );
    }
    await refSync;
  }

  // Wave 1-A (Q6 확정): 우측 연결 목록에서 보조 레퍼런스를 대표(★)로 승격 (POST /refs/link op: "main")
  async function setMainRefForPatch(patch, fileName) {
    if (!patch || !fileName) return;
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 작업이 끝난 뒤 대표 레퍼런스를 변경해 주세요.");
      return;
    }
    const doWrite = async () => {
      try {
        const r = await sendLinkOp(Store.state.R?.rev ?? null, { op: "main", crop_id: patch.id, name: fileName });
        const lastRev = (r && typeof r.rev === "number") ? r.rev : null;
        if (lastRev !== null && Store.state.R) Store.state.R.rev = lastRev;
        return { cancelled: !!(r && r.cancelled), res: r, err: null, lastRev };
      } catch (e) {
        return { cancelled: false, res: null, err: e, lastRev: null };
      }
    };
    const { cancelled, res, err, lastRev } = await (typeof Store.trackRefWrite === "function"
      ? Store.trackRefWrite(doWrite(), { isNoWrite: (v) => !!(v && v.cancelled && !v.err), cropIds: [patch.id] })
      : doWrite());
    if (err) {
      Store.invalidateAllSpecs();
      const refSync = typeof Store.refreshAfterRefWrite === "function"
        ? Store.refreshAfterRefWrite({ failedWriteInfo: { kind: "ref_main", reason: (err.data && err.data.reason) || "write_failed", error: err.message || "요청 실패" } })
        : Store.refreshAll(true);
      Store.toast(`대표 레퍼런스 지정 실패: ${err.message}`, "err");
      await refSync;
      return;
    }
    if (cancelled) {
      Store.emit("selection");
      return;
    }
    if (typeof Store.notifyRoleDropped === "function") Store.notifyRoleDropped(res);
    Store.invalidateAllSpecs();
    const refSync = typeof Store.refreshAfterRefWrite === "function"
      ? Store.refreshAfterRefWrite({ expectedRefsRev: lastRev, cropIds: [patch.id], allowSelfShift: true })
      : Store.refreshAll(true);
    Store.toast(`"${fileName}"를 대표(★) 레퍼런스로 지정했습니다.`, "ok");
    await refSync;
  }

  // ── 레퍼런스 연결/해제 공용 헬퍼 (POST /refs/link: op "add"|"remove"|"main"|"set_send_all", explicit 409 확인 재전송) ──
  async function sendLinkOp(rev, body) {
    try {
      return await Api.linkRef(Store.state.root, rev, body);
    } catch (err) {
      const ex = err && err.status === 409 && err.data && Array.isArray(err.data.explicit) ? err.data.explicit : null;
      if (!ex || !ex.length) throw err;
      const ok = await Data.askDialogConfirm(
        `${err.message || "다른 곳에서 참조 중인 파일입니다."}\n계속 진행할까요?`,
        { ok: "계속", cancel: "취소" }
      );
      if (!ok) return { cancelled: true };
      return Api.linkRef(Store.state.root, rev, Object.assign({}, body, { confirm: ex.map((x) => x.file) }));
    }
  }

  async function linkRefToPatches(fileName, patches) {
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return;
    }
    const list = (patches || []).filter(Boolean);
    if (!list.length) {
      Store.toast("먼저 왼쪽 목록이나 캔버스에서 수정 영역을 선택해 주세요.");
      return;
    }
    const smart = Api.can("v2_smart_refs");
    // #C33-2 · Wave 1-A (D717): 첫 POST refs/link 를 보내기 전부터 쓰기 단계를 activeRefWritePromises 로 추적하고,
    // v2_smart_refs ON 상태에서 2장째 이상 보조 레퍼런스를 추가하면 add 요청에 send_all: true 를 함께 실어 보낸다.
    const doWrites = async () => {
      let rev = Store.state.R?.rev ?? null;
      let linked = 0;
      let autoSendAllCount = 0;
      let err = null;
      const lastReplies = [];
      const linkedCropIds = [];
      try {
        for (const p of list) {
          const curFiles = (p.refCrop && Array.isArray(p.refCrop.files)) ? p.refCrop.files : [];
          const alreadyLinked = curFiles.some((f) => f && f.name === fileName);
          const body = { op: "add", crop_id: p.id, name: fileName };
          if (smart && !alreadyLinked && curFiles.length >= 1 && !(p.refCrop && p.refCrop.send_all === true)) {
            body.send_all = true;
          }
          const r = await sendLinkOp(rev, body);
          if (r && r.cancelled) continue;
          if (r && typeof r.rev === "number") {
            rev = r.rev;
            if (Store.state.R) Store.state.R.rev = rev;
          }
          if (body.send_all === true) autoSendAllCount += 1;
          lastReplies.push(r);
          linkedCropIds.push(p.id);
          if (p.meta) p.meta.specLoaded = false; // 레퍼런스 구성 변경 시 /spec seen 지문이 달라짐
          linked += 1;
        }
      } catch (e) {
        err = e;
      }
      return { linked, autoSendAllCount, err, lastReplies, linkedCropIds, lastRev: typeof rev === "number" ? rev : null };
    };
    const { linked, autoSendAllCount, err, lastReplies, linkedCropIds, lastRev } = await (typeof Store.trackRefWrite === "function"
      ? Store.trackRefWrite(doWrites(), { isNoWrite: (v) => !!(v && v.linked === 0 && !v.err), cropIds: list.map((p) => p.id) })
      : doWrites());
    if (linked > 0) {
      if (typeof Store.notifyRoleDropped === "function") {
        for (const rep of lastReplies) Store.notifyRoleDropped(rep);
      }
      Store.invalidateAllSpecs();
      const refSync = typeof Store.refreshAfterRefWrite === "function"
        ? Store.refreshAfterRefWrite(!err
          ? { expectedRefsRev: lastRev, cropIds: linkedCropIds, allowSelfShift: true }
          : { failedWriteInfo: { kind: "ref_link", reason: (err.data && err.data.reason) || "write_failed", error: err.message || "요청 실패" } })
        : Store.refreshAll(true);
      if (!err) {
        const multiNote = autoSendAllCount > 0 ? " (다중 전송 자동 켜짐)" : "";
        Store.toast(
          linked > 1
            ? `"${fileName}"를 선택된 ${linked}개 영역에 연결했습니다${multiNote}.`
            : `"${fileName}"를 "${list[0].name}"에 연결했습니다${multiNote}.`,
          "ok"
        );
        pulseCard("#ref-drop-slot");
      } else {
        Store.toast(`레퍼런스 연결 실패: ${err.message}`, "err");
      }
      await refSync;
    } else if (err) {
      // 응답 유실 등으로 서버 반영 여부가 불명확한 실패에서도 즉시 최신 /refs 를 다시 읽어 정합을 맞춘다
      Store.invalidateAllSpecs();
      const refSync = typeof Store.refreshAfterRefWrite === "function"
        ? Store.refreshAfterRefWrite({ failedWriteInfo: { kind: "ref_link", reason: (err.data && err.data.reason) || "write_failed", error: err.message || "요청 실패" } })
        : Store.refreshAll(true);
      Store.toast(`레퍼런스 연결 실패: ${err.message}`, "err");
      await refSync;
    }
  }

  async function unlinkRefFromPatch(patch, fileName) {
    if (!patch || !fileName) return;
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return;
    }
    const doWrite = async () => {
      try {
        const r = await sendLinkOp(Store.state.R?.rev ?? null, { op: "remove", crop_id: patch.id, name: fileName });
        const lastRev = (r && typeof r.rev === "number") ? r.rev : null;
        if (lastRev !== null && Store.state.R) Store.state.R.rev = lastRev;
        return { cancelled: !!(r && r.cancelled), res: r, err: null, lastRev };
      } catch (e) {
        return { cancelled: false, res: null, err: e, lastRev: null };
      }
    };
    const { cancelled, res, err, lastRev } = await (typeof Store.trackRefWrite === "function"
      ? Store.trackRefWrite(doWrite(), { isNoWrite: (v) => !!(v && v.cancelled && !v.err), cropIds: [patch.id] })
      : doWrite());
    if (err) {
      Store.invalidateAllSpecs();
      const refSync = typeof Store.refreshAfterRefWrite === "function"
        ? Store.refreshAfterRefWrite({ failedWriteInfo: { kind: "ref_unlink", reason: (err.data && err.data.reason) || "write_failed", error: err.message || "요청 실패" } })
        : Store.refreshAll(true);
      Store.toast(`연결 해제 실패: ${err.message}`, "err");
      await refSync;
      return;
    }
    if (cancelled) {
      Store.emit("selection");
      return;
    }
    if (typeof Store.notifyRoleDropped === "function") Store.notifyRoleDropped(res);
    if (typeof Store.notifyGroupsDropped === "function") Store.notifyGroupsDropped(res);
    Store.invalidateAllSpecs();
    const refSync = typeof Store.refreshAfterRefWrite === "function"
      ? Store.refreshAfterRefWrite({ expectedRefsRev: lastRev, cropIds: [patch.id], allowSelfShift: true })
      : Store.refreshAll(true);
    Store.toast(`"${fileName}" 연결을 해제했습니다.`);
    await refSync;
  }

  // Wave 1-C (D738): 연결된 파일 보류(POST /refs/link op: "hold") — 그룹 소속 사전 안내 + groups_dropped 사후 토스트
  async function holdLinkedRefForPatch(patch, fileName) {
    if (!patch || !fileName) return { ok: false, reason: "invalid" };
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return { ok: false, reason: "busy" };
    }
    // Codex #A14-4: 확인 문구를 만든 시점의 rev 를 고정해 확인창 대기 중 타 창 그룹 변경을 안내 없이 덮지 않도록 409 보호
    const revBeforeConfirm = Store.state.R ? (Store.state.R.rev ?? null) : null;
    const warn = typeof Store.buildGroupsDropWarning === "function" ? Store.buildGroupsDropWarning(fileName) : "";
    const msg = warn
      ? `레퍼런스 '${fileName}'을(를) 보류 폴더로 옮길까요?\n${warn}`
      : `레퍼런스 '${fileName}'을(를) 보류 폴더로 옮길까요?`;
    const ok = await Data.askDialogConfirm(msg, { title: "레퍼런스 보류", ok: "보류로 이동", cancel: "취소" });
    if (!ok) return { ok: false, cancelled: true, reason: "cancelled" };
    const doWrite = async () => {
      try {
        const r = await sendLinkOp(revBeforeConfirm, { op: "hold", crop_id: patch.id, name: fileName });
        const lastRev = (r && typeof r.rev === "number") ? r.rev : null;
        if (lastRev !== null && Store.state.R) Store.state.R.rev = lastRev;
        return { cancelled: !!(r && r.cancelled), res: r, err: null, lastRev };
      } catch (e) {
        return { cancelled: false, res: null, err: e, lastRev: null };
      }
    };
    const { cancelled, res, err, lastRev } = await (typeof Store.trackRefWrite === "function"
      ? Store.trackRefWrite(doWrite(), { isNoWrite: (v) => !!(v && (v.cancelled || (v.err && !v.err.isTimeout))), cropIds: null })
      : doWrite());
    if (err) {
      Store.toast(`레퍼런스 보류 실패: ${err.message}`, "err");
      if (typeof Store.refreshAfterRefWrite === "function") {
        await Store.refreshAfterRefWrite({ failedWriteInfo: { kind: "ref_hold", reason: (err.data && err.data.reason) || "write_failed", error: err.message || "요청 실패" } });
      } else {
        await Store.loadRefs(true);
      }
      Store.emit("selection");
      return { ok: false, error: err.message };
    }
    if (cancelled) {
      Store.emit("selection");
      return { ok: false, cancelled: true, reason: "cancelled" };
    }
    if (typeof Store.notifyRoleDropped === "function") Store.notifyRoleDropped(res);
    const hadGroupDrop = typeof Store.notifyGroupsDropped === "function" && Store.notifyGroupsDropped(res);
    Store.invalidateAllSpecs();
    const refSync = typeof Store.refreshAfterRefWrite === "function"
      ? Store.refreshAfterRefWrite({ expectedRefsRev: lastRev, cropIds: null, allowSelfShift: true })
      : Store.refreshAll(true);
    if (!hadGroupDrop) Store.toast(`"${fileName}"을(를) 보류 폴더로 옮겼습니다.`);
    await refSync;
    return { ok: true, res };
  }

  async function holdPoolFileUi(fileName) {
    if (!fileName) return { ok: false, reason: "invalid" };
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return { ok: false, reason: "busy" };
    }
    const r = await Store.holdPoolRefFile(fileName);
    if (r && r.ok) {
      const hasDrop = !!(r.res && Array.isArray(r.res.groups_dropped) && r.res.groups_dropped.length > 0);
      if (!hasDrop) Store.toast(`"${fileName}"을(를) 보류 폴더로 옮겼습니다.`);
    } else if (r && !r.cancelled) {
      Store.toast(`레퍼런스 보류 실패: ${r.error || "요청 실패"}`, "err");
    }
    return r;
  }

  async function deletePoolFileUi(fileName) {
    if (!fileName) return { ok: false, reason: "invalid" };
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return { ok: false, reason: "busy" };
    }
    const r = await Store.deletePoolRefFile(fileName);
    if (r && r.ok) {
      const hasDrop = !!(r.res && Array.isArray(r.res.groups_dropped) && r.res.groups_dropped.length > 0);
      if (!hasDrop) Store.toast(`"${fileName}"을(를) 보관함에서 삭제했습니다.`);
    } else if (r && !r.cancelled) {
      Store.toast(`레퍼런스 삭제 실패: ${r.error || "요청 실패"}`, "err");
    }
    return r;
  }

  // Wave 1-C (#C100 · D739 · D740 · D743): 그룹 적용 · 되돌리기 · 삭제 UI 액션
  async function applyGroupToSelectedUi(groupOrId, mode = "append") {
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return { ok: false, reason: "busy" };
    }
    const groups = Store.getRefGroups();
    const group = (groupOrId && typeof groupOrId === "object")
      ? groupOrId
      : groups.find((g) => g.id === groupOrId) || null;
    if (!group || !group.id) {
      Store.toast("적용할 그룹을 찾을 수 없습니다.", "err");
      return { ok: false, reason: "not_found" };
    }
    const sel = Store.selectedPatches();
    if (!sel.length) {
      Store.toast("그룹을 연결할 수정 영역을 먼저 선택해 주세요.");
      return { ok: false, reason: "no_selection" };
    }
    const applyMode = mode === "replace" ? "replace" : "append";
    // BL-69 ②: [기존 연결 교체] 확인 상자 열기 전 rev 스냅샷을 고정해 대기 중 타 창 변경을 409 로 차단한다
    const reqRoot = Store.state.root;
    const revBeforeConfirm = Store.state.R ? (Store.state.R.rev ?? null) : null;
    if (applyMode === "replace") {
      const ok = await Data.askDialogConfirm(
        `선택한 ${sel.length}개 영역의 기존 레퍼런스 연결을 그룹 '${group.name}'의 파일로 교체할까요?\n기존에 연결되어 있던 레퍼런스는 이 그룹 파일로 바뀝니다.`,
        { title: "그룹으로 레퍼런스 교체", ok: "교체 적용", cancel: "취소" }
      );
      if (!ok) return { ok: false, cancelled: true, reason: "cancelled" };
      if (Store.state.root !== reqRoot) return { ok: false, cancelled: true, reason: "root_changed" };
      if (isRefWriteLocked()) {
        Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
        return { ok: false, reason: "busy" };
      }
    }
    const res = await Store.applyRefGroup(group.id, sel.map((p) => p.id), {
      mode: applyMode,
      groupName: group.name,
      expectedRev: revBeforeConfirm,
    });
    if (res && res.ok) {
      const n = Array.isArray(res.applied) ? res.applied.length : 0;
      const skipped = Array.isArray(res.skipped_missing) ? res.skipped_missing.length : 0;
      if (n === 0) {
        Store.toast(
          skipped > 0
            ? `그룹 '${group.name}'의 파일(${skipped}개)이 레퍼런스 폴더에 없어 연결하지 않았습니다.`
            : `그룹 '${group.name}'에 적용할 실존 파일이 없습니다.`
        );
      } else if (res.unchanged) {
        const skipNote = skipped > 0 ? ` (없는 파일 ${skipped}개 건너뜀)` : "";
        Store.toast(`그룹 '${group.name}'의 파일이 선택한 ${n}개 영역에 이미 그대로 연결되어 있습니다.${skipNote}`, "ok");
      } else {
        const verb = applyMode === "replace" ? "교체 연결" : "연결";
        const skipNote = skipped > 0 ? ` (없는 파일 ${skipped}개 건너뜀)` : "";
        const undoRecNow = Store.state.lastGroupApplyUndo;
        const hasUndo = !!(undoRecNow && undoRecNow.groupId === group.id);
        const undoToken = hasUndo ? undoRecNow.token : null;
        Store.toast(
          `그룹 '${group.name}'을(를) ${n}개 영역에 ${verb}했습니다.${skipNote}`,
          "ok",
          hasUndo ? {
            label: "되돌리기",
            dataset: undoToken != null ? { groupUndoToken: String(undoToken) } : undefined,
            onClick: () => { undoLastGroupApplyUi(undoToken); },
          } : null
        );
      }
      return res;
    }
    if (res && res.reason === "all_missing") {
      Store.toast(res.error || `그룹 '${group.name}'의 파일이 폴더에 하나도 없어 연결을 바꾸지 않았습니다.`, "err");
    } else if (res && res.reason === "stale") {
      Store.toast(`${res.error || "레퍼런스가 다른 창에서 바뀌었습니다."} — 최신 상태로 갱신했으니 다시 눌러 주세요.`, "err");
    } else if (res && !res.cancelled) {
      Store.toast(`그룹 적용 실패: ${res.error || "요청 실패"}`, "err");
    }
    return res;
  }

  async function undoLastGroupApplyUi(expectedToken = null) {
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 되돌리기를 시도해 주세요.");
      return { ok: false, reason: "busy" };
    }
    const res = await Store.undoLastGroupApply(expectedToken !== null && expectedToken !== undefined ? { expectedToken } : {});
    if (res && res.ok) {
      const restoredN = Array.isArray(res.restored) ? res.restored.length : 0;
      const skippedN = Array.isArray(res.skipped) ? res.skipped.length : 0;
      const parts = [`그룹 적용을 되돌렸습니다 (${restoredN}개 영역 복원`];
      if (skippedN > 0) parts.push(` · 없어진 영역 ${skippedN}개 건너뜀`);
      if (res.chunked) parts.push(" · 영역별 분할 복원");
      parts.push(").");
      Store.toast(parts.join(""), "ok");
    } else if (res && res.staleToken) {
      Store.toast(res.error || "이후 다른 그룹 적용이 있어 이전 알림의 되돌리기가 만료되었습니다.");
    } else if (res && res.cancelled) {
      Store.toast("그룹 적용 되돌리기를 취소했습니다.");
    } else if (res && res.partialWrite) {
      Store.toast(
        `일부 영역(${(res.partialRestored || []).length}개)만 복원 후 중단되었습니다 — 남은 ${res.remainingCount || 0}개 영역만 다시 되돌릴 수 있습니다.`,
        "err"
      );
    } else if (res) {
      Store.toast(`되돌리기 실패: ${res.error || "요청 실패"}`, "err");
    }
    return res;
  }

  async function deleteGroupUi(groupOrId) {
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return { ok: false, reason: "busy" };
    }
    const groups = Store.getRefGroups();
    const group = (groupOrId && typeof groupOrId === "object")
      ? groupOrId
      : groups.find((g) => g.id === groupOrId) || null;
    if (!group || !group.id) {
      Store.toast("삭제할 그룹을 찾을 수 없습니다.", "err");
      return { ok: false, reason: "not_found" };
    }
    // BL-69 ②: 삭제 확인 상자를 열기 전 rev 스냅샷을 고정해 대기 중 타 창 변경을 409 로 차단한다
    const reqRoot = Store.state.root;
    const revBeforeConfirm = Store.state.R ? (Store.state.R.rev ?? null) : null;
    const ok = await Data.askDialogConfirm(
      `그룹 '${group.name}'을(를) 삭제할까요?\n그룹 기록만 지워지며 보관함 파일과 영역의 레퍼런스 연결은 그대로 유지됩니다.`,
      { title: "그룹 삭제", ok: "삭제", cancel: "취소", danger: true }
    );
    if (!ok) return { ok: false, cancelled: true, reason: "cancelled" };
    if (Store.state.root !== reqRoot) return { ok: false, cancelled: true, reason: "root_changed" };
    if (isRefWriteLocked()) {
      Store.toast("진행 중인 레퍼런스 작업이 끝난 뒤 다시 시도해 주세요.");
      return { ok: false, reason: "busy" };
    }
    const res = await Store.deleteRefGroup(group.id, { expectedRev: revBeforeConfirm });
    if (res && res.ok) {
      Store.toast(`그룹 '${group.name}'을(를) 삭제했습니다.`, "ok");
    } else if (res && res.reason === "stale") {
      Store.toast(`${res.error || "레퍼런스가 다른 창에서 바뀌었습니다."} — 최신 상태로 갱신했으니 다시 눌러 주세요.`, "err");
    } else if (res) {
      Store.toast(`그룹 삭제 실패: ${res.error || "요청 실패"}`, "err");
    }
    return res;
  }

  // ── 1. 좌측 동시 도크: 수정 영역 레이어 목록 ──
  function renderPatchList() {
    const listEl = $("patch-list");
    if (!listEl) return;
    const patches = Store.getPatches();
    const selIds = Store.state.selectedIds;
    const primary = Store.primaryPatch();
    const multiMode = selIds.size > 1;
    const baseImg = Canvas.getBaseImage();
    const imgW = Canvas.view.imgW || (baseImg ? baseImg.naturalWidth : 1);
    const imgH = Canvas.view.imgH || (baseImg ? baseImg.naturalHeight : 1);

    const cntEl = $("layer-count");
    if (cntEl) cntEl.textContent = String(patches.length);

    const chkAll = $("chk-select-all");
    if (chkAll) {
      chkAll.checked = patches.length > 0 && patches.every((p) => p.selectedForRun);
    }

    const deselBtn = $("btn-deselect-patch");
    if (deselBtn) deselBtn.disabled = selIds.size === 0;

    // Wave 2-A (#C103 §12.2 1번 · D781): caps.v2_full_edit === true 일 때만 [+ 전체 편집] 버튼을 DOM 에 마운트한다
    syncFullEditHeaderButton(patches);

    listEl.innerHTML = "";
    if (!patches.length) {
      listEl.append(Data.el("li", { className: "vault-empty", text: "아직 수정 영역이 없습니다. 상단 [+ 추가] 또는 M 키로 그려보세요." }));
      return;
    }

    patches.forEach((p, idx) => {
      const isSel = selIds.has(p.id);
      const isPrimary = !!(primary && primary.id === p.id);
      const purp = Data.purposeInfo(p.meta.purpose);

      const li = Data.el("li", {
        className: "patch-item"
          + (isPrimary ? " selected" : "")
          + (multiMode && isSel ? " multi-selected" : "")
          + (p.isFull ? " is-full-item" : "")
          + (Array.isArray(p.failures) && p.failures.some((x) => x && typeof x === "object") ? " has-failures" : ""),
        draggable: "true",
        dataset: { patchId: p.id },
      });

      // 좌측 6-dot Drag Handle (드래그 재정렬 가능 UI 명시)
      const dragHandle = Data.el("span", {
        className: "patch-drag-handle",
        title: "드래그해서 레이어 겹침 순서(Z-Order) 변경",
      }, Data.icon("grip", 13));

      // 생성 대상 체크박스
      const chk = Data.el("input", {
        type: "checkbox",
        title: "생성 대상에 포함",
        onClick: (e) => e.stopPropagation(),
        onChange: (e) => Store.setPatchCheckedForRun(p.id, e.target.checked),
      });
      chk.checked = p.selectedForRun;

      // 42x42 실시간 크롭 썸네일
      const thumb = Data.el("div", { className: "patch-thumb" });
      const tc = document.createElement("canvas");
      tc.width = 84;
      tc.height = 84;
      if (baseImg && baseImg.naturalWidth && baseImg.naturalHeight) {
        const [x1, y1, x2, y2] = p.rect;
        const sx = (x1 / imgW) * baseImg.naturalWidth;
        const sy = (y1 / imgH) * baseImg.naturalHeight;
        const sw = Math.max(8, ((x2 - x1) / imgW) * baseImg.naturalWidth);
        const sh = Math.max(8, ((y2 - y1) / imgH) * baseImg.naturalHeight);
        try {
          tc.getContext("2d").drawImage(baseImg, sx, sy, sw, sh, 0, 0, 84, 84);
        } catch (_) {}
      }
      thumb.append(tc, Data.el("span", { className: "patch-idx-badge", text: String(idx + 1) }));
      if (p.anyPicked) thumb.append(Data.el("span", { className: "patch-star-mini", text: "★" }));

      // 정보 & 행 컨트롤 (눈 · 잠금 · 삭제)
      const themeMode = Store.activeTheme().mode;
      const pCol = Data.purposeColor(p.meta.purpose, themeMode);
      const info = Data.el("div", { className: "patch-info" });
      const purpIcoWrap = Data.el("span", {
        className: "patch-purpose-ico",
        title: purp.label,
        style: `--p-col:${pCol};--p-soft:${Data.hexToRgba(pCol, themeMode === "light" ? 0.13 : 0.18)};`,
      }, Data.icon(purp.icon, 11));
      const nameLine = Data.el("div", { className: "patch-name-line" },
        purpIcoWrap,
        p.isFull ? Data.el("span", { className: "patch-full-badge", title: "전체 화면 편집 영역 [0, 0, W, H]", text: "전체" }) : null,
        Data.el("span", { className: "patch-name", text: p.name, title: p.name }),
      );

      const hasCands = p.candidates.length > 0;
      const failList = Array.isArray(p.failures) ? p.failures.filter((x) => x && typeof x === "object") : [];
      const hasFailures = failList.length > 0;
      const newestFail = hasFailures ? sortFailuresNewestFirst(failList)[0] : null;
      const statusCls = (Store.state.S && Store.state.S.running)
        ? "running"
        : p.anyPicked ? "done" : hasFailures ? "err" : hasCands ? "warn" : "idle";
      const statusTxt = p.anyPicked
        ? `★ ${p.candidates.length}장`
        : hasCands ? `${p.candidates.length}장` : "대기";
      const rawModelShort = p.cropGenBroken ? "설정 오류" : (p.modelInfo ? p.modelInfo.shortName : p.effectiveModel);
      const compactModel = rawModelShort
        .replace(/^GPT\s+2\.6.*$/i, "GPT 2.6")
        .replace(/^GPT\s+2\.5.*$/i, "GPT 2.5")
        .replace(/^Nano Banana\s*/i, "NB ")
        .replace(/^Seedream\s*/i, "SR ")
        .replace(/^Ideogram\s*/i, "IG ");
      const canCropModel = Api.can("v2_crop_model");
      const isCustomModel = !!(canCropModel && p.effectiveInherit && p.effectiveInherit.model === false);
      const isCustomN = !!(canCropModel && p.effectiveInherit && p.effectiveInherit.n === false);
      const miniTags = [];
      if (hasFailures) {
        const failErr = (newestFail && typeof newestFail.error === "string" && newestFail.error.trim())
          ? newestFail.error.trim()
          : "실패한 까닭이 기록되지 않았습니다";
        const billedHint = failList.some((x) => x.maybe_billed === true) ? " · 사용량이 잡혔을 수 있음" : "";
        miniTags.push(Data.el("span", {
          className: "patch-tag-mini err",
          text: failList.length > 1 ? `실패 ${failList.length}` : "실패",
          title: `생성 실패 ${failList.length}건: ${failErr}${billedHint}`,
        }));
      }
      if (canCropModel) {
        if (p.cropGenBroken || p.cropGenAvailable === false) {
          miniTags.push(Data.el("span", { className: "patch-tag-mini err", text: "주의", title: p.cropGenError || p.cropGenWhy || "모델 확인 필요" }));
        } else if (p.cropGenRatio && p.cropGenRatio.ok === false) {
          miniTags.push(Data.el("span", { className: "patch-tag-mini warn", text: "비율", title: `비율 안 맞음 (권장 ${p.cropGenRatio.nearest || "자동"})` }));
        } else if (!p.cropGenApplied) {
          miniTags.push(Data.el("span", { className: "patch-tag-mini info", text: "미반영", title: "변경된 모델·설정이 아직 서버 작업에 반영되지 않았습니다" }));
        }
      }
      if (Api.can("v2_smart_refs") && typeof Store.getPatchRefSummary === "function") {
        const rs = Store.getPatchRefSummary(p);
        if (rs.overLimit) {
          miniTags.push(Data.el("span", {
            className: "patch-smart-tag over",
            text: "초과",
            title: `입력 ${rs.totalInputs}장 / 현재 모델 최대 ${rs.maxInputs}장 (${rs.overCount}장 초과)`,
          }));
        } else if (rs.sendAll && rs.files.length >= 2) {
          miniTags.push(Data.el("span", {
            className: "patch-smart-tag multi",
            text: `다중 ${rs.sentFiles.length}`,
            title: `연결된 레퍼런스 ${rs.sentFiles.length}장 모두 전송`,
          }));
        }
      }
      const metaTitleParts = [statusTxt, rawModelShort];
      if (hasFailures) metaTitleParts.push(`생성 실패 ${failList.length}건`);
      if (isCustomModel) metaTitleParts.push("개별 모델");
      if (isCustomN) metaTitleParts.push(`개별 ${p.effectiveCount}장`);

      const metaEl = Data.el("div", { className: "patch-meta", title: metaTitleParts.join(" · ") },
        Data.el("span", { className: `status-dot ${statusCls}` }),
        Data.el("span", { className: "patch-meta-text" },
          `${statusTxt} · `,
          Data.el("span", { className: isCustomModel ? "patch-model-custom" : "", text: compactModel }),
          isCustomN ? `(${p.effectiveCount})` : "",
        ),
        miniTags.length ? Data.el("span", { className: "patch-meta-tags" }, ...miniTags) : null,
      );

      const ctrls = Data.el("div", { className: "patch-row-ctrls", onClick: (e) => e.stopPropagation() });

      const btnEye = Data.el("button", {
        type: "button",
        className: "row-icon-btn" + (p.meta.hidden ? " off" : ""),
        title: p.meta.hidden ? "가이드 다시 표시" : "가이드 숨기기",
        onClick: () => { p.meta.hidden = !p.meta.hidden; Store.emit("selection"); },
      }, Data.icon(p.meta.hidden ? "eyeOff" : "eye", 12));
      const btnLock = Data.el("button", {
        type: "button",
        className: "row-icon-btn" + (p.locked ? " locked" : ""),
        title: p.locked ? "잠금 해제" : "위치 잠금",
        onClick: () => Store.updateCrop(p.id, { locked: !p.locked }, p.locked ? `잠금 해제 (${p.name})` : `잠금 (${p.name})`),
      }, Data.icon(p.locked ? "lock" : "unlock", 12));
      const btnDel = Data.el("button", {
        type: "button", className: "row-icon-btn danger", title: "영역 삭제",
        onClick: async () => {
          const ok = await Data.askDialogConfirm(`"${p.name}" 수정 영역을 삭제할까요?`, { ok: "삭제", cancel: "취소", danger: true });
          if (ok) await Store.deleteCrop(p.id);
        },
      }, Data.icon("x", 12));

      ctrls.append(btnEye, btnLock, btnDel);
      info.append(nameLine, Data.el("div", { className: "patch-sub-row" }, metaEl, ctrls));

      // 우측 세로 정렬 상하 이동 화살표 스택 (Z-Order 위/아래)
      const zStack = Data.el("div", { className: "patch-z-stack", onClick: (e) => e.stopPropagation() },
        Data.el("button", {
          type: "button", className: "z-step-btn", title: "한 단계 위로 이동 (Z-순서)", disabled: idx === 0,
          onClick: () => Store.moveCropZ(p.id, "step", "up"),
        }, Data.icon("up", 11)),
        Data.el("button", {
          type: "button", className: "z-step-btn", title: "한 단계 아래로 이동 (Z-순서)", disabled: idx === patches.length - 1,
          onClick: () => Store.moveCropZ(p.id, "step", "down"),
        }, Data.icon("down", 11)),
      );

      li.append(dragHandle, chk, thumb, info, zStack);

      li.addEventListener("click", (e) => {
        Store.selectPatch(p.id, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey });
      });

      // 드래그 Z-Order 재정렬(상/하반부 정밀 드롭) + 레퍼런스 카드 드롭 수용
      li.addEventListener("dragstart", (e) => {
        draggedPatchId = p.id;
        li.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/dps-patch-id", p.id);
      });
      li.addEventListener("dragend", () => {
        draggedPatchId = null;
        document.querySelectorAll(".patch-item.dragging, .patch-item.drag-over-top, .patch-item.drag-over-bottom").forEach((el) => {
          el.classList.remove("dragging", "drag-over-top", "drag-over-bottom");
        });
      });
      li.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("text/dps-ref-file")) {
          e.preventDefault();
          li.classList.add("drop-hover");
        } else if (draggedPatchId && draggedPatchId !== p.id) {
          e.preventDefault();
          const r = li.getBoundingClientRect();
          const isLower = (e.clientY - r.top) > r.height / 2;
          li.classList.toggle("drag-over-top", !isLower);
          li.classList.toggle("drag-over-bottom", isLower);
        }
      });
      li.addEventListener("dragleave", () => {
        li.classList.remove("drop-hover", "drag-over-top", "drag-over-bottom");
      });
      li.addEventListener("drop", async (e) => {
        const dropBelow = li.classList.contains("drag-over-bottom");
        li.classList.remove("drop-hover", "drag-over-top", "drag-over-bottom");
        const refFile = e.dataTransfer?.getData("text/dps-ref-file");
        if (refFile) {
          e.preventDefault();
          Store.selectPatch(p.id);
          await linkRefToPatches(refFile, [p]);
          return;
        }
        if (draggedPatchId && draggedPatchId !== p.id) {
          e.preventDefault();
          const moving = draggedPatchId;
          draggedPatchId = null;
          await Store.moveCropZ(moving, dropBelow ? "before" : "after", p.id);
        }
      });

      listEl.append(li);
    });
  }

  // ── 2. 좌측 동시 도크: 레퍼런스 보관함 (Wave 1-A 역할 필터 · 3선택 팝오버 통합) ──
  function renderRefVault() {
    const grid = $("ref-vault-grid");
    if (!grid) return;
    const pool = (Store.state.R && Array.isArray(Store.state.R.pool)) ? Store.state.R.pool : [];
    const sheets = Array.isArray(Store.state.sheets) ? Store.state.sheets : [];
    const smart = Api.can("v2_smart_refs");
    const roleLocked = isRefWriteLocked();

    const cntEl = $("ref-count");
    if (cntEl) cntEl.textContent = String(pool.length + sheets.length);

    // Wave 1-A · 1-C (D742 · D743): 플래그 ON 일 때만 좌측 역할 필터 칩 줄 + [그룹] 탭 + [+ 그룹] 버튼 노출
    const groups = smart && typeof Store.getRefGroups === "function" ? Store.getRefGroups() : [];
    const filterBar = $("vault-filter-bar");
    const activeFilter = smart ? (Store.state.vaultRoleFilter || "all") : "all";
    if (filterBar) {
      filterBar.classList.toggle("hidden", !smart);
      filterBar.innerHTML = "";
      if (smart) {
        const counts = { all: pool.length + sheets.length, design: 0, style: 0, pose_guide: 0 };
        for (const item of pool) {
          const r = Data.normalizeRefRole(item && item.ref_role);
          counts[r] = (counts[r] || 0) + 1;
        }
        const chips = [
          { id: "all", label: `전체 ${counts.all}`, cls: "" },
          { id: "design", label: `디자인 ${counts.design}`, cls: "role-design" },
          { id: "style", label: `화풍 ${counts.style}`, cls: "role-style" },
          { id: "pose_guide", label: `포즈 ${counts.pose_guide}`, cls: "role-pose" },
          { id: "groups", label: `그룹 ${groups.length}`, cls: "role-groups" },
        ];
        for (const ch of chips) {
          filterBar.append(Data.el("button", {
            type: "button",
            className: `vf-chip ${ch.cls}`.trim() + (activeFilter === ch.id ? " on" : ""),
            role: "tab",
            "aria-selected": activeFilter === ch.id ? "true" : "false",
            dataset: { vaultRoleFilter: ch.id },
            text: ch.label,
            onClick: () => Store.setVaultRoleFilter(ch.id),
          }));
        }
        const maxGroups = Data.REF_GROUPS_MAX || 32;
        filterBar.append(Data.el("button", {
          type: "button",
          id: "btn-vault-new-group",
          className: "vf-new-group-btn",
          disabled: roleLocked || groups.length >= maxGroups,
          title: groups.length >= maxGroups
            ? `그룹은 프로젝트당 최대 ${maxGroups}개까지 만들 수 있습니다.`
            : "새 캐릭터 프리셋 그룹 만들기",
          text: "+ 그룹",
          onClick: () => {
            if (window.DPV2Overlays && typeof window.DPV2Overlays.openRefGroupModal === "function") {
              window.DPV2Overlays.openRefGroupModal(null);
            }
          },
        }));
      }
    }

    // Wave 1-C (D740 ③ · §14.2 5절): 최근 그룹 적용 1건 [되돌리기] 바
    const undoBar = $("vault-group-undo-bar");
    const undoRec = smart ? Store.state.lastGroupApplyUndo : null;
    const showUndoBar = !!(undoRec && undoRec.root === Store.state.root && undoRec.links && Object.keys(undoRec.links).length > 0);
    if (undoBar) {
      undoBar.classList.toggle("hidden", !showUndoBar);
      undoBar.innerHTML = "";
      if (showUndoBar) {
        undoBar.append(
          Data.el("span", {
            className: "vgu-text",
            text: `그룹 '${undoRec.groupName}' ${undoRec.cropCount}개 영역에 적용됨`,
            title: `그룹 '${undoRec.groupName}' (${undoRec.mode === "replace" ? "교체" : "추가"}) — 되돌리기로 직전 연결 복원`,
          }),
          Data.el("div", { className: "vgu-actions" },
            Data.el("button", {
              type: "button",
              id: "btn-group-undo",
              className: "mini-btn accent-outline",
              disabled: roleLocked,
              text: "되돌리기",
              onClick: () => undoLastGroupApplyUi(),
            }),
            Data.el("button", {
              type: "button",
              id: "btn-group-undo-dismiss",
              className: "vgu-close-btn",
              title: "되돌리기 알림 닫기",
              text: "×",
              onClick: () => Store.clearLastGroupApplyUndo(),
            }),
          ),
        );
      }
    }

    const isGroupsView = smart && activeFilter === "groups";
    grid.classList.toggle("is-groups-mode", isGroupsView);
    if (isGroupsView) {
      closeRefRolePopover();
      renderRefGroupsVault(grid, groups, roleLocked);
      return;
    }
    closeGroupApplyPopover();

    const filteredPool = activeFilter === "all"
      ? pool
      : pool.filter((item) => Data.normalizeRefRole(item && item.ref_role) === activeFilter);
    const visibleSheets = activeFilter === "all" ? sheets : [];

    grid.innerHTML = "";
    if (refRolePopoverAnchor && !document.body.contains(refRolePopoverAnchor)) {
      closeRefRolePopover();
    }
    if (!filteredPool.length && !visibleSheets.length) {
      const emptyMsg = (smart && activeFilter !== "all" && (pool.length || sheets.length))
        ? `"${Data.refRoleInfo(activeFilter).label}" 역할로 지정된 레퍼런스가 없습니다.`
        : "레퍼런스를 추가하거나 시트를 올려 오려내세요.";
      grid.append(Data.el("div", { className: "vault-empty", text: emptyMsg }));
      return;
    }

    const psState = Store.state.projectStyle || {};
    const styleBusy = !!(psState.describing || psState.saving);
    for (const item of filteredPool) {
      const thumbUrl = Api.apiUrl(item.thumb_url || "");
      const roleId = Data.normalizeRefRole(item && item.ref_role);
      const roleMeta = Data.refRoleInfo(roleId);
      const topBadge = smart
        ? Data.el("button", {
            type: "button",
            className: `ref-role-pill-btn ${roleMeta.badgeClass}`,
            title: `${roleMeta.label} 역할 — 클릭해 역할 변경 · 화풍 추출`,
            disabled: roleLocked,
            dataset: { refName: item.name, refRole: roleId },
            text: `${roleMeta.short} ▾`,
            onClick: (e) => {
              e.stopPropagation();
              openRefRolePopover(e.currentTarget, item.name, roleId, { missing: false });
            },
          })
        : Data.el("span", { className: "ref-card-type", text: "레퍼런스" });
      // Wave 1-B (D742 · #C99): 좌측 보관함 화풍 카드에서 1클릭 프로젝트 화풍 추출 트리거
      const styleExtractBtn = (smart && roleId === "style")
        ? Data.el("button", {
            type: "button",
            className: "ref-card-extract-btn",
            title: "이 화풍 이미지에서 프로젝트 공통 화풍 문구를 추출합니다 (POST /style/describe)",
            disabled: styleBusy,
            dataset: { styleExtractFile: item.name },
            onClick: (e) => {
              e.stopPropagation();
              triggerExtractProjectStyle(item.name, { force: false });
            },
          }, Data.icon("sparkles", 11), Data.el("span", { text: "화풍 추출" }))
        : null;
      const card = Data.el("div", {
        className: "ref-card",
        draggable: "true",
        title: "수정 영역으로 끌어다 놓거나 + 버튼으로 바로 연결",
      },
        topBadge,
        Data.el("div", { className: "ref-card-img" }, thumbUrl ? Data.el("img", { src: thumbUrl, alt: item.name }) : null),
        styleExtractBtn,
        Data.el("div", { className: "ref-card-label", text: item.name }),
        Data.el("button", {
          type: "button", className: "ref-card-attach-btn", text: "+", title: "현재 선택 영역에 연결",
          disabled: roleLocked,
          onClick: (e) => {
            e.stopPropagation();
            linkRefToPatches(item.name, Store.selectedPatches());
          },
        }),
      );
      card.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/dps-ref-file", item.name);
        e.dataTransfer.effectAllowed = "copy";
      });
      grid.append(card);
    }

    // 백그라운드 폴링 리렌더 시 좌측 보관함에 같은 파일 버튼이 그대로 있으면 열려 있는 역할 팝오버 앵커를 재연결한다
    const rpop = $("ref-role-popover");
    if (rpop && !rpop.classList.contains("hidden") && refRolePopoverScope === "vault"
        && refRolePopoverAnchor && !document.body.contains(refRolePopoverAnchor)) {
      const reBtn = (!roleLocked && refRolePopoverFile && typeof grid.querySelectorAll === "function")
        ? [...grid.querySelectorAll(".ref-role-pill-btn")].find((b) => b.dataset && b.dataset.refName === refRolePopoverFile)
        : null;
      if (reBtn) {
        refRolePopoverAnchor = reBtn;
      } else {
        closeRefRolePopover();
      }
    }

    for (const sh of visibleSheets) {
      const shLabel = sh.name || sh.path || "원화 시트";
      const previewUrl = Api.sheetUrl(Store.state.root, sh, "preview");
      const card = Data.el("div", {
        className: "ref-card",
        title: "클릭해 시트 오리기 · 4점 원근 열기",
        onClick: () => window.DPV2Overlays && window.DPV2Overlays.openSheetOverlay(sh.path),
      },
        Data.el("span", { className: "ref-card-type", text: "원화 시트" }),
        Data.el("div", { className: "ref-card-img" }, previewUrl ? Data.el("img", { src: previewUrl, alt: shLabel }) : null),
        Data.el("div", { className: "ref-card-label", text: shLabel }),
      );
      grid.append(card);
    }
  }

  // Wave 1-C (D743 · #C100): 좌측 보관함 [그룹] 탭 카드 리스트 렌더링
  function renderRefGroupsVault(grid, groups, roleLocked) {
    grid.innerHTML = "";
    if (groupApplyPopoverAnchor && !document.body.contains(groupApplyPopoverAnchor)) {
      closeGroupApplyPopover();
    }
    const allFiles = typeof Store.getAllRefFiles === "function" ? Store.getAllRefFiles() : [];
    const fileByName = new Map();
    for (const f of allFiles) {
      if (f && f.name) fileByName.set(f.name, f);
    }
    const selPatches = Store.selectedPatches();
    const selCount = selPatches.length;

    if (!groups.length) {
      grid.append(Data.el("div", { className: "vault-empty rg-vault-empty" },
        Data.el("p", { text: "등록된 캐릭터 프리셋 그룹이 없습니다." }),
        Data.el("small", { text: "자주 함께 쓰는 레퍼런스 시트를 묶어 여러 영역에 한 번에 연결하세요." }),
        Data.el("button", {
          type: "button",
          className: "mini-btn accent-outline",
          id: "btn-vault-empty-new-group",
          disabled: roleLocked,
          text: "+ 첫 그룹 만들기",
          onClick: () => {
            if (window.DPV2Overlays && typeof window.DPV2Overlays.openRefGroupModal === "function") {
              window.DPV2Overlays.openRefGroupModal(null);
            }
          },
        }),
      ));
      return;
    }

    for (const g of groups) {
      const files = Array.isArray(g.files) ? g.files : [];
      const missing = Array.isArray(g.missing) ? g.missing : [];
      const missingSet = new Set(missing);
      const previewFiles = files.slice(0, 4);
      const overflowCount = Math.max(0, files.length - 4);
      const subjectKo = typeof g.subject_ko === "string" ? g.subject_ko.trim() : "";

      const thumbRow = Data.el("div", { className: "rg-thumbs" });
      if (!files.length) {
        thumbRow.append(Data.el("div", { className: "rg-thumbs-empty", text: "포함된 레퍼런스가 없습니다 — [편집]에서 추가하세요" }));
      } else {
        for (const fname of previewFiles) {
          const isMiss = missingSet.has(fname) || !fileByName.has(fname);
          const isMain = g.main === fname;
          const row = fileByName.get(fname);
          const thumbUrl = (!isMiss && row && row.thumb_url) ? Api.apiUrl(row.thumb_url) : "";
          thumbRow.append(Data.el("div", {
            className: "rg-thumb" + (isMain ? " is-main" : "") + (isMiss ? " is-missing" : ""),
            title: isMiss ? `${fname} (폴더에 없음)` : (isMain ? `${fname} (대표 ★)` : fname),
          },
            thumbUrl
              ? Data.el("img", { src: thumbUrl, alt: fname })
              : Data.el("span", { className: "rg-thumb-miss-txt", text: isMiss ? "없음" : "?" }),
            isMain ? Data.el("span", { className: "rg-thumb-star", text: "★" }) : null,
          ));
        }
        if (overflowCount > 0) {
          thumbRow.append(Data.el("div", {
            className: "rg-thumb rg-thumb-more",
            title: `외 ${overflowCount}장 더 있음`,
            text: `+${overflowCount}`,
          }));
        }
      }

      const applyLabel = selCount > 1
        ? `선택 ${selCount}개에 연결`
        : (selCount === 1 ? "선택 영역에 연결" : "영역 선택 후 연결");

      const card = Data.el("div", {
        className: "ref-group-card" + (missing.length ? " has-missing" : ""),
        dataset: { groupId: g.id },
        style: g.color ? `--group-color:${g.color}` : undefined,
      },
        Data.el("div", { className: "rg-card-head" },
          Data.el("div", { className: "rg-card-title-wrap" },
            g.color ? Data.el("span", { className: "rg-color-bullet", style: `background:${g.color}` }) : null,
            Data.el("strong", { className: "rg-card-name", text: g.name, title: g.name }),
            Data.el("span", { className: "rg-count-pill", text: files.length ? `${files.length}장` : "빈 그룹" }),
            missing.length
              ? Data.el("span", {
                  className: "rg-missing-badge",
                  title: `레퍼런스 폴더에서 찾을 수 없는 파일: ${missing.join(", ")}`,
                  text: `없음 ${missing.length}`,
                })
              : null,
          ),
          Data.el("div", { className: "rg-card-head-btns" },
            Data.el("button", {
              type: "button",
              className: "rg-icon-btn",
              title: "그룹 편집",
              disabled: roleLocked,
              dataset: { groupEdit: g.id },
              text: "편집",
              onClick: (e) => {
                e.stopPropagation();
                if (window.DPV2Overlays && typeof window.DPV2Overlays.openRefGroupModal === "function") {
                  window.DPV2Overlays.openRefGroupModal(g);
                }
              },
            }),
            Data.el("button", {
              type: "button",
              className: "rg-icon-btn danger",
              title: "그룹 삭제",
              disabled: roleLocked,
              dataset: { groupDelete: g.id },
              text: "삭제",
              onClick: (e) => {
                e.stopPropagation();
                deleteGroupUi(g);
              },
            }),
          ),
        ),
        subjectKo
          ? Data.el("div", { className: "rg-card-subject", text: `대상: ${subjectKo}`, title: subjectKo })
          : null,
        thumbRow,
        Data.el("div", { className: "rg-card-actions" },
          Data.el("button", {
            type: "button",
            className: "rg-apply-btn",
            disabled: roleLocked || selCount === 0,
            dataset: { groupApply: g.id },
            title: selCount === 0
              ? "먼저 수정 영역을 1개 이상 선택해 주세요."
              : `그룹 '${g.name}'의 레퍼런스를 선택한 ${selCount}개 영역에 추가 연결합니다 (append)`,
            text: applyLabel,
            onClick: (e) => {
              e.stopPropagation();
              applyGroupToSelectedUi(g, "append");
            },
          }),
          Data.el("button", {
            type: "button",
            className: "rg-apply-menu-btn",
            disabled: roleLocked || selCount === 0,
            dataset: { groupApplyMenu: g.id },
            title: "추가 연결 / 기존 연결 교체 선택",
            text: "▾",
            onClick: (e) => {
              e.stopPropagation();
              openGroupApplyPopover(e.currentTarget, g);
            },
          }),
        ),
      );
      grid.append(card);
    }
  }

  // ── 2.5 BL-46 (#C89 · #C91 · Codex #1~#7): 생성 실패 까닭 정렬·잠금 판정·카드 렌더링 ──
  function getRunRetryLockReason() {
    if (Store.state.S && Store.state.S.running) {
      return { locked: true, reason: "running", msg: "생성이 실행 중입니다 — 끝난 뒤 다시 시도해 주세요." };
    }
    if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy) {
      return { locked: true, reason: "busy", msg: "모델 설정 저장이 끝난 뒤 다시 시도해 주세요." };
    }
    if (Store.state.freeApplyBusy) {
      return { locked: true, reason: "busy", msg: "합성 적용이 끝난 뒤 다시 시도해 주세요." };
    }
    const styleInfo = getStyleBusyInfo();
    if (styleInfo.busy) {
      return {
        locked: true,
        reason: "busy",
        msg: styleInfo.describing
          ? "프로젝트 화풍 추출이 끝난 뒤 다시 시도해 주세요."
          : "프로젝트 화풍 저장이 끝난 뒤 다시 시도해 주세요.",
      };
    }
    if (Store.state.assistBusy) {
      return { locked: true, reason: "busy", msg: "AI 프롬프트 작성이 끝난 뒤 다시 시도해 주세요." };
    }
    const pp = Store.state.postprocess;
    if (pp && (pp.submitting || pp.running || pp.busy)) {
      return { locked: true, reason: "busy", msg: "후보정 작업 또는 상태 저장이 끝난 뒤 다시 시도해 주세요." };
    }
    if (Store.state.runFlowBusy) {
      return { locked: true, reason: "busy", msg: "앞선 제출을 처리하는 중입니다" };
    }
    return { locked: false, reason: null, msg: "" };
  }

  function sortFailuresNewestFirst(list) {
    if (!Array.isArray(list) || !list.length) return [];
    return list
      .filter((item) => item && typeof item === "object")
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        const atA = (typeof a.item.at === "string" && a.item.at.trim()) || "";
        const atB = (typeof b.item.at === "string" && b.item.at.trim()) || "";
        if (atA !== atB) {
          if (!atA) return 1;
          if (!atB) return -1;
          return atB.localeCompare(atA);
        }
        const attA = Number.isInteger(a.item.attempt) ? a.item.attempt : 0;
        const attB = Number.isInteger(b.item.attempt) ? b.item.attempt : 0;
        if (attA !== attB) return attB - attA;
        return b.idx - a.idx;
      })
      .map((entry) => entry.item);
  }

  function buildFailureMoreDetails(moreKey, summaryText, restRows) {
    const more = Data.el("details", { className: "run-failure-more" },
      Data.el("summary", { text: summaryText }),
      ...restRows.map((f) => buildFailureRowEl(f)),
    );
    if (expandedFailureMoreKeys.has(moreKey)) more.open = true;
    more.addEventListener("toggle", () => {
      if (more.open) expandedFailureMoreKeys.add(moreKey);
      else expandedFailureMoreKeys.delete(moreKey);
    });
    return more;
  }

  function buildFailureRowEl(f, opts = {}) {
    const errText = (typeof f.error === "string" && f.error.trim())
      ? f.error.trim()
      : "실패한 까닭이 기록되지 않았습니다";
    const metaParts = [];
    if (Number.isInteger(f.attempt) && f.attempt > 0) metaParts.push(`시도 #${f.attempt}`);
    if (Number.isInteger(f.status)) metaParts.push(`HTTP ${f.status}`);
    if (typeof f.at === "string" && f.at.trim()) metaParts.push(f.at.trim());

    const showBilled = f.maybe_billed === true || opts.anyBilled === true;
    const showNonRetryable = f.retryable === false || opts.anyNonRetryable === true;
    const badges = [];
    if (showBilled) {
      badges.push(Data.el("span", {
        className: "run-failure-badge billed",
        text: opts.anyBilled && f.maybe_billed !== true ? "이전 시도 사용량 잡혔을 수 있음" : "사용량이 잡혔을 수 있음",
      }));
    }
    if (showNonRetryable) {
      badges.push(Data.el("span", {
        className: "run-failure-badge non-retryable",
        text: opts.anyNonRetryable && f.retryable !== false ? "재시도 비권장 건 포함" : "같은 조건 재시도 비권장",
      }));
    }

    const extraRows = Array.isArray(opts.extraRows) ? opts.extraRows : [];
    const moreEl = (extraRows.length > 0 && opts.moreKey)
      ? buildFailureMoreDetails(opts.moreKey, `이전 실패 ${extraRows.length}건 더 보기`, extraRows)
      : null;

    return Data.el("div", { className: "run-failure-item" },
      opts.patchName ? Data.el("div", { className: "run-failure-crop-head" },
        Data.el("strong", { className: "run-failure-crop-name", text: opts.patchName }),
        opts.patchExtraText
          ? Data.el("span", { className: "run-failure-extra", text: opts.patchExtraText })
          : (extraRows.length > 0 ? Data.el("span", { className: "run-failure-extra", text: `외 ${extraRows.length}건` }) : null),
      ) : null,
      Data.el("div", { className: "run-failure-error", text: errText }),
      (metaParts.length || badges.length) ? Data.el("div", { className: "run-failure-meta" },
        metaParts.length ? Data.el("span", { className: "run-failure-meta-text", text: metaParts.join(" · ") }) : null,
        ...badges,
      ) : null,
      showNonRetryable ? Data.el("div", {
        className: "run-failure-hint",
        text: "지시문·레퍼런스·모델을 바꿔 다시 시도하는 편을 권장합니다.",
      }) : null,
      moreEl,
    );
  }

  // BL-55 ①: 계획 자동 재조회 3회 상한 도달 시 비차단 회복 표지 및 [계획 다시 읽기]
  function renderPlanRetryBanner() {
    const banner = $("plan-retry-banner");
    if (!banner) return;
    const activeTab = Store.state.rightTab || "instruct";
    const visible = activeTab !== "retouch"
      && !!(Store.state.planBusyRetryExhausted || Store.state.planReloadBusy);
    banner.classList.toggle("hidden", !visible);
    if (!visible) return;
    const subEl = $("plan-retry-sub");
    if (subEl) {
      const errTxt = (Store.state.planBusyRetryError || "").trim();
      subEl.textContent = "자동 재조회를 멈췄습니다. 최신 실패 안내나 준비 상태를 확인하려면 다시 읽어 주세요.";
      subEl.title = errTxt ? `최근 응답: ${errTxt}` : "";
    }
    const btn = $("btn-reload-plan");
    if (btn) {
      btn.disabled = !!(Store.state.planReloadBusy || Store.state.runFlowBusy);
      btn.textContent = Store.state.planReloadBusy ? "다시 읽는 중…" : "계획 다시 읽기";
    }
  }

  async function reloadPlanManually() {
    if (Store.state.planReloadBusy || Store.state.runFlowBusy) {
      return { ok: false, reason: "busy" };
    }
    const reqRoot = Store.state.root || "";
    Store.state.planReloadBusy = true;
    renderPlanRetryBanner();
    let res = null;
    try {
      res = typeof Store.loadPlanOnly === "function"
        ? await Store.loadPlanOnly({ resetRetry: true })
        : await Store.loadPipelineAndPlan({ resetRetry: true }).then((r) => ({
            ok: !!(r && r.planOk),
            busy: !!(r && r.planRes && r.planRes.busy),
            error: (r && r.planRes && r.planRes.error) || "",
          }));
    } finally {
      Store.state.planReloadBusy = false;
    }
    if ((Store.state.root || "") !== reqRoot) {
      renderPlanRetryBanner();
      return res || { ok: false, superseded: true };
    }
    if (res && res.ok) {
      Store.emit("state");
      Store.toast("최신 생성 계획을 불러왔습니다.", "ok");
    } else if (!res || !res.superseded) {
      Store.emit("state");
      const reason = (res && res.error) ? ` (${res.error})` : "";
      Store.toast(`생성 계획 확인이 계속 지연되고 있습니다${reason} — 잠시 동안 자동으로 다시 확인합니다.`, "err");
    } else {
      renderPlanRetryBanner();
    }
    return res || { ok: false, error: "계획 조회 실패" };
  }

  // BL-55 ② 화면 보강: 실패 카드가 그린 실패 ID 집합과 계획의 retry_crops[].id 가 달라졌을 때 안내 토스트 표시
  function checkRetryCropsMismatch(shownIds, retryCrops, opts = {}) {
    if (!Array.isArray(retryCrops) || !retryCrops.length) return false;
    const shownSet = new Set((shownIds || []).filter((x) => typeof x === "string" && x.trim()));
    const planIds = new Set(retryCrops.map((r) => (r && typeof r.id === "string" ? r.id.trim() : "")).filter(Boolean));
    if (!planIds.size) return false;
    const diff = shownSet.size !== planIds.size || [...shownSet].some((id) => !planIds.has(id));
    if (!diff) {
      if (opts.dedup) lastRetryMismatchSig = "";
      return false;
    }
    const sig = `${[...shownSet].sort().join(",")}!=${[...planIds].sort().join(",")}`;
    if (opts.dedup && lastRetryMismatchSig === sig) return true;
    if (opts.dedup) lastRetryMismatchSig = sig;
    const names = retryCrops.map((r) => (r && r.name) || (r && r.id) || "").filter(Boolean).slice(0, 4).join(", ");
    Store.toast(
      names
        ? `재시도 대상 영역이 화면 표시와 달라졌습니다(${names}) — 승인 상자의 '재시도 영역'을 확인해 주세요.`
        : "재시도 대상 영역이 화면 표시와 달라졌습니다 — 승인 상자의 '재시도 영역'을 확인해 주세요."
    );
    return true;
  }

  function renderRunFailureCard(selList) {
    const card = $("run-failure-card");
    if (!card) return;
    const activeTab = Store.state.rightTab || "instruct";
    const patches = Array.isArray(selList) ? selList : [];
    const failedEntries = patches
      .map((p) => ({ patch: p, failures: sortFailuresNewestFirst(Array.isArray(p.failures) ? p.failures : []) }))
      .filter((entry) => entry.failures.length > 0);
    lastRenderedFailureIds = failedEntries.map((entry) => entry.patch.id);
    if (Store.state.plan && Store.state.plan.run && Array.isArray(Store.state.plan.run.retry_crops)) {
      checkRetryCropsMismatch(lastRenderedFailureIds, Store.state.plan.run.retry_crops, { dedup: true });
    } else {
      lastRetryMismatchSig = "";
    }

    // 실패가 사라진 영역의 펼침 상태만 정리(폴링·타 영역 진행 갱신 중에는 유지 — Codex #7)
    for (const k of [...expandedFailureMoreKeys]) {
      const cid = k.replace(/^(?:single|multi):/, "");
      const cur = Store.getCropFailures(cid);
      if (!Array.isArray(cur) || !cur.some((x) => x && typeof x === "object")) {
        expandedFailureMoreKeys.delete(k);
      }
    }

    const visible = activeTab !== "retouch" && failedEntries.length > 0;
    card.classList.toggle("hidden", !visible);
    const listEl = $("run-failure-list");
    let summaryEl = $("run-failure-summary");
    if (!summaryEl && typeof card.insertBefore === "function" && listEl && listEl.parentNode === card) {
      summaryEl = Data.el("div", { id: "run-failure-summary", className: "run-failure-meta hidden" });
      card.insertBefore(summaryEl, listEl);
    }
    if (!visible) {
      if (summaryEl) {
        summaryEl.classList.add("hidden");
        summaryEl.innerHTML = "";
      }
      if (listEl) listEl.innerHTML = "";
      return;
    }

    const isMultiSelected = patches.length > 1;
    const totalFailures = failedEntries.reduce((sum, e) => sum + e.failures.length, 0);
    const allNonRetryable = failedEntries.every((e) => e.failures.every((f) => f.retryable === false));
    const titleEl = $("run-failure-title");
    if (titleEl) {
      titleEl.textContent = failedEntries.length > 1
        ? `생성 실패 (${failedEntries.length}개 영역 · 총 ${totalFailures}건)`
        : isMultiSelected
          ? `생성 실패 (1/${patches.length}개 영역 · ${totalFailures}건)`
          : `생성 실패 (${totalFailures}건)`;
    }

    const lock = getRunRetryLockReason();
    const btnRetry = $("btn-retry-failed");
    if (btnRetry) {
      btnRetry.disabled = lock.locked || !failedEntries.length;
      btnRetry.textContent = Store.state.runFlowBusy
        ? "재시도 준비 중…"
        : failedEntries.length > 1 ? `실패 영역 다시 보내기 (${failedEntries.length})` : "다시 보내기";
      btnRetry.title = lock.locked
        ? lock.msg
        : allNonRetryable
          ? "같은 조건으로 다시 보내도 실패할 수 있습니다 · 한 번만 재시도하며 사내 사용량이 잡힙니다"
          : "실패한 요청을 현재 서버 조건으로 한 번만 다시 보냅니다 (사내 사용량이 잡힙니다)";
    }

    if (summaryEl) {
      summaryEl.innerHTML = "";
      summaryEl.classList.add("hidden");
    }
    if (listEl) {
      listEl.innerHTML = "";
      if (failedEntries.length === 1) {
        const entry = failedEntries[0];
        const rows = entry.failures;
        const primaryRows = rows.slice(0, 3);
        const restRows = rows.slice(3);
        const anyPrimaryBilled = primaryRows.some((x) => x.maybe_billed === true);
        const anyHiddenBilled = restRows.some((x) => x.maybe_billed === true);
        const anyPrimaryNonRetry = primaryRows.some((x) => x.retryable === false);
        const anyHiddenNonRetry = restRows.some((x) => x.retryable === false);

        // BL-54 ②: 접힌 4번째 이후 줄에만 maybe_billed / retryable=false 가 있는 경우에도 상단 요약에서 노출한다
        if (summaryEl && (anyHiddenBilled || (!anyPrimaryNonRetry && anyHiddenNonRetry))) {
          if (anyHiddenBilled) {
            summaryEl.append(Data.el("span", {
              className: "run-failure-badge billed",
              text: anyPrimaryBilled ? "접힌 이전 시도 사용량 잡혔을 수 있음" : "이전 시도 사용량 잡혔을 수 있음",
            }));
          }
          if (!anyPrimaryNonRetry && anyHiddenNonRetry) {
            summaryEl.append(Data.el("span", {
              className: "run-failure-badge non-retryable",
              text: "재시도 비권장 건 포함",
            }));
          }
          summaryEl.classList.toggle("hidden", summaryEl.children.length === 0);
        }

        primaryRows.forEach((f, idx) => {
          const rowOpts = {};
          if (idx === 0) {
            if (isMultiSelected) {
              rowOpts.patchName = entry.patch.name;
              if (rows.length > 1) rowOpts.patchExtraText = `총 ${rows.length}건`;
            }
            if (!summaryEl) {
              if (!anyPrimaryBilled && anyHiddenBilled) rowOpts.anyBilled = true;
              if (!anyPrimaryNonRetry && anyHiddenNonRetry) rowOpts.anyNonRetryable = true;
            }
          }
          listEl.append(buildFailureRowEl(f, rowOpts));
        });
        if (restRows.length) {
          const moreHints = [];
          if (anyHiddenBilled) moreHints.push("사용량이 잡혔을 수 있음");
          if (anyHiddenNonRetry) moreHints.push("재시도 비권장 포함");
          const moreLabel = `이전 실패 ${restRows.length}건 더 보기${moreHints.length ? ` (${moreHints.join(" · ")})` : ""}`;
          listEl.append(buildFailureMoreDetails(
            `single:${entry.patch.id}`,
            moreLabel,
            restRows
          ));
        }
      } else {
        for (const entry of failedEntries) {
          const restRows = entry.failures.slice(1);
          const anyBilled = entry.failures.some((x) => x.maybe_billed === true);
          const anyNonRetryable = entry.failures.some((x) => x.retryable === false);
          listEl.append(buildFailureRowEl(entry.failures[0], {
            patchName: entry.patch.name,
            anyBilled,
            anyNonRetryable,
            extraRows: restRows,
            moreKey: `multi:${entry.patch.id}`,
          }));
        }
      }
    }
  }

  function renderRefLimitBanner(patch, selList, isMulti, refSummary = null) {
    const limitBanner = $("ref-limit-banner");
    if (!limitBanner) return;
    limitBanner.innerHTML = "";
    const bannerRows = [];
    if (Api.can("v2_smart_refs") && patch) {
      const sum = refSummary || (typeof Store.getPatchRefSummary === "function" ? Store.getPatchRefSummary(patch) : null);
      if (isMulti) {
        const overPatches = (selList || [])
          .map((sp) => ({ patch: sp, sum: Store.getPatchRefSummary(sp) }))
          .filter((x) => x.sum && x.sum.overLimit);
        if (overPatches.length) {
          const detail = overPatches
            .slice(0, 3)
            .map((x) => `${x.patch.name}(${x.sum.totalInputs}/${x.sum.maxInputs}장)`)
            .join(", ");
          const extra = overPatches.length > 3 ? ` 외 ${overPatches.length - 3}개` : "";
          bannerRows.push({
            cls: "err",
            text: `모델 입력 상한 초과 영역 ${overPatches.length}개 — ${detail}${extra} (생성 시 차단됩니다)`,
          });
        }
      } else if (sum && sum.overLimit) {
        const refCapNote = Number.isFinite(sum.maxRefs) ? ` · 참조 최대 ${sum.maxRefs}장` : "";
        bannerRows.push({
          cls: sum.isEstimated ? "warn" : "err",
          text: sum.isEstimated
            ? `현재 모델 최대 ${sum.maxInputs}장(타깃 포함${refCapNote}) — 연결 기준 ${sum.overCount}장 초과 예상 (반영 후 확정됩니다).`
            : `현재 모델 최대 ${sum.maxInputs}장(타깃 포함${refCapNote}) — ${sum.overCount}장 초과로 생성 시 차단됩니다.`,
        });
      }
      if (!isMulti && sum && sum.noDesignWarn) {
        bannerRows.push({
          cls: "warn",
          text: "디자인 레퍼런스 없음 — 화풍·포즈만 전송되므로 수정 지시문 입력을 권장합니다.",
        });
      }
    }
    limitBanner.classList.toggle("hidden", bannerRows.length === 0);
    for (const row of bannerRows) {
      limitBanner.append(Data.el("div", { className: `ref-limit-row ${row.cls}`, text: row.text }));
    }
  }

  // ── 2.8 Wave 1-B 프로젝트 화풍 증류 바 · 추출 · 직접 편집 · 영역별 토글 (#C99 · D745 · D746) ──
  function getStyleExtractCandidates() {
    const seen = new Set();
    const styleRoleFiles = [];
    const otherFiles = [];
    const pool = (Store.state.R && Array.isArray(Store.state.R.pool)) ? Store.state.R.pool : [];
    const allFiles = (Store.state.R && Array.isArray(Store.state.R.all_files)) ? Store.state.R.all_files : [];
    const pushItem = (item) => {
      if (!item || typeof item.name !== "string" || !item.name || item.missing) return;
      if (item.name.includes("/") || item.name.includes("\\")) return;
      if (seen.has(item.name)) return;
      seen.add(item.name);
      const roleId = Data.normalizeRefRole(item.ref_role);
      const entry = { value: item.name, label: `${roleId === "style" ? "[화풍] " : ""}${item.name}`, role: roleId };
      if (roleId === "style") styleRoleFiles.push(entry);
      else otherFiles.push(entry);
    };
    for (const item of pool) pushItem(item);
    for (const item of allFiles) pushItem(item);
    const out = [...styleRoleFiles, ...otherFiles];
    if (Store.state.S && Store.state.S.canvas && Store.state.S.canvas.base_url) {
      out.push({ value: "__base__", label: "프로젝트 원화 (__base__)", role: "base" });
    } else if (!out.length) {
      out.push({ value: "__base__", label: "프로젝트 원화 (__base__)", role: "base" });
    }
    return out;
  }

  function formatStyleSourceLabel(ps) {
    if (!ps || !ps.source) return "";
    if (ps.source === "vlm") {
      if (ps.ref_file === "__base__") return "추출 출처: 프로젝트 원화";
      return ps.ref_file ? `추출 출처: ${ps.ref_file}` : "이미지에서 추출됨";
    }
    if (ps.source === "manual") return "직접 입력";
    return "";
  }

  function expandProjectStylePanel(nextMode = "") {
    syncStyleEditorRoot();
    if (!Api.can("v2_smart_refs")) return;
    const ps = Store.state.projectStyle || {};
    const wasExpanded = styleEditor.expanded;
    styleEditor.expanded = true;
    if (nextMode) styleEditor.mode = nextMode;
    if (!styleEditor.dirty && (nextMode === "edit" || !nextMode)) {
      styleEditor.draftEn = ps.style_note_en || "";
      styleEditor.draftKo = ps.summary_ko || "";
    }
    if (nextMode === "extract" && !styleEditor.selectedRef) {
      const cands = getStyleExtractCandidates();
      if (ps.ref_file && cands.some((c) => c.value === ps.ref_file)) {
        styleEditor.selectedRef = ps.ref_file;
      } else if (cands.length) {
        styleEditor.selectedRef = cands[0].value;
      }
    }
    // #C99 §13.2 5절: 화풍 패널을 열 때 GET /style 을 재조회해 stale_ref 와 seen 을 최신화한다
    if (!wasExpanded || nextMode) {
      Store.loadStyle(true).catch(() => {});
    }
    renderProjectStyleCard();
  }

  // #C113 (§15.4 1절): POST /style 200 · POST /style/describe status:"written" 응답의 rewrite_needed 안내 조립
  // - n >= 1: "AI 작성 영역 N곳을 다시 작성해야 합니다" 표시
  // - 0 또는 키 부재: 생략
  // - null: 수를 말하지 않는 안내 표시
  function formatStyleSaveToast(baseMsg, res) {
    const base = String(baseMsg || "").trim();
    if (!res || typeof res !== "object") return base;
    let rn;
    if (Object.prototype.hasOwnProperty.call(res, "rewrite_needed")) {
      rn = res.rewrite_needed;
    } else if (res.res && typeof res.res === "object" && Object.prototype.hasOwnProperty.call(res.res, "rewrite_needed")) {
      rn = res.res.rewrite_needed;
    } else {
      return base;
    }
    if (rn === undefined || rn === 0) return base;
    const stem = base.replace(/\.$/, "");
    if (Number.isInteger(rn) && rn >= 1) {
      return `${stem} — AI 작성 영역 ${rn}곳을 다시 작성해야 합니다.`;
    }
    if (rn === null) {
      return `${stem} — AI 작성 영역의 다시 작성 필요 여부를 확인해 주세요.`;
    }
    return base;
  }

  async function triggerExtractProjectStyle(refFile, opts = {}) {
    syncStyleEditorRoot();
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    const target = String(refFile || "").trim();
    if (!target) {
      styleEditor.expanded = true;
      styleEditor.mode = "extract";
      styleEditor.alertKind = "warn";
      styleEditor.alertMsg = "화풍을 추출할 이미지를 먼저 선택해 주세요.";
      renderProjectStyleCard();
      return { ok: false, error: styleEditor.alertMsg };
    }
    styleEditor.expanded = true;
    styleEditor.mode = "extract";
    styleEditor.selectedRef = target;
    styleEditor.alertMsg = "";
    styleEditor.alertKind = "";
    styleEditor.staleConflict = false;
    renderProjectStyleCard();
    const res = await Store.describeProjectStyle(target, { force: !!(opts && opts.force) });
    if (res && res.ok) {
      if (!styleEditor.dirty) {
        styleEditor.draftEn = (Store.state.projectStyle && Store.state.projectStyle.style_note_en) || "";
        styleEditor.draftKo = (Store.state.projectStyle && Store.state.projectStyle.summary_ko) || "";
      }
      styleEditor.staleConflict = false;
      styleEditor.alertMsg = "";
      styleEditor.alertKind = "";
      Store.toast(
        formatStyleSaveToast(
          res.cached
            ? "저장된 화풍 기억에서 불러왔습니다 (Forge 호출 0회)."
            : "이미지에서 프로젝트 화풍을 추출해 적용했습니다.",
          res
        ),
        "ok"
      );
      pulseCard("#project-style-card");
    } else if (res && res.stale) {
      styleEditor.staleConflict = !!styleEditor.dirty;
      styleEditor.alertKind = "warn";
      styleEditor.alertMsg = styleEditor.dirty
        ? "다른 곳에서 프로젝트 화풍이 바뀌어 최신 서버 정보를 불러왔습니다. 편집 중인 입력 내용은 유지했습니다 — 확인 후 다시 시도해 주세요."
        : (res.error || "프로젝트 설정이 다른 곳에서 바뀌어 최신 상태로 다시 불러왔습니다 — 다시 시도해 주세요.");
      Store.toast(styleEditor.alertMsg, "err");
    } else if (res && !res.superseded) {
      styleEditor.alertKind = "err";
      styleEditor.alertMsg = (res && res.error) || "화풍 추출에 실패했습니다.";
      Store.toast(styleEditor.alertMsg, "err");
    }
    renderProjectStyleCard();
    return res;
  }

  async function saveStyleFromEditor() {
    syncStyleEditorRoot();
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    const ps = Store.state.projectStyle || {};
    const enInp = $("inp-ps-note-en");
    const koInp = $("inp-ps-summary-ko");
    const noteEn = enInp ? enInp.value : styleEditor.draftEn;
    const summaryKo = koInp ? koInp.value : styleEditor.draftKo;
    styleEditor.draftEn = noteEn;
    styleEditor.draftKo = summaryKo;
    // #C99 3절: 공백뿐인 글은 서버에서 해제이므로 [저장]에서는 막고 명시적 [화풍 해제]로 안내한다
    if (!String(noteEn || "").trim()) {
      styleEditor.alertKind = "warn";
      styleEditor.alertMsg = (ps.active || ps.style_note_en)
        ? "공백뿐인 글로 저장하면 프로젝트 화풍이 해제됩니다 — 해제하려면 아래 [화풍 해제] 버튼을 눌러 주세요."
        : "영문 화풍 문구를 입력해 주세요.";
      Store.toast(styleEditor.alertMsg, "err");
      renderProjectStyleCard();
      return { ok: false, validation: "blank", error: styleEditor.alertMsg };
    }
    styleEditor.alertMsg = "";
    styleEditor.alertKind = "";
    const saveOpts = styleEditor.editBaseSeen ? { seen: styleEditor.editBaseSeen } : {};
    const res = await Store.saveProjectStyle({
      style_note_en: noteEn,
      summary_ko: summaryKo,
    }, saveOpts);
    if (res && res.ok) {
      styleEditor.dirty = false;
      styleEditor.editBaseSeen = null;
      styleEditor.focusBaseSeen = null;
      styleEditor.staleConflict = false;
      styleEditor.draftEn = (Store.state.projectStyle && Store.state.projectStyle.style_note_en) || "";
      styleEditor.draftKo = (Store.state.projectStyle && Store.state.projectStyle.summary_ko) || "";
      styleEditor.mode = "";
      styleEditor.alertMsg = "";
      styleEditor.alertKind = "";
      Store.toast(formatStyleSaveToast("프로젝트 화풍을 저장했습니다.", res), "ok");
      pulseCard("#project-style-card");
    } else if (res && res.stale) {
      // D745 · Codex #1: 409 stale 시 data.style 로 서버 상태·seen 만 갱신하고 사용자가 편집 중이던 미저장 입력은 절대 덮어쓰지 않으며,
      // 사용자가 충돌을 확인한 뒤 의도적으로 다시 [저장]할 수 있도록 editBaseSeen 을 최신 서버 seen 으로 재고정한다
      styleEditor.dirty = true;
      styleEditor.editBaseSeen = (Store.state.projectStyle && Store.state.projectStyle.seen) || null;
      styleEditor.staleConflict = true;
      styleEditor.alertKind = "warn";
      styleEditor.alertMsg = "다른 곳에서 프로젝트 화풍이 바뀌어 최신 서버 정보(새 seen)를 불러왔습니다. 편집 중인 입력은 유지했습니다 — [서버 값 불러오기] 또는 다시 [저장]해 주세요.";
      Store.toast(styleEditor.alertMsg, "err");
    } else if (res && !res.superseded) {
      // #C99 3절: 서버의 유효성 오류 문구(한글·전각·보이지 않는 문자·경로·422·500 등)를 그대로 표시
      styleEditor.alertKind = "err";
      styleEditor.alertMsg = (res && res.error) || "프로젝트 화풍을 저장하지 못했습니다.";
      Store.toast(styleEditor.alertMsg, "err");
    }
    renderProjectStyleCard();
    return res;
  }

  async function toggleProjectStyleActive(nextActive) {
    syncStyleEditorRoot();
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    styleEditor.alertMsg = "";
    styleEditor.alertKind = "";
    const res = await Store.saveProjectStyle({ active: !!nextActive });
    if (res && res.ok) {
      if (styleEditor.dirty && styleEditor.editBaseSeen && res.seenSent === styleEditor.editBaseSeen
          && Store.state.projectStyle && Store.state.projectStyle.seen) {
        styleEditor.editBaseSeen = Store.state.projectStyle.seen;
      }
      styleEditor.staleConflict = false;
      Store.toast(
        formatStyleSaveToast(
          nextActive ? "프로젝트 화풍을 켰습니다." : "프로젝트 화풍을 껐습니다 (문구·기억 보존).",
          res
        ),
        "ok"
      );
      pulseCard("#project-style-card");
    } else if (res && res.stale) {
      styleEditor.expanded = true;
      styleEditor.staleConflict = !!styleEditor.dirty;
      styleEditor.alertKind = "warn";
      styleEditor.alertMsg = styleEditor.dirty
        ? "다른 곳에서 프로젝트 화풍이 바뀌어 최신 서버 정보를 불러왔습니다. 편집 중인 입력은 유지했습니다."
        : (res.error || "프로젝트 설정이 다른 곳에서 바뀌어 최신 상태로 다시 불러왔습니다 — 다시 시도해 주세요.");
      Store.toast(styleEditor.alertMsg, "err");
    } else if (res && !res.superseded) {
      styleEditor.expanded = true;
      styleEditor.alertKind = "err";
      styleEditor.alertMsg = (res && res.error) || "프로젝트 화풍 상태를 변경하지 못했습니다.";
      Store.toast(styleEditor.alertMsg, "err");
    }
    renderProjectStyleCard();
    return res;
  }

  async function clearProjectStyle() {
    syncStyleEditorRoot();
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    const styleInfo = getStyleBusyInfo();
    if (styleInfo.busy) {
      const msg = "진행 중인 화풍 작업이 끝난 뒤 다시 시도해 주세요.";
      Store.toast(msg);
      return { ok: false, busy: true, error: msg };
    }
    // BL-60 ③: 확인 상자를 열기 전의 서버 seen 을 스냅샷해, 상자가 뜬 사이 다른 창이 저장한 화풍을 지우지 않게 409 로 보호한다
    const startRoot = Store.state.root || "";
    const psBefore = Store.state.projectStyle || {};
    const snapSeen = (styleEditor.dirty && typeof styleEditor.editBaseSeen === "string" && styleEditor.editBaseSeen)
      ? styleEditor.editBaseSeen
      : ((typeof styleEditor.focusBaseSeen === "string" && styleEditor.focusBaseSeen)
        ? styleEditor.focusBaseSeen
        : ((psBefore.loaded && typeof psBefore.seen === "string" && psBefore.seen)
          ? psBefore.seen
          : ((typeof psBefore.lastLoadedSeen === "string" && psBefore.lastLoadedSeen) ? psBefore.lastLoadedSeen : null)));
    const ok = await Data.askDialogConfirm(
      "프로젝트 공통 화풍을 해제할까요?\n(이전에 이미지에서 추출한 기억은 보존되어 다시 선택하면 추가 호출 없이 복원됩니다.)",
      { ok: "해제", cancel: "취소" }
    );
    if (!ok) return { ok: false, cancelled: true };
    if ((Store.state.root || "") !== startRoot) return { ok: false, superseded: true };
    styleEditor.alertMsg = "";
    styleEditor.alertKind = "";
    const res = await Store.saveProjectStyle({ style_note_en: "" }, snapSeen ? { seen: snapSeen } : {});
    if (res && res.ok) {
      styleEditor.dirty = false;
      styleEditor.editBaseSeen = null;
      styleEditor.focusBaseSeen = null;
      styleEditor.draftEn = "";
      styleEditor.draftKo = "";
      styleEditor.staleConflict = false;
      styleEditor.mode = "";
      Store.toast(formatStyleSaveToast("프로젝트 화풍을 해제했습니다 (추출 기억 보존).", res), "ok");
    } else if (res && res.stale) {
      styleEditor.staleConflict = !!styleEditor.dirty;
      styleEditor.alertKind = "warn";
      styleEditor.alertMsg = res.error || "프로젝트 설정이 다른 곳에서 바뀌어 최신 상태로 다시 불러왔습니다 — 다시 시도해 주세요.";
      Store.toast(styleEditor.alertMsg, "err");
    } else if (res && !res.superseded) {
      styleEditor.alertKind = "err";
      styleEditor.alertMsg = (res && res.error) || "프로젝트 화풍을 해제하지 못했습니다.";
      Store.toast(styleEditor.alertMsg, "err");
    }
    renderProjectStyleCard();
    return res;
  }

  async function toggleUseProjectStyleForPatches(patches, nextOn) {
    if (!Api.can("v2_smart_refs")) return { ok: false, unsupported: true };
    if (useStyleBusy || Store.state.runFlowBusy || Store.state.assistBusy) {
      Store.toast("진행 중인 작업이 끝난 뒤 영역 화풍 설정을 변경해 주세요.");
      return { ok: false, busy: true };
    }
    const list = (patches || []).filter(Boolean);
    if (!list.length) return { ok: false, saved: 0 };
    useStyleBusy = true;
    renderInspector();
    try {
      const res = await Store.setPatchesUseProjectStyle(list, !!nextOn);
      if (res.failed && res.failed.length) {
        const msg = res.failed.map((x) => `${x.name}(${x.error})`).join(", ");
        Store.toast(`영역 화풍 설정 실패: ${msg}`, "err");
      } else if (res.saved > 0) {
        const label = nextOn ? "프로젝트 화풍 적용 ON" : "프로젝트 화풍 적용 OFF";
        Store.toast(res.saved > 1 ? `${res.saved}개 영역: ${label}` : `${list[0].name}: ${label}`, "ok");
      }
      if (res.skippedNew && res.skippedNew.length) {
        Store.toast(`${res.skippedNew.join(", ")}: 새로 추가한 영역은 무료 [합성 적용] 후 설정할 수 있습니다.`);
      }
      return res;
    } finally {
      useStyleBusy = false;
      renderInspector();
    }
  }

  function renderProjectStyleCard() {
    syncStyleEditorRoot();
    const card = $("project-style-card");
    if (!card) return;
    const smart = Api.can("v2_smart_refs");
    card.classList.toggle("hidden", !smart);
    if (!smart) return;

    const ps = Store.state.projectStyle || {};
    // Codex #1: 편집 초안이 있는 동안 폴링이 다른 창의 새 seen 을 읽어 오면 기존 충돌 복구 UI 를 즉시 띄운다
    if (styleEditor.dirty && styleEditor.editBaseSeen && ps.loaded
        && typeof ps.seen === "string" && ps.seen && ps.seen !== styleEditor.editBaseSeen) {
      styleEditor.staleConflict = true;
      styleEditor.alertKind = "warn";
      if (!styleEditor.alertMsg) {
        styleEditor.alertMsg = "다른 곳에서 프로젝트 화풍이 바뀌어 최신 서버 정보를 불러왔습니다. 편집 중인 입력은 유지했습니다 — [서버 값 불러오기] 또는 다시 [저장]해 주세요.";
      }
    }
    const busy = !!(ps.saving || ps.describing);
    const hasSavedNote = !!(ps.style_note_en && ps.style_note_en.trim());
    const hasGetError = !!(ps.error && !ps.loaded);

    card.classList.toggle("is-active", !!ps.active);
    card.classList.toggle("has-stale", !!(ps.active && ps.stale_ref));
    card.classList.toggle("has-error", hasGetError);

    const chevEl = $("ps-chev");
    const expandBtn = $("btn-ps-expand");
    if (chevEl) chevEl.textContent = styleEditor.expanded ? "▾" : "▸";
    if (expandBtn) expandBtn.setAttribute("aria-expanded", styleEditor.expanded ? "true" : "false");

    const pillEl = $("ps-status-pill");
    if (pillEl) {
      pillEl.classList.remove("on", "busy", "err");
      if (ps.describing) {
        pillEl.textContent = "추출 중…";
        pillEl.classList.add("busy");
      } else if (ps.saving) {
        pillEl.textContent = "저장 중…";
        pillEl.classList.add("busy");
      } else if (hasGetError) {
        pillEl.textContent = "읽기 오류";
        pillEl.classList.add("err");
      } else if (ps.active) {
        pillEl.textContent = "ON";
        pillEl.classList.add("on");
      } else if (hasSavedNote) {
        pillEl.textContent = "꺼짐";
      } else {
        pillEl.textContent = "없음";
      }
    }

    const stalePill = $("ps-stale-pill");
    if (stalePill) {
      stalePill.classList.toggle("hidden", !(ps.active && ps.stale_ref));
    }

    const actionsEl = $("ps-head-actions");
    if (actionsEl) {
      actionsEl.innerHTML = "";
      if (hasGetError) {
        actionsEl.append(Data.el("button", {
          type: "button",
          id: "btn-ps-retry-load",
          className: "mini-btn",
          text: "다시 읽기",
          disabled: !!ps.loading,
          onClick: () => Store.loadStyle(true),
        }));
      } else if (ps.active) {
        if (ps.stale_ref && ps.ref_file) {
          actionsEl.append(Data.el("button", {
            type: "button",
            id: "btn-ps-reextract",
            className: "mini-btn warn-outline",
            text: "다시 뽑기",
            disabled: busy,
            title: `${ps.ref_file === "__base__" ? "프로젝트 원화" : ps.ref_file}에서 화풍을 새로 추출합니다`,
            onClick: () => triggerExtractProjectStyle(ps.ref_file, { force: true }),
          }));
        }
        actionsEl.append(
          Data.el("button", {
            type: "button",
            id: "btn-ps-open-edit",
            className: "mini-btn",
            text: "편집",
            disabled: busy,
            title: "영문 화풍 문구 보기 및 직접 편집",
            onClick: () => expandProjectStylePanel("edit"),
          }),
          Data.el("button", {
            type: "button",
            id: "btn-ps-turn-off",
            className: "mini-btn",
            text: "끄기",
            disabled: busy,
            title: "프로젝트 화풍 적용을 잠시 끕니다 (문구·기억 보존)",
            onClick: () => toggleProjectStyleActive(false),
          }),
        );
      } else if (hasSavedNote) {
        actionsEl.append(
          Data.el("button", {
            type: "button",
            id: "btn-ps-turn-on",
            className: "mini-btn accent-outline",
            text: "켜기",
            disabled: busy,
            title: "보관된 프로젝트 화풍을 다시 켭니다",
            onClick: () => toggleProjectStyleActive(true),
          }),
          Data.el("button", {
            type: "button",
            id: "btn-ps-open-edit",
            className: "mini-btn",
            text: "편집",
            disabled: busy,
            onClick: () => expandProjectStylePanel("edit"),
          }),
        );
      } else {
        actionsEl.append(
          Data.el("button", {
            type: "button",
            id: "btn-ps-open-extract",
            className: "mini-btn accent-outline",
            text: "화풍 이미지에서 추출",
            disabled: busy,
            onClick: () => expandProjectStylePanel("extract"),
          }),
          Data.el("button", {
            type: "button",
            id: "btn-ps-open-manual",
            className: "mini-btn",
            text: "직접 입력",
            disabled: busy,
            onClick: () => expandProjectStylePanel("edit"),
          }),
        );
      }
    }

    const sumEl = $("ps-summary-line");
    if (sumEl) {
      sumEl.innerHTML = "";
      if (ps.describing) {
        const who = ps.describingFile === "__base__" ? "프로젝트 원화" : (ps.describingFile || "이미지");
        sumEl.append(Data.el("span", {
          className: "ps-summary-main",
          text: `"${who}"에서 화풍 마감을 분석하고 있습니다… (최대 90초)`,
        }));
      } else if (hasGetError) {
        sumEl.append(Data.el("span", {
          className: "ps-summary-main",
          text: ps.error || "프로젝트 화풍 설정을 읽지 못했습니다.",
        }));
      } else if (ps.active) {
        const primaryTxt = (ps.summary_ko && ps.summary_ko.trim()) || ps.style_note_en;
        sumEl.append(Data.el("span", { className: "ps-summary-main", text: primaryTxt }));
        const srcTxt = formatStyleSourceLabel(ps);
        if (srcTxt) {
          sumEl.append(Data.el("div", { className: "ps-summary-meta" }, Data.el("span", { text: srcTxt })));
        }
        if (ps.summary_ko && ps.summary_ko.trim() && ps.style_note_en && styleEditor.expanded && styleEditor.mode === "extract" && !styleEditor.dirty) {
          sumEl.append(Data.el("div", { className: "ps-summary-en", text: ps.style_note_en }));
        }
        if (ps.stale_ref) {
          sumEl.append(Data.el("span", {
            className: "ps-summary-stale-hint",
            text: "원본 그림이 바뀌었거나 삭제되었습니다 — 화풍은 계속 적용 중이며 [다시 뽑기]로 갱신할 수 있습니다.",
          }));
        }
      } else if (hasSavedNote) {
        const previewTxt = (ps.summary_ko && ps.summary_ko.trim()) || ps.style_note_en;
        sumEl.append(Data.el("span", { text: `꺼짐 (보관 중): ${previewTxt}` }));
      } else {
        sumEl.append(Data.el("span", { text: "프로젝트 공통 화풍 없음 — 화풍 이미지에서 추출하거나 직접 입력해 AI 작성 마감에 통일 적용할 수 있습니다." }));
      }
    }

    const bodyEl = $("ps-body");
    if (bodyEl) {
      bodyEl.classList.toggle("hidden", !styleEditor.expanded);
    }
    if (!styleEditor.expanded) return;

    const alertEl = $("ps-alert");
    if (alertEl) {
      alertEl.innerHTML = "";
      const activeErr = styleEditor.alertMsg || (hasGetError ? ps.error : "");
      const showAlert = !!activeErr;
      alertEl.classList.toggle("hidden", !showAlert);
      alertEl.classList.remove("err", "warn");
      if (showAlert) {
        alertEl.classList.add(styleEditor.alertKind === "warn" ? "warn" : "err");
        alertEl.append(Data.el("span", { text: activeErr }));
        if (styleEditor.staleConflict && styleEditor.dirty) {
          alertEl.append(Data.el("div", { className: "ps-alert-actions" },
            Data.el("button", {
              type: "button",
              id: "btn-ps-accept-server",
              className: "mini-btn",
              text: "서버 값 불러오기",
              disabled: busy,
              onClick: () => {
                styleEditor.dirty = false;
                styleEditor.editBaseSeen = null;
                styleEditor.focusBaseSeen = null;
                styleEditor.staleConflict = false;
                styleEditor.draftEn = ps.style_note_en || "";
                styleEditor.draftKo = ps.summary_ko || "";
                styleEditor.alertMsg = "";
                styleEditor.alertKind = "";
                renderProjectStyleCard();
              },
            }),
          ));
        }
      }
    }

    const showExtract = styleEditor.mode === "extract" || !styleEditor.mode;
    const showEdit = styleEditor.mode === "edit" || styleEditor.dirty || !styleEditor.mode;

    const extractRow = $("ps-extract-row");
    if (extractRow) {
      extractRow.classList.toggle("hidden", !showExtract);
      const selEl = $("ps-ref-select");
      const cands = getStyleExtractCandidates();
      if (selEl) {
        const curChoice = styleEditor.selectedRef && cands.some((c) => c.value === styleEditor.selectedRef)
          ? styleEditor.selectedRef
          : (ps.ref_file && cands.some((c) => c.value === ps.ref_file) ? ps.ref_file : (cands[0] ? cands[0].value : ""));
        styleEditor.selectedRef = curChoice;
        selEl.innerHTML = "";
        for (const c of cands) {
          const opt = Data.el("option", { value: c.value, text: c.label });
          if (c.value === curChoice) opt.selected = true;
          selEl.append(opt);
        }
        selEl.disabled = busy || !cands.length;
      }
      const btnRunExt = $("btn-ps-run-extract");
      if (btnRunExt) {
        btnRunExt.disabled = busy || !cands.length;
        btnRunExt.textContent = ps.describing ? "추출 중…" : "추출";
      }
      const btnForceExt = $("btn-ps-force-extract");
      if (btnForceExt) {
        const showForce = !!(ps.source === "vlm" && ps.ref_file && styleEditor.selectedRef === ps.ref_file);
        btnForceExt.classList.toggle("hidden", !showForce);
        btnForceExt.disabled = busy || !cands.length;
      }
    }

    const editWrap = $("ps-edit-wrap");
    if (editWrap) {
      editWrap.classList.toggle("hidden", !showEdit);
      if (showEdit) {
        const enInp = $("inp-ps-note-en");
        const koInp = $("inp-ps-summary-ko");
        const nextEn = styleEditor.dirty ? styleEditor.draftEn : (ps.style_note_en || "");
        const nextKo = styleEditor.dirty ? styleEditor.draftKo : (ps.summary_ko || "");
        if (enInp) {
          if (document.activeElement !== enInp) enInp.value = nextEn;
          enInp.disabled = busy;
        }
        if (koInp) {
          if (document.activeElement !== koInp) koInp.value = nextKo;
          koInp.disabled = busy;
        }
        const cntEl = $("ps-char-count");
        if (cntEl) {
          const len = (enInp ? enInp.value : nextEn).length;
          cntEl.textContent = `${len}/240`;
          cntEl.classList.toggle("over", len > 240);
        }
        const btnSave = $("btn-ps-save");
        if (btnSave) btnSave.disabled = busy;
        const btnClear = $("btn-ps-clear");
        if (btnClear) {
          btnClear.classList.toggle("hidden", !hasSavedNote && !ps.active);
          btnClear.disabled = busy;
        }
        const btnCancel = $("btn-ps-cancel-edit");
        if (btnCancel) btnCancel.disabled = busy;
      }
    }

    // #C99 11절: 화풍 변경 시 영향받는 AI 작성 영역 안내 (로컬 보유 스펙 기반)
    const impactEl = $("ps-impact-note");
    if (impactEl && typeof Store.getStyleImpactSummary === "function") {
      const imp = Store.getStyleImpactSummary();
      impactEl.classList.toggle("hidden", imp.total === 0);
      if (imp.total > 0) {
        if (imp.assistFollowCount > 0) {
          const suffix = imp.loadedCount < imp.total ? " 이상(확인된 영역 기준)이" : "가";
          impactEl.textContent = `화풍을 켜거나 바꾸면 AI로 작성된 영역 ${imp.assistFollowCount}개${suffix} 다시 작성 대상이 됩니다 (직접 입력·기본 영역 제외).`;
        } else if (imp.loadedCount < imp.total) {
          impactEl.textContent = "화풍을 켜거나 바꾸면 AI로 작성해 둔 영역은 다음 생성 시 다시 작성됩니다 (직접 입력·기본 영역 제외).";
        } else {
          impactEl.textContent = "현재 AI로 작성된 영향 대상 영역 없음 (직접 입력·기본 영역은 화풍과 무관).";
        }
      }
    }
  }

  function renderPatchStyleRow(patch, selList, isMulti, specLocked) {
    const rowEl = $("patch-style-row");
    if (!rowEl) return;
    rowEl.innerHTML = "";
    const smart = Api.can("v2_smart_refs");
    if (!smart || !patch) {
      rowEl.classList.add("hidden");
      return;
    }
    const ps = Store.state.projectStyle || {};
    const list = (selList && selList.length) ? selList : [patch];
    // 단일·다중 선택 시 미로드 영역 스펙을 조용히 채워 정확한 use_project_style 상태·혼합 여부를 표시한다
    if (Api.can("v2_spec_edit")) {
      for (const sp of list) {
        if (sp && sp.meta && !sp.meta.specLoaded && !sp.meta.needsApplyForSpec && sp.meta._lastLoadOk !== false) {
          Store.loadSpec(sp.id, false);
        }
      }
    }
    const anyOverrideOff = list.some((p) => p && p.meta && p.meta.useProjectStyle === false);
    const anyAppliedStyle = list.some((p) => p && p.meta && !!(p.meta.projectStyle && p.meta.projectStyle.trim()));
    const anyStyleUnreadable = list.some(isProjectStyleUnreadableSpec);
    const showRow = !!(ps.active || (ps.style_note_en && ps.style_note_en.trim()) || anyOverrideOff || anyAppliedStyle || anyStyleUnreadable);
    rowEl.classList.toggle("hidden", !showRow);
    rowEl.classList.toggle("is-error", anyStyleUnreadable);
    if (!showRow) return;

    const locked = !!(specLocked || useStyleBusy || ps.saving || ps.describing);
    if (isMulti) {
      // Codex #6: 적용 가능한 선택 영역 중 아직 스펙을 읽지 못한 항목이 있으면 기본값 ON 으로 오판하지 않고
      // 조회 완료(또는 재조회) 전까지 일괄 토글 방향을 확정하지 않는다
      const applicable = list.filter((p) => p && p.meta && !p.meta.needsApplyForSpec);
      const unloaded = applicable.filter((p) => !p.meta.specLoaded);
      if (applicable.length === 0) {
        rowEl.classList.toggle("is-applied", false);
        rowEl.append(
          Data.el("button", {
            type: "button",
            id: "btn-toggle-use-project-style",
            className: "patch-style-toggle",
            disabled: true,
            title: "새로 추가한 영역은 무료 [합성 적용] 후 설정할 수 있습니다",
          }, Data.el("span", { className: "patch-style-dot" }), Data.el("span", { text: "프로젝트 화풍 · 적용 전" })),
          Data.el("span", { className: "patch-style-desc", text: "무료 [합성 적용] 후 설정 가능" }),
        );
        return;
      }
      if (unloaded.length > 0) {
        const failedLoads = unloaded.filter((p) => p.meta._lastLoadOk === false);
        rowEl.classList.toggle("is-applied", false);
        if (failedLoads.length > 0) {
          rowEl.append(
            Data.el("button", {
              type: "button",
              id: "btn-toggle-use-project-style",
              className: "patch-style-toggle",
              disabled: locked,
              title: "일부 영역의 스펙을 읽지 못했습니다 — 클릭해 다시 읽습니다",
              onClick: () => {
                for (const fp of failedLoads) Store.loadSpec(fp.id, true);
              },
            }, Data.el("span", { className: "patch-style-dot" }), Data.el("span", { text: "프로젝트 화풍 다시 읽기" })),
            Data.el("span", { className: "patch-style-desc", text: `${failedLoads.length}개 영역 스펙 읽기 실패 — 재조회 필요` }),
          );
        } else {
          rowEl.append(
            Data.el("button", {
              type: "button",
              id: "btn-toggle-use-project-style",
              className: "patch-style-toggle",
              disabled: true,
              title: "선택한 영역들의 프로젝트 화풍 설정을 확인하는 중입니다",
            }, Data.el("span", { className: "patch-style-dot" }), Data.el("span", { text: "프로젝트 화풍 확인 중…" })),
            Data.el("span", { className: "patch-style-desc", text: `선택한 ${list.length}개 영역 스펙 확인 중…` }),
          );
        }
        return;
      }
      const commonUse = Store.getCommonOrMixed(applicable, (p) => p.meta.useProjectStyle !== false);
      const nextVal = commonUse.mixed ? true : !commonUse.value;
      const cls = commonUse.mixed ? "mixed" : (commonUse.value ? "on" : "");
      const btnLabel = commonUse.mixed
        ? "프로젝트 화풍 · 혼합됨"
        : (commonUse.value ? "프로젝트 화풍 ON" : "프로젝트 화풍 OFF");
      const appliedCount = applicable.filter((p) => p && p.meta && !!(p.meta.projectStyle && p.meta.projectStyle.trim())).length;
      rowEl.classList.toggle("is-applied", !commonUse.mixed && commonUse.value && !!ps.active);
      rowEl.append(
        Data.el("button", {
          type: "button",
          id: "btn-toggle-use-project-style",
          className: `patch-style-toggle ${cls}`.trim(),
          disabled: locked,
          title: commonUse.mixed
            ? "선택한 영역들의 프로젝트 화풍 적용 여부가 섞여 있습니다 — 클릭 시 모두 적용합니다"
            : "선택한 영역들의 프로젝트 화풍 적용을 일괄 전환합니다",
          onClick: () => toggleUseProjectStyleForPatches(list, nextVal),
        }, Data.el("span", { className: "patch-style-dot" }), Data.el("span", { text: btnLabel })),
        Data.el("span", {
          className: "patch-style-desc",
          text: commonUse.mixed
            ? `${applicable.length}개 영역 혼합 · 클릭 시 일괄 적용`
            : (appliedCount > 0 ? `실제 적용 확인 ${appliedCount}/${applicable.length}개` : `${applicable.length}개 영역 대상`),
        }),
      );
      return;
    }

    const useOn = patch.meta.useProjectStyle !== false;
    const effStyle = (patch.meta.projectStyle && patch.meta.projectStyle.trim()) || "";
    const isNewUnapplied = !!patch.meta.needsApplyForSpec;
    const singleUnloaded = !isNewUnapplied && !patch.meta.specLoaded;
    const singleLoadFailed = singleUnloaded && patch.meta._lastLoadOk === false;
    rowEl.classList.toggle("is-applied", !!effStyle);

    let descText = "";
    if (singleLoadFailed) {
      descText = "영역 스펙을 읽지 못했습니다 — 클릭해 다시 읽어 주세요";
    } else if (singleUnloaded) {
      descText = "영역 스펙 확인 중…";
    } else if (isProjectStyleUnreadableSpec(patch)) {
      descText = patch.meta.specWhy;
    } else if (effStyle) {
      descText = patch.meta.promptSource === "manual"
        ? `AI 작성 시 적용 (직접 입력 본문 무관): ${effStyle}`
        : `적용 중: ${effStyle}`;
    } else if (ps.active) {
      if (!useOn) {
        descText = "이 영역은 프로젝트 화풍을 따르지 않음";
      } else if (isNewUnapplied) {
        descText = "무료 [합성 적용] 후 설정·적용 확인 가능";
      } else if (patch.meta.specState === "template") {
        descText = "지시문 저장·AI 작성 시 적용됨 (기본 글 영역 무관)";
      } else {
        descText = "이 영역 자체 화풍(style_note)이 있어 프로젝트 화풍 미적용";
      }
    } else {
      descText = useOn ? "프로젝트 화풍이 꺼져 있습니다" : "프로젝트 화풍 꺼짐 · 이 영역은 제외됨";
    }

    rowEl.append(
      Data.el("button", {
        type: "button",
        id: "btn-toggle-use-project-style",
        className: "patch-style-toggle" + (!singleUnloaded && useOn ? " on" : ""),
        disabled: locked || isNewUnapplied || (singleUnloaded && !singleLoadFailed),
        "aria-pressed": singleUnloaded ? "false" : (useOn ? "true" : "false"),
        title: isNewUnapplied
          ? "새로 추가한 영역은 무료 [합성 적용] 후 화풍 적용 여부를 설정할 수 있습니다"
          : (singleLoadFailed
            ? "영역 스펙을 다시 읽습니다"
            : (singleUnloaded
              ? "영역 스펙을 확인하는 중입니다"
              : (useOn ? "이 영역에 프로젝트 화풍을 따릅니다 (클릭 시 제외)" : "이 영역은 프로젝트 화풍에서 제외되어 있습니다 (클릭 시 다시 따름)"))),
        onClick: () => {
          if (singleLoadFailed) {
            Store.loadSpec(patch.id, true);
            return;
          }
          toggleUseProjectStyleForPatches([patch], !useOn);
        },
      }, Data.el("span", { className: "patch-style-dot" }), Data.el("span", {
        text: singleLoadFailed
          ? "이 영역 화풍 다시 읽기"
          : (singleUnloaded ? "이 영역 화풍 확인 중…" : (useOn ? "이 영역 화풍 ON" : "이 영역 화풍 OFF")),
      })),
      Data.el("span", {
        className: "patch-style-desc",
        id: "patch-style-desc",
        text: descText,
        title: effStyle || descText,
      }),
    );
  }

  // ── 3. 우측 3탭 컨텍스트 인스펙터 ──
  function renderInspector() {
    const patch = Store.primaryPatch();
    const selList = Store.selectedPatches();
    const isMulti = selList.length > 1;
    renderPlanRetryBanner();
    renderRunFailureCard(selList);
    renderProjectStyleCard();

    // 탭 배지
    const candCount = patch ? patch.candidates.length : 0;
    const badge = $("tab-cand-badge");
    if (badge) {
      badge.textContent = String(candCount);
      badge.classList.toggle("hidden", candCount === 0);
    }

    // ── TAB 1: 지시 · 모델 ──
    const empty1 = $("instruct-empty");
    const cont1 = $("instruct-content");
    if (empty1) empty1.classList.toggle("hidden", !!patch);
    if (cont1) cont1.classList.toggle("hidden", !patch);
    if (!patch) {
      lastAutoOpenRawKey = "";
      const pop = $("model-popover");
      if (pop) pop.classList.add("hidden");
    }

    if (patch) {
      // #C13-3: 생성 흐름 또는 AI 프롬프트 작성이 도는 동안 지시문·목적·AI 자동·원문·저장·프리셋 입력을 잠근다
      const specLocked = !!(Store.state.runFlowBusy || Store.state.assistBusy);
      const msb = $("multi-select-banner");
      const headCard = $("single-patch-head-card");
      if (msb) msb.classList.toggle("hidden", !isMulti);
      if (headCard) headCard.classList.toggle("hidden", isMulti);
      if (isMulti) {
        const msbTitle = $("msb-title");
        if (msbTitle) msbTitle.textContent = `${selList.length}개 영역 동시 편집 중 (Shift/Ctrl)`;
      } else {
        const nameInp = $("inp-patch-name");
        if (nameInp && document.activeElement !== nameInp) nameInp.value = patch.name;
        const kindBadge = $("patch-kind-badge");
        if (kindBadge) {
          kindBadge.textContent = patch.isFull ? "전체 화면" : "부분 수정";
          kindBadge.classList.toggle("is-full", !!patch.isFull);
        }
        const [x1, y1, x2, y2] = patch.rect;
        const rw = x2 - x1, rh = y2 - y1;
        const infoEl = $("crop-auto-info");
        if (infoEl) {
          infoEl.innerHTML = "";
          if (patch.isFull) {
            infoEl.append(
              Data.el("span", { text: `전체 캔버스 ${rw}×${rh}px · [0, 0, ${rw}, ${rh}] 고정` }),
              Data.el("span", { className: "help-tip", text: "?", title: "원본 전체(Base)를 기준으로 편집합니다 (3:1 비율 제한 면제 · auto_mask·tone 스킵)" }),
            );
          } else {
            const af = Data.computeAutoCropFrame(patch.rect, Canvas.view.imgW || 1024, Canvas.view.imgH || 1024);
            infoEl.append(
              Data.el("span", { text: `선택 ${rw}×${rh}px · AI 자동 크롭 ${af.w}×${af.h}px` }),
              Data.el("span", { className: "help-tip", text: "?", title: "원본 훼손 없이 주변 맥락을 함께 보도록 128px 배수로 자동 계산됩니다." }),
            );
          }
        }
      }

      // 5종(+ v2_full_edit ON 시 6번째 단독 추출) 작업 목적 그리드 (고유 시맨틱 컬러 연동 · D778 · D784)
      const pg = $("purpose-grid");
      const commonPurp = Store.getCommonOrMixed(selList, (p) => p.meta.purpose);
      const themeMode = Store.activeTheme().mode;
      const canFullEdit = Api.can("v2_full_edit");
      const hasSavedSoloOff = !canFullEdit && selList.some((p) => p.meta.purpose === "extract_solo");
      const roSoloBadge = $("purpose-readonly-solo-badge");
      const purpSub = $("purpose-card-sub");
      if (roSoloBadge) roSoloBadge.classList.toggle("hidden", !hasSavedSoloOff);
      if (purpSub) purpSub.classList.toggle("hidden", hasSavedSoloOff);
      if (pg) {
        pg.innerHTML = "";
        const visiblePurps = typeof Data.visiblePurposes === "function"
          ? Data.visiblePurposes(Api.can)
          : Data.PURPOSES.filter((pr) => !pr.flag || Api.can(pr.flag));
        for (const pr of visiblePurps) {
          const pc = Data.purposeColor(pr.id, themeMode);
          const pSoft = Data.hexToRgba(pc, themeMode === "light" ? 0.12 : 0.17);
          const pBorder = Data.hexToRgba(pc, themeMode === "light" ? 0.55 : 0.62);
          const btn = Data.el("button", {
            type: "button",
            className: "purpose-btn" + (!commonPurp.mixed && commonPurp.value === pr.id ? " on" : ""),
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
                // #C09-1: 아직 읽지 않은 패치는 나머지 칸(지시문·AI 자동)을 서버에서 채워 둔다
                if (!sp.meta.specLoaded && Api.can("v2_spec_edit")) Store.loadSpec(sp.id);
              }
              Store.emit("selection");
            },
          }, Data.el("span", { className: "purpose-btn-ico" }, Data.icon(pr.icon, 13)), Data.el("span", { text: pr.label }));
          pg.append(btn);
        }
        if (isMulti && commonPurp.mixed) {
          const mb = Data.el("span", { className: "mixed-badge", text: "목적 혼합됨 · 클릭 시 일괄 적용" });
          mb.style.gridColumn = "1 / -1";
          pg.append(mb);
        }
      }

      // Wave 2-C (#C103 · D784): extract_solo 선택 + v2_smart_refs ON 시 포즈+디자인 1줄 팁 · OFF 저장본 읽기 전용 안내
      const soloTipEl = $("purpose-solo-tip");
      const isSoloActive = (!commonPurp.mixed && commonPurp.value === "extract_solo")
        || (!isMulti && patch.meta.purpose === "extract_solo");
      if (soloTipEl) {
        if (isSoloActive && Api.can("v2_smart_refs")) {
          soloTipEl.classList.remove("hidden");
          soloTipEl.classList.toggle("is-readonly", hasSavedSoloOff);
          soloTipEl.textContent = hasSavedSoloOff
            ? "단독 추출(읽기 전용) 유지 중 · 포즈(러프/3D) + 디자인(스탠딩) 레퍼런스를 함께 연결하면 정합도가 높아집니다."
            : "포즈(러프/3D) + 디자인(스탠딩) 레퍼런스를 함께 연결하면 정합도가 높아집니다.";
        } else if (hasSavedSoloOff) {
          soloTipEl.classList.remove("hidden");
          soloTipEl.classList.add("is-readonly");
          soloTipEl.textContent = "단독 인물 추출 기능이 꺼져 있어 기존 '단독 추출' 목적이 읽기 전용으로 유지됩니다(지시문 저장 시 목적 유지).";
        } else {
          soloTipEl.classList.add("hidden");
          soloTipEl.classList.remove("is-readonly");
          soloTipEl.textContent = "";
        }
      }

      // 목적별 모델 추천 배너
      const curPurp = Data.purposeInfo(commonPurp.mixed ? patch.meta.purpose : (commonPurp.value || patch.meta.purpose));
      const commonModel = Store.getCommonOrMixed(selList, (p) => p.effectiveModel);
      const recBanner = $("purpose-model-rec");
      if (recBanner) {
        const recModelObj = Data.modelCatalog().find((m) => m.name === curPurp.recModel);
        if (recModelObj && recModelObj.available !== false && (commonModel.mixed || commonModel.value !== recModelObj.name)) {
          recBanner.classList.remove("hidden");
          recBanner.innerHTML = "";
          recBanner.append(
            Data.el("span", {}, Data.el("b", { text: curPurp.short }), " 추천: ", Data.el("b", { text: recModelObj.shortName })),
            Data.el("button", {
              type: "button", className: "mini-btn accent-outline",
              disabled: specLocked || !!Store.state.cropGenBusy || !!Store.state.pipelineSettingsBusy || !!Store.state.freeApplyBusy || (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()),
              text: isMulti ? `${selList.length}개 적용` : "이 영역에 적용",
              onClick: () => applyModelSelection(recModelObj.name),
            }),
          );
        } else {
          recBanner.classList.add("hidden");
        }
      }

      // 연결된 레퍼런스 목록 · 다중 전송 토글 · 입력 상한/디자인 0장 배너 (Wave 1-A)
      const smartRefs = Api.can("v2_smart_refs");
      const refWriteLocked = isRefWriteLocked();
      const refSummary = typeof Store.getPatchRefSummary === "function"
        ? Store.getPatchRefSummary(patch)
        : {
            smart: false,
            files: (patch.refCrop && Array.isArray(patch.refCrop.files)) ? patch.refCrop.files : [],
            sendAll: false,
            sentFiles: [],
            totalInputs: 1,
            maxInputs: null,
            maxRefs: null,
            overLimit: false,
            overCount: 0,
            noDesignWarn: false,
            refPending: !!(patch.refCrop && patch.refCrop.status === "pending"),
          };
      const files = refSummary.files;

      const sendAllBar = $("ref-send-all-bar");
      if (sendAllBar) {
        sendAllBar.innerHTML = "";
        const multiEligible = isMulti
          ? selList.filter((sp) => {
              const f = sp.refCrop && Array.isArray(sp.refCrop.files) ? sp.refCrop.files : [];
              return f.length >= 2 || !!(sp.refCrop && sp.refCrop.send_all === true);
            })
          : [];
        const showSendAll = smartRefs && (isMulti ? multiEligible.length > 0 : (files.length >= 2 || refSummary.sendAll));
        sendAllBar.classList.toggle("hidden", !showSendAll);
        if (showSendAll) {
          if (isMulti) {
            const commonSend = Store.getCommonOrMixed(multiEligible, (sp) => !!(sp.refCrop && sp.refCrop.send_all === true));
            const nextVal = commonSend.mixed ? true : !commonSend.value;
            const cls = commonSend.mixed ? "mixed" : (commonSend.value ? "on" : "");
            const label = commonSend.mixed
              ? "모든 연결 참조 전송 · 혼합됨"
              : (commonSend.value ? "모든 연결 참조 전송 ON" : "모든 연결 참조 전송 OFF");
            sendAllBar.append(
              Data.el("button", {
                type: "button",
                id: "btn-toggle-send-all",
                className: `ref-send-all-btn ${cls}`.trim(),
                disabled: refWriteLocked,
                title: commonSend.mixed ? "클릭 시 선택한 다중 참조 영역을 모두 켭니다" : "선택한 영역의 다중 참조 전송을 일괄 전환합니다",
                onClick: () => toggleSendAllForPatches(multiEligible, nextVal),
              }, Data.el("span", { className: "ref-send-all-dot" }), Data.el("span", { text: label })),
              Data.el("span", {
                className: "ref-send-all-sub",
                text: commonSend.mixed ? `대상 ${multiEligible.length}개 · 클릭 시 일괄 켜기` : `대상 ${multiEligible.length}개 영역`,
              }),
            );
          } else {
            const isOn = refSummary.sendAll;
            sendAllBar.append(
              Data.el("button", {
                type: "button",
                id: "btn-toggle-send-all",
                className: "ref-send-all-btn" + (isOn ? " on" : ""),
                disabled: refWriteLocked,
                "aria-pressed": isOn ? "true" : "false",
                title: isOn
                  ? "연결된 모든 레퍼런스를 모델에 전송합니다 (클릭 시 대표 1장만 전송)"
                  : "현재 대표 레퍼런스 1장만 전송합니다 (클릭 시 연결된 모든 참조 전송)",
                onClick: () => toggleSendAllForPatches([patch], !isOn),
              }, Data.el("span", { className: "ref-send-all-dot" }), Data.el("span", { text: "모든 연결 참조 전송" })),
              Data.el("span", {
                className: "ref-send-all-sub",
                text: isOn ? `${refSummary.sentFiles.length}장 모두 전송` : `대표 1장만 전송 (${files.length}장 중)`,
              }),
            );
          }
        }
      }

      renderRefLimitBanner(patch, selList, isMulti, refSummary);

      const refListEl = $("attached-refs-list");
      if (refListEl) {
        const keepAttachedPop = !!(
          refRolePopoverScope === "attached"
          && refRolePopoverFile
          && refRolePopoverPatchId === patch.id
          && !refWriteLocked
          && $("ref-role-popover")
          && !$("ref-role-popover").classList.contains("hidden")
        );
        let reanchoredRoleBtn = null;
        refListEl.innerHTML = "";
        if (!files.length) {
          refListEl.append(Data.el("div", {
            className: "attached-ref-empty",
            text: "연결된 레퍼런스가 없습니다. 좌측 보관함 카드를 여기로 끌어다 놓거나 [시트 오리기]를 눌러주세요.",
          }));
        } else {
          const hasExplicitMain = files.some((x) => x && !x.missing && x.role === "main");
          const pickName = (patch && patch.refCrop && patch.refCrop.pick) || "";
          const hasPickInFiles = !!(pickName && files.some((x) => x && !x.missing && x.name === pickName));
          const sentNameSet = new Set((refSummary.sentFiles || []).map((f) => f && f.name).filter(Boolean));
          let auxIdx = 0;
          files.forEach((rf, i) => {
            const thumb = Api.apiUrl(rf.thumb_url || "");
            const isMissing = !!(rf && rf.missing);
            const isMain = (!isMissing && rf.role === "main")
              || (!hasExplicitMain && !isMissing && (hasPickInFiles ? rf.name === pickName : i === 0));
            // Codex #4·#5: 반영 완료(/spec 기준) 및 누락 파일 포함해 실제 전송 여부(refSummary.sentFiles)를 단일 출처로 판정
            const isUnsent = smartRefs && !sentNameSet.has(rf.name);
            const roleId = Data.normalizeRefRole(rf && rf.ref_role);
            const roleMeta = Data.refRoleInfo(roleId);
            const subText = isMissing
              ? `${rf.role === "main" ? "대표" : "보조"} 레퍼런스 · 파일 없음`
              : isMain
                ? (isUnsent ? "대표 레퍼런스 · 미전송 (스펙 지정)" : "대표 레퍼런스")
                : (isUnsent
                    ? (refSummary.fromSpec ? "보조 레퍼런스 · 미전송 (스펙 기준)" : "보조 레퍼런스 · 미전송 (대표만 전송)")
                    : (refSummary.fromSpec && !refSummary.sendAll ? "보조 레퍼런스 · 스펙 지정 전송" : "보조 레퍼런스"));
            const roleBtn = smartRefs
              ? Data.el("button", {
                  type: "button",
                  className: `inline-role-btn ${roleMeta.badgeClass}`,
                  title: `${roleMeta.label} 역할 — 클릭해 변경 (디자인 · 화풍 · 포즈)`,
                  disabled: refWriteLocked,
                  dataset: { refName: rf.name, refRole: roleId },
                  text: `${roleMeta.short} ▾`,
                  onClick: (e) => {
                    e.stopPropagation();
                    openRefRolePopover(e.currentTarget, rf.name, roleId, { missing: isMissing, scope: "attached" });
                  },
                })
              : null;
            if (keepAttachedPop && roleBtn && rf.name === refRolePopoverFile && !reanchoredRoleBtn) {
              reanchoredRoleBtn = roleBtn;
            }
            const promoteBtn = (smartRefs && !isMain && !isMissing)
              ? Data.el("button", {
                  type: "button",
                  className: "ref-main-promote-btn",
                  title: "대표(★) 레퍼런스로 지정 (@참조1 우선)",
                  disabled: refWriteLocked,
                  text: "☆",
                  onClick: (e) => {
                    e.stopPropagation();
                    setMainRefForPatch(patch, rf.name);
                  },
                })
              : null;
            const roleBadgeText = isMain ? "대표 ★" : `보조 ${++auxIdx}`;
            const row = Data.el("div", { className: "attached-ref-item" + (isUnsent ? " is-unsent" : "") },
              thumb ? Data.el("img", { src: thumb, alt: "" }) : null,
              Data.el("div", { className: "attached-ref-meta" },
                Data.el("strong", { text: rf.name }),
                Data.el("small", { text: subText }),
              ),
              roleBtn,
              Data.el("span", { className: "ref-role-badge", text: roleBadgeText }),
              promoteBtn,
              Data.el("button", {
                type: "button", className: "row-icon-btn", title: "연결 해제",
                disabled: refWriteLocked,
                onClick: () => unlinkRefFromPatch(patch, rf.name),
              }, Data.icon("x", 12)),
            );
            refListEl.append(row);
          });
        }
        // 백그라운드 폴링·스펙 재조회로 연결 목록이 다시 그려져도 같은 영역의 같은 파일 버튼이 그대로 있으면 팝오버를 유지한다
        if (refRolePopoverAnchor && !document.body.contains(refRolePopoverAnchor)) {
          if (reanchoredRoleBtn) {
            refRolePopoverAnchor = reanchoredRoleBtn;
          } else {
            closeRefRolePopover();
          }
        }
      }

      // Wave 1-B (#C99): 영역별 project_style 표시 및 use_project_style 토글
      renderPatchStyleRow(patch, selList, isMulti, specLocked);

      // @원본 / @참조1..N 멘션 바 (Wave 1-A D726 · D744: v2_smart_refs ON 일 때는 GET /spec images[role==="ref"] 단일 출처)
      const mbar = $("mention-bar");
      if (mbar) {
        mbar.innerHTML = "";
        const baseSrc = Store.state.S && Store.state.S.canvas ? Api.apiUrl(Store.state.S.canvas.base_url) : "";
        mbar.append(Data.el("button", {
          type: "button", className: "mention-chip", disabled: specLocked,
          onClick: () => insertMention(patch, "@원본"),
        }, baseSrc ? Data.el("img", { src: baseSrc, alt: "" }) : null, Data.el("span", { text: "@원본" })));

        if (smartRefs) {
          const thumbByName = new Map();
          for (const rf of files) {
            if (rf && rf.name && rf.thumb_url) thumbByName.set(rf.name, rf.thumb_url);
          }
          const poolAll = (Store.state.R && Array.isArray(Store.state.R.pool)) ? Store.state.R.pool : [];
          for (const pf of poolAll) {
            if (pf && pf.name && pf.thumb_url && !thumbByName.has(pf.name)) thumbByName.set(pf.name, pf.thumb_url);
          }
          const specReady = !patch.meta.needsApplyForSpec && !!patch.meta.specLoaded;
          const specRefImgs = (specReady && Array.isArray(patch.meta.specImages))
            ? patch.meta.specImages.filter((im) => im && im.role === "ref")
            : [];
          // Codex #2: refPending 및 레퍼런스 쓰기 진행 중(refWriteBusy / hasActiveRefWrite)에는
          // 대표/순서가 바뀌어 옛 번호(@참조1)가 반영 뒤 다른 그림에 대응될 수 있으므로 즉시 칩 클릭 삽입을 잠근다.
          const refWritePending = !!Store.state.refWriteBusy
            || (typeof Store.hasActiveRefWrite === "function" && Store.hasActiveRefWrite());
          const mentionPendingLocked = !!refSummary.refPending || refWritePending;
          specRefImgs.forEach((im, i) => {
            const labelName = im.label || "";
            const thumb = Api.apiUrl(thumbByName.get(labelName) || "");
            const roleMeta = Data.refRoleInfo(im.ref_role);
            const chipCls = "mention-chip"
              + (roleMeta.id === "design" ? "" : ` ${roleMeta.badgeClass}`)
              + (mentionPendingLocked ? " is-pending-locked" : "");
            mbar.append(Data.el("button", {
              type: "button",
              className: chipCls,
              disabled: specLocked || mentionPendingLocked,
              title: mentionPendingLocked
                ? (refWritePending
                    ? `${labelName} (${roleMeta.label}) — 레퍼런스 변경을 저장·확인하는 중입니다.`
                    : `${labelName} (${roleMeta.label}) — 레퍼런스 변경이 반영 대기 중입니다. [합성 적용] 또는 생성 시 새 번호가 확정된 뒤 삽입할 수 있습니다.`)
                : `${labelName} (${roleMeta.label} · ${im.token || `@image${i + 2}`}) — 클릭해 지시문에 삽입`,
              dataset: { mentionTag: `@참조${i + 1}`, refRole: roleMeta.id },
              onClick: () => {
                if (mentionPendingLocked) return;
                insertMention(patch, `@참조${i + 1}`);
              },
            },
              thumb ? Data.el("img", { src: thumb, alt: "" }) : null,
              Data.el("span", { text: `@참조${i + 1}` }),
              Data.el("span", { className: `mention-role-tag ${roleMeta.badgeClass}`, text: roleMeta.short }),
            ));
          });
          if (patch.meta.needsApplyForSpec || !specReady || refSummary.refPending || refWritePending) {
            mbar.append(Data.el("span", {
              className: "mention-pending-tag",
              id: "mention-pending-tag",
              title: refWritePending
                ? "레퍼런스 변경을 저장하고 최신 구성을 확인하는 중입니다"
                : "레퍼런스 구성 변경이 아직 반영되지 않았습니다 — 생성·AI 작성 시 자동 반영된 뒤 새 번호가 확정됩니다",
              text: refWritePending ? "저장 중" : "반영 대기",
            }));
          }
        } else {
          files.forEach((rf, i) => {
            const thumb = Api.apiUrl(rf.thumb_url || "");
            mbar.append(Data.el("button", {
              type: "button", className: "mention-chip", disabled: specLocked,
              onClick: () => insertMention(patch, `@참조${i + 1}`),
            }, thumb ? Data.el("img", { src: thumb, alt: "" }) : null, Data.el("span", { text: `@참조${i + 1}` })));
          });
        }
      }

      // 지시문 · AI 자동 · AI 요약 · 원문 오버라이드
      const chkAuto = $("chk-ai-auto");
      if (chkAuto) {
        chkAuto.checked = !!patch.meta.aiAuto;
        chkAuto.disabled = specLocked;
      }
      const instEl = $("inp-instruction");
      if (instEl) {
        if (document.activeElement !== instEl) instEl.value = patch.meta.user_instruction_ko || "";
        instEl.placeholder = (patch.isFull && curPurp.id !== "extract_solo")
          ? "예: 전체 캔버스에 따뜻한 석양 역광과 바닥 접점 그림자를 자연스럽게 통합해줘"
          : curPurp.placeholder;
        instEl.disabled = specLocked;
      }
      // Wave 1-C (D740 ②): 연결된 파일이 속한 그룹의 subject_ko 1클릭 삽입 칩
      renderSubjectChipBar(patch, isMulti, specLocked);
      const saveSpecBtn = $("btn-save-spec");
      if (saveSpecBtn) saveSpecBtn.disabled = specLocked;
      const presetsBtn = $("btn-prompt-presets");
      if (presetsBtn) presetsBtn.disabled = specLocked;

      const aiDraftBtn = $("btn-ai-draft");
      if (aiDraftBtn) {
        const styleInfo = getStyleBusyInfo();
        aiDraftBtn.innerHTML = "";
        aiDraftBtn.append(
          Data.icon("sparkles", 14),
          Store.state.assistBusy
            ? "AI 프롬프트 작성 중…"
            : (patch.meta.body_en ? "AI 프롬프트 다시 작성" : "AI 프롬프트 미리 작성"),
        );
        aiDraftBtn.disabled = specLocked || !!Store.state.cropGenBusy || !!Store.state.pipelineSettingsBusy || !!Store.state.freeApplyBusy || styleInfo.busy;
      }

      // D503 · #C18-5 · BL-45 (#C76) · BL-71 (#C113 2절): 차단 상태 · 미저장 충돌 원문 확인 · 미반영 새 크롭 · AI 작성 실패 · _project.json 읽기 불가 배너
      const blockedEl = $("spec-blocked-note");
      if (blockedEl) {
        const assistErr = (patch.meta.lastAssistError && String(patch.meta.lastAssistError).trim()) || "";
        const styleUnreadableSel = isMulti ? selList.filter(isProjectStyleUnreadableSpec) : (isProjectStyleUnreadableSpec(patch) ? [patch] : []);
        const isPrimaryStyleUnreadable = isProjectStyleUnreadableSpec(patch);
        const showBlocked = patch.meta.rawNeedsConfirm || patch.meta.specState === "blocked"
          || patch.meta.needsApplyForSpec || !!assistErr || styleUnreadableSel.length > 0;
        blockedEl.classList.toggle("hidden", !showBlocked);
        blockedEl.classList.toggle("is-style-unreadable", styleUnreadableSel.length > 0);
        if (showBlocked) {
          if (patch.meta.needsApplyForSpec) {
            blockedEl.textContent = patch.isFull
              ? "새로 추가한 전체 화면 영역입니다 — 지시문을 적은 뒤 생성하거나 무료 [합성 적용] 후 AI 작성을 사용할 수 있습니다."
              : "새로 추가한 영역입니다 — 무료 [합성 적용] 후 지시문 저장 및 AI 작성을 사용할 수 있습니다.";
          } else if (patch.meta.rawNeedsConfirm) {
            blockedEl.textContent = "레퍼런스가 바뀌어 저장하지 못한 원문 프롬프트 확인이 필요합니다 — 아래 원문의 그림 번호(@imageN)를 확인한 뒤 [저장]을 눌러 주세요.";
          } else if (assistErr) {
            const specWhyText = (patch.meta.specState === "blocked" && patch.meta.specWhy) ? String(patch.meta.specWhy).trim() : "";
            const baseWhy = (specWhyText && !assistErr.includes(specWhyText)) ? ` (${specWhyText})` : "";
            blockedEl.textContent = `AI 프롬프트 작성 실패: ${assistErr}${baseWhy}`;
          } else if (isPrimaryStyleUnreadable) {
            blockedEl.textContent = patch.meta.specWhy;
          } else if (styleUnreadableSel.length > 0) {
            const firstUnreadable = styleUnreadableSel[0];
            blockedEl.textContent = styleUnreadableSel.length > 1
              ? `${styleUnreadableSel.length}개 영역: ${firstUnreadable.meta.specWhy}`
              : `${firstUnreadable.name}: ${firstUnreadable.meta.specWhy}`;
          } else if (isFullEmptyInstruction(patch)) {
            blockedEl.textContent = patch.meta.specWhy || "전체 화면 편집은 지시문을 적거나 영문 프롬프트를 직접 입력해 주세요.";
          } else {
            blockedEl.textContent = patch.meta.specWhy || "지시문에 맞는 최신 프롬프트가 필요합니다. [AI 스마트 프롬프트 미리 작성] 또는 생성 시 자동 작성됩니다.";
          }
        }
      }

      // #C13-10: AI 요약 박스 — 작성본(body_en)이나 요약(summary_ko)이 있을 때만 「작성된 프롬프트」를 표시하고,
      //          작성본 없이 기본 템플릿 글(prompt_en)만 있는 영역(template)은 「기본 템플릿」으로 명확히 구분한다.
      const aiBox = $("ai-summary-box");
      const hasWrittenPrompt = !!(
        (patch.meta.summary_ko && patch.meta.summary_ko.trim())
        || (patch.meta.body_en && patch.meta.body_en.trim())
      );
      const isTemplateOnly = !hasWrittenPrompt && !!(patch.meta.prompt_en && patch.meta.prompt_en.trim());
      if (aiBox) {
        aiBox.classList.toggle("hidden", !hasWrittenPrompt && !isTemplateOnly);
        aiBox.classList.toggle("is-template", isTemplateOnly);
        if (hasWrittenPrompt || isTemplateOnly) {
          const tagEl = $("ai-skill-tag");
          if (tagEl) {
            if (isTemplateOnly) {
              tagEl.textContent = "기본 템플릿";
            } else {
              tagEl.textContent = patch.meta.skill_ids.length
                ? `Forge AI · ${patch.meta.skill_ids.join(", ")}`
                : (patch.meta.promptSource === "manual" ? "직접 작성 본문" : "AI 프롬프트");
            }
          }
          const tmEl = $("ai-target-model");
          if (tmEl) {
            tmEl.textContent = isTemplateOnly
              ? "지시문 미작성"
              : `${patch.modelInfo ? patch.modelInfo.shortName : patch.effectiveModel} 맞춤`;
          }
          const koEl = $("ai-summary-ko");
          if (koEl) {
            koEl.textContent = isTemplateOnly
              ? "기본 프롬프트로 생성됩니다. 수정 지시를 적으면 AI 프롬프트가 맞춤 작성됩니다."
              : (patch.meta.summary_ko || (patch.meta.promptSource === "manual"
                ? "직접 수정한 영문 요청 본문이 적용됩니다."
                : "작성된 프롬프트가 준비되었습니다."));
          }
        }
      }
      // #C08-3 · #C18-1 · #C18-5: 원문 프롬프트 칸은 항상 접근·동기화 가능하며,
      // AI 자동 꺼짐 또는 단일 선택된 막힌 직접 입력/충돌 원문 영역을 고르는 순간 자동으로 펼친다
      const rawDet = $("raw-prompt-details");
      const isSingleManualBlocked = !isMulti && (
        patch.meta.rawNeedsConfirm
        || (patch.meta.promptSource === "manual" && patch.meta.specState === "blocked")
      );
      const rawAutoKey = isSingleManualBlocked
        ? `${patch.id}|${patch.meta.seen}|${patch.meta.specState}|${patch.meta.rawNeedsConfirm ? "1" : "0"}`
        : `${patch.id}|ok`;
      if (rawDet) {
        if (!patch.meta.aiAuto) {
          rawDet.open = true;
        } else if (isSingleManualBlocked && lastAutoOpenRawKey !== rawAutoKey) {
          rawDet.open = true;
        }
      }
      lastAutoOpenRawKey = rawAutoKey;
      const rawEl = $("inp-raw-prompt");
      if (rawEl) {
        if (document.activeElement !== rawEl) rawEl.value = patch.meta.body_en || "";
        rawEl.disabled = specLocked;
      }
      const fullEl = $("box-full-prompt");
      if (fullEl) {
        fullEl.classList.toggle("hidden", !patch.meta.prompt_en);
        fullEl.textContent = patch.meta.prompt_en || "";
      }

      // 모델 & 생성 옵션 (#C19 V2-B 굳은 계약 §10.3 · #C43-2 · #C43-9 · #C46-1)
      const chkInherit = $("chk-inherit-model");
      const canPerCropModel = Api.can("v2_crop_model");
      const cropGenNeverLoaded = canPerCropModel && !Store.state.CG;
      const cropGenUnavail = typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable();
      const settingsBusy = !!(Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy);
      const modelLocked = specLocked || settingsBusy || cropGenUnavail;
      const allInheritModel = selList.every((p) => !p.cropGenBroken && p.effectiveInherit && p.effectiveInherit.model === true);
      const noneInheritModel = selList.every((p) => p.cropGenBroken || !p.effectiveInherit || p.effectiveInherit.model === false);
      const mixedInheritModel = canPerCropModel && !cropGenNeverLoaded && !allInheritModel && !noneInheritModel;

      if (chkInherit) {
        chkInherit.disabled = !canPerCropModel || modelLocked;
        chkInherit.checked = canPerCropModel ? (!cropGenNeverLoaded && allInheritModel) : true;
        chkInherit.indeterminate = mixedInheritModel;
        chkInherit.title = cropGenUnavail
          ? "패치별 모델 설정을 읽지 못해 편집이 잠겨 있습니다 — 아래 [다시 읽기]로 확인해 주세요."
          : canPerCropModel
            ? "체크 시 프로젝트 기본 모델을 따르고, 해제 시 이 영역만의 모델을 개별 고정합니다."
            : "영역별 개별 모델 지정은 다음 단계(V2-B)에서 지원됩니다 — 현재는 프로젝트 기본 모델로 저장됩니다.";
      }

      const ovBadge = $("model-override-badge");
      if (ovBadge) {
        if (!canPerCropModel || cropGenNeverLoaded || allInheritModel) {
          ovBadge.classList.add("hidden");
          ovBadge.classList.remove("mixed");
          ovBadge.textContent = "";
        } else if (mixedInheritModel) {
          ovBadge.classList.remove("hidden");
          ovBadge.classList.add("mixed");
          ovBadge.textContent = "혼합됨";
        } else {
          ovBadge.classList.remove("hidden");
          ovBadge.classList.remove("mixed");
          ovBadge.textContent = isMulti ? "개별 모델" : "이 패치에 고정";
        }
      }

      const btnModelDrop = $("btn-model-dropdown");
      if (btnModelDrop) btnModelDrop.disabled = modelLocked;

      const mName = $("mdt-name"), mSub = $("mdt-sub");
      const commonMi = commonModel.mixed ? null : (patch.modelInfo || (patch.effectiveModel ? Data.findModelExact(patch.effectiveModel) : null));
      if (mName && mSub) {
        if (canPerCropModel && !Store.state.CG) {
          mName.textContent = "패치별 모델 설정 확인 필요";
          mSub.textContent = Store.state.cropGenError || "서버에서 설정을 읽지 못해 편집이 잠겨 있습니다";
        } else if (commonModel.mixed) {
          mName.textContent = `혼합됨 (${new Set(selList.map((p) => p.effectiveModel || "__broken__")).size}종 모델)`;
          mSub.textContent = "클릭해 선택된 모든 영역의 모델을 한 번에 통일할 수 있습니다";
        } else if (selList.every((p) => p.cropGenBroken)) {
          mName.textContent = "설정 오류 — 다시 선택 필요";
          mSub.textContent = patch.cropGenError || "패치의 생성 설정을 읽지 못했습니다";
        } else {
          const mi = commonMi;
          mName.textContent = mi ? mi.label : patch.effectiveModel;
          const availTag = (patch.cropGenAvailable === false || (mi && mi.available === false)) ? " · 사용 불가" : "";
          mSub.textContent = mi ? `${mi.badge} · 최대 참조 ${mi.max_refs}장${availTag}` : availTag.replace(/^ · /, "");
        }
      }

      // 후보 장수 세그먼트 (서버 효과 값 + 모델 상한 + 개별 장수 해제)
      const commonCount = Store.getCommonOrMixed(selList, (p) => p.effectiveCount);
      const minMaxN = selList.reduce((acc, p) => {
        const mi = p.modelInfo || Data.findModelExact(p.effectiveModel);
        const cap = (mi && Number.isInteger(mi.max_n) && mi.max_n > 0) ? mi.max_n : 8;
        return Math.min(acc, cap);
      }, 10);
      const allBroken = canPerCropModel && selList.length > 0 && selList.every((p) => p.cropGenBroken);
      document.querySelectorAll("#seg-count button").forEach((b) => {
        const v = Number(b.dataset.val);
        b.classList.toggle("on", !commonCount.mixed && v === commonCount.value);
        b.disabled = modelLocked || v > minMaxN || allBroken;
      });
      const countOvWrap = $("count-override-wrap");
      const countOvTag = $("count-override-tag");
      const btnCountInherit = $("btn-count-inherit");
      if (countOvWrap) {
        const customCountList = canPerCropModel
          ? selList.filter((p) => p.effectiveInherit && p.effectiveInherit.n === false)
          : [];
        countOvWrap.classList.toggle("hidden", customCountList.length === 0);
        if (countOvTag) {
          countOvTag.textContent = customCountList.length === selList.length ? "개별" : `개별 ${customCountList.length}/${selList.length}`;
        }
        if (btnCountInherit) btnCountInherit.disabled = modelLocked;
      }

      // 생성 품질 세그먼트 (caps.models[].supports_quality 기준 동적 — 전체 선택지 표시)
      const qualHost = $("seg-quality");
      if (qualHost) {
        qualHost.innerHTML = "";
        const supportsQual = !!(commonMi && commonMi.supports_quality && Array.isArray(commonMi.qualities) && commonMi.qualities.length);
        qualHost.classList.toggle("dense", supportsQual && commonMi.qualities.length >= 5);
        if (commonModel.mixed) {
          qualHost.append(Data.el("button", { type: "button", disabled: true, text: "모델 혼합" }));
        } else if (!supportsQual) {
          qualHost.append(Data.el("button", { type: "button", disabled: true, text: "자동" }));
        } else {
          const commonQ = Store.getCommonOrMixed(selList, (p) => p.effectiveQuality);
          for (const q of commonMi.qualities) {
            qualHost.append(Data.el("button", {
              type: "button",
              className: !commonQ.mixed && commonQ.value === q ? "on" : "",
              text: q,
              disabled: modelLocked,
              onClick: () => applyQualitySelection(q),
            }));
          }
        }
      }

      // 모델 고유 동적 옵션 (Nano Banana image_size / thinking_level 등 — 서버 effective.opts 정본)
      const extraHost = $("model-extra-opts");
      if (extraHost) {
        extraHost.innerHTML = "";
        const optEntries = commonMi && commonMi.opts
          ? Object.entries(commonMi.opts).filter(([k, ch]) => k !== "aspect_ratio" && Array.isArray(ch) && ch.length)
          : [];
        extraHost.classList.toggle("hidden", optEntries.length === 0);
        for (const [optKey, choices] of optEntries) {
          const label = optKey === "image_size" ? "출력 해상도" : optKey === "thinking_level" ? "추론 깊이" : optKey;
          const commonOpt = Store.getCommonOrMixed(
            selList,
            (p) => (p.effectiveOpts && p.effectiveOpts[optKey]) || (commonMi.opt_defaults && commonMi.opt_defaults[optKey]) || choices[0]
          );
          const seg = Data.el("div", { className: "seg-group" });
          for (const ch of choices) {
            seg.append(Data.el("button", {
              type: "button",
              className: !commonOpt.mixed && commonOpt.value === ch ? "on" : "",
              text: optKey === "thinking_level" ? (Data.THINKING_LABELS[ch] || ch) : ch,
              disabled: modelLocked,
              onClick: () => applyExtraOpt(optKey, ch),
            }));
          }
          extraHost.append(Data.el("div", { className: "param-col" }, Data.el("label", { text: label }), seg));
        }
      }

      // Wave 2-A (#C103 §12.2 4번 · D758): 서버 계산 request_size 상시 1줄 + low_res_warn === true 비차단 배지 (+ request_problem)
      const fullSizeBox = $("full-request-size-box");
      if (fullSizeBox) {
        fullSizeBox.innerHTML = "";
        const showFullSize = !isMulti && patch.isFull && Array.isArray(patch.requestSize) && patch.requestSize.length === 2;
        fullSizeBox.classList.toggle("hidden", !showFullSize);
        if (showFullSize) {
          const [fx1, fy1, fx2, fy2] = patch.rect;
          const origW = Math.max(1, Math.round(fx2 - fx1));
          const origH = Math.max(1, Math.round(fy2 - fy1));
          const [reqW, reqH] = patch.requestSize;
          fullSizeBox.append(Data.el("div", {
            className: "full-req-size-line",
            id: "full-request-size-info",
            text: `요청 크기 ${reqW}×${reqH} · 원화 ${origW}×${origH}`,
          }));
          if (patch.lowResWarn === true) {
            fullSizeBox.append(Data.el("div", {
              className: "full-low-res-warn",
              id: "full-low-res-warn",
              text: "고해상도 전체 편집 — Seedream 5.5 · 4K 또는 Ideogram 4.6 권장",
            }));
          }
          if (patch.requestProblem) {
            fullSizeBox.append(Data.el("div", {
              className: "full-req-problem",
              id: "full-request-problem",
              text: patch.requestProblem,
            }));
          }
        }
      }

      // V2-B 서버 상태 배너 리스트 (반영 필요 · 비율 안 맞음 · 못 쓰는 모델 · 상한 낮춤 · AI 작성본 재작성 · 파일/항목 오류)
      const cgStatusEl = $("crop-gen-status-list");
      if (cgStatusEl) {
        cgStatusEl.innerHTML = "";
        const banners = [];
        if (canPerCropModel) {
          if (cropGenUnavail) {
            // #C43-2: 첫 GET /crop_gen 실패·파일 오류 상태에서는 모델 카드를 잠그고 [다시 읽기]로만 해제한다
            banners.push(Data.el("div", { className: "cg-banner err" },
              Data.el("span", {
                text: Store.state.cropGenError
                  ? `생성 설정 파일 오류: ${Store.state.cropGenError}`
                  : "패치별 모델 설정을 읽지 못해 편집이 잠겨 있습니다",
              }),
              Data.el("button", {
                type: "button",
                id: "btn-crop-gen-retry",
                className: "mini-btn",
                text: "다시 읽기",
                disabled: settingsBusy,
                onClick: async (e) => {
                  const b = e && e.currentTarget;
                  if (b) b.disabled = true;
                  try {
                    const res = await Store.loadCropGen();
                    if (res) {
                      await Store.loadPipelineAndPlan();
                      Store.emit("selection");
                      Store.toast("패치별 모델 설정을 다시 불러왔습니다.", "ok");
                    } else {
                      Store.emit("selection");
                      Store.toast(Store.state.cropGenError || "패치별 모델 설정을 읽지 못했습니다.", "err");
                    }
                  } finally {
                    if (b && b.isConnected) b.disabled = false;
                  }
                },
              }),
            ));
          }
          const brokenList = selList.filter((p) => p.cropGenBroken);
          if (brokenList.length) {
            const firstErr = brokenList[0].cropGenError || "패치의 생성 설정을 읽지 못했습니다";
            banners.push(Data.el("div", { className: "cg-banner err" },
              Data.el("span", { text: brokenList.length > 1 ? `설정 오류 ${brokenList.length}개: ${firstErr}` : `설정 오류: ${firstErr}` }),
              Data.el("button", {
                type: "button",
                className: "mini-btn",
                text: "기본값 복구",
                disabled: modelLocked,
                onClick: () => Store.updateCropGen(
                  [{ crop_ids: brokenList.map((p) => p.id), patch: { inherit_model: true, count: null } }],
                  { historyLabel: "패치 생성 설정 복구" }
                ),
              }),
            ));
          }
          const unavailList = selList.filter((p) => !p.cropGenBroken && p.cropGenAvailable === false);
          if (unavailList.length) {
            const why = unavailList[0].cropGenWhy || "현재 서버에서 사용할 수 없는 모델입니다.";
            banners.push(Data.el("div", { className: "cg-banner err" },
              Data.el("span", { text: unavailList.length > 1 ? `사용 불가 모델 ${unavailList.length}개: ${why}` : why }),
            ));
          }
          const ratioBadList = selList.filter((p) => p.cropGenRatio && p.cropGenRatio.ok === false);
          if (ratioBadList.length) {
            const nearest = ratioBadList.length === 1 && ratioBadList[0].cropGenRatio.nearest
              ? ` (권장 ${ratioBadList[0].cropGenRatio.nearest})` : "";
            const targetIds = ratioBadList.filter((p) => !p.locked && !p.isFull).map((p) => p.id);
            const allFull = ratioBadList.every((p) => p.isFull);
            const allBlocked = targetIds.length === 0;
            banners.push(Data.el("div", { className: "cg-banner warn" },
              Data.el("span", {
                text: allFull
                  ? `전체 화면 비율 안 맞음${nearest} — 캔버스 고정이라 다른 비율 모델을 선택해 주세요`
                  : (ratioBadList.length > 1 ? `비율 안 맞음 (${ratioBadList.length}개 영역)` : `비율 안 맞음${nearest} — 생성 전 넓히기가 필요합니다`),
              }),
              Data.el("button", {
                type: "button",
                id: "btn-model-ratio-fit",
                className: "mini-btn accent-outline",
                text: "모델 비율로 넓히기",
                disabled: allBlocked || modelLocked,
                title: allFull
                  ? "전체 화면 편집 영역은 캔버스 전체로 고정되어 비율을 변경할 수 없습니다"
                  : (allBlocked ? "영역 잠금을 해제한 뒤 넓힐 수 있습니다" : "해당 패치 효과 모델의 허용 비율에 맞게 영역 넓히기"),
                onClick: async () => {
                  // #C43-6 보강: 각 영역마다 쓰기 큐 내부에서 최신 좌표를 다시 읽고 계산·저장한다
                  for (const cid of targetIds) {
                    await Canvas.fitPatchToModelRatio(cid);
                  }
                },
              }),
            ));
          }
          const clampedList = selList.filter((p) => p.effectiveClamped != null);
          if (clampedList.length) {
            const first = clampedList[0];
            banners.push(Data.el("div", { className: "cg-banner warn" },
              Data.el("span", {
                text: clampedList.length > 1
                  ? `모델 장 수 상한 적용됨 (${clampedList.length}개 영역)`
                  : `장 수 상한 적용: ${first.effectiveClamped}장 → ${first.effectiveCount}장 (모델 상한)`,
              }),
            ));
          }
          // BL-71 (#C113 §15.4 2절): _project.json 읽기 불가로 막힌 영역은 prompt_stale 이어도 재작성 안내 대신 서버 why 를 표시한다
          const styleUnreadableList = selList.filter(isProjectStyleUnreadableSpec);
          if (styleUnreadableList.length) {
            const firstWhy = styleUnreadableList[0].meta.specWhy;
            banners.push(Data.el("div", { className: "cg-banner err is-style-unreadable" },
              Data.el("span", {
                text: styleUnreadableList.length > 1
                  ? `${styleUnreadableList.length}개 영역: ${firstWhy}`
                  : firstWhy,
              }),
            ));
          }
          const staleList = selList.filter((p) => p.cropGenPromptStale && !isProjectStyleUnreadableSpec(p));
          if (staleList.length) {
            banners.push(Data.el("div", { className: "cg-banner info" },
              Data.el("span", { text: `AI 작성본 ${staleList.length}개가 다음 생성 시 다시 작성됩니다(경량 LLM 호출)` }),
            ));
          }
          const unappliedList = selList.filter((p) => !p.cropGenApplied && !p.cropGenBroken);
          if (unappliedList.length) {
            banners.push(Data.el("div", { className: "cg-banner info" },
              Data.el("span", {
                text: unappliedList.length > 1
                  ? `반영 필요 (${unappliedList.length}개 영역) — [합성 적용] 또는 생성 시작 시 반영됩니다`
                  : "반영 필요 — [합성 적용] 또는 생성 시작 시 서버 작업에 반영됩니다",
              }),
            ));
          }
        }
        for (const b of banners) cgStatusEl.append(b);
        cgStatusEl.classList.toggle("hidden", banners.length === 0);
      }

      // 프로젝트 기본값 요약 & 변경 버튼
      const scopeNote = $("model-scope-note");
      const btnProjDef = $("btn-project-defaults");
      if (scopeNote) {
        if (canPerCropModel) {
          const projSummary = Data.formatModelSummary(Store.projectPrepare());
          scopeNote.textContent = projSummary ? `프로젝트 기본: ${projSummary}` : "프로젝트 기본값 적용 중";
        } else {
          scopeNote.textContent = "모델·장수·품질·복잡도는 프로젝트 전체에 적용되며, 변경 시 다음 생성에서 반영 확인이 표시됩니다.";
        }
      }
      if (btnProjDef) {
        btnProjDef.classList.toggle("hidden", !canPerCropModel);
        btnProjDef.disabled = modelLocked;
      }

      // 전문가 설정 상태 (caps.models[].complexities 기준 표시·선택지 구성)
      const chkAutoCrop = $("adv-show-autocrop");
      if (chkAutoCrop) chkAutoCrop.checked = !!Store.state.prefs.showAutoCrop;
      const advCompRow = $("adv-complexity-row");
      const advComp = $("adv-complexity");
      const compChoices = (commonMi && Array.isArray(commonMi.complexities)) ? commonMi.complexities : [];
      const hasComplexity = compChoices.length > 0;
      if (advCompRow) advCompRow.classList.toggle("hidden", !hasComplexity);
      const commonComp = hasComplexity
        ? Store.getCommonOrMixed(selList, (p) => p.effectiveComplexity || "high")
        : { mixed: false, value: "high" };
      if (advComp && hasComplexity) {
        advComp.innerHTML = "";
        if (commonComp.mixed) {
          advComp.append(Data.el("option", { value: "", text: "혼합됨", disabled: true, selected: true }));
        }
        for (const c of compChoices) {
          const opt = Data.el("option", {
            value: c,
            text: (Data.COMPLEXITY_LABELS && Data.COMPLEXITY_LABELS[c]) || c,
          });
          if (!commonComp.mixed && commonComp.value === c) opt.selected = true;
          advComp.append(opt);
        }
        advComp.disabled = modelLocked;
      }
      const advChanged = !!Store.state.prefs.showAutoCrop || (hasComplexity && (commonComp.mixed || commonComp.value !== "high"));
      const advDot = $("adv-changed-dot");
      if (advDot) advDot.classList.toggle("hidden", !advChanged);
      const advTxt = $("adv-summary-text");
      if (advTxt) advTxt.textContent = advChanged ? "사용자 조정됨" : "기본값 적용 중";
    }

    // ── TAB 2: 후보 비교 ──
    const hasCands = !!(patch && patch.candidates.length > 0);
    const cmpEmpty = $("compare-empty"), cmpCont = $("compare-content");
    if (cmpEmpty) cmpEmpty.classList.toggle("hidden", hasCands);
    if (cmpCont) cmpCont.classList.toggle("hidden", !hasCands);

    if (hasCands) {
      const titleEl = $("compare-patch-title");
      if (titleEl) titleEl.textContent = `${patch.name} 후보 (${patch.candidates.length}장)`;

      // 멀티타깃 A/B/C 필 바
      const tRow = $("target-pill-row");
      if (tRow) {
        tRow.innerHTML = "";
        tRow.classList.toggle("hidden", patch.targets.length <= 1);
        for (const tg of patch.targets) {
          const isCur = patch.target && patch.target.key === tg.key;
          tRow.append(Data.el("button", {
            type: "button",
            className: "target-pill" + (isCur ? " on" : ""),
            text: `타깃 ${tg.tid}${tg.label ? ` · ${tg.label.slice(0, 12)}` : ""}`,
            onClick: () => Store.selectTargetForCrop(patch.id, tg.key),
          }));
        }
      }

      const activeCand = Store.currentCandidate(patch);
      const tl = Data.trafficLight(activeCand, patch.seam);
      const tlEl = $("quality-traffic-light");
      if (tlEl) tlEl.className = `traffic-banner ${tl.level === "none" ? "" : tl.level}`.trim();
      const tlTitle = $("tl-title"), tlDesc = $("tl-desc"), tlFix = $("btn-tl-fix");
      if (tlTitle) tlTitle.textContent = `${tl.icon} ${tl.label}`;
      if (tlDesc) tlDesc.textContent = tl.detail;
      if (tlFix) tlFix.classList.toggle("hidden", tl.level === "ok" || tl.level === "none");

      // Wave 2-C (#C103 §12.2 6번 · D780): solo:true ★ 후보 + v2_postprocess ON + 배경 제거 미적용 시 RMBG 2.0 1클릭 CTA
      renderSoloRmbgCta($("compare-solo-rmbg-cta"), patch, activeCand, "btn-compare-solo-rmbg", true);

      // 후보 카드 그리드
      const cgrid = $("cand-grid");
      if (cgrid) {
        cgrid.innerHTML = "";
        patch.candidates.forEach((cand, idx) => {
          // #C07-4: pick_keys 배열 전체를 확인해 v1 다중 채택 상태를 보존한다
          const isPicked = !!(patch.target && Array.isArray(patch.target.pick_keys) && patch.target.pick_keys.includes(cand.key));
          const isActive = !!(activeCand && activeCand.key === cand.key);
          const thumbUrl = Api.apiUrl(cand.thumb_url || cand.big_url || cand.pick_url || "");
          const cTl = Data.trafficLight(cand, patch.seam);

          const candModelTag = Data.formatCandidateModelTag(cand);
          const hasPostOn = !!(cand.post && cand.post.on);
          const isSoloCand = cand.solo === true;
          const postTitle = hasPostOn ? `후보정 적용 중 (${cand.post.label || cand.post.tool || "후보정"})` : "";
          const modelRow = (candModelTag || cand.old_cell || hasPostOn || isSoloCand)
            ? Data.el("div", {
              className: "cand-model-row",
              title: `${candModelTag || "모델 기록 없음"}${isSoloCand ? " · 단독 인물 추출 후보" : ""}${cand.old_cell ? " · 현재 설정과 다른 옛 조건" : ""}${postTitle ? ` · ${postTitle}` : ""}`,
            },
              candModelTag ? Data.el("span", { className: "cand-model-pill", text: candModelTag }) : null,
              isSoloCand ? Data.el("span", { className: "cand-solo-badge", text: "단독", title: "단독 인물 추출 틀(dp-body/solo-1)로 생성된 후보" }) : null,
              hasPostOn ? Data.el("span", { className: "cand-post-badge", text: "후보정", title: postTitle }) : null,
              cand.old_cell ? Data.el("span", { className: "cand-old-badge", text: "옛 조건" }) : null,
            )
            : null;

          const card = Data.el("div", {
            className: "cand-card" + (isPicked ? " picked" : "") + (isActive ? " active" : "") + (cand.rejected ? " rejected" : ""),
            onClick: () => {
              if (patch.target) Store.selectCandidate(patch.target.key, cand.key);
            },
            onDblclick: () => window.DPV2Overlays && window.DPV2Overlays.openCompareOverlay(cand.key),
          },
            Data.el("div", { className: "cand-thumb" },
              thumbUrl ? Data.el("img", { src: thumbUrl, alt: `후보 ${idx + 1}` }) : null,
              isPicked ? Data.el("span", { className: "cand-star-badge", text: "★ 적용 중" }) : null,
              Data.el("span", { className: "cand-num-badge", text: `#${cand.n || idx + 1}` }),
            ),
            Data.el("div", { className: "cand-foot" },
              Data.el("div", { className: "cand-foot-top" },
                Data.el("span", { text: `${cTl.icon} ${cand.variant || `V${idx + 1}`}` }),
                Data.el("span", { text: cand.took ? Data.formatElapsed(cand.took) : "" }),
              ),
              modelRow,
              Data.el("div", { className: "cand-foot-btns" },
                Data.el("button", {
                  type: "button",
                  className: "mini-btn" + (isPicked ? " accent-outline" : ""),
                  text: isPicked ? "적용됨 ★" : "★ 채택",
                  disabled: !!(patch.target && Store.isPickBusy(patch.id, patch.target.tid, cand.key)),
                  onClick: async (e) => {
                    e.stopPropagation();
                    if (!patch.target) return;
                    // #C21-6: POST /pick 요청이 도는 동안 연속 클릭 중복 전송을 잠근다
                    await Store.pickCandidateGuarded({
                      crop_id: patch.id,
                      tid: patch.target.tid,
                      key: cand.key,
                      mode: isPicked ? "remove" : "add",
                      selectTargetKey: patch.target.key,
                      successToast: isPicked ? "채택을 해제했습니다." : `"${patch.name}"에 후보 #${cand.n || idx + 1}을 확정 적용했습니다 ★`,
                    });
                  },
                }),
                Data.el("button", {
                  type: "button", className: "mini-btn",
                  text: cand.rejected ? "복원" : "제외",
                  onClick: async (e) => {
                    e.stopPropagation();
                    try {
                      await Api.rejectCandidate(Store.state.root, cand.key, !cand.rejected);
                      await Store.refreshAll(true);
                    } catch (err) {
                      Store.toast(`상태 변경 실패: ${err.message}`, "err");
                    }
                  },
                }),
              ),
            ),
          );
          cgrid.append(card);
        });
      }

      // 클릭 점프 설정 요약 카드
      const sj = $("used-settings-summary");
      if (sj) {
        sj.innerHTML = "";
        const purp = Data.purposeInfo(patch.meta.purpose);
        const files = (patch.refCrop && Array.isArray(patch.refCrop.files)) ? patch.refCrop.files : [];
        const activeCandModelTag = activeCand ? Data.formatCandidateModelTag(activeCand) : "";
        const items = [
          { label: "작업 목적", val: purp.label, target: "#purpose-card" },
          {
            label: "사용 모델",
            val: (activeCandModelTag || (patch.modelInfo ? patch.modelInfo.shortName : patch.effectiveModel))
              + (activeCand && activeCand.old_cell ? " (옛 조건)" : ""),
            target: "#model-card",
          },
          { label: "참고 레퍼런스", val: `${files.length}장 연결`, target: "#ref-drop-slot" },
          {
            label: "수정 지시",
            val: patch.meta.user_instruction_ko
              || (patch.isFull
                ? (patch.meta.body_en
                  ? (patch.meta.promptSource === "assist" ? "(AI 작성 프롬프트)" : "(직접 입력 프롬프트)")
                  : "(지시문 필요)")
                : "(기본 템플릿)"),
            target: "#prompt-card",
          },
        ];
        for (const it of items) {
          sj.append(Data.el("button", {
            type: "button", className: "jump-card",
            onClick: () => {
              setActiveTab("instruct");
              setTimeout(() => {
                const el = document.querySelector(it.target);
                if (el) {
                  el.scrollIntoView({ behavior: "smooth", block: "center" });
                  pulseCard(it.target);
                }
              }, 30);
            },
          }, Data.el("small", { text: it.label }), Data.el("strong", { text: it.val })));
        }
      }
    }

    // ── TAB 3: 후보정 (비파괴 스마트 필터 · #C24 1~7 + Forge 후보정 #C24 8~17) ──
    const activeCand = Store.currentCandidate(patch);
    const canRetouch = !!(patch && activeCand);
    const selPatches = Store.selectedPatches();
    // BL-32: 후보정(v2_postprocess)이 꺼져 있을 때는 다중 선택 일괄 후보정 분기를 타지 않아 빈 상태 안내(#retouch-empty)를 유지한다
    const canPostprocess = Api.can("v2_postprocess");
    const batchPostKeys = canPostprocess ? collectPostprocessKeys(patch, activeCand) : [];
    const hasBatchPost = canPostprocess && !canRetouch && selPatches.length > 1 && batchPostKeys.length > 0;
    const rtEmpty = $("retouch-empty"), rtCont = $("retouch-content"), rtFiltersWrap = $("retouch-filters-wrap");
    if (rtEmpty) rtEmpty.classList.toggle("hidden", canRetouch || hasBatchPost);
    if (rtCont) rtCont.classList.toggle("hidden", !canRetouch && !hasBatchPost);
    if (rtFiltersWrap) rtFiltersWrap.classList.toggle("hidden", !canRetouch);

    const activePicked = canRetouch ? Store.isCandidatePicked(patch, activeCand) : false;
    if (canRetouch) {
      const isPicked = activePicked;
      const canMaskStack = Api.can("v2_mask_stack");
      if (Store.state.rightTab === "retouch" && isPicked) {
        const msEntry = Store.getMaskStackState(activeCand.key);
        const curRev = Store.state.S && typeof Store.state.S.rev === "number" ? Store.state.S.rev : null;
        // Codex #5 · BL-49 ③: stack 만 저장해도 adjustRev 가 낡았으면(entry.rev < curRev) GET mask 를 다시 읽되,
        // 같은 S.rev 에서 서버가 계속 낮은 판 번호를 주는 비정상 상황에서도 자동 재조회를 최대 2회로 제한한다
        const revLag = !!(msEntry && curRev !== null && (typeof msEntry.rev !== "number" || msEntry.rev < curRev));
        const revLagCapped = !!(revLag && msEntry && msEntry.staleRevTarget === curRev && (msEntry.staleRevAttempts || 0) >= 2);
        const needsRefresh = !msEntry
          || (!msEntry.loaded && !msEntry.loading && !msEntry.error)
          || (msEntry.loaded && !msEntry.error && !msEntry.loading
              && (!msEntry.adjustLoaded || (revLag && !revLagCapped)));
        if (needsRefresh) {
          Store.loadMaskStack(patch.id, activeCand.key, false);
        }
      }

      const stackEntry = Store.getMaskStackState(activeCand.key);
      const stackRec = stackEntry ? stackEntry.stack : null;
      const stackHist = (stackRec && Array.isArray(stackRec.hist)) ? stackRec.hist : [];
      const stackBusy = !!Store.state.maskStackBusy || !!(stackEntry && stackEntry.saving);
      const stackLoading = canMaskStack && isPicked && !!(stackEntry && stackEntry.loading);

      // #C24-7: ★ 미채택 후보에서는 카드를 잠그고 「먼저 ★ 채택」 배너를 띄운다
      const lockBanner = $("retouch-not-picked-banner");
      if (lockBanner) lockBanner.classList.toggle("hidden", isPicked);
      const pickFirstBtn = $("btn-retouch-pick-first");
      if (pickFirstBtn) {
        pickFirstBtn.disabled = !!(patch.target && Store.isPickBusy(patch.id, patch.target.tid, activeCand.key));
      }

      // #C24-1 · #C24-3: 플래그 OFF 시 「저장되지 않는 미리 보기」 표시 및 스택 undo/reset 숨김
      const stackStatusEl = $("rt-stack-status");
      const stackActionsEl = $("rt-stack-actions");
      const btnStackUndo = $("btn-rt-stack-undo");
      const btnStackReset = $("btn-rt-stack-reset");
      if (stackActionsEl) stackActionsEl.classList.toggle("hidden", !canMaskStack);
      if (stackStatusEl) {
        stackStatusEl.classList.remove("saved", "busy", "err");
        if (!canMaskStack) {
          stackStatusEl.textContent = "저장되지 않는 미리 보기";
        } else if (!isPicked) {
          stackStatusEl.textContent = "먼저 ★ 채택 후 저장 가능";
        } else if (stackBusy) {
          stackStatusEl.textContent = "마스크 필터 저장 중…";
          stackStatusEl.classList.add("busy");
        } else if (stackLoading) {
          stackStatusEl.textContent = "마스크 설정 불러오는 중…";
          stackStatusEl.classList.add("busy");
        } else if (stackEntry && stackEntry.error) {
          stackStatusEl.textContent = `마스크 조회 오류: ${stackEntry.error}`;
          stackStatusEl.classList.add("err");
        } else if (stackRec) {
          stackStatusEl.textContent = stackHist.length ? `서버 저장됨 · 이력 ${stackHist.length}` : "서버 저장됨";
          stackStatusEl.classList.add("saved");
        } else {
          stackStatusEl.textContent = "기본값 (필터 없음)";
        }
      }
      if (btnStackUndo) btnStackUndo.disabled = !canMaskStack || !isPicked || stackBusy || stackLoading || stackHist.length === 0;
      if (btnStackReset) btnStackReset.disabled = !canMaskStack || !isPicked || stackBusy || stackLoading || !stackRec;
      const btnFinalReload = $("btn-rt-final-reload");
      if (btnFinalReload) {
        const showFinalReload = !!(canMaskStack && isPicked && Store.state.mask
          && Store.state.mask.key === activeCand.key && Store.state.mask.finalStaleExhausted);
        btnFinalReload.classList.toggle("hidden", !showFinalReload);
        btnFinalReload.disabled = stackBusy || stackLoading;
      }

      const maskViewBar = $("retouch-mask-view-bar");
      if (maskViewBar) {
        maskViewBar.classList.toggle("locked", !isPicked);
        maskViewBar.querySelectorAll("[data-mask-view], [data-mask-flag]").forEach((btn) => {
          btn.disabled = !isPicked;
        });
      }
      if (Canvas && typeof Canvas.syncMaskViewButtons === "function") Canvas.syncMaskViewButtons();
      if (Canvas && typeof Canvas.syncToolButtons === "function") Canvas.syncToolButtons();

      const f = Store.getCandidateFilters(patch, activeCand);
      const fadeSum = (f.fadeTop || 0) + (f.fadeBottom || 0) + (f.fadeLeft || 0) + (f.fadeRight || 0);
      const edgeMeta = fadeSum > 0 ? `${f.feather}px · 페이드` : `${f.feather}px`;
      setFilterCardUI("brush", f.brushEnabled, f.brushEnabled ? "활성" : "꺼짐");
      setFilterCardUI("edge", f.edgeEnabled, edgeMeta);
      setFilterCardUI("transform", f.transformEnabled, f.transformEnabled ? "" : "꺼짐");
      setFilterCardUI("color", f.colorEnabled, f.colorEnabled ? `${f.opacity}%` : "꺼짐");
      const tfHiddenNote = $("rt-tf-hidden-note");
      if (tfHiddenNote) {
        tfHiddenNote.classList.toggle("hidden", !(canMaskStack && isPicked && f.transformEnabled === false));
      }

      const hasMaskSession = !!(Store.state.mask && Store.state.mask.key === activeCand.key);
      // BL-48: 첫 GET mask(adjust)가 아직 끝나지 않았고 열린 마스크 세션도 없으면 변형 입력·적용을 잠가 기준 없는 첫 저장 덮어쓰기를 차단한다
      // (단, 조회 오류가 난 상태에서는 영구 잠김을 피하기 위해 열어 두고 적용 시점 2차 충돌 확인으로 보호한다)
      const adjustInitPending = !!(Store.state.root && isPicked && !hasMaskSession
        && !(stackEntry && (stackEntry.adjustLoaded || stackEntry.error)));

      document.querySelectorAll("#retouch-content .filter-card").forEach((card) => {
        const locked = !isPicked;
        card.classList.toggle("locked", locked);
        card.querySelectorAll("input, button, select").forEach((ctrl) => {
          const isStackCtrl = ctrl.hasAttribute("data-toggle-filter")
            || ["rt-feather", "rt-fade-top", "rt-fade-bottom", "rt-fade-left", "rt-fade-right", "rt-opacity"].includes(ctrl.id);
          const isTransformCtrl = ["rt-dx", "rt-dy", "rt-scale", "rt-rot", "btn-rt-apply-tf", "btn-rt-reset-tf"].includes(ctrl.id);
          ctrl.disabled = locked
            || (canMaskStack && (stackBusy || stackLoading) && isStackCtrl)
            || (adjustInitPending && isTransformCtrl);
        });
      });
      if (Canvas && typeof Canvas.syncMaskUndoButtons === "function") Canvas.syncMaskUndoButtons();

      const setRange = (id, v) => { const el = $(id); if (el) el.value = String(v); };
      const setNum = (id, v) => { const el = $(id); if (el && document.activeElement !== el) el.value = String(v); };
      const setTxt = (id, t) => { const el = $(id); if (el) el.textContent = t; };
      const curBrushSize = (Store.state.mask && typeof Store.state.mask.brushSize === "number")
        ? Store.state.mask.brushSize
        : ((Store.state.brushPrefs && Store.state.brushPrefs.size) || 48);
      const curBrushHard = Math.round((((Store.state.mask && typeof Store.state.mask.brushHard === "number")
        ? Store.state.mask.brushHard
        : ((Store.state.brushPrefs && typeof Store.state.brushPrefs.hard === "number") ? Store.state.brushPrefs.hard : 0.65))) * 100);
      const curBrushFlow = Math.round((((Store.state.mask && typeof Store.state.mask.brushFlow === "number")
        ? Store.state.mask.brushFlow
        : ((Store.state.brushPrefs && typeof Store.state.brushPrefs.flow === "number") ? Store.state.brushPrefs.flow : 1))) * 100);
      setRange("rt-brush-size", curBrushSize); setTxt("rt-brush-size-val", `${curBrushSize}px`);
      setRange("rt-brush-hard", curBrushHard); setTxt("rt-brush-hard-val", `${curBrushHard}%`);
      setRange("rt-brush-flow", curBrushFlow); setTxt("rt-brush-flow-val", `${curBrushFlow}%`);
      setRange("rt-feather", f.feather); setTxt("rt-feather-val", `${f.feather}px`);
      setRange("rt-fade-top", f.fadeTop); setTxt("rt-fade-top-val", String(f.fadeTop));
      setRange("rt-fade-bottom", f.fadeBottom); setTxt("rt-fade-bottom-val", String(f.fadeBottom));
      setRange("rt-fade-left", f.fadeLeft); setTxt("rt-fade-left-val", String(f.fadeLeft));
      setRange("rt-fade-right", f.fadeRight); setTxt("rt-fade-right-val", String(f.fadeRight));
      setNum("rt-dx", f.dx); setNum("rt-dy", f.dy);
      setNum("rt-scale", f.scale); setNum("rt-rot", f.rot);
      // BL-20: 이전 버전 페더가 저장해 둔 adjust.blur(패치 전체 블러)가 남아 있을 때만 한 줄 안내와 [지우기] 버튼을 표시한다
      const savedAdjust = (Store.state.mask && Store.state.mask.key === activeCand.key)
        ? Store.state.mask.adjust
        : (stackEntry ? stackEntry.adjust : null);
      const legacyBlur = (savedAdjust && typeof savedAdjust.blur === "number" && savedAdjust.blur > 0)
        ? savedAdjust.blur : 0;
      const legacyBlurRow = $("rt-legacy-blur-row");
      if (legacyBlurRow) {
        legacyBlurRow.classList.toggle("hidden", legacyBlur <= 0);
        if (legacyBlur > 0) {
          const blurTxt = Number.isInteger(legacyBlur) ? String(legacyBlur) : String(Math.round(legacyBlur * 10) / 10);
          setTxt("rt-legacy-blur-text", `후보 블러 ${blurTxt}px 적용 중`);
        }
      }
      setRange("rt-opacity", f.opacity); setTxt("rt-opacity-val", `${f.opacity}%`);
      setRange("rt-bright", f.bright); setTxt("rt-bright-val", f.bright > 0 ? `+${f.bright}` : String(f.bright));
      setRange("rt-sat", f.sat); setTxt("rt-sat-val", f.sat > 0 ? `+${f.sat}` : String(f.sat));
    }

    // Forge 후처리 도구 섹션 (#C24 8~17 · 다중 선택 중 주 패치에 후보가 없어도 ★ 대상이 있으면 노출)
    renderSoloRmbgCta($("retouch-solo-rmbg-cta"), canRetouch ? patch : null, canRetouch ? activeCand : null, "btn-retouch-solo-rmbg");
    if (canRetouch || hasBatchPost) {
      renderPostprocessSection(patch, activeCand, activePicked);
    }
  }

  // ── Forge 후보정 UI 상태 (옵션 목록·한도·모델명은 전량 GET /postprocess 응답 기준 · #C24 8~17) ──
  const ppUi = {
    model: "",
    scale: 2,
    maskOffset: 0,
    maskBlur: 0,
  };

  function collectPostprocessKeys(patch, activeCand) {
    const selList = Store.selectedPatches();
    if (selList.length <= 1) {
      if (!patch || !activeCand || !Store.isCandidatePicked(patch, activeCand)) return [];
      return [activeCand.key];
    }
    const keys = [];
    const seen = new Set();
    for (const p of selList) {
      if (!p) continue;
      const cur = Store.currentCandidate(p);
      let k = "";
      if (cur && Store.isCandidatePicked(p, cur)) {
        k = cur.key;
      } else if (p.pickedCand && p.pickedCand.key) {
        k = p.pickedCand.key;
      } else if (Array.isArray(p.pickedKeys) && p.pickedKeys.length) {
        k = p.pickedKeys[0];
      }
      if (k && !seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
    return keys;
  }

  function findPatchLabelByCandKey(candKey) {
    const patches = Store.getPatches();
    for (const p of patches) {
      if (!p || !Array.isArray(p.candidates)) continue;
      const found = p.candidates.find((c) => c.key === candKey);
      if (found) return `${p.name} #${found.n || 1}`;
    }
    const row = Store.getPostprocessCand(candKey);
    if (row && row.crop_id) {
      const p = Store.getPatch(row.crop_id);
      return (p && p.name) || row.crop_id;
    }
    return candKey;
  }

  function renderPostprocessSection(patch, activeCand, isPicked) {
    const setTxt = (id, t) => { const el = $(id); if (el) el.textContent = t; };
    const toggleHidden = (id, hide) => { const el = $(id); if (el) el.classList.toggle("hidden", !!hide); };
    const canPost = Api.can("v2_postprocess");
    const upBtn = $("btn-tool-upscale"), bgBtn = $("btn-tool-bgremove");
    const statusEl = $("pp-card-status");

    if (!canPost) {
      if (statusEl) {
        statusEl.textContent = "꺼짐";
        statusEl.className = "pp-card-status";
      }
      toggleHidden("pp-error-banner", true);
      toggleHidden("pp-running-banner", true);
      toggleHidden("pp-active-card", true);
      toggleHidden("pp-meta-bar", true);
      toggleHidden("pp-upscale-opts", true);
      toggleHidden("pp-upscale-why", true);
      toggleHidden("pp-bg-opts", true);
      toggleHidden("pp-bg-why", true);
      toggleHidden("pp-feedback-list", true);
      if (upBtn) { upBtn.disabled = true; upBtn.title = "Forge 사용량이 잡힙니다"; }
      if (bgBtn) { bgBtn.disabled = true; bgBtn.title = "Forge 사용량이 잡힙니다"; }
      setTxt("upscale-title", "업스케일 · 질감 정리");
      setTxt("upscale-desc", "서버에서 후보정 기능이 꺼져 있습니다");
      setTxt("bgremove-title", "배경 제거 (누끼)");
      setTxt("bgremove-desc", "서버에서 후보정 기능이 꺼져 있습니다");
      return;
    }

    const pp = Store.state.postprocess;
    const curRev = Store.state.S && Store.state.S.rev !== undefined ? Store.state.S.rev : null;
    if (Store.state.rightTab === "retouch" && !pp.loading && (!pp.loaded && !pp.error || (pp.loaded && !pp.error && pp.rev !== curRev))) {
      Store.loadPostprocess(false);
    }

    const flowBusy = !!(
      Store.state.runFlowBusy
      || Store.state.assistBusy
      || Store.state.freeApplyBusy
      || Store.state.cropGenBusy
      || Store.state.pipelineSettingsBusy
      || (Store.state.S && Store.state.S.running)
    );
    const ppBusy = !!(pp.busy || pp.submitting || pp.running || pp.loading);
    const ppActionBusy = ppBusy || !!Store.state.runFlowBusy;
    const limit = (pp.limits && Number.isFinite(pp.limits.per_request)) ? pp.limits.per_request : 8;
    const selPatches = Store.selectedPatches();
    const isMultiSelect = selPatches.length > 1;
    const targetKeys = collectPostprocessKeys(patch, activeCand);
    const isMultiTarget = targetKeys.length > 1;
    const singleKey = (targetKeys.length === 1) ? targetKeys[0] : null;
    const candView = singleKey ? Store.getPostprocessCand(singleKey) : null;
    const post = candView ? candView.post : null;
    const singleIsPrimary = !!(singleKey && activeCand && isPicked && activeCand.key === singleKey);

    if (statusEl) {
      statusEl.className = "pp-card-status";
      if (pp.running) {
        statusEl.textContent = "진행 중";
        statusEl.classList.add("busy");
      } else if (pp.submitting) {
        statusEl.textContent = "확인 중";
        statusEl.classList.add("busy");
      } else if (pp.loading) {
        statusEl.textContent = "불러오는 중…";
        statusEl.classList.add("busy");
      } else if (pp.error) {
        statusEl.textContent = "조회 오류";
        statusEl.classList.add("err");
      } else if (pp.loaded) {
        statusEl.textContent = "준비됨";
        statusEl.classList.add("ready");
      } else {
        statusEl.textContent = "대기 중";
      }
    }

    // 조회 오류 배너
    toggleHidden("pp-error-banner", !pp.error);
    if (pp.error) setTxt("pp-error-text", `후보정 상태 조회 실패: ${pp.error}`);
    const retryBtn = $("btn-pp-retry");
    if (retryBtn) retryBtn.disabled = !!pp.loading;

    // 진행 중 배너 (실제 서버 작업 진행 중에만 노출 — 승인 상자 대기 중에는 띄우지 않음)
    const isRunning = !!pp.running;
    toggleHidden("pp-running-banner", !isRunning);
    if (isRunning) {
      const r = pp.running;
      const tLabel = r && r.tool === "upscale" ? "업스케일" : (r && r.tool === "bg_removal" ? "배경 제거" : "후보정");
      const prog = (r && Number.isFinite(r.total) && r.total > 0) ? ` (${r.done || 0}/${r.total})` : "";
      setTxt("pp-running-text", `${tLabel} 진행 중${prog}… 완료되면 캔버스가 자동 갱신됩니다.`);
    }

    // 현재 ★ 후보 파생본 카드 (#C24-13~16 · 단일 대상이면 다중 선택 중에도 실제 대상의 파생본 상태를 표시)
    const activeCard = $("pp-active-card");
    const showActive = !!(singleKey && post);
    toggleHidden("pp-active-card", !showActive);
    if (showActive && activeCard) {
      activeCard.classList.toggle("muted", !post.on);
      const eyeBtn = $("btn-pp-toggle");
      if (eyeBtn) {
        eyeBtn.classList.toggle("on", !!post.on);
        eyeBtn.disabled = ppActionBusy;
        eyeBtn.title = post.on
          ? "후보정 끄기 (값·결과 보존 — 원본 복귀)"
          : "받아 둔 후보정 결과 다시 켜기 (사용량 없음)";
        eyeBtn.innerHTML = "";
        eyeBtn.append(Data.icon(post.on ? "eye" : "eyeOff", 13));
      }
      const targetPrefix = (!singleIsPrimary && singleKey) ? `[${findPatchLabelByCandKey(singleKey)}] ` : "";
      setTxt("pp-active-label", targetPrefix + (post.label || (post.tool === "upscale" ? "업스케일" : "배경 제거")));
      const szText = Array.isArray(post.size) && post.size.length === 2 ? `${post.size[0]}×${post.size[1]}` : "";
      if (post.on) {
        const histTxt = post.hist > 0 ? ` · 이전 ${post.hist}단계` : "";
        setTxt("pp-active-meta", `${szText ? `${szText} · ` : ""}적용 중${histTxt}`);
      } else {
        setTxt("pp-active-meta", `꺼짐 (받아 둔 결과 — 다시 켜도 사용량 없음)${szText ? ` · ${szText}` : ""}`);
      }
      // #C24-14: 이어 쓰기 입력 출처 명시
      toggleHidden("pp-chain-hint", !post.on);
      if (post.on) {
        setTxt("pp-chain-hint", `현재 입력: 후보정 결과 (${post.label || post.tool}) — 다음 도구가 이 결과 위에 이어 적용됩니다.`);
      }
      // 결과 경고 표시 (비율 불일치 · 크기 미확대 · 알파 없음)
      const warns = Array.isArray(post.warnings) ? post.warnings.filter(Boolean) : [];
      const warnBox = $("pp-active-warnings");
      toggleHidden("pp-active-warnings", !warns.length);
      if (warnBox) {
        warnBox.innerHTML = "";
        for (const w of warns) warnBox.append(Data.el("div", { text: `⚠ ${w}` }));
      }
      // #C24-16: 배경 제거 파생본 미니 프리뷰 (배경 표시 모드 반영 — 화면 전용)
      const showBgPreview = !!(post.tool === "bg_removal" && post.url);
      toggleHidden("pp-bg-preview-wrap", !showBgPreview);
      if (showBgPreview) {
        const prevBox = $("pp-bg-preview-box");
        const prevImg = $("pp-bg-preview-img");
        if (prevBox) {
          prevBox.classList.remove("bg-checker", "bg-light", "bg-dark");
          prevBox.classList.add(`bg-${pp.bgPreviewBg || "checker"}`);
        }
        const resolvedUrl = Api.apiUrl(post.url);
        if (prevImg && resolvedUrl && prevImg.dataset.srcRel !== post.url) {
          prevImg.dataset.srcRel = post.url;
          prevImg.src = resolvedUrl;
        }
      }
      const btnCmp = $("btn-pp-compare");
      if (btnCmp) btnCmp.disabled = !post.url;
      const btnUndo = $("btn-pp-undo");
      if (btnUndo) {
        btnUndo.disabled = ppActionBusy;
        btnUndo.title = post.hist > 0 ? `이전 단계로 되돌리기 (${post.hist}단계 남음)` : "원본 후보로 되돌리기";
      }
      const btnReset = $("btn-pp-reset");
      if (btnReset) btnReset.disabled = ppActionBusy;
    }

    // 해상도 여유 · 다중 선택 배지 (다중 선택에서는 대상이 1장이어도 실제 유료 대상을 명시)
    const densityEl = $("pp-density-info");
    const selBadgeEl = $("pp-selection-badge");
    const showMultiBadge = !!(isMultiSelect && targetKeys.length > 0);
    const showMetaBar = !!(candView || showMultiBadge);
    toggleHidden("pp-meta-bar", !showMetaBar);
    if (densityEl) {
      densityEl.classList.remove("warn");
      if (isMultiTarget) {
        densityEl.textContent = `다중 후보정 대상: ★ 채택 ${targetKeys.length}장 (한 번에 최대 ${limit}장)`;
      } else if (isMultiSelect && singleKey) {
        const who = findPatchLabelByCandKey(singleKey);
        const den = candView && typeof candView.density === "number" ? ` · 해상도 여유 ${candView.density}×` : "";
        densityEl.textContent = `선택 중 ★ 대상 1장: ${who}${den}`;
        if (candView && typeof candView.density === "number" && candView.density < 1) densityEl.classList.add("warn");
      } else if (candView) {
        const s0 = Array.isArray(candView.size) ? `${candView.size[0]}×${candView.size[1]}` : "-";
        const pl = Array.isArray(candView.placed) ? `${candView.placed[0]}×${candView.placed[1]}` : "-";
        const den = candView.density;
        if (typeof den === "number") {
          densityEl.textContent = `원본 ${s0} · 배치 ${pl} · 해상도 여유 ${den}×${den < 1 ? " (늘어나 보임)" : ""}`;
          if (den < 1) densityEl.classList.add("warn");
        } else {
          densityEl.textContent = `원본 ${s0} · 배치 ${pl}`;
        }
      } else {
        densityEl.textContent = "";
      }
    }
    if (selBadgeEl) {
      selBadgeEl.classList.toggle("hidden", !showMultiBadge);
      if (showMultiBadge) selBadgeEl.textContent = `★ ${targetKeys.length}/${limit}`;
    }

    // 업스케일 모델 · 배율 (서버 GET /postprocess 응답 기준 · #C24-9)
    const upTools = pp.tools && pp.tools.upscale;
    const upModels = (upTools && Array.isArray(upTools.models)) ? upTools.models : [];
    const upSelEl = $("pp-upscale-model");
    const upScaleEl = $("pp-upscale-scale");
    toggleHidden("pp-upscale-opts", !upTools);
    let selectedUpModel = null;
    if (upTools && upSelEl && upScaleEl) {
      const validIds = upModels.map((m) => m.id);
      if (!ppUi.model || !validIds.includes(ppUi.model)) {
        ppUi.model = (upTools.default_model && validIds.includes(upTools.default_model))
          ? upTools.default_model
          : (validIds[0] || "");
      }
      upSelEl.innerHTML = "";
      for (const m of upModels) {
        const opt = Data.el("option", {
          value: m.id,
          text: `${m.name}${m.external ? " (외부)" : ""}${m.available ? "" : " · 사용 불가"}`,
        });
        if (m.id === ppUi.model) opt.selected = true;
        upSelEl.append(opt);
      }
      selectedUpModel = upModels.find((m) => m.id === ppUi.model) || upModels[0] || null;
      upSelEl.disabled = ppBusy || !upModels.length;

      const serverScales = Array.isArray(upTools.scales) && upTools.scales.length ? upTools.scales : [2, 4];
      const candScales = (!isMultiTarget && candView && candView.can && candView.can.upscale && Array.isArray(candView.can.upscale.scales) && candView.can.upscale.scales.length)
        ? candView.can.upscale.scales
        : serverScales;
      if (!candScales.includes(ppUi.scale)) {
        ppUi.scale = candScales[0];
      }
      upScaleEl.innerHTML = "";
      for (const sc of candScales) {
        const opt = Data.el("option", { value: String(sc), text: `×${sc}` });
        if (sc === ppUi.scale) opt.selected = true;
        upScaleEl.append(opt);
      }
      upScaleEl.disabled = ppBusy || !candScales.length;
    }

    const singleUpCan = (!isMultiTarget && candView && candView.can && candView.can.upscale) || null;
    const anyUpModelAvail = upModels.some((m) => m.available);
    // 가용 모델이 있을 때 singleUpCan.ok === false 는 알파/최대 크기 등 이미지 자체 제약.
    // 모델이 목록에서 빠진 경우(available === false)에는 이미 받아 둔 결과 재사용·복구(reuse/recover)가 가능하므로
    // 버튼을 열어 두고 공용 제출 경로(postprocess/plan)의 서버 판정을 따른다.
    const blockedByUpImage = !!(singleUpCan && singleUpCan.ok === false && anyUpModelAvail);
    let upWhy = "";
    if (!targetKeys.length) {
      upWhy = "★ 채택된 후보를 선택해야 후보정할 수 있습니다.";
    } else if (targetKeys.length > limit) {
      upWhy = `한 번에 최대 ${limit}장까지 후보정할 수 있습니다 (현재 ${targetKeys.length}장).`;
    } else if (blockedByUpImage && singleUpCan.why) {
      upWhy = singleUpCan.why;
    } else if (selectedUpModel && !selectedUpModel.available) {
      upWhy = `${selectedUpModel.why || "목록에 없는 모델입니다"} — 받아 둔 결과 재사용·복구만 가능합니다.`;
    } else if (singleUpCan && !singleUpCan.ok && singleUpCan.why) {
      upWhy = singleUpCan.why;
    }
    toggleHidden("pp-upscale-why", !upWhy);
    if (upWhy) setTxt("pp-upscale-why", upWhy);

    const isChainedUpscale = !!(!isMultiTarget && singleKey && post && post.on && post.tool === "upscale");
    const upModelName = selectedUpModel ? selectedUpModel.name : "업스케일";
    if (isMultiTarget) {
      setTxt("upscale-title", `업스케일 · 질감 정리 (${targetKeys.length}장)`);
      setTxt("upscale-desc", `${upModelName} · ×${ppUi.scale} · 선택 ★ ${targetKeys.length}장 일괄 적용`);
    } else if (isMultiSelect && singleKey) {
      const who = findPatchLabelByCandKey(singleKey);
      setTxt("upscale-title", isChainedUpscale ? "다시 업스케일 (★ 1장)" : "업스케일 · 질감 정리 (★ 1장)");
      setTxt("upscale-desc", `${who} · ${upModelName} · ×${ppUi.scale}`);
    } else if (isChainedUpscale) {
      // #C24-14: 이미 업스케일한 ★ 에 다시 업스케일 시 새 요청임을 명확히 구분
      setTxt("upscale-title", "다시 업스케일");
      setTxt("upscale-desc", `${upModelName} · ×${ppUi.scale} · 현재 업스케일 결과에 추가 적용 (새 요청)`);
    } else {
      setTxt("upscale-title", "업스케일 · 질감 정리");
      setTxt("upscale-desc", upTools ? `${upModelName} · ×${ppUi.scale}` : "후보정 정보를 불러오는 중…");
    }
    const upDisabled = ppBusy || flowBusy || !upTools || !targetKeys.length || targetKeys.length > limit || blockedByUpImage;
    if (upBtn) {
      upBtn.disabled = upDisabled;
      upBtn.title = flowBusy ? "생성 또는 설정 작업이 끝난 뒤 다시 눌러 주세요." : "Forge 사용량이 잡힙니다";
    }

    // 배경 제거 옵션 (서버 GET /postprocess 응답 기준 · #C24-9 · #C24-16)
    const bgTools = pp.tools && pp.tools.bg_removal;
    toggleHidden("pp-bg-opts", !bgTools);
    if (bgTools) {
      setTxt("pp-bg-model-label", bgTools.model || "RMBG-2.0");
      const offBounds = (bgTools.opts && Array.isArray(bgTools.opts.mask_offset)) ? bgTools.opts.mask_offset : [-64, 64];
      const blurBounds = (bgTools.opts && Array.isArray(bgTools.opts.mask_blur)) ? bgTools.opts.mask_blur : [0, 64];
      const offEl = $("pp-bg-offset"), blurEl = $("pp-bg-blur");
      if (offEl) {
        offEl.min = String(offBounds[0]);
        offEl.max = String(offBounds[1]);
        ppUi.maskOffset = Math.max(offBounds[0], Math.min(offBounds[1], ppUi.maskOffset));
        offEl.value = String(ppUi.maskOffset);
        offEl.disabled = ppBusy;
        setTxt("pp-bg-offset-val", ppUi.maskOffset > 0 ? `+${ppUi.maskOffset}` : String(ppUi.maskOffset));
      }
      if (blurEl) {
        blurEl.min = String(blurBounds[0]);
        blurEl.max = String(blurBounds[1]);
        ppUi.maskBlur = Math.max(blurBounds[0], Math.min(blurBounds[1], ppUi.maskBlur));
        blurEl.value = String(ppUi.maskBlur);
        blurEl.disabled = ppBusy;
        setTxt("pp-bg-blur-val", String(ppUi.maskBlur));
      }
      document.querySelectorAll("#pp-bg-preview-seg [data-pp-bg]").forEach((b) => {
        b.classList.toggle("on", b.dataset.ppBg === (pp.bgPreviewBg || "checker"));
      });
    }

    const singleBgCan = (!isMultiTarget && candView && candView.can && candView.can.bg_removal) || null;
    let bgWhy = "";
    if (!targetKeys.length) {
      bgWhy = "★ 채택된 후보를 선택해야 배경을 제거할 수 있습니다.";
    } else if (targetKeys.length > limit) {
      bgWhy = `한 번에 최대 ${limit}장까지 후보정할 수 있습니다 (현재 ${targetKeys.length}장).`;
    } else if (singleBgCan && !singleBgCan.ok && singleBgCan.why) {
      bgWhy = singleBgCan.why;
    }
    toggleHidden("pp-bg-why", !bgWhy);
    if (bgWhy) setTxt("pp-bg-why", bgWhy);

    const bgModelName = (bgTools && bgTools.model) || "RMBG-2.0";
    if (isMultiTarget) {
      setTxt("bgremove-title", `배경 제거 (누끼) (${targetKeys.length}장)`);
      setTxt("bgremove-desc", `${bgModelName} · 선택 ★ ${targetKeys.length}장 일괄 적용`);
    } else if (isMultiSelect && singleKey) {
      const who = findPatchLabelByCandKey(singleKey);
      setTxt("bgremove-title", "배경 제거 (누끼) (★ 1장)");
      setTxt("bgremove-desc", `${who} · ${bgModelName} · 침식/팽창 ${ppUi.maskOffset} · 흐림 ${ppUi.maskBlur}`);
    } else {
      setTxt("bgremove-title", "배경 제거 (누끼)");
      setTxt("bgremove-desc", bgTools
        ? `${bgModelName} · 침식/팽창 ${ppUi.maskOffset} · 흐림 ${ppUi.maskBlur}`
        : "후보정 정보를 불러오는 중…");
    }
    const bgDisabled = ppBusy || flowBusy || !bgTools || !targetKeys.length || targetKeys.length > limit
      || !!(singleBgCan && singleBgCan.ok === false);
    if (bgBtn) {
      bgBtn.disabled = bgDisabled;
      bgBtn.title = flowBusy ? "생성 또는 설정 작업이 끝난 뒤 다시 눌러 주세요." : "Forge 사용량이 잡힙니다";
    }

    // 패치별 실행 결과 피드백 (failed · warnings · blocked · #C24-10 · #C24-12)
    const fbBox = $("pp-feedback-list");
    if (fbBox) {
      const entries = [...pp.feedbackByKey.entries()];
      fbBox.classList.toggle("hidden", entries.length === 0);
      fbBox.innerHTML = "";
      if (entries.length) {
        const head = Data.el("div", { className: "pp-fb-item" },
          Data.el("strong", { text: "후보정 결과 알림" }),
          Data.el("button", {
            type: "button",
            className: "text-link-btn",
            text: "지우기",
            onClick: () => Store.clearPostprocessFeedback(),
          }),
        );
        fbBox.append(head);
        for (const [k, info] of entries) {
          const who = findPatchLabelByCandKey(k);
          if (info.blocked) {
            fbBox.append(Data.el("div", { className: "pp-fb-item err", text: `${who}: ${info.blocked}` }));
          }
          for (const e of info.failed || []) {
            fbBox.append(Data.el("div", { className: "pp-fb-item err", text: `${who} 실패: ${e}` }));
          }
          for (const w of info.warnings || []) {
            fbBox.append(Data.el("div", { className: "pp-fb-item warn", text: `${who} 주의: ${w}` }));
          }
        }
      }
    }
  }

  function setFilterCardUI(key, enabled, metaText) {
    const card = document.querySelector(`.filter-card[data-filter="${key}"]`);
    if (!card) return;
    card.classList.toggle("muted", !enabled);
    const eye = card.querySelector(".eye-btn");
    if (eye) {
      eye.classList.toggle("on", enabled);
      eye.innerHTML = "";
      eye.append(Data.icon(enabled ? "eye" : "eyeOff", 13));
    }
    const meta = $(`fm-${key}`);
    if (meta && metaText !== undefined && metaText !== null) meta.textContent = metaText;
  }

  // ── 4. 하단 고정 실행 도크 ──
  function renderRunDock() {
    const patches = Store.getPatches();
    const targets = patches.filter((p) => p.selectedForRun);
    const totalImgs = targets.reduce((s, p) => s + (p.cropGenBroken ? 0 : (p.effectiveCount || 4)), 0);
    const models = [...new Set(targets.map((p) => p.cropGenBroken ? "설정 오류" : (p.modelInfo ? p.modelInfo.shortName : p.effectiveModel)))];
    const running = !!(Store.state.S && Store.state.S.running);

    const leftEl = $("dock-summary-left"), rightEl = $("dock-summary-right");
    if (leftEl) {
      leftEl.textContent = targets.length
        ? `생성 대상 ${targets.length}개 · 예상 ${totalImgs}장`
        : "생성할 영역을 왼쪽에서 체크하세요";
    }
    if (rightEl) rightEl.textContent = models.length ? models.join(", ") : "-";

    const postRunning = !!(Store.state.postprocess && (Store.state.postprocess.submitting || Store.state.postprocess.running));
    const styleInfo = getStyleBusyInfo();
    const flowBusy = !!(Store.state.runFlowBusy || Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy || postRunning || styleInfo.busy);
    const btnRun = $("btn-run-selected");
    if (btnRun) {
      // #C15-2 · R2-4 · #C43-9 · #C46-1 · BL-60 ①: AI 프롬프트 작성·합성 적용·패치별/프로젝트 모델 설정 저장·화풍 추출/저장 중에도 생성 단추를 비활성화해 옛 조건 승인 상자를 막는다
      btnRun.disabled = targets.length === 0 || running || flowBusy;
      btnRun.textContent = running
        ? "서버에서 생성 중…"
        : styleInfo.describing
          ? "프로젝트 화풍 추출 중…"
          : styleInfo.saving
            ? "프로젝트 화풍 저장 중…"
            : (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy)
              ? "모델 설정 저장 중…"
              : Store.state.freeApplyBusy
                ? "합성 반영 중…"
                : Store.state.assistBusy
                  ? "AI 프롬프트 작성 중…"
                  : Store.state.runFlowBusy
                    ? "생성 준비 중…"
                    : targets.length ? `선택 영역 ${targets.length}개 생성 시작` : "생성할 영역을 체크하세요";
    }
    const btnApply = $("btn-apply-free");
    if (btnApply) {
      // #C26 · #C46-1: 생성·흐름·무료 반영 진행 중에는 [합성 적용] 단추도 흐리게(비활성) 표시한다
      btnApply.disabled = running || flowBusy;
      btnApply.title = running
        ? "생성이 실행 중입니다 — 끝난 뒤 다시 눌러 주세요."
        : "크롭·레퍼런스·설정을 서버에 무료 반영합니다";
    }

    const progWrap = $("run-progress-wrap");
    if (progWrap) {
      progWrap.classList.toggle("hidden", !running);
      if (running && Store.state.progress) {
        // #C08-5: GET /pipeline/progress 는 run.{done, inflight, failed, need, pre} 구조로 반환한다
        const pr = Store.state.progress;
        const r = (pr && pr.run && typeof pr.run === "object") ? pr.run : pr;
        const done = Number(r.done || 0);
        const inflight = Number(r.inflight || 0);
        const failed = Number(r.failed || 0);
        const remain = Number(r.need || 0) + Number(r.pre || 0);
        const total = Number(pr.total || (done + inflight + failed + remain) || 0);
        const pct = total > 0 ? Math.round(((done + failed) / total) * 100) : 25;
        const fill = $("run-progress-fill");
        const txt = $("run-progress-text");
        if (fill) fill.style.width = `${Math.max(8, Math.min(100, pct))}%`;
        if (txt) {
          const extra = `${inflight ? ` · 실행 ${inflight}` : ""}${failed ? ` · 실패 ${failed}` : ""}`;
          txt.textContent = pr.message || `생성 진행 중 (${done}/${total || "?"}${extra})`;
        }
      }
    }
  }

  // ── 5. 2열 검색형 모델 팝오버 (독립 스크롤 · 3방향 리사이즈 · 크기 영속 저장) ──
  const MP_DEF_W = 640, MP_DEF_H = 490;
  const MP_MIN_W = 480, MP_MIN_H = 320;

  function clampModelPopoverSize(w, h) {
    const maxW = Math.max(MP_MIN_W, Math.min(960, Math.floor(window.innerWidth * 0.9)));
    const maxH = Math.max(MP_MIN_H, Math.min(760, Math.floor(window.innerHeight * 0.82)));
    return {
      w: Math.round(Math.max(MP_MIN_W, Math.min(maxW, Number(w) || MP_DEF_W))),
      h: Math.round(Math.max(MP_MIN_H, Math.min(maxH, Number(h) || MP_DEF_H))),
    };
  }

  function applyModelPopoverBox(pop, anchorEl) {
    const saved = (Store.state.prefs && Store.state.prefs.modelPopoverSize) || {};
    const sz = clampModelPopoverSize(saved.w ?? MP_DEF_W, saved.h ?? MP_DEF_H);
    pop.style.width = `${sz.w}px`;
    pop.style.height = `${sz.h}px`;

    const rect = anchorEl ? anchorEl.getBoundingClientRect() : null;
    let left = rect ? rect.right - sz.w : window.innerWidth - sz.w - 16;
    if (left < 12) left = 12;
    if (left + sz.w > window.innerWidth - 12) left = Math.max(12, window.innerWidth - sz.w - 12);

    let top = rect ? rect.bottom + 8 : 64;
    if (top + sz.h > window.innerHeight - 14) {
      const above = rect ? rect.top - sz.h - 8 : 54;
      top = above >= 54 ? above : Math.max(54, window.innerHeight - sz.h - 14);
    }
    if (top < 54) top = 54;
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function openModelPopover(anchorEl) {
    if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
    if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
      Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
      return;
    }
    const pop = $("model-popover");
    if (!pop) return;
    if (!pop.classList.contains("hidden") && popoverAnchor === anchorEl) {
      pop.classList.add("hidden");
      return;
    }
    popoverAnchor = anchorEl;
    pop.classList.remove("hidden");

    const search = $("mp-search");
    if (search) search.value = "";
    renderModelPopoverList("");
    applyModelPopoverBox(pop, anchorEl);
    requestAnimationFrame(() => applyModelPopoverBox(pop, anchorEl));
    if (search) search.focus();
  }

  function setupModelPopoverResize() {
    const pop = $("model-popover");
    if (!pop) return;
    const handles = [
      { id: "mp-resize-sw", dx: -1, dy: 1 },
      { id: "mp-resize-s", dx: 0, dy: 1 },
      { id: "mp-resize-se", dx: 1, dy: 1 },
    ];
    let activeDrag = null;

    const onMove = (e) => {
      if (!activeDrag) return;
      const { h, sx, sy, left, right, top, w, height } = activeDrag;
      const deltaX = e.clientX - sx;
      const deltaY = e.clientY - sy;
      const rawW = h.dx === 0 ? w : w + h.dx * deltaX;
      const rawH = height + h.dy * deltaY;
      const sz = clampModelPopoverSize(rawW, rawH);

      let nextLeft = left;
      if (h.dx < 0) {
        nextLeft = Math.max(12, right - sz.w);
        sz.w = Math.round(Math.max(MP_MIN_W, right - nextLeft));
      } else if (nextLeft + sz.w > window.innerWidth - 12) {
        nextLeft = Math.max(12, window.innerWidth - 12 - sz.w);
        sz.w = Math.round(Math.min(sz.w, window.innerWidth - 24));
      }

      let nextTop = top;
      if (nextTop + sz.h > window.innerHeight - 14) {
        nextTop = Math.max(54, window.innerHeight - 14 - sz.h);
        sz.h = Math.round(Math.min(sz.h, window.innerHeight - 68));
      }

      activeDrag.cur = sz;
      pop.style.left = `${Math.round(nextLeft)}px`;
      pop.style.top = `${Math.round(nextTop)}px`;
      pop.style.width = `${sz.w}px`;
      pop.style.height = `${sz.h}px`;
    };

    const onUp = () => {
      if (!activeDrag) return;
      const fin = activeDrag.cur;
      activeDrag = null;
      pop.classList.remove("resizing");
      if (fin) Store.savePrefs({ modelPopoverSize: { w: fin.w, h: fin.h } });
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);

    for (const h of handles) {
      const el = $(h.id);
      if (!el) continue;
      el.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const r = pop.getBoundingClientRect();
        activeDrag = { h, sx: e.clientX, sy: e.clientY, left: r.left, right: r.right, top: r.top, w: r.width, height: r.height };
        pop.classList.add("resizing");
        try { el.setPointerCapture(e.pointerId); } catch (_) {}
      });
      el.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        Store.savePrefs({ modelPopoverSize: { w: MP_DEF_W, h: MP_DEF_H } });
        applyModelPopoverBox(pop, popoverAnchor);
        Store.toast("모델 선택 창 크기를 기본값으로 복원했습니다.");
      });
    }
    window.addEventListener("resize", () => {
      if (!pop.classList.contains("hidden")) applyModelPopoverBox(pop, popoverAnchor);
    });
  }

  function renderModelPopoverList(query) {
    const q = (query || "").trim().toLowerCase();
    const listEl = $("mp-list");
    if (!listEl) return;
    const catalog = Data.modelCatalog();
    const patch = Store.primaryPatch();
    const curName = patch ? patch.effectiveModel : Store.projectPrepare().model;

    const filtered = catalog.filter((m) =>
      !q
      || m.label.toLowerCase().includes(q)
      || m.name.toLowerCase().includes(q)
      || (m.badge || "").toLowerCase().includes(q)
      || (m.guide && m.guide.when.toLowerCase().includes(q))
    );

    const cntEl = $("mp-count");
    if (cntEl) {
      cntEl.textContent = q ? `${filtered.length}/${catalog.length}` : `${catalog.length}종`;
    }

    listEl.innerHTML = "";
    for (const m of filtered) {
      const unavailable = m.available === false;
      const btn = Data.el("button", {
        type: "button",
        className: "mp-item" + (m.name === curName ? " selected" : "") + (unavailable ? " unavailable" : ""),
        title: unavailable ? (m.why || "현재 서버에서 사용할 수 없는 모델입니다") : "",
        onMouseenter: () => renderModelGuide(m),
        onClick: async () => {
          $("model-popover").classList.add("hidden");
          await applyModelSelection(m.name);
        },
      },
        Data.el("div", {},
          Data.el("span", { className: "mp-item-title", text: m.label }),
          Data.el("span", {
            className: "mp-item-sub",
            text: unavailable
              ? `사용 불가 · ${m.why || "서버 모델 목록에 없음"}`
              : [m.family || m.kind, Number.isFinite(m.max_refs) ? `최대 참조 ${m.max_refs}장` : ""].filter(Boolean).join(" · "),
          }),
        ),
        Data.el("span", { className: "mp-badge", text: unavailable ? "사용 불가" : m.badge }),
      );
      listEl.append(btn);
    }

    renderModelGuide(filtered.find((m) => m.name === curName) || filtered[0] || catalog[0]);
  }

  function renderModelGuide(m) {
    const box = $("mp-guide");
    if (!box || !m) return;
    const g = m.guide || {};
    const familyLabel = m.family || m.kind || "";
    box.innerHTML = "";
    box.append(...[
      Data.el("h3", { text: m.label }),
      m.available === false
        ? Data.el("div", { className: "mp-guide-warn", text: m.why || "이 모델은 현재 서버에서 사용할 수 없습니다." })
        : null,
      Data.el("div", { className: "mp-guide-tags" },
        familyLabel ? Data.el("span", { className: "mp-guide-tag", text: familyLabel }) : null,
        m.badge ? Data.el("span", { className: "mp-guide-tag", text: m.badge }) : null,
        Data.el("span", { className: "mp-guide-tag", text: `최대 참조 ${m.max_refs}장` }),
        Data.el("span", { className: "mp-guide-tag", text: `최대 ${m.max_n}장/회` }),
      ),
      Data.el("div", { className: "mp-guide-sec" },
        Data.el("h4", { text: "어떤 작업에 고를까요?" }),
        Data.el("p", { text: g.when || m.summary || "" }),
      ),
      Data.el("div", { className: "mp-guide-sec" },
        Data.el("h4", { text: "강점" }),
        Data.el("p", { text: g.strengths || (m.strengths || []).join(" · ") }),
      ),
      Data.el("div", { className: "mp-guide-sec" },
        Data.el("h4", { text: "참고 사항" }),
        Data.el("p", { text: g.caution || "목적에 맞는 레퍼런스를 연결하면 일관성이 높아집니다." }),
      ),
      Data.el("div", { className: "mp-guide-sec" },
        Data.el("h4", { text: "실무 팁" }),
        Data.el("p", { text: g.tip || "후보 비교 탭에서 4장 시안을 나란히 확인해 보세요." }),
      ),
    ].filter(Boolean));
  }

  // #C19-3·4 (D564) · R2-1 · R2-2 · #C43-1 · #C43-3:
  // - 플래그 켜짐 시 「프로젝트 기본값」 vs 「이 패치만」을 분리하고, 기본값 따름 영역과 개별 고정 영역이 섞인 다중 선택에서도 확인을 받는다
  // - 확인 상자 대기 중 다른 창의 변경(crop_gen seen · pipeline rev · 프로젝트 모델 · 대상 상속 상태)을 함께 재확인한다
  function captureModelScopeSnapshot(selList) {
    const inheritById = Object.create(null);
    for (const p of selList) {
      inheritById[p.id] = !!(p && !p.cropGenBroken && p.effectiveInherit && p.effectiveInherit.model === true);
    }
    return {
      selIds: selList.map((p) => p.id),
      cropGenSeen: Store.state.cropGenSeen,
      pipeRev: Store.state.P ? Store.state.P.rev : 0,
      projModel: Store.projectPrepare().model,
      inheritById,
    };
  }

  async function resolveModelChangeScope(selList, changeLabel) {
    if (!Api.can("v2_crop_model")) return { scope: "project", asked: false };
    if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
      Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
      return { scope: "cancel", asked: false };
    }
    if (!selList.length) {
      Store.toast("선택된 수정 영역이 없습니다 — 영역을 먼저 선택해 주세요.");
      return { scope: "cancel", asked: false };
    }
    const inheritList = selList.filter((p) => !p.cropGenBroken && p.effectiveInherit && p.effectiveInherit.model === true);
    if (inheritList.length === 0) return { scope: "patch", asked: false };
    // #C43-1: 기본값 따름 영역과 개별 고정 영역이 섞여 있으면 따름 영역이 확인 없이 고정되지 않도록 건수를 알려 확인받는다
    if (inheritList.length < selList.length) {
      const choice = await Data.askDialogChoice(
        [
          `선택한 ${selList.length}개 영역 가운데 ${inheritList.length}개는 현재 「프로젝트 기본 모델」을 따르고 있습니다.`,
          `"${changeLabel}"을 적용하면 해당 ${inheritList.length}개 영역도 개별 모델로 고정되어 앞으로 프로젝트 기본 모델 변경을 따르지 않게 됩니다.`,
          "선택한 모든 영역에 개별 적용할까요?",
        ],
        [
          { id: "patch", label: `선택 ${selList.length}개 영역에 적용`, primary: true },
          { id: "cancel", label: "취소" },
        ],
        { title: "혼합 영역 개별 고정 확인", cancelId: "cancel", focusId: "patch" }
      );
      return { scope: choice, asked: true };
    }
    const customCount = typeof Store.countCustomModelOverrides === "function" ? Store.countCustomModelOverrides() : 0;
    const lines = [
      selList.length > 1
        ? `선택한 ${selList.length}개 영역은 현재 「프로젝트 기본 모델」을 따르고 있습니다.`
        : `"${selList[0].name}" 영역은 현재 「프로젝트 기본 모델」을 따르고 있습니다.`,
      `"${changeLabel}"을 프로젝트 기본값으로 저장하면 기본값을 따르는 모든 영역에 적용됩니다.`,
      ...(customCount > 0 ? [`따로 모델을 정한 영역 ${customCount}개는 기존 모델을 유지합니다.`] : []),
      "어떻게 적용할까요?",
    ];
    const choice = await Data.askDialogChoice(
      lines,
      [
        { id: "patch", label: selList.length > 1 ? `선택 ${selList.length}개 영역만 지정` : "이 영역만 따로 지정", primary: true },
        { id: "project", label: "프로젝트 기본값 변경" },
        { id: "cancel", label: "취소" },
      ],
      { title: "적용 범위 확인", cancelId: "cancel", focusId: "patch" }
    );
    return { scope: choice, asked: true };
  }

  async function saveProjectPreparePatch(patchObj, successMsg, expectedPipeRev = null) {
    const r = await Store.saveProjectPrepare(patchObj, {
      expectedPipeRev,
      successToast: successMsg,
    });
    return !!(r && r.ok);
  }

  async function validateScopeAfterConfirm(scope, scopeSnap, asked = false) {
    if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) {
      Store.toast("다른 작업이 진행 중이어서 모델 변경을 중단했습니다.");
      Store.emit("selection");
      return null;
    }
    if (asked && Api.can("v2_crop_model")) {
      // #C43-3: 확인 창을 열어 둔 사이 다른 창에서 바꾼 pipeline/crop_gen 변경을 폴링 전이라도 즉시 확인한다
      if (Store.state.S && Store.state.S.rev !== undefined) {
        const okFresh = await Store.refreshAll(false, { awaitInFlight: true });
        if (!okFresh) {
          Store.toast("최신 설정 상태를 확인하지 못해 저장을 중단했습니다 — 잠시 후 다시 시도해 주세요.", "err");
          Store.emit("selection");
          return null;
        }
      }
      // #C43-3 · #C46-1 보강: 재조회 대기 중 AI 작성·생성·합성 적용·다른 저장이 시작되었는지 다시 확인한다
      if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) {
        Store.toast("다른 작업이 시작되어 모델 변경을 중단했습니다.");
        Store.emit("selection");
        return null;
      }
      const stateCgRev = Store.state.S && ("crop_gen_rev" in Store.state.S) ? Store.state.S.crop_gen_rev : undefined;
      const statePipeRev = Store.state.S && ("pipeline_rev" in Store.state.S) ? Store.state.S.pipeline_rev : undefined;
      const curPipeRev = Store.state.P ? Store.state.P.rev : 0;
      const cgRevMismatch = stateCgRev !== undefined && (stateCgRev === null || stateCgRev !== Store.state.cropGenSeen);
      const pipeRevMismatch = statePipeRev !== undefined && (statePipeRev === null || statePipeRev !== curPipeRev);
      if ((typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) || cgRevMismatch || pipeRevMismatch) {
        Store.toast(
          pipeRevMismatch
            ? "최신 프로젝트 설정을 확인하지 못해 저장을 중단했습니다 — 잠시 후 다시 시도해 주세요."
            : "패치별 모델 설정을 읽을 수 없어 저장을 중단했습니다 — [다시 읽기]로 확인해 주세요.",
          "err"
        );
        Store.emit("selection");
        return null;
      }
      const cgChanged = Number.isInteger(scopeSnap.cropGenSeen) && Store.state.cropGenSeen !== scopeSnap.cropGenSeen;
      const pipeChanged = Number.isInteger(scopeSnap.pipeRev)
        && (curPipeRev !== scopeSnap.pipeRev || (statePipeRev !== undefined && statePipeRev !== scopeSnap.pipeRev));
      const projModelChanged = !!(scopeSnap.projModel && Store.projectPrepare().model !== scopeSnap.projModel);
      const liveForCheck = scopeSnap.selIds.map((id) => Store.getPatch(id)).filter(Boolean);
      const inheritChanged = liveForCheck.length !== scopeSnap.selIds.length || liveForCheck.some((p) => {
        const curInh = !!(p && !p.cropGenBroken && p.effectiveInherit && p.effectiveInherit.model === true);
        return curInh !== !!scopeSnap.inheritById[p.id];
      });
      if (cgChanged || pipeChanged || projModelChanged || inheritChanged) {
        Store.toast("확인 창을 열어 둔 사이 다른 창에서 모델 설정이 변경되어 저장을 중단했습니다 — 최신 값을 확인한 뒤 다시 시도해 주세요.", "err");
        Store.emit("selection");
        return null;
      }
    }
    if (scope === "project") {
      if (Number.isInteger(scopeSnap.pipeRev) && (Store.state.P?.rev ?? 0) !== scopeSnap.pipeRev) {
        Store.toast("확인 창을 열어 둔 사이 다른 창에서 프로젝트 기본 설정이 바뀌어 저장을 중단했습니다 — 최신 값을 확인한 뒤 다시 시도해 주세요.", "err");
        Store.emit("selection");
        return null;
      }
      return [];
    }
    if (Number.isInteger(scopeSnap.cropGenSeen) && Store.state.cropGenSeen !== scopeSnap.cropGenSeen) {
      Store.toast("확인 창을 열어 둔 사이 다른 창에서 패치별 모델 설정이 바뀌어 저장을 중단했습니다 — 최신 값을 확인한 뒤 다시 시도해 주세요.", "err");
      Store.emit("selection");
      return null;
    }
    const live = scopeSnap.selIds.map((id) => Store.getPatch(id)).filter(Boolean);
    if (!live.length) {
      Store.toast("대상 수정 영역이 사라져 모델 변경을 취소했습니다.");
      Store.emit("selection");
      return null;
    }
    return live;
  }

  async function applyModelSelection(modelName) {
    if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
    if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
      Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
      Store.emit("selection");
      return;
    }
    const selList = Store.selectedPatches();
    const scopeSnap = captureModelScopeSnapshot(selList);
    const m = Data.findModelExact(modelName);
    if (m && m.available === false) {
      Store.toast(m.why || "이 모델은 현재 서버에서 사용할 수 없습니다.", "err");
      Store.emit("selection");
      return;
    }
    const label = m ? m.shortName : modelName;
    const { scope, asked } = await resolveModelChangeScope(selList, `모델 ${label}`);
    if (scope === "cancel") {
      Store.emit("selection");
      return;
    }
    const liveSel = await validateScopeAfterConfirm(scope, scopeSnap, asked);
    if (liveSel === null) return;

    if (scope === "project") {
      const projPatch = { model: modelName };
      if (m && m.supports_quality) projPatch.quality = m.default_quality || Store.projectPrepare().quality;
      const ok = await saveProjectPreparePatch(projPatch, `프로젝트 기본 모델을 ${label}(으)로 변경했습니다.`, scopeSnap.pipeRev);
      if (ok) pulseCard("#model-card");
      return;
    }

    const pairs = liveSel.map((p) => {
      const baseEff = (p.cropGen && p.cropGen.effective) || null;
      return [p.id, Store.buildCropGenModelPatch(modelName, {}, baseEff)];
    });
    const changes = Store.buildGroupedChanges(pairs);
    const r = await Store.updateCropGen(changes, {
      historyLabel: liveSel.length > 1 ? `모델 일괄 변경 (${liveSel.length}개 → ${label})` : `모델 변경 (${liveSel[0].name} → ${label})`,
      expectedSeen: scopeSnap.cropGenSeen,
    });
    if (r && r.ok) {
      if (r.changed) {
        Store.toast(
          liveSel.length > 1
            ? `${liveSel.length}개 영역의 모델을 ${label}(으)로 설정했습니다.`
            : `"${liveSel[0].name}" 영역의 모델을 ${label}(으)로 고정했습니다.`,
          "ok"
        );
      }
      pulseCard("#model-card");
    }
  }

  async function applyQualitySelection(q) {
    if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
    if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
      Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
      Store.emit("selection");
      return;
    }
    const selList = Store.selectedPatches();
    const scopeSnap = captureModelScopeSnapshot(selList);
    const { scope, asked } = await resolveModelChangeScope(selList, `품질 ${q}`);
    if (scope === "cancel") {
      Store.emit("selection");
      return;
    }
    const liveSel = await validateScopeAfterConfirm(scope, scopeSnap, asked);
    if (liveSel === null) return;

    if (scope === "project") {
      await saveProjectPreparePatch({ quality: q }, "", scopeSnap.pipeRev);
      return;
    }

    // #C19-3: 품질만 바꿀 때도 지금 효과 모델을 model_id 로 함께 보낸다(그 패치는 그 모델에 고정)
    const pairs = liveSel.map((p) => {
      const baseEff = (p.cropGen && p.cropGen.effective) || { model: p.effectiveModel, quality: p.effectiveQuality, opts: p.effectiveOpts, complexity: p.effectiveComplexity };
      return [p.id, Store.buildCropGenModelPatch(p.effectiveModel, { quality: q }, baseEff)];
    });
    const changes = Store.buildGroupedChanges(pairs);
    const r = await Store.updateCropGen(changes, {
      historyLabel: liveSel.length > 1 ? `품질 일괄 변경 (${liveSel.length}개 → ${q})` : `품질 변경 (${liveSel[0].name} → ${q})`,
      expectedSeen: scopeSnap.cropGenSeen,
    });
    if (r && r.ok && r.changed) {
      Store.toast(liveSel.length > 1 ? `${liveSel.length}개 영역의 품질을 ${q}(으)로 설정했습니다.` : `품질을 ${q}(으)로 설정했습니다.`, "ok");
    }
  }

  async function applyExtraOpt(key, val) {
    if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
    if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
      Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
      Store.emit("selection");
      return;
    }
    const selList = Store.selectedPatches();
    const scopeSnap = captureModelScopeSnapshot(selList);
    const valLabel = key === "thinking_level" ? (Data.THINKING_LABELS[val] || val) : val;
    const keyLabel = key === "image_size" ? "해상도" : key === "thinking_level" ? "추론 깊이" : key;
    const { scope, asked } = await resolveModelChangeScope(selList, `${keyLabel} ${valLabel}`);
    if (scope === "cancel") {
      Store.emit("selection");
      return;
    }
    const liveSel = await validateScopeAfterConfirm(scope, scopeSnap, asked);
    if (liveSel === null) return;

    if (scope === "project") {
      await saveProjectPreparePatch({ [key]: val }, "", scopeSnap.pipeRev);
      return;
    }

    // #C19-3: 옵션만 바꿀 때도 지금 효과 모델을 model_id 로 함께 보낸다(다른 옵션 칸은 기존 값 유지)
    const pairs = liveSel.map((p) => {
      const baseEff = (p.cropGen && p.cropGen.effective) || { model: p.effectiveModel, quality: p.effectiveQuality, opts: p.effectiveOpts, complexity: p.effectiveComplexity };
      return [p.id, Store.buildCropGenModelPatch(p.effectiveModel, { opts: { [key]: val } }, baseEff)];
    });
    const changes = Store.buildGroupedChanges(pairs);
    const r = await Store.updateCropGen(changes, {
      historyLabel: liveSel.length > 1 ? `${keyLabel} 일괄 변경 (${valLabel})` : `${keyLabel} 변경 (${liveSel[0].name} → ${valLabel})`,
      expectedSeen: scopeSnap.cropGenSeen,
    });
    if (r && r.ok && r.changed) {
      Store.toast(`${keyLabel}를 ${valLabel}(으)로 설정했습니다.`, "ok");
    }
  }

  async function applyComplexitySelection(compVal) {
    if (!compVal || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
    if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
      Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
      Store.emit("selection");
      return;
    }
    const selList = Store.selectedPatches();
    const scopeSnap = captureModelScopeSnapshot(selList);
    const compLabel = (Data.COMPLEXITY_LABELS && Data.COMPLEXITY_LABELS[compVal]) || compVal;
    const { scope, asked } = await resolveModelChangeScope(selList, `지시 복잡도 ${compLabel}`);
    if (scope === "cancel") {
      Store.emit("selection");
      return;
    }
    const liveSel = await validateScopeAfterConfirm(scope, scopeSnap, asked);
    if (liveSel === null) return;

    if (scope === "project") {
      await saveProjectPreparePatch({ complexity: compVal }, "", scopeSnap.pipeRev);
      return;
    }

    const pairs = liveSel.map((p) => {
      const baseEff = (p.cropGen && p.cropGen.effective) || { model: p.effectiveModel, quality: p.effectiveQuality, opts: p.effectiveOpts, complexity: p.effectiveComplexity };
      return [p.id, Store.buildCropGenModelPatch(p.effectiveModel, { complexity: compVal }, baseEff)];
    });
    const changes = Store.buildGroupedChanges(pairs);
    const r = await Store.updateCropGen(changes, {
      historyLabel: liveSel.length > 1 ? `복잡도 일괄 변경 (${compLabel})` : `복잡도 변경 (${liveSel[0].name} → ${compLabel})`,
      expectedSeen: scopeSnap.cropGenSeen,
    });
    if (r && r.ok && r.changed) {
      Store.toast(`지시 복잡도를 ${compLabel}(으)로 설정했습니다.`, "ok");
    }
  }

  function insertMention(patch, tag) {
    if (Store.state.runFlowBusy || Store.state.assistBusy) return;
    const cur = patch.meta.user_instruction_ko || "";
    const sep = cur && !cur.endsWith(" ") ? " " : "";
    patch.meta.user_instruction_ko = `${cur}${sep}${tag} `;
    Store.markFieldDirty(patch.meta, "instruction");
    Store.emit("selection");
    const el = $("inp-instruction");
    if (el) el.focus();
  }

  // Wave 1-C (D740 ② · #C100 · Codex #A14-2 · BL-69 ①): 우측 「지시 · 모델」 탭 subject_ko 1클릭 삽입 칩
  // 기존 반영 영역의 최초 GET /spec 완료 전에 빈 칸에 삽입해 서버 지시문을 덮어쓰는 일을 차단한다.
  // 다중 선택 목적 변경 등으로 dirtySpec 만 켜진 미로드 영역에서도 칩이 열리지 않도록 dirtySpec 예외를 두지 않는다.
  function isSubjectInsertSpecPending(patch) {
    if (!patch || !patch.meta || !Api.can("v2_spec_edit")) return false;
    if (patch.meta.needsApplyForSpec) return false;
    if (patch.meta.specLoaded) return false;
    if (typeof patch.meta.lastSpecSeen === "string" && patch.meta.lastSpecSeen) return false;
    return true;
  }

  async function insertSubjectIntoInstruction(patch, subjectKo) {
    if (!patch || !patch.meta || !subjectKo) return;
    if (Store.state.runFlowBusy || Store.state.assistBusy) return;
    const text = String(subjectKo).trim();
    if (!text) return;
    let didLoadSpec = false;
    if (isSubjectInsertSpecPending(patch)) {
      const reqRoot = Store.state.root;
      await Store.loadSpec(patch.id, false);
      if (Store.state.root !== reqRoot || Store.state.primaryId !== patch.id) return;
      if (!patch.meta.needsApplyForSpec && (!patch.meta.specLoaded || patch.meta._lastLoadOk === false)) {
        Store.toast("기존 지시문을 아직 불러오지 못했습니다 — 잠시 후 다시 눌러 주세요.", "err");
        return;
      }
      didLoadSpec = true;
    }
    const el = $("inp-instruction");
    const cur = (el && document.activeElement === el && !didLoadSpec)
      ? el.value
      : (patch.meta.user_instruction_ko || "");
    const sep = cur && !/[\s\n]$/.test(cur) ? " " : "";
    const next = `${cur}${sep}${text}`;
    patch.meta.user_instruction_ko = next;
    Store.markFieldDirty(patch.meta, "instruction");
    if (el) el.value = next;
    Store.emit("selection");
    if (el && typeof el.focus === "function") el.focus();
  }

  function renderSubjectChipBar(patch, isMulti, specLocked) {
    const bar = $("subject-chip-bar");
    if (!bar) return;
    const smart = Api.can("v2_smart_refs");
    if (!smart || isMulti || !patch) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    const hits = typeof Store.findGroupsForPatch === "function" ? Store.findGroupsForPatch(patch) : [];
    if (!hits.length) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    const specPending = isSubjectInsertSpecPending(patch);
    bar.classList.remove("hidden");
    bar.innerHTML = "";
    for (const item of hits) {
      bar.append(Data.el("button", {
        type: "button",
        className: "subject-insert-chip",
        disabled: !!(specLocked || specPending),
        dataset: { subjectGroupId: item.groupId, subjectKo: item.subject_ko },
        title: specPending
          ? "기존 지시문을 불러오는 중입니다 — 완료되면 삽입할 수 있습니다."
          : `그룹 '${item.groupName}'의 대상 설명을 지시문 끝에 삽입합니다 (저장은 [저장] 또는 생성 시 자동)`,
        onClick: () => insertSubjectIntoInstruction(patch, item.subject_ko),
      },
        item.color ? Data.el("span", { className: "subject-chip-dot", style: `background:${item.color}` }) : null,
        Data.el("span", { className: "subject-chip-text", text: `대상 삽입: "${item.subject_ko}"` }),
      ));
    }
  }

  // ── 6. AI 스마트 프롬프트 작성 (계약 §3.4 · 최대 8패치 직렬 · 확인 창 없이 즉시 호출 D521 · 429/5xx/timeout/401/전송오류 즉시 중단 D520) ──
  async function runAssistForPatches(patches, force = true, opts = {}) {
    // #C08-1① · R2-4 · #C43-9 · #C46-1 · BL-60 ①: 이미 작성이 진행 중이거나 합성 적용·모델/기본 설정 저장·화풍 추출/저장 중이면 재진입/옛 조건 작성을 막는다
    const styleInfo = getStyleBusyInfo();
    if (Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy || styleInfo.busy) {
      Store.toast(
        styleInfo.describing
          ? "프로젝트 화풍 추출이 끝난 뒤 AI 프롬프트를 작성해 주세요."
          : styleInfo.saving
            ? "프로젝트 화풍 저장이 끝난 뒤 AI 프롬프트를 작성해 주세요."
            : (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy)
              ? "모델 설정 저장이 끝난 뒤 AI 프롬프트를 작성해 주세요."
              : Store.state.freeApplyBusy ? "합성 적용이 끝난 뒤 AI 프롬프트를 작성해 주세요."
              : "AI 프롬프트 작성이 이미 진행 중입니다."
      );
      return { ok: false, count: 0, attempted: 0, calledIds: [], aborted: true, didApply: false };
    }
    const list = (patches || []).slice(0, 8);
    if (!list.length) {
      Store.toast("프롬프트를 작성할 영역을 먼저 선택해 주세요.");
      return { ok: false, count: 0, attempted: 0, calledIds: [], aborted: false, didApply: false };
    }
    if ((patches || []).length > 8) {
      Store.toast("한 번에 최대 8개 영역까지만 AI 프롬프트를 작성합니다. 앞 8개부터 진행합니다.");
    }
    if (!Api.can("v2_forge_prompt")) {
      Store.toast("Phase V2-A 백엔드 브릿지(prompt/assist) 연결 대기 중입니다.", "err");
      return { ok: false, count: 0, attempted: 0, calledIds: [], aborted: true, didApply: false };
    }
    const allowApplyRetry = opts.allowApplyRetry !== false;
    let retriedApply = false;
    let didApply = false;
    const calledIds = new Set();
    let focusAfterUnlock = null;
    Store.state.assistBusy = true;
    Store.emit("selection");
    let written = 0;
    let aborted = false;
    const failedAssist = [];
    const preRefWrites = typeof Store.captureActiveRefWrites === "function" ? Store.captureActiveRefWrites() : null;
    try {
      // #C26-4 · #C30-4: 직전에 줄 서 있던 목적·AI 자동 즉시 저장이 알림 없이 빠지지 않도록 완료를 기다리고,
      // 선행 조회·저장이 실패로 끝난 영역은 서버의 옛 목적/설정으로 작성되지 않도록 이번 클릭의 작성에서 제외한다
      const quickRes = await Store.awaitPendingQuickSpecs();
      const failedQuickIds = new Set((quickRes && Array.isArray(quickRes.failedCropIds)) ? quickRes.failedCropIds : []);
      // Wave 1-A (D746 · D752 · Codex #1/#5) · BL-69 ③ · Codex #A15-2:
      // 수동 [AI 프롬프트 미리 작성](force=true) 직전 진행 중이거나 dirty 인 레퍼런스 쓰기 완료·실패 확인은 플래그와 무관하게 수행하고,
      // 강제 /refs 재조회 및 스마트 참조 pending 선행 무료 반영만 v2_smart_refs ON 에서 수행한다(플래그 OFF 평상시 불필요한 /refs 0회 유지).
      const smartRefsOn = Api.can("v2_smart_refs");
      const hasPendingOrActiveRefWrite = !!(
        (Array.isArray(preRefWrites) && preRefWrites.length > 0)
        || (typeof Store.hasActiveRefWrite === "function" && Store.hasActiveRefWrite())
      );
      if (force && (smartRefsOn || hasPendingOrActiveRefWrite) && typeof Store.ensureFreshRefsAfterWrite === "function") {
        const refsRes = await Store.ensureFreshRefsAfterWrite({
          forceReload: smartRefsOn,
          preCapturedWrites: preRefWrites,
          returnDetail: true,
        });
        const refsOk = (typeof refsRes === "object" && refsRes !== null) ? !!refsRes.ok : !!refsRes;
        if (!refsOk) {
          if (refsRes && refsRes.writeFailed) {
            Store.toast(
              refsRes.kind === "group_apply"
                ? "방금 요청한 그룹 적용이 반영되지 않아 AI 프롬프트 작성을 중단했습니다 — 최신 레퍼런스 연결을 확인한 뒤 다시 눌러 주세요."
                : "방금 요청한 레퍼런스 변경이 반영되지 않아 AI 프롬프트 작성을 중단했습니다 — 최신 연결을 확인한 뒤 다시 눌러 주세요.",
              "err"
            );
          } else {
            Store.toast("최신 레퍼런스 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.", "err");
          }
          return { ok: false, count: 0, attempted: 0, calledIds: [], failed: failedAssist, aborted: true, didApply: false };
        }
      }
      if (force && Api.can("v2_smart_refs")) {
        if (allowApplyRetry && !retriedApply) {
          const hasPendingSmartRefs = list.some((p) => {
            if (!p || !p.meta || p.meta.needsApplyForSpec) return false;
            const latest = Store.getPatch(p.id) || p;
            const rc = latest && latest.refCrop;
            return !!(rc && rc.status === "pending");
          });
          if (hasPendingSmartRefs) {
            // BL-57 ①: 선행 무료 반영으로 매니페스트 seen 이 바뀌기 전에 미저장 한국어 지시문·목적·원문을
            // 편집 시작 seen 기준으로 먼저 저장해 다른 창 저장분 무확인 덮어쓰기 및 단일 창 거짓 409 를 동시에 차단한다
            for (const p of list) {
              if (!p || !p.meta || p.meta.needsApplyForSpec || failedQuickIds.has(p.id)) continue;
              if (p.meta.rawNeedsConfirm) {
                Store.toast(`${p.name}: 레퍼런스가 바뀐 뒤 원문 프롬프트 확인이 필요합니다 — 그 영역을 골라 그림 번호를 확인하고 [저장]해 주세요.`, "err");
                return { ok: false, count: 0, attempted: 0, calledIds: [], failed: failedAssist, aborted: true, didApply: false };
              }
              if (p.meta.dirtySpec || p.meta.rawDirty) {
                let savedPre;
                try {
                  savedPre = await Store.savePatchSpec(p, { includeRaw: p.meta.rawDirty });
                } catch (err) {
                  Store.toast(`${p.name}: ${(err && (err.userMessage || err.message)) || "저장 실패"}`, "err");
                  return { ok: false, count: 0, attempted: 0, calledIds: [], failed: failedAssist, aborted: true, didApply: false };
                }
                if (savedPre && savedPre.unsupported) {
                  Store.toast(savedPre.reason || "지시문 저장이 아직 연결되지 않았습니다.", "err");
                  return { ok: false, count: 0, attempted: 0, calledIds: [], failed: failedAssist, aborted: true, didApply: false };
                }
              }
            }
            retriedApply = true;
            const ap = await runGuardedFreeApply(Store.state.root, {
              statusToast: "변경된 레퍼런스를 먼저 반영한 뒤 AI 프롬프트를 작성합니다 (무료 반영)…",
            });
            if (!ap.ok) {
              return { ok: false, count: 0, attempted: 0, calledIds: [], failed: failedAssist, aborted: true, didApply: false };
            }
            didApply = true;
            for (const p of list) {
              await Store.loadSpec(p.id, true);
              if (!p.meta._lastLoadOk && !p.meta.needsApplyForSpec) {
                Store.toast(`${p.name}: 반영 뒤 최신 지시문 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.`, "err");
                return { ok: false, count: 0, attempted: 0, calledIds: [], failed: failedAssist, aborted: true, didApply };
              }
            }
          }
        }
      }
      for (let idx = 0; idx < list.length; idx++) {
        const p = list[idx];
        if (failedQuickIds.has(p.id)) {
          Store.toast(`${p.name}: 직전 설정을 저장하지 못해 이번 AI 프롬프트 작성에서 제외했습니다 — 다시 선택한 뒤 시도해 주세요.`, "err");
          continue;
        }
        // Codex #A15-3: 미반영 새 전체 화면 영역은 서버 스펙이 없으므로 불필요한 409 GET /spec 전에 로컬 빈 입력을 먼저 차단하고 입력란에 포커스를 준다
        if (p.isFull && p.meta.needsApplyForSpec && isFullMissingInstForAssist(p)) {
          focusAfterUnlock = { patch: p, preferInstruction: true };
          Store.toast("전체 화면 편집은 지시문을 적거나 영문 프롬프트를 직접 입력해 주세요.", "err");
          aborted = true;
          break;
        }
        if (!p.meta.specLoaded || p.meta._lastLoadOk === false) {
          await Store.loadSpec(p.id, true);
          if (!p.meta._lastLoadOk && !p.meta.needsApplyForSpec) {
            Store.toast(`${p.name}: 최신 지시문 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.`, "err");
            aborted = true;
            break;
          }
        }
        if (p.meta.needsApplyForSpec) {
          if (p.isFull && isFullMissingInstForAssist(p)) {
            focusAfterUnlock = { patch: p, preferInstruction: true };
            Store.toast("전체 화면 편집은 지시문을 적거나 영문 프롬프트를 직접 입력해 주세요.", "err");
          } else {
            Store.toast(`${p.name}: 새로 추가한 영역입니다 — 먼저 무료 [합성 적용] 후 AI 작성을 사용할 수 있습니다.`, "err");
          }
          aborted = true;
          break;
        }
        // Wave 2-A (#C103 §12.2 3번 · D781 · Codex #A15-4): 전체 화면 크롭의 빈 지시문(이전 AI 작성본 잔류 포함)은 400 no_instruction 전에 안내 + 포커스
        if (isFullMissingInstForAssist(p)) {
          focusAfterUnlock = { patch: p, preferInstruction: true };
          Store.toast("전체 화면 편집은 지시문을 적거나 영문 프롬프트를 직접 입력해 주세요.", "err");
          aborted = true;
          break;
        }
        // #C18-5: 레퍼런스 변경 충돌(409) 뒤 확인이 필요한 미저장 원문은 해당 영역을 골라 저장하기 전까지 진행하지 않는다
        if (p.meta.rawNeedsConfirm) {
          Store.toast(`${p.name}: 레퍼런스가 바뀐 뒤 원문 프롬프트 확인이 필요합니다 — 그 영역을 골라 그림 번호를 확인하고 [저장]해 주세요.`, "err");
          aborted = true;
          break;
        }
        // §3.4: 미저장 편집이 있으면 먼저 POST /spec 으로 최신 한국어 지시·목적 저장
        if (p.meta.dirtySpec || p.meta.rawDirty) {
          let saved;
          try {
            saved = await Store.savePatchSpec(p, { includeRaw: p.meta.rawDirty });
          } catch (err) {
            Store.toast(`${p.name}: ${(err && (err.userMessage || err.message)) || "저장 실패"}`, "err");
            if (!err || !err.status || err.status === 401 || err.status === 403
                || err.status === 429 || err.status >= 500
                || (!force && err.status === 409)
                || err.data?.reason === "apply_needed" || err.staleRaw || err.staleInstruction) {
              aborted = true;
              break;
            }
            continue;
          }
          if (saved && saved.unsupported) {
            Store.toast(saved.reason || "지시문 저장이 아직 연결되지 않았습니다.", "err");
            return { ok: false, count: written, attempted: calledIds.size, calledIds: [...calledIds], failed: failedAssist, aborted: true, didApply };
          }
        }
        // #C13-3 · BL-71: 자동 작성(force=false) 직전에 출처·상태·자동 여부 및 _project.json 읽기 불가 여부를 다시 확인한다
        if (!force && (p.meta.promptSource === "manual" || p.meta.specState !== "blocked" || !p.meta.aiAuto || isProjectStyleUnreadableSpec(p))) {
          continue;
        }
        // #C08-1③: 응답 대기 중 사용자가 원문 칸을 직접 고쳤는지 판별하기 위해 호출 전 스냅샷 보관
        const rawSnapshot = p.meta.body_en || "";
        const rawDirtyBefore = !!p.meta.rawDirty;
        const callAssistOnce = () => Api.assistPrompt(Store.state.root, {
          crop_id: p.id,
          seen: p.meta.seen,
          crop_sig: p.meta.crop_sig,
          force: !!force,
        });
        // #C26-2 · Codex #7 · BL-50 ③: 호출 직전의 스펙 시그니처를 캡처하고, 기존 실패 사유는
        // 성공·입력 변경이 확인될 때 지워 429·전송 오류 재시도 실패로 원인이 증발하지 않게 한다
        calledIds.add(p.id);
        let assistCallSig = Store.getSpecAssistErrorSig(p);
        let res;
        try {
          res = await callAssistOnce();
        } catch (err) {
          let activeErr = err;
          let reason = activeErr && activeErr.data && activeErr.data.reason;
          // #C21-1 · #C23-3 · #C26-3: 옮긴 영역 등 반영 전 상태(409 apply_needed)이면 확인하는 무료 반영 후
          // 현재 영역과 남은 영역 모두 최신 seen·crop_sig 를 다시 읽고 딱 한 번만 다시 작성한다
          if (activeErr && activeErr.status === 409 && reason === "apply_needed" && allowApplyRetry && !retriedApply) {
            retriedApply = true;
            const ap = await runGuardedFreeApply(Store.state.root, {
              statusToast: "변경된 영역을 먼저 반영한 뒤 AI 프롬프트를 작성합니다 (무료 반영)…",
            });
            if (!ap.ok) {
              aborted = true;
              break;
            }
            didApply = true;
            for (let j = idx; j < list.length; j++) {
              await Store.loadSpec(list[j].id, true);
            }
            if (!p.meta._lastLoadOk) {
              Store.toast(`${p.name}: 반영 뒤 최신 지시문 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.`, "err");
              aborted = true;
              break;
            }
            if (!force && (p.meta.promptSource === "manual" || p.meta.specState !== "blocked" || !p.meta.aiAuto || isProjectStyleUnreadableSpec(p))) {
              continue;
            }
            assistCallSig = Store.getSpecAssistErrorSig(p);
            try {
              res = await callAssistOnce();
              activeErr = null;
            } catch (retryErr) {
              activeErr = retryErr;
              reason = activeErr && activeErr.data && activeErr.data.reason;
            }
          }
          if (activeErr) {
            const errMsg = (activeErr.data && activeErr.data.error) || activeErr.message || "프롬프트 작성 실패";
            if (activeErr.status === 409 && reason === "stale") {
              // Codex #6: crop_sig 변경 등으로 409 stale 이 나면 이전 실패 사유를 정리한 뒤 최신 스펙을 다시 읽는다
              Store.clearPatchAssistError(p);
              await Store.loadSpec(p.id, true);
              Store.toast(`${p.name}: 다른 곳에서 변경되어 최신 상태로 다시 읽었습니다 — 다시 눌러 주세요.`, "err");
            } else {
              Store.toast(`${p.name}: ${errMsg}`, "err");
              // BL-45 (#C76) · Codex #7 · BL-50 ③: 429·5xx·전송 오류·400 등 모든 작성 실패 사유를
              // 호출 당시 시그니처가 유지될 때 인스펙터에 교체 기록해 토스트 소멸 뒤에도 원인을 확인할 수 있게 한다
              Store.setPatchAssistError(p, errMsg, assistCallSig);
              failedAssist.push({ id: p.id, name: p.name, detail: errMsg, reason: reason || "error" });
            }
            // D520 / §7.3 C1 / #C08-1② / #C18-3 / #C116-2: 전송 오류·401·403·429·5xx·timeout·busy·no_backend·apply_needed 및
            // 자동 작성(!force) 중 409 거절 시 남은 패치와 생성 흐름을 즉시 중단한다
            // (단, BL-71 style_unreadable 409는 해당 영역만 실패 기록·까닭 표시로 건너뛰고 나머지 정상 영역 생성을 이어간다)
            if (!activeErr.status || activeErr.isTimeout || activeErr.status === 401 || activeErr.status === 403
                || activeErr.status === 429 || activeErr.status >= 500
                || (!force && activeErr.status === 409 && reason !== "style_unreadable")
                || ["busy", "rate_limited", "no_backend", "no_session", "forge_auth", "no_access", "forge_unreachable", "apply_needed"].includes(reason)) {
              aborted = true;
              break;
            }
            continue;
          }
        }
        if (res && res.ok && res.status === "written") {
          p.meta.seen = res.seen || p.meta.seen;
          p.meta.prompt_en = res.prompt_en || "";
          p.meta.specState = res.state || "body";
          p.meta.specWhy = null;
          Store.clearPatchAssistError(p);
          p.meta.specInputHash = res.input_hash || p.meta.specInputHash;
          p.meta.cached = !!res.cached;
          p.meta.forgeCalls = Number(res.forge_calls || 0);
          const editedRawDuringWait = p.meta.rawDirty && (p.meta.body_en || "") !== rawSnapshot;
          if (!editedRawDuringWait && !rawDirtyBefore) {
            p.meta.body_en = res.body_en || "";
            p.meta.summary_ko = res.summary_ko || "";
            p.meta.skill_ids = Array.isArray(res.skill_ids) ? res.skill_ids : [];
            p.meta.promptSource = "assist";
            p.meta.promptInputHash = res.input_hash || p.meta.specInputHash;
            if (p.meta.dirtyFields) p.meta.dirtyFields.raw = false;
            p.meta.editBaseSeen = null;
            p.meta.rawDirty = false;
          } else if (editedRawDuringWait) {
            Store.toast(`${p.name}: 작성 중 직접 수정한 원문을 유지했습니다 — 반영하려면 [저장]을 눌러 주세요.`);
          }
          written += 1;
        } else if (res && res.status === "unsupported") {
          const det = $("raw-prompt-details");
          if (det) det.open = true;
          // BL-50 ②: error 가 비어 있으면 서버 reason(예: guidance_unavailable)을 사용자 문구로 변환해 모델 미지원과 구분한다
          const unsupReason = res.reason ? String(res.reason).trim() : "";
          let unsupFallback = "이 모델은 AI 프롬프트 작성을 지원하지 않습니다 — 원문 프롬프트에 직접 입력해 주세요.";
          if (unsupReason === "guidance_unavailable") {
            unsupFallback = "AI 프롬프트 작성 지침 서버를 현재 사용할 수 없습니다 — 잠시 후 다시 시도하거나 원문 프롬프트를 직접 입력해 주세요.";
          } else if (unsupReason === "guidance") {
            unsupFallback = "현재 작업 조건의 AI 프롬프트 지침을 준비할 수 없습니다 — 원문 프롬프트에 직접 입력해 주세요.";
          } else if (unsupReason && unsupReason !== "model_not_supported" && unsupReason !== "unsupported") {
            unsupFallback = `AI 프롬프트 작성을 사용할 수 없습니다 (${unsupReason}) — 원문 프롬프트에 직접 입력해 주세요.`;
          }
          const unsupDetail = (res.error && String(res.error).trim()) || unsupFallback;
          Store.setPatchAssistError(p, unsupDetail, assistCallSig);
          failedAssist.push({ id: p.id, name: p.name, detail: unsupDetail, reason: unsupReason || "unsupported" });
          Store.toast(`${p.name}: ${unsupDetail}`, "err");
        } else {
          const det = $("raw-prompt-details");
          if (det) det.open = true;
          const detail = (res && (res.error || res.reason)) || "프롬프트 작성 실패";
          Store.setPatchAssistError(p, detail, assistCallSig);
          failedAssist.push({ id: p.id, name: p.name, detail, reason: (res && res.reason) || "failed" });
          Store.toast(`${p.name}: ${detail}`, "err");
          if (res && res.reason === "timeout") {
            aborted = true;
            break;
          }
        }
      }
      if (written > 0) {
        if (typeof Store.invalidateCropGen === "function") Store.invalidateCropGen();
        if (Api.can("v2_crop_model") && !Store.state.cropGenNeedsManualRetry) {
          await Store.loadCropGen();
        }
        pulseCard("#prompt-card");
        Store.toast(`${written}개 영역의 AI 스마트 프롬프트를 작성했습니다.`, "ok");
      }
      return { ok: written > 0 && !aborted, count: written, attempted: calledIds.size, calledIds: [...calledIds], failed: failedAssist, aborted, didApply };
    } finally {
      Store.state.assistBusy = false;
      Store.emit("selection");
      if (focusAfterUnlock) {
        if (focusAfterUnlock.patch) focusFullInstructionInput(focusAfterUnlock.patch, { preferInstruction: !!focusAfterUnlock.preferInstruction });
        else focusFullInstructionInput(focusAfterUnlock);
      }
    }
  }

  function runAssistForSelection() {
    return runAssistForPatches(Store.selectedPatches(), true);
  }

  // ── 6.5 공용 가드 무료 반영 (#C10 · #C19-9 · #C23-7: 공용 모듈 DPSubmit.applyChecked 에 확인·expect·대기 정리 위임) ──
  async function runGuardedFreeApply(root, { statusToast = "무료 반영 작업을 실행 중입니다…" } = {}) {
    if (Store.state.freeApplyBusy) {
      Store.toast("무료 반영이 이미 진행 중입니다.");
      return { ok: false, reason: "busy" };
    }
    if (Store.state.S && Store.state.S.running) {
      Store.toast("생성이 실행 중입니다 — 끝난 뒤 다시 시도해 주세요.", "err");
      return { ok: false, reason: "running" };
    }
    Store.state.freeApplyBusy = true;
    Store.emit("selection");
    const preRefsRev = (Store.state.R && typeof Store.state.R.rev === "number")
      ? Store.state.R.rev
      : (Store.state.S && typeof Store.state.S.refs_rev === "number" ? Store.state.S.refs_rev : null);
    if (typeof Store.beginSelfSpecShift === "function") Store.beginSelfSpecShift(null);
    try {
      if (statusToast) Store.toast(statusToast);
      const res = await Api.applyChecked(root);
      if (res && res.pendingIntegration) {
        Store.toast(res.message, "accent");
        return { ok: false, reason: "pendingIntegration" };
      }
      if (res && res.ok) {
        if (typeof Store.invalidateCropGen === "function") Store.invalidateCropGen();
        if (preRefsRev !== null && typeof Store.setSelfShiftExpectedRefsRev === "function") {
          Store.setSelfShiftExpectedRefsRev(preRefsRev);
        }
        await Store.refreshAll(true);
        if (typeof Store.syncSelfShiftedSpecs === "function") {
          await Store.syncSelfShiftedSpecs({ expectedRefsRev: preRefsRev });
        }
        return { ok: true, res };
      }
      if (res && res.reason === "cancelled") {
        Store.toast(res.error || "반영을 취소했습니다.");
        return { ok: false, reason: "cancelled", error: res.error };
      }
      if (res && res.reason === "apply_failed") {
        if (typeof Store.clearSelfSpecShift === "function") Store.clearSelfSpecShift();
        await Store.refreshAll(true);
      }
      const msg = (res && (res.error || res.message || res.reason)) || "무료 반영을 완료하지 못했습니다.";
      Store.toast(msg, "err");
      return { ok: false, reason: (res && res.reason) || "apply_failed", error: msg };
    } catch (err) {
      Store.toast(`합성 적용 실패: ${err.message}`, "err");
      return { ok: false, reason: "error", error: err.message };
    } finally {
      if (typeof Store.setSelfShiftExpectedRefsRev === "function") Store.setSelfShiftExpectedRefsRev(null);
      if (typeof Store.clearSelfSpecShift === "function") Store.clearSelfSpecShift();
      Store.state.freeApplyBusy = false;
      Store.emit("selection");
    }
  }

  // ── 7. 선택 영역 생성 실행 (#C06·#C09·#C10·#C11-1·#C13-3·#C15-2·#C21-1·#C23-1·#C23-2·#C26-1~3·BL-59·BL-60 ①) ──
  async function runSelectedGeneration(useSelectedOnly = false) {
    const styleInfo = getStyleBusyInfo();
    if (Store.state.runFlowBusy || Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy || styleInfo.busy) {
      Store.toast(
        styleInfo.describing
          ? "프로젝트 화풍 추출이 끝난 뒤 생성해 주세요."
          : styleInfo.saving
            ? "프로젝트 화풍 저장이 끝난 뒤 생성해 주세요."
            : (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy)
              ? "모델 설정 저장이 끝난 뒤 생성해 주세요."
              : Store.state.freeApplyBusy ? "합성 적용이 끝난 뒤 생성해 주세요."
              : Store.state.assistBusy ? "AI 프롬프트 작성이 끝난 뒤 생성해 주세요." : "앞선 제출을 처리하는 중입니다"
      );
      return;
    }
    const patches = Store.getPatches();
    const targets = useSelectedOnly
      ? Store.selectedPatches()
      : patches.filter((p) => p.selectedForRun);
    if (!targets.length) {
      Store.toast("생성할 영역을 먼저 선택하거나 체크해 주세요.");
      return;
    }

    const isMovedRectUnapplied = (p) => {
      // #C23-2: 서버(bmk_design_patch_assist.py _check_applied_rect)가 AI 작성을 막는 조건은 사각형(rect) 차이뿐이다
      const latest = Store.getPatch(p.id) || p;
      if (!latest || !latest.stateCrop) return false;
      const sc = latest.stateCrop;
      const sr = sc.rect;
      const layoutCrop = Store.state.L && Array.isArray(Store.state.L.crops)
        ? Store.state.L.crops.find((c) => c.id === latest.id)
        : null;
      const lr = (layoutCrop && layoutCrop.rect)
        || (sc.layout_diff && Array.isArray(sc.layout_diff.rect) ? sc.layout_diff.rect : null)
        || latest.rect;
      return Array.isArray(sr) && Array.isArray(lr) && sr.length === 4 && lr.length === 4
        && sr.some((v, i) => Number(v) !== Number(lr[i]));
    };
    const isPendingMainRefChanged = (p, rc) => {
      // #C30-1: blocked 영역에서 대표 레퍼런스(pick vs 반영된 manifest 대표)가 실제로 달라졌는지 판정한다
      if (!rc) return false;
      const mc = rc.manifest;
      if (!mc || typeof mc !== "object") return true;
      const hasPick = Object.prototype.hasOwnProperty.call(rc, "pick");
      const nextMain = hasPick
        ? (rc.pick || null)
        : (Array.isArray(rc.files) ? ((rc.files.find((f) => f && f.role === "main") || {}).name || null) : undefined);
      if (nextMain === undefined) return true;
      const mAuto = Array.isArray(mc.refs_auto) ? mc.refs_auto : [];
      let appliedMain;
      if (mc.refs_main && mAuto.includes(mc.refs_main)) {
        appliedMain = mc.refs_main;
      } else if (mAuto.length === 0) {
        appliedMain = null;
      } else if (mAuto.length === 1) {
        appliedMain = mAuto[0];
      } else {
        const refImgs = Array.isArray(p.meta.specImages)
          ? p.meta.specImages.filter((im) => im && im.role === "ref" && im.label)
          : [];
        if (refImgs.length === 1) {
          appliedMain = refImgs[0].label;
        } else {
          return true;
        }
      }
      return nextMain !== appliedMain;
    };
    const hasPendingRefsForAssist = (p) => {
      // #C26-1 · #C30-1 · Wave 1-A (D746 · D752 · #C94 부탁 2번):
      // 레퍼런스가 미반영(GET /refs status === "pending")인 AI 자동 작성 영역(template·manual 제외):
      // - v2_smart_refs ON(또는 send_all 이 켜진/반영된 영역): 대표뿐 아니라 보조 파일 추가·send_all·ref_role 변경도
      //   GET /refs status === "pending" 으로 잡히므로 blocked 상태에서도 선행 무료 반영을 수행한다.
      // - 플래그 OFF 기존 영역: body 는 선행 반영, blocked 는 대표 레퍼런스가 바뀐 경우에만 선행 반영.
      if (!p || !p.meta || !p.meta.aiAuto || p.meta.needsApplyForSpec) return false;
      if (p.meta.promptSource === "manual") return false;
      if (isProjectStyleUnreadableSpec(p)) return false;
      if (p.meta.specState !== "body" && p.meta.specState !== "blocked") return false;
      const latest = Store.getPatch(p.id) || p;
      const rc = latest && latest.refCrop;
      if (!rc || rc.status !== "pending") return false;
      // Codex #1: 플래그를 끈 뒤에도 이전에 send_all 로 반영된 영역(/spec 의 specSendAll)은 보조 변경 시 선행 반영
      if (Api.can("v2_smart_refs") || rc.send_all === true
          || (rc.manifest && rc.manifest.send_all === true) || p.meta.specSendAll === true) {
        return true;
      }
      if (p.meta.specState === "blocked") {
        return isPendingMainRefChanged(p, rc);
      }
      return true;
    };
    const reloadTargetSpecs = async (list) => {
      // #C26-3: 반영 뒤 스펙 다시 읽기가 하나라도 실패하면 옛 상태(body)로 승인 상자에 넘어가지 않도록 즉시 중단·안내한다
      for (const p of list) {
        await Store.loadSpec(p.id, true);
        if (!p.meta._lastLoadOk) {
          if (p.meta.needsApplyForSpec) {
            Store.toast(`${p.name}: 아직 반영되지 않아 지시문을 저장할 수 없습니다 — [합성 적용]을 확인해 주세요.`, "err");
          } else {
            Store.toast(`${p.name}: 반영 뒤 최신 지시문 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.`, "err");
          }
          return false;
        }
      }
      return true;
    };
    // BL-71 (민규 확정 1-A·3-A): _project.json 읽기 불가로 막힌 영역은 자동 AI 작성 대상에서 건너뛰어 불필요한 /prompt/assist 호출을 차단한다
    const collectNeedAssist = (list) => list.filter((p) => (
      p.meta.aiAuto && !p.meta.needsApplyForSpec && p.meta.specState === "blocked"
      && p.meta.promptSource !== "manual"
      && !isProjectStyleUnreadableSpec(p)
    ));
    const checkStyleUnreadableBlocked = (list) => {
      const unreadable = list.filter(isProjectStyleUnreadableSpec);
      if (!unreadable.length) return false;
      const first = unreadable[0];
      const whyMsg = first.meta.specWhy
        || `${PROJECT_STYLE_UNREADABLE_PREFIX} 프로젝트 화풍을 확인할 수 없습니다 — 파일을 바로잡은 뒤 다시 시도해 주세요`;
      Store.toast(`${first.name}: ${whyMsg}`, "err");
      return unreadable.length === list.length;
    };
    const checkManualBlocked = (list) => {
      const manualBlocked = list.filter((p) =>
        !p.meta.needsApplyForSpec && p.meta.specState === "blocked" && p.meta.promptSource === "manual"
      );
      if (!manualBlocked.length) return false;
      const det = $("raw-prompt-details");
      if (det) det.open = true;
      const first = manualBlocked[0];
      const whyMsg = first.meta.specWhy || "직접 입력한 프롬프트의 그림 번호를 다시 확인하고 저장해 주세요.";
      if (manualBlocked.length === list.length) {
        Store.toast(`${first.name}: ${whyMsg} (승인할 작업이 없습니다)`, "err");
        return true;
      }
      Store.toast(`${first.name}: ${whyMsg}`, "err");
      return false;
    };

    let focusAfterUnlock = null;
    const preRefWrites = typeof Store.captureActiveRefWrites === "function" ? Store.captureActiveRefWrites() : null;
    Store.state.runFlowBusy = true;
    Store.emit("selection");
    try {
      // #C21-3② · #C30-4: 생성 직전에 눌린 목적·AI 자동 즉시 저장(미로드 패치 조회 대기 포함)이 끝난 뒤 이어서 진행한다
      // 즉시 저장이 실패로 끝난 기존 영역이 있으면 옛 목적으로 작성·승인되지 않도록 중단한다
      const quickRes = await Store.awaitPendingQuickSpecs();
      const failedQuickIds = new Set((quickRes && Array.isArray(quickRes.failedCropIds)) ? quickRes.failedCropIds : []);
      const failedQuickTargets = targets.filter((p) => failedQuickIds.has(p.id) && !p.meta.needsApplyForSpec);
      if (failedQuickTargets.length) {
        const names = failedQuickTargets.map((p) => p.name).join(", ");
        Store.toast(`${names}: 직전 설정을 저장하지 못해 생성을 중단했습니다 — 다시 선택한 뒤 시도해 주세요.`, "err");
        return;
      }
      // #C30-3 · Wave 1-A (Codex #1) · BL-69 ③: 레퍼런스·그룹 쓰기 대기 중 선행 쓰기가 409/실패로 끝나면 옛 연결로 승인 상자까지 가지 않게 즉시 중단
      if (typeof Store.ensureFreshRefsAfterWrite === "function") {
        const refsRes = await Store.ensureFreshRefsAfterWrite({
          forceReload: Api.can("v2_smart_refs"),
          preCapturedWrites: preRefWrites,
          returnDetail: true,
        });
        const refsOk = (typeof refsRes === "object" && refsRes !== null) ? !!refsRes.ok : !!refsRes;
        if (!refsOk) {
          if (refsRes && refsRes.writeFailed) {
            Store.toast(
              refsRes.kind === "group_apply"
                ? "방금 요청한 그룹 적용이 반영되지 않아 생성을 중단했습니다 — 최신 레퍼런스 연결을 확인한 뒤 다시 눌러 주세요."
                : "방금 요청한 레퍼런스 변경이 반영되지 않아 생성을 중단했습니다 — 최신 연결을 확인한 뒤 다시 눌러 주세요.",
              "err"
            );
          } else {
            Store.toast("최신 레퍼런스 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.", "err");
          }
          return;
        }
      }

      // 1) 미로드·직전 조회 실패·_project.json 읽기 불가 캐시 패치 스펙 동기화(칸별 dirty 보존) 및 반영 전 새 영역 선행 반영(#C06·#C09-1·#C10·#C30-2·BL-71)
      if (Api.can("v2_spec_edit")) {
        for (const p of targets) {
          if (!p.meta.specLoaded || p.meta._lastLoadOk === false || isProjectStyleUnreadableSpec(p)) {
            const forceReload = (p.meta._lastLoadOk === false || isProjectStyleUnreadableSpec(p)) && !!p.meta.specLoaded;
            await Store.loadSpec(p.id, forceReload);
            if (!p.meta._lastLoadOk && !p.meta.needsApplyForSpec) {
              Store.toast(`${p.name}: 최신 지시문 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.`, "err");
              return;
            }
          }
        }

        // #C18-5: 앞선 409 충돌로 확인이 필요한 미저장 원문이 남아 있으면 새 레퍼런스 기준으로 몰래 저장되지 않게 즉시 중단한다
        const checkRawConfirmPending = () => {
          const rawConfirmPending = targets.filter((p) => p.meta.rawNeedsConfirm);
          if (!rawConfirmPending.length) return false;
          const first = rawConfirmPending[0];
          if (Store.state.primaryId === first.id && Store.state.selectedIds.size === 1) {
            const det = $("raw-prompt-details");
            if (det) det.open = true;
          }
          Store.toast(`${first.name}: 레퍼런스가 바뀐 뒤 원문 프롬프트 확인이 필요합니다 — 그 영역을 골라 그림 번호를 확인하고 [저장]해 주세요.`, "err");
          return true;
        };
        const saveDirtyTargets = async () => {
          for (const p of targets) {
            if ((p.meta.dirtySpec || p.meta.rawDirty) && !p.meta.needsApplyForSpec) {
              try {
                await Store.savePatchSpec(p, { includeRaw: p.meta.rawDirty });
              } catch (err) {
                const msg = (err && (err.userMessage || err.message)) || "저장 실패";
                Store.toast(err && err.staleRaw ? `${p.name}: ${msg}` : `${p.name} 지시문 저장 실패: ${msg}`, "err");
                return false;
              }
            }
          }
          return true;
        };

        // Codex #A15-3: 미반영 새 전체 화면 영역(needsApplyForSpec)은 서버에 기존 스펙이 없으므로
        // 다른 영역의 지시문 저장이나 선행 무료 반영을 실행하기 전에 로컬 빈 입력을 먼저 차단하고 입력란에 포커스를 준다
        const emptyNewFullTarget = targets.find((p) => p.isFull && p.meta.needsApplyForSpec && isFullEmptyInstruction(p));
        if (emptyNewFullTarget) {
          focusAfterUnlock = emptyNewFullTarget;
          Store.toast("전체 화면 편집은 지시문을 적거나 영문 프롬프트를 직접 입력해 주세요.", "err");
          return;
        }

        const hasPendingNewWithEdits = targets.some((p) => p.meta.needsApplyForSpec && (
          p.isFull
          || p.meta.dirtySpec || p.meta.rawDirty
          || !!(p.meta.user_instruction_ko || "").trim()
          || p.meta.purpose !== "correct"
          || !p.meta.aiAuto
        ));
        if (hasPendingNewWithEdits) {
          // BL-59 (시나리오 E): 새 영역 선행 무료 반영이 매니페스트 roles·seen 을 바꾸기 전에
          // 기존 영역(!needsApplyForSpec)의 미저장 지시문·원문을 먼저 편집 기준 seen 으로 저장해
          // 다른 창 변경은 409 로 차단하고 같은 창 변경은 거짓 409 없이 200 으로 통과시킨다.
          if (checkRawConfirmPending()) return;
          if (!(await saveDirtyTargets())) return;
          const ap = await runGuardedFreeApply(Store.state.root, {
            statusToast: "새 영역을 먼저 반영한 뒤 지시문을 저장합니다 (무료 반영)…",
          });
          if (!ap.ok) return;
          // 반영 후 모든 대상 영역의 최신 seen·crop_sig·state 수신 (하나라도 조회 실패 시 승인 전 중단 — #C26-3)
          if (!(await reloadTargetSpecs(targets))) return;
        }

        // Wave 2-A (#C103 §12.2 3번 · D781): 전체 화면 크롭은 지시문과 직접 영문 원문이 모두 비어 있으면
        // AI 작성 400 no_instruction·승인 상자 전에 안내 토스트 + 입력 칸 포커스로 차단한다
        const emptyFullTarget = targets.find(isFullEmptyInstruction);
        if (emptyFullTarget) {
          focusAfterUnlock = emptyFullTarget;
          Store.toast("전체 화면 편집은 지시문을 적거나 영문 프롬프트를 직접 입력해 주세요.", "err");
          return;
        }

        if (checkRawConfirmPending()) return;

        // 미저장 변경이 있는 모든 대상 패치(방금 반영된 새 영역 포함)를 서버에 저장 (직접 입력 포함)
        if (!(await saveDirtyTargets())) return;
      }

      // #C09-2: 출처가 "manual" 인 직접 입력 글은 레퍼런스 변경 등으로 blocked 가 되어도 AI 작성으로 덮어쓰지 않는다
      if (checkManualBlocked(targets)) return;
      // BL-71: _project.json 읽기 불가로 막힌 영역은 자동 작성 건너뛰고 why 표시(전원 막힘이면 즉시 중단)
      if (checkStyleUnreadableBlocked(targets)) return;

      // D519 · #C06-4 · #C09-2 · #C21-1 · #C23-1 · #C23-2 · #C26-1~3:
      // 서버 판정 state === "blocked" 이고 aiAuto 켜짐 + manual 출처가 아닌 패치만 자동 작성한다.
      // 사각형이 달라진 미반영 영역 또는 AI 작성 대상의 미반영 레퍼런스 변경이 포함되면
      // 무료 반영을 먼저 실행한 뒤 targets 전체 스펙을 다시 읽어(실패 시 중단) 자동 작성 대상을 재계산한다.
      let needAssist = collectNeedAssist(targets);
      const assistFailed = [];
      const hasRefPendingForAssist = targets.some(hasPendingRefsForAssist);
      const hasMovedPendingForAssist = needAssist.some(isMovedRectUnapplied);
      if (Api.can("v2_forge_prompt") && (needAssist.length || hasRefPendingForAssist)) {
        let appliedBeforeAssist = false;
        if (hasMovedPendingForAssist || hasRefPendingForAssist) {
          const statusToast = hasMovedPendingForAssist
            ? "변경된 영역을 먼저 반영한 뒤 AI 프롬프트를 작성합니다 (무료 반영)…"
            : "변경된 레퍼런스를 먼저 반영한 뒤 AI 프롬프트를 확인합니다 (무료 반영)…";
          const ap = await runGuardedFreeApply(Store.state.root, { statusToast });
          if (!ap.ok) return;
          appliedBeforeAssist = true;
          if (!(await reloadTargetSpecs(targets))) return;
          if (checkManualBlocked(targets)) return;
          if (checkStyleUnreadableBlocked(targets)) return;
          needAssist = collectNeedAssist(targets);
        }
        if (needAssist.length) {
          const ar = await runAssistForPatches(needAssist, false, { allowApplyRetry: !appliedBeforeAssist });
          if (ar && Array.isArray(ar.failed)) assistFailed.push(...ar.failed);
          if (ar.aborted) return;
          let extraOverCap = 0;
          if (ar.didApply && !appliedBeforeAssist) {
            if (!(await reloadTargetSpecs(targets))) return;
            if (checkManualBlocked(targets)) return;
            if (checkStyleUnreadableBlocked(targets)) return;
            // #C26-2: 이번 클릭에서 이미 호출한 영역은 재호출하지 않고, 예산(8)도 성공 수가 아닌 호출 수 기준으로 계산한다
            const alreadyCalled = new Set(ar.calledIds || []);
            const extraAssist = collectNeedAssist(targets).filter((p) => !alreadyCalled.has(p.id));
            if (extraAssist.length) {
              const usedBudget = Number.isFinite(ar.attempted) ? ar.attempted : alreadyCalled.size;
              const remainingBudget = Math.max(0, 8 - usedBudget);
              if (remainingBudget > 0) {
                const ar2 = await runAssistForPatches(extraAssist.slice(0, remainingBudget), false, { allowApplyRetry: false });
                if (ar2 && Array.isArray(ar2.failed)) assistFailed.push(...ar2.failed);
                if (ar2.aborted) return;
              }
              if (extraAssist.length > remainingBudget) {
                extraOverCap = extraAssist.length - remainingBudget;
              }
            }
          }
          const overCap = Math.max(needAssist.length > 8 ? needAssist.length - 8 : 0, extraOverCap);
          if (overCap > 0) {
            Store.toast(`상한(8개)을 넘은 ${overCap}개 영역은 작성 대기 상태로 남습니다.`);
          }
        }
      }

      // #C11-1: 저장·작성 응답을 기다리는 사이 지시문·목적·원문을 고쳤으면 옛 글로 승인 상자가 뜨지 않게 차단
      const stillDirty = targets.find((p) => p.meta.dirtySpec || p.meta.rawDirty);
      if (stillDirty) {
        Store.toast(`${stillDirty.name}: 작성 중 수정한 내용이 아직 저장되지 않았습니다 — 다시 눌러 주세요.`, "err");
        return;
      }

      // BL-45 (#C76) · Codex #6 · BL-50 ①: 이번 클릭의 AI 프롬프트 작성이 실패해 선택 대상 전원이 여전히 blocked 상태이면,
      // 실패한 패치까지 포함해 모든 선택 대상을 강제 재조회해(다른 창에서 원문을 저장해 풀었을 수 있음)
      // 재조회 성공 결과로도 여전히 전원 blocked 일 때만 조기 중단한다.
      if (assistFailed.length > 0
          && targets.every((p) => p.meta.specState === "blocked" && !p.meta.needsApplyForSpec)) {
        let allRefreshedOk = true;
        if (Api.can("v2_spec_edit")) {
          for (const tp of targets) {
            await Store.loadSpec(tp.id, true);
            if (!tp.meta._lastLoadOk) allRefreshedOk = false;
          }
        }
        const hasRunnable = targets.some((p) => p.meta._lastLoadOk && p.meta.specState !== "blocked" && !p.meta.needsApplyForSpec);
        if (!hasRunnable) {
          if (targets.some((p) => p.meta.needsApplyForSpec)) {
            Store.toast("변경된 영역을 먼저 반영해야 합니다 — 반영 후 다시 시도해 주세요.", "err");
            return;
          }
          if (!allRefreshedOk) {
            Store.toast("최신 지시문 상태를 확인하지 못해 생성을 중단했습니다 — 잠시 후 다시 시도해 주세요.", "err");
            return;
          }
          if (assistFailed.length > 1) {
            const names = assistFailed.map((x) => x.name).join(", ");
            Store.toast(`AI 프롬프트 작성 실패로 생성을 중단했습니다 (${names}) — 각 영역의 실패 사유를 확인해 주세요.`, "err");
          }
          return;
        }
      }

      // §3.6: DPSubmit.submitPaid("run", { root, only }) 는 선택된 crop id 목록을 항상 쉼표로 전달
      const only = targets.map((p) => p.id).join(",");
      try {
        const res = await Api.submitStage("run", { root: Store.state.root, only });
        if (res && res.pendingIntegration) {
          Store.toast(res.message, "accent");
          return;
        }
        if (res && res.ok) {
          // BL-70 ⑦ (#C111 1번): 생성이 시작되면 그룹 되돌리기 바 숨김 및 잔류 토스트 되돌리기 만료
          if (typeof Store.clearLastGroupApplyUndo === "function") {
            Store.clearLastGroupApplyUndo({ reason: "run_started" });
          }
          Store.toast("생성을 시작했습니다.", "ok");
          await Store.refreshAll(true);
        } else if (res && res.reason === "cancelled") {
          Store.toast("생성을 취소했습니다.");
        } else if (res && res.reason === "nothing_to_approve") {
          // BL-73 (민규 확정 2-2A): summary.no_job(프로젝트 전체)을 이번 생성 대상(only)으로 필터링해 미선택 영역 이름 혼입 차단
          const selectedIdSet = new Set(targets.map((p) => p.id));
          const rawNoJobs = res.summary && Array.isArray(res.summary.no_job) ? res.summary.no_job : [];
          const noJobs = rawNoJobs.filter((id) => selectedIdSet.has(id));
          const names = noJobs.map((id) => (Store.getPatch(id)?.name || id)).join(", ");
          const isDefaultErr = !res.error || res.error === "승인할 것이 없습니다";
          Store.toast(
            names
              ? `승인할 작업이 없습니다 (작업 없음: ${names}) — 지시문 작성 상태를 확인해 주세요.`
              : (isDefaultErr ? "선택한 영역은 이미 결과가 있어 새로 보낼 작업이 없습니다." : res.error),
            names ? "err" : ""
          );
          await Store.refreshAll(true);
        } else if (res && (res.reason === "stale" || res.reason === "stale_settings")) {
          await Store.refreshAll(true);
          Store.toast(res.error || "설정 또는 계획이 변경되었습니다 — 최신 상태로 갱신했으니 다시 눌러 주세요.", "err");
        } else if (res) {
          Store.toast(res.error || res.message || res.reason || "생성을 시작하지 못했습니다.", "err");
        }
      } catch (err) {
        Store.toast(`생성 요청 실패: ${err.message}`, "err");
      }
    } finally {
      Store.state.runFlowBusy = false;
      Store.emit("selection");
      if (focusAfterUnlock) {
        if (focusAfterUnlock.patch) focusFullInstructionInput(focusAfterUnlock.patch, { preferInstruction: !!focusAfterUnlock.preferInstruction });
        else focusFullInstructionInput(focusAfterUnlock);
      }
    }
  }

  // ── 7.5 BL-46 (#C89 · Codex #1·#2·#6): 실패한 요청 1회성 다시 보내기 (DPSubmit.submitPaid("run", { root, only, retry: "failed" })) ──
  async function retryFailedForPatches(targetPatches) {
    const lock = getRunRetryLockReason();
    if (lock.locked) {
      Store.toast(lock.msg, lock.reason === "running" ? "err" : "");
      return { ok: false, reason: lock.reason };
    }
    const initialIds = [...new Set((targetPatches || []).filter((p) => p && p.id).map((p) => p.id))];
    if (!initialIds.length) {
      Store.toast("다시 보낼 실패 영역을 먼저 선택해 주세요.");
      return { ok: false, reason: "no_selection" };
    }
    // Codex #A14-6: 클릭 당시 실패 카드가 실제로 그리고 있던 실패 ID 집합을 고정한다
    const shownIdsAtClick = lastRenderedFailureIds.length ? lastRenderedFailureIds.slice() : initialIds.slice();

    let focusAfterUnlock = null;
    const preRefWrites = typeof Store.captureActiveRefWrites === "function" ? Store.captureActiveRefWrites() : null;
    Store.state.runFlowBusy = true;
    Store.emit("selection");
    try {
      const quickRes = await Store.awaitPendingQuickSpecs();
      const failedQuickIds = new Set((quickRes && Array.isArray(quickRes.failedCropIds)) ? quickRes.failedCropIds : []);

      const resolveTargets = (allowedIds = null) => initialIds
        .filter((id) => !allowedIds || allowedIds.has(id))
        .map((id) => Store.getPatch(id))
        .filter((p) => p && Array.isArray(p.failures) && p.failures.some((x) => x && typeof x === "object"));

      const loadFreshPlan = async () => {
        // BL-53 ③: 낡은 실패 목록(타 창에서 이미 해결됨)이 only 에 섞이지 않도록 최신 pipeline/plan 을 단독 재조회한다
        const planRes = typeof Store.loadPlanOnly === "function"
          ? await Store.loadPlanOnly({ resetRetry: true })
          : await Store.loadPipelineAndPlan({ resetRetry: true }).then((r) => ({ ok: !!(r && r.planOk), busy: !!(r && r.planRes && r.planRes.busy) }));
        if (!planRes || !planRes.ok) {
          Store.toast(
            planRes && planRes.busy
              ? "서버가 다른 작업을 처리하는 중입니다 — 잠시 후 다시 시도해 주세요."
              : "최신 실패 목록을 불러오지 못해 재시도를 중단했습니다 — 잠시 후 다시 눌러 주세요.",
            "err"
          );
          return { ok: false, reason: (planRes && planRes.busy) ? "busy" : "plan_refresh_failed" };
        }
        if ((Store.state.S && Store.state.S.running) || (Store.state.plan && Store.state.plan.run && Store.state.plan.run.running)) {
          Store.toast("생성이 이미 실행 중입니다 — 끝난 뒤 다시 시도해 주세요.", "err");
          await Store.refreshAll(true).catch(() => {});
          return { ok: false, reason: "running" };
        }
        return { ok: true };
      };

      // Codex #2 (BL-46·BL-53) · BL-69 ③: 레퍼런스 쓰기(/refs)와 최신 계획 조회 사이 경합이 없도록
      // 계획 조회 전후의 refsWriteEpoch 를 비교해 도중 시작된 레퍼런스 쓰기까지 대기·재동기화하며, 선행 쓰기 실패 시 즉시 중단한다
      const syncRefsAndPlan = async (allowedIds = null) => {
        for (let round = 0; round < 3; round += 1) {
          if (typeof Store.ensureFreshRefsAfterWrite === "function") {
            const refsRes = await Store.ensureFreshRefsAfterWrite({ preCapturedWrites: preRefWrites, returnDetail: true });
            const refsOk = (typeof refsRes === "object" && refsRes !== null) ? !!refsRes.ok : !!refsRes;
            if (!refsOk) {
              if (refsRes && refsRes.writeFailed) {
                Store.toast(
                  refsRes.kind === "group_apply"
                    ? "방금 요청한 그룹 적용이 반영되지 않아 재시도를 중단했습니다 — 최신 레퍼런스 연결을 확인한 뒤 다시 눌러 주세요."
                    : "방금 요청한 레퍼런스 변경이 반영되지 않아 재시도를 중단했습니다 — 최신 연결을 확인한 뒤 다시 눌러 주세요.",
                  "err"
                );
                return { ok: false, reason: "refs_write_failed" };
              }
              Store.toast("최신 레퍼런스 상태를 읽지 못했습니다 — 잠시 후 다시 눌러 주세요.", "err");
              return { ok: false, reason: "refs_stale" };
            }
          }
          const epochBefore = typeof Store.getRefsWriteEpoch === "function" ? Store.getRefsWriteEpoch() : 0;
          const fresh = await loadFreshPlan();
          if (!fresh.ok) return { ok: false, reason: fresh.reason };
          const epochAfter = typeof Store.getRefsWriteEpoch === "function" ? Store.getRefsWriteEpoch() : 0;
          const refBusyNow = typeof Store.hasActiveRefWrite === "function" ? Store.hasActiveRefWrite() : false;
          if (epochAfter === epochBefore && !refBusyNow) {
            return { ok: true, targets: resolveTargets(allowedIds) };
          }
        }
        Store.toast("레퍼런스 변경이 진행 중입니다 — 완료된 뒤 다시 시도해 주세요.", "err");
        return { ok: false, reason: "refs_stale" };
      };

      const sync1 = await syncRefsAndPlan(null);
      if (!sync1.ok) return { ok: false, reason: sync1.reason };

      let validTargets = sync1.targets;
      if (!validTargets.length) {
        Store.emit("state");
        Store.toast("다시 보낼 실패 요청이 없습니다 — 최신 상태로 갱신했습니다.");
        return { ok: false, reason: "nothing_to_approve" };
      }
      // Codex #3 (BL-53): 1차 확인 시점의 실패 영역 집합을 고정해 확인창 대기 중 타 영역이 몰래 재진입하는 경로를 차단한다
      const confirmedIds = new Set(validTargets.map((p) => p.id));

      const failedQuickTargets = validTargets.filter((p) => failedQuickIds.has(p.id) && !p.meta.needsApplyForSpec);
      if (failedQuickTargets.length) {
        const names = failedQuickTargets.map((p) => p.name).join(", ");
        Store.toast(`${names}: 직전 설정을 저장하지 못해 재시도를 중단했습니다 — 확인 후 다시 시도해 주세요.`, "err");
        return { ok: false, reason: "quick_spec_failed" };
      }

      const dirtyTargets = validTargets.filter((p) => p.meta && (p.meta.dirtySpec || p.meta.rawDirty));
      if (dirtyTargets.length) {
        const names = dirtyTargets.map((p) => p.name).join(", ");
        // BL-54 ①: 하단 [선택 영역 N개 생성 시작] 단추의 체크 대상(selectedForRun)과 문구·안내 정합
        const checkedCount = Store.getPatches().filter((p) => p.selectedForRun).length;
        const uncheckedDirty = dirtyTargets.filter((p) => !p.selectedForRun);
        const actionHint = uncheckedDirty.length
          ? `수정한 지시문으로 새로 생성하려면 취소 후 지시문을 [저장]하거나, 왼쪽 목록에서 해당 영역(${uncheckedDirty.map((p) => p.name).join(", ")})을 생성 대상으로 체크한 뒤 하단 생성 단추를 눌러 주세요.`
          : `수정한 지시문으로 새로 생성하려면 취소 후 지시문을 [저장]하거나 하단 [선택 영역 ${checkedCount}개 생성 시작]을 눌러 주세요.`;
        // Codex #1: 공용 모듈은 미반영 레이아웃·레퍼런스·설정을 자동 반영하고 새 요청도 함께 승인받을 수 있음을 정확히 안내한다
        const proceed = await Data.askDialogConfirm(
          `저장하지 않은 지시문 수정이 있습니다 (${names}).\n[다시 보내기]는 브라우저의 미저장 지시문은 제외하고, 서버에 저장된 최신 조건으로 승인 상자를 엽니다(미반영 변경이나 새 요청이 있으면 함께 포함될 수 있습니다).\n${actionHint}`,
          { title: "실패 요청 다시 보내기", ok: "미저장 편집 제외하고 계속", cancel: "취소" }
        );
        if (!proceed) {
          Store.toast(
            uncheckedDirty.length
              ? "재시도를 취소했습니다 — 수정한 지시문으로 생성하려면 [저장]하거나 생성 대상을 체크해 주세요."
              : "재시도를 취소했습니다."
          );
          return { ok: false, reason: "cancelled" };
        }
        if (Store.state.S && Store.state.S.running) {
          Store.toast("생성이 이미 실행 중입니다 — 끝난 뒤 다시 시도해 주세요.", "err");
          return { ok: false, reason: "running" };
        }
        const sync2 = await syncRefsAndPlan(confirmedIds);
        if (!sync2.ok) return { ok: false, reason: sync2.reason };
        validTargets = sync2.targets;
        if (!validTargets.length) {
          Store.emit("state");
          Store.toast("다시 보낼 실패 요청이 없습니다 — 최신 상태로 갱신했습니다.");
          return { ok: false, reason: "nothing_to_approve" };
        }
      }

      const only = validTargets.map((p) => p.id).join(",");
      // BL-55 ② · Codex #A14-6: 클릭 당시 카드 ID 와 최신 대상이 이미 달라졌으면 즉시 안내하고,
      // 같더라도 실제 retry=failed&only=... 계획의 run.retry_crops 와 대조해 재시도 전용 차이를 안내한다
      const shownSet = new Set(shownIdsAtClick);
      const nextSet = new Set(validTargets.map((p) => p.id));
      const targetsChanged = shownSet.size !== nextSet.size || [...shownSet].some((id) => !nextSet.has(id));
      if (targetsChanged) {
        Store.toast("재시도 대상 영역이 화면 표시와 달라졌습니다 — 승인 상자의 '재시도 영역'을 확인해 주세요.");
      } else if (typeof Api.getPlan === "function") {
        try {
          const retryPlan = await Api.getPlan(Store.state.root, only, false, "failed");
          const rc = (retryPlan && retryPlan.run && Array.isArray(retryPlan.run.retry_crops))
            ? retryPlan.run.retry_crops
            : null;
          if (rc) checkRetryCropsMismatch(shownIdsAtClick, rc);
        } catch (_) { /* 승인 상자가 최종 계획을 다시 확인하므로 조회 실패 시 무시 */ }
      }
      const res = await Api.submitStage("run", { root: Store.state.root, only, retry: "failed" });
      if (res && res.pendingIntegration) {
        Store.toast(res.message, "accent");
        return res;
      }
      if (res && res.ok) {
        // BL-70 ⑦ (#C111 1번): 실패 재시도 생성이 시작되면 그룹 되돌리기 바 숨김 및 토스트 되돌리기 만료
        if (typeof Store.clearLastGroupApplyUndo === "function") {
          Store.clearLastGroupApplyUndo({ reason: "run_started" });
        }
        Store.toast("선택한 영역의 재시도·생성 요청을 보냈습니다.", "ok");
        await Store.refreshAll(true);
        if (Store.state.planBusyRetry && !(Store.state.S && Store.state.S.running)
            && (Store.state.planBusyRetryCount || 0) < 3) {
          if (typeof Store.loadPlanOnly === "function") await Store.loadPlanOnly({ countRetry: true });
          else await Store.loadPipelineAndPlan();
          Store.emit("state");
        }
      } else if (res && res.reason === "cancelled") {
        Store.toast("재시도를 취소했습니다.");
      } else if (res && res.reason === "nothing_to_approve") {
        Store.toast((res && res.error) || "다시 보낼 실패 요청이 없습니다.", "err");
        await Store.refreshAll(true);
      } else if (res && (res.reason === "stale" || res.reason === "stale_settings")) {
        await Store.refreshAll(true);
        Store.toast((res && res.error) || "설정 또는 계획이 변경되었습니다 — 최신 상태로 갱신했으니 다시 눌러 주세요.", "err");
      } else if (res) {
        Store.toast(res.error || res.message || res.reason || "재시도를 시작하지 못했습니다.", "err");
        await Store.refreshAll(true);
      }
      return res || { ok: false, reason: "unknown" };
    } catch (err) {
      Store.toast(`재시도 요청 실패: ${(err && err.message) || "알 수 없는 오류"}`, "err");
      return { ok: false, reason: "error", error: err && err.message };
    } finally {
      Store.state.runFlowBusy = false;
      Store.emit("selection");
      if (focusAfterUnlock) {
        if (focusAfterUnlock.patch) focusFullInstructionInput(focusAfterUnlock.patch, { preferInstruction: !!focusAfterUnlock.preferInstruction });
        else focusFullInstructionInput(focusAfterUnlock);
      }
    }
  }

  // ── 8. 좌/우 스플리터 & 패널 ⋮⋮ 드래그 도킹 ──
  function setupSplitter(id, cssVar, minW, maxW, invert, defaultW) {
    const sp = $(id);
    if (!sp) return;
    let active = false, startX = 0, startW = defaultW;
    sp.addEventListener("pointerdown", (e) => {
      active = true;
      startX = e.clientX;
      startW = parseInt(getComputedStyle(document.documentElement).getPropertyValue(cssVar), 10) || defaultW;
      sp.classList.add("dragging");
      sp.setPointerCapture(e.pointerId);
    });
    sp.addEventListener("pointermove", (e) => {
      if (!active) return;
      const dx = invert ? startX - e.clientX : e.clientX - startX;
      const next = Math.max(minW, Math.min(maxW, startW + dx));
      document.documentElement.style.setProperty(cssVar, `${next}px`);
    });
    sp.addEventListener("pointerup", () => {
      active = false;
      sp.classList.remove("dragging");
    });
    sp.addEventListener("dblclick", () => {
      document.documentElement.style.setProperty(cssVar, `${defaultW}px`);
    });
  }

  function setupDockDrag() {
    let draggedDockId = null;
    document.querySelectorAll("[data-drag-panel]").forEach((bar) => {
      bar.addEventListener("dragstart", (e) => {
        draggedDockId = bar.dataset.dragPanel;
        e.dataTransfer.effectAllowed = "move";
      });
      bar.addEventListener("dragend", () => {
        draggedDockId = null;
        document.querySelectorAll(".dock-drop-highlight").forEach((el) => el.classList.remove("dock-drop-highlight"));
      });
    });
    document.querySelectorAll("[data-panel-id]").forEach((dock) => {
      dock.addEventListener("dragover", (e) => {
        if (draggedDockId && dock.dataset.panelId !== draggedDockId) {
          e.preventDefault();
          dock.classList.add("dock-drop-highlight");
        }
      });
      dock.addEventListener("dragleave", () => dock.classList.remove("dock-drop-highlight"));
      dock.addEventListener("drop", (e) => {
        dock.classList.remove("dock-drop-highlight");
        if (!draggedDockId || dock.dataset.panelId === draggedDockId) return;
        e.preventDefault();
        const nextPreset = draggedDockId === "layers"
          ? (Store.state.prefs.layoutPreset === "right-stack" ? "standard" : "right-stack")
          : (Store.state.prefs.layoutPreset === "left-stack" ? "standard" : "left-stack");
        Store.savePrefs({ layoutPreset: nextPreset });
        const lp = Data.LAYOUT_PRESETS.find((x) => x.id === nextPreset);
        Store.toast(`패널 배치: ${lp ? lp.name : nextPreset}`);
      });
    });
    document.querySelectorAll("[data-dock-action]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const nextPreset = btn.dataset.dockAction === "move-right"
          ? (Store.state.prefs.layoutPreset === "right-stack" ? "standard" : "right-stack")
          : (Store.state.prefs.layoutPreset === "left-stack" ? "standard" : "left-stack");
        Store.savePrefs({ layoutPreset: nextPreset });
        const lp = Data.LAYOUT_PRESETS.find((x) => x.id === nextPreset);
        Store.toast(`패널 배치: ${lp ? lp.name : nextPreset}`);
      });
    });
  }

  function bindEvents() {
    setupSplitter("splitter-left", "--left-w", 248, 420, false, 294);
    setupSplitter("splitter-right", "--right-w", 300, 500, true, 368);
    setupDockDrag();
    setupModelPopoverResize();

    // 좌측 도크 버튼
    const btnDesel = $("btn-deselect-patch");
    if (btnDesel) btnDesel.addEventListener("click", () => Store.clearSelection());
    const btnAddRect = $("btn-add-rect");
    if (btnAddRect) btnAddRect.addEventListener("click", () => {
      Canvas.setTool("rect");
      Store.toast("캔버스에서 수정할 부위를 드래그해 영역을 추가하세요.");
    });
    const chkAll = $("chk-select-all");
    if (chkAll) chkAll.addEventListener("change", (e) => Store.setAllCheckedForRun(e.target.checked));

    const btnRefUp = $("btn-ref-upload");
    if (btnRefUp) btnRefUp.addEventListener("click", () => $("hidden-file-ref").click());
    const btnRefForge = $("btn-ref-forge");
    if (btnRefForge) btnRefForge.addEventListener("click", () => window.DPV2Overlays && window.DPV2Overlays.openForgeImportForRef());
    const btnSheet = $("btn-open-sheet-cut");
    if (btnSheet) btnSheet.addEventListener("click", () => window.DPV2Overlays && window.DPV2Overlays.openSheetOverlay());

    // 우측 탭 전환
    document.querySelectorAll(".itab").forEach((b) => b.addEventListener("click", () => setActiveTab(b.dataset.tab)));
    const btnEmptyRect = $("btn-empty-rect");
    if (btnEmptyRect) btnEmptyRect.addEventListener("click", () => Canvas.setTool("rect"));
    const btnCmpGoto = $("btn-compare-goto-instruct");
    if (btnCmpGoto) btnCmpGoto.addEventListener("click", () => setActiveTab("instruct"));
    const btnRtGoto = $("btn-retouch-goto-compare");
    if (btnRtGoto) btnRtGoto.addEventListener("click", () => setActiveTab("compare"));

    // 다중 선택 일괄 액션
    const btnClearMulti = $("btn-clear-multi");
    if (btnClearMulti) btnClearMulti.addEventListener("click", () => {
      const p = Store.primaryPatch();
      if (p) Store.selectPatch(p.id);
    });
    const btnMultiVis = $("btn-multi-vis");
    if (btnMultiVis) btnMultiVis.addEventListener("click", () => {
      const list = Store.selectedPatches();
      const nextHidden = list.every((p) => !p.meta.hidden);
      list.forEach((p) => { p.meta.hidden = nextHidden; });
      Store.emit("selection");
    });
    const btnMultiLock = $("btn-multi-lock");
    if (btnMultiLock) btnMultiLock.addEventListener("click", async () => {
      const list = Store.selectedPatches();
      const nextLock = !list.every((p) => p.locked);
      for (const p of list) await Store.updateCrop(p.id, { locked: nextLock });
      Store.toast(`${list.length}개 영역을 일괄 ${nextLock ? "잠금" : "잠금 해제"}했습니다.`);
    });
    const btnMultiDel = $("btn-multi-del");
    if (btnMultiDel) btnMultiDel.addEventListener("click", async () => {
      const list = Store.selectedPatches();
      if (!list.length) return;
      const ok = await Data.askDialogConfirm(`선택된 ${list.length}개 수정 영역을 모두 삭제할까요?`, { ok: "삭제", cancel: "취소", danger: true });
      if (!ok) return;
      for (const p of list) await Store.deleteCrop(p.id);
    });

    // TAB 1 바인딩
    const nameInp = $("inp-patch-name");
    if (nameInp) nameInp.addEventListener("change", (e) => {
      const p = Store.primaryPatch();
      const val = e.target.value.trim();
      if (p && val && val !== p.name) Store.updateCrop(p.id, { name: val }, `이름 변경 (${val})`);
    });

    const slotCut = $("btn-slot-cut");
    if (slotCut) slotCut.addEventListener("click", () => window.DPV2Overlays && window.DPV2Overlays.openSheetOverlay());
    const slotForge = $("btn-slot-forge");
    if (slotForge) slotForge.addEventListener("click", () => window.DPV2Overlays && window.DPV2Overlays.openForgeImportForRef());

    const refDropSlot = $("ref-drop-slot");
    if (refDropSlot) {
      refDropSlot.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("text/dps-ref-file")) {
          e.preventDefault();
          refDropSlot.classList.add("pulse-flash");
        }
      });
      refDropSlot.addEventListener("dragleave", () => refDropSlot.classList.remove("pulse-flash"));
      refDropSlot.addEventListener("drop", async (e) => {
        refDropSlot.classList.remove("pulse-flash");
        const refFile = e.dataTransfer?.getData("text/dps-ref-file");
        if (refFile) {
          e.preventDefault();
          await linkRefToPatches(refFile, Store.selectedPatches());
        }
      });
    }

    const chkAuto = $("chk-ai-auto");
    if (chkAuto) chkAuto.addEventListener("change", (e) => {
      if (Store.state.runFlowBusy || Store.state.assistBusy) return;
      // Codex #3: 루프 중 markFieldDirty -> emit("selection") 이 주 패치 기존 값으로 체크박스를 다시 그릴 수 있으므로 값을 먼저 캡처한다
      const nextChecked = !!e.target.checked;
      const sel = Store.selectedPatches();
      const p = Store.primaryPatch();
      if (p && sel.length <= 1) {
        // #C13-11: 단일 선택 AI 자동 토글도 즉시 저장 토스트 + Ctrl+Z 실행 취소를 함께 제공
        Store.applyQuickSpecChange(p, "aiAuto", nextChecked);
        return;
      }
      for (const sp of sel) {
        sp.meta.aiAuto = nextChecked;
        Store.markFieldDirty(sp.meta, "aiAuto");
        if (!sp.meta.specLoaded && Api.can("v2_spec_edit")) Store.loadSpec(sp.id);
      }
      Store.emit("selection");
    });

    const instEl = $("inp-instruction");
    if (instEl) {
      instEl.addEventListener("focus", () => {
        const p = Store.primaryPatch();
        if (p && p.meta) {
          focusedInstPatchId = p.id;
          if (typeof Store.captureFieldFocusSeen === "function") Store.captureFieldFocusSeen(p.meta, "instruction");
        }
      });
      instEl.addEventListener("blur", () => {
        const target = (focusedInstPatchId && Store.getPatch(focusedInstPatchId)) || Store.primaryPatch();
        focusedInstPatchId = null;
        if (target && target.meta) {
          if (typeof Store.releaseFieldFocusSeen === "function") Store.releaseFieldFocusSeen(target.meta, "instruction");
          const dirtyInst = !!((target.meta.dirtyFields && target.meta.dirtyFields.instruction)
            || (target.meta.dirtySpec && (!target.meta.dirtyFields || (!target.meta.dirtyFields.purpose && !target.meta.dirtyFields.aiAuto))));
          if (!dirtyInst && target.id === Store.state.primaryId) {
            instEl.value = target.meta.user_instruction_ko || "";
          }
        }
      });
      instEl.addEventListener("input", (e) => {
        if (Store.state.runFlowBusy || Store.state.assistBusy) return;
        const p = Store.primaryPatch();
        if (!p) return;
        p.meta.user_instruction_ko = e.target.value;
        Store.markFieldDirty(p.meta, "instruction");
        const fb = $("fb-instruction");
        if (fb && document.activeElement !== fb) fb.value = e.target.value;
        const sel = Store.selectedPatches();
        renderRefLimitBanner(p, sel, sel.length > 1);
      });
    }

    const rawEl = $("inp-raw-prompt");
    if (rawEl) {
      rawEl.addEventListener("focus", () => {
        const p = Store.primaryPatch();
        if (p && p.meta) {
          focusedRawPatchId = p.id;
          if (typeof Store.captureFieldFocusSeen === "function") Store.captureFieldFocusSeen(p.meta, "raw");
        }
      });
      rawEl.addEventListener("blur", () => {
        const target = (focusedRawPatchId && Store.getPatch(focusedRawPatchId)) || Store.primaryPatch();
        focusedRawPatchId = null;
        if (target && target.meta) {
          if (typeof Store.releaseFieldFocusSeen === "function") Store.releaseFieldFocusSeen(target.meta, "raw");
          const dirtyRaw = !!((target.meta.dirtyFields && target.meta.dirtyFields.raw) || target.meta.rawDirty);
          if (!dirtyRaw && target.id === Store.state.primaryId) {
            rawEl.value = target.meta.body_en || "";
          }
        }
      });
      rawEl.addEventListener("input", (e) => {
        if (Store.state.runFlowBusy || Store.state.assistBusy) return;
        const p = Store.primaryPatch();
        if (!p) return;
        p.meta.body_en = e.target.value;
        Store.markFieldDirty(p.meta, "raw");
      });
    }

    const btnSaveSpec = $("btn-save-spec");
    if (btnSaveSpec) btnSaveSpec.addEventListener("click", async () => {
      if (Store.state.runFlowBusy || Store.state.assistBusy) return;
      const sel = Store.selectedPatches();
      if (!sel.length) return;
      const isMulti = sel.length > 1;
      // #C13-1 · #C13-2 · #C15-1 · #C18-1 · #C18-5:
      // - 「다시 확인」(막힌 직접 입력 글 무수정 재전송 및 409 충돌 원문 확인 저장)은
      //   단일 선택(!isMulti)에서 원문 칸(#raw-prompt-details)이 펼쳐져 있을 때만 허용한다.
      // - 단일 선택에서 원문 칸이 접혀 있으면 첫 [저장] 은 원문 칸을 펼쳐 확인하도록 안내한다.
      // - 다중 선택(isMulti)은 실제로 바뀐 일반 칸만 원문 확인 해제 없이 저장하고,
      //   확인이 필요한 막힌/충돌 직접 입력 영역은 개별 선택해 확인하도록 별도로 알린다.
      const isBlockedManual = (p) => !!(
        p && p.meta && p.meta.promptSource === "manual"
        && p.meta.specState === "blocked"
        && !!(p.meta.body_en || "").trim()
      );
      const needsRawConfirm = (p) => !!(p && p.meta && p.meta.rawNeedsConfirm);

      if (!isMulti) {
        const p0 = sel[0];
        // #C21-3①: 막힌 영역을 처음 고르고 첫 스펙 조회가 끝나기 전에 [저장] 을 누른 경우,
        // 먼저 조회를 끝낸 뒤 막힌 직접 입력 글이 드러났으면 이번 클릭으로 바로 풀지 않고 원문 칸을 펼쳐 확인시킨다
        const wasLoadedBeforeClick = !!p0.meta.specLoaded;
        if (Api.can("v2_spec_edit") && !wasLoadedBeforeClick && !p0.meta.needsApplyForSpec) {
          await Store.loadSpec(p0.id, false);
          if (!p0.meta.specLoaded && !p0.meta.needsApplyForSpec) {
            await Store.loadSpec(p0.id, true);
          }
          if (Store.state.runFlowBusy || Store.state.assistBusy) return;
          // #C23-4: 선행 조회가 연달아 실패해 스펙을 얻지 못했으면 안쪽 savePatchSpec 으로 넘기지 않고 이 클릭을 끝낸다
          if (!p0.meta.specLoaded && !p0.meta.needsApplyForSpec) {
            Store.toast("서버에서 기존 스펙을 읽지 못했습니다 — 잠시 후 다시 시도해 주세요.", "err");
            return;
          }
        }
        const rawDet = $("raw-prompt-details");
        const rawCollapsed = !!(rawDet && !rawDet.open);
        const justRevealedBlockedManual = !wasLoadedBeforeClick && isBlockedManual(p0) && !p0.meta.rawDirty;
        const needOpenToConfirm = needsRawConfirm(p0) || (isBlockedManual(p0) && !p0.meta.rawDirty);
        if (justRevealedBlockedManual || (needOpenToConfirm && rawCollapsed)) {
          if (rawDet) rawDet.open = true;
          if (!p0.meta.dirtySpec) {
            Store.toast("직접 입력한 원문 프롬프트의 그림 번호를 확인한 뒤 다시 [저장]을 눌러 주세요.");
            return;
          }
          // 다른 일반 칸(지시문·목적·AI 자동)이 바뀌어 있었다면 그 칸만 원문 없이 저장하고 원문 확인을 안내
          // D778: 목적을 바꾸지 않았으면 purpose 키를 생략한다
          const generalFields = ["instruction", "aiAuto"];
          if (p0.meta.dirtyFields && p0.meta.dirtyFields.purpose) generalFields.unshift("purpose");
          try {
            const res = await Store.savePatchSpec(p0, {
              fields: generalFields,
            });
            if (res && res.unsupported) {
              Store.toast(res.reason, "err");
              return;
            }
            Store.toast("지시문을 저장했습니다 — 펼쳐진 원문 프롬프트의 그림 번호를 확인한 뒤 다시 [저장]해 주세요.");
          } catch (err) {
            Store.toast(`지시문 저장 실패: ${(err && (err.userMessage || err.message)) || "저장 실패"}`, "err");
          }
          return;
        }
      }

      // #C21-5: 다중 선택 [저장] 에서 rawNeedsConfirm 인 영역은 다른 칸도 포함해 통째로 건너뛰고 이름을 알린다
      const rawConfirmInSel = isMulti ? sel.filter(needsRawConfirm) : [];
      const blockedManualInSel = isMulti ? sel.filter((p) => !needsRawConfirm(p) && isBlockedManual(p)) : [];
      const changed = isMulti
        ? sel.filter((p) => !needsRawConfirm(p) && !!(p.meta.dirtySpec || p.meta.rawDirty))
        : [sel[0]];
      const targetsToSave = isMulti
        ? (changed.length
          ? changed
          : ((blockedManualInSel.length || rawConfirmInSel.length) ? [] : [Store.primaryPatch() || sel[0]].filter(Boolean)))
        : [sel[0]];

      let savedCount = 0;
      const failed = [];
      for (const p of targetsToSave) {
        try {
          const saveOpts = isMulti
            ? { includeRaw: !!p.meta.rawDirty, reconfirmBlockedManual: false }
            : {
              includeRaw: !!p.meta.rawDirty,
              reconfirmBlockedManual: true,
              confirmStaleRaw: true,
            };
          const res = await Store.savePatchSpec(p, saveOpts);
          if (res && res.unsupported) {
            Store.toast(res.reason, "err");
            return;
          }
          if (res && res.ok) savedCount += 1;
        } catch (err) {
          failed.push({ name: p.name, msg: (err && (err.userMessage || err.message)) || "저장 실패" });
        }
      }
      if (failed.length) {
        const failText = failed.map((x) => `${x.name}(${x.msg})`).join(", ");
        Store.toast(
          savedCount > 0 ? `${savedCount}개 저장 · 실패 ${failed.length}개: ${failText}` : `지시문 저장 실패: ${failText}`,
          "err"
        );
      } else if (savedCount > 1) {
        Store.toast(`${savedCount}개 영역의 지시문을 저장했습니다.`, "ok");
      } else if (savedCount === 1) {
        Store.toast("지시문을 저장했습니다.", "ok");
      }
      if (isMulti && rawConfirmInSel.length) {
        const names = rawConfirmInSel.map((p) => p.name).join(", ");
        Store.toast(`${names}: 레퍼런스가 바뀐 뒤 원문 프롬프트 확인이 필요해 저장을 건너뛰었습니다 — 그 영역을 골라 확인한 뒤 저장해 주세요.`, "err");
      }
      if (isMulti && blockedManualInSel.length) {
        const stillBlocked = blockedManualInSel.filter(isBlockedManual);
        if (stillBlocked.length) {
          const names = stillBlocked.map((p) => p.name).join(", ");
          Store.toast(`${names}: 직접 입력한 프롬프트를 다시 확인해야 합니다 — 그 영역을 골라 확인한 뒤 저장해 주세요.`, "err");
        }
      }
    });

    const btnAiDraft = $("btn-ai-draft");
    if (btnAiDraft) btnAiDraft.addEventListener("click", () => {
      if (Store.state.runFlowBusy || Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy || getStyleBusyInfo().busy) return;
      runAssistForSelection();
    });

    const btnPresets = $("btn-prompt-presets");
    if (btnPresets) btnPresets.addEventListener("click", () => {
      if (Store.state.runFlowBusy || Store.state.assistBusy) return;
      if (window.DPV2Overlays) window.DPV2Overlays.openPresetsModal();
    });

    // Wave 1-B (#C99 · D745): 프로젝트 화풍 바 이벤트 바인딩
    const btnPsExpand = $("btn-ps-expand");
    if (btnPsExpand) btnPsExpand.addEventListener("click", () => {
      syncStyleEditorRoot();
      if (!Api.can("v2_smart_refs")) return;
      if (styleEditor.expanded) {
        styleEditor.expanded = false;
        renderProjectStyleCard();
      } else {
        expandProjectStylePanel("");
      }
    });
    const psRefSelect = $("ps-ref-select");
    if (psRefSelect) psRefSelect.addEventListener("change", (e) => {
      styleEditor.selectedRef = e.target.value || "";
      renderProjectStyleCard();
    });
    const btnPsRunExt = $("btn-ps-run-extract");
    if (btnPsRunExt) btnPsRunExt.addEventListener("click", () => {
      const selEl = $("ps-ref-select");
      triggerExtractProjectStyle((selEl && selEl.value) || styleEditor.selectedRef, { force: false });
    });
    const btnPsForceExt = $("btn-ps-force-extract");
    if (btnPsForceExt) btnPsForceExt.addEventListener("click", () => {
      const selEl = $("ps-ref-select");
      triggerExtractProjectStyle((selEl && selEl.value) || styleEditor.selectedRef, { force: true });
    });
    const inpPsEn = $("inp-ps-note-en");
    if (inpPsEn) {
      inpPsEn.addEventListener("focus", () => captureStyleFocusSeen());
      inpPsEn.addEventListener("blur", () => {
        if (!styleEditor.dirty) {
          styleEditor.focusBaseSeen = null;
          const ps = Store.state.projectStyle || {};
          inpPsEn.value = ps.style_note_en || "";
          const cntEl = $("ps-char-count");
          if (cntEl) {
            const len = inpPsEn.value.length;
            cntEl.textContent = `${len}/240`;
            cntEl.classList.toggle("over", len > 240);
          }
        }
      });
      inpPsEn.addEventListener("input", (e) => {
        beginStyleDraftEdit("en", e.target.value);
        const cntEl = $("ps-char-count");
        if (cntEl) {
          const len = e.target.value.length;
          cntEl.textContent = `${len}/240`;
          cntEl.classList.toggle("over", len > 240);
        }
      });
    }
    const inpPsKo = $("inp-ps-summary-ko");
    if (inpPsKo) {
      inpPsKo.addEventListener("focus", () => captureStyleFocusSeen());
      inpPsKo.addEventListener("blur", () => {
        if (!styleEditor.dirty) {
          styleEditor.focusBaseSeen = null;
          const ps = Store.state.projectStyle || {};
          inpPsKo.value = ps.summary_ko || "";
        }
      });
      inpPsKo.addEventListener("input", (e) => {
        beginStyleDraftEdit("ko", e.target.value);
      });
    }
    const btnPsSave = $("btn-ps-save");
    if (btnPsSave) btnPsSave.addEventListener("click", () => saveStyleFromEditor());
    const btnPsClear = $("btn-ps-clear");
    if (btnPsClear) btnPsClear.addEventListener("click", () => clearProjectStyle());
    const btnPsCancel = $("btn-ps-cancel-edit");
    if (btnPsCancel) btnPsCancel.addEventListener("click", () => {
      const ps = Store.state.projectStyle || {};
      styleEditor.dirty = false;
      styleEditor.editBaseSeen = null;
      styleEditor.focusBaseSeen = null;
      styleEditor.staleConflict = false;
      styleEditor.draftEn = ps.style_note_en || "";
      styleEditor.draftKo = ps.summary_ko || "";
      styleEditor.mode = "";
      styleEditor.alertMsg = "";
      styleEditor.alertKind = "";
      styleEditor.expanded = false;
      renderProjectStyleCard();
    });

    const chkInherit = $("chk-inherit-model");
    if (chkInherit) chkInherit.addEventListener("change", async (e) => {
      if (!Api.can("v2_crop_model")) {
        e.target.checked = true;
        Store.toast("영역별 개별 모델 지정은 다음 단계(V2-B)에서 지원됩니다 — 현재는 프로젝트 기본 모델로 적용됩니다.");
        return;
      }
      if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy
          || (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable())) {
        Store.emit("selection");
        return;
      }
      const selList = Store.selectedPatches();
      if (!selList.length) {
        Store.emit("selection");
        return;
      }
      const wantInherit = !!e.target.checked;
      // 낙관적 갱신 금지(#C19-3): 응답 전 화면 값은 서버 기준으로 유지하고 요청 성공 뒤 반영
      if (wantInherit) {
        const targets = selList.filter((p) => p.cropGenBroken || !p.effectiveInherit || p.effectiveInherit.model === false);
        if (!targets.length) { Store.emit("selection"); return; }
        const r = await Store.updateCropGen(
          [{ crop_ids: targets.map((p) => p.id), patch: { inherit_model: true } }],
          { historyLabel: targets.length > 1 ? `프로젝트 기본 모델 따르기 (${targets.length}개)` : `프로젝트 기본 모델 따르기 (${targets[0].name})` }
        );
        if (r && r.ok && r.changed) {
          const keptN = targets.some((p) => p.effectiveInherit && p.effectiveInherit.n === false);
          Store.toast(
            keptN
              ? "프로젝트 기본 모델을 따르도록 되돌렸습니다 (개별 장 수 설정은 유지)."
              : "프로젝트 기본 모델을 따르도록 되돌렸습니다.",
            "ok"
          );
        }
      } else {
        const targets = selList.filter((p) => !p.cropGenBroken && p.effectiveInherit && p.effectiveInherit.model === true);
        if (!targets.length) { Store.emit("selection"); return; }
        const pairs = targets.map((p) => {
          const baseEff = (p.cropGen && p.cropGen.effective) || { model: p.effectiveModel, quality: p.effectiveQuality, opts: p.effectiveOpts, complexity: p.effectiveComplexity };
          return [p.id, Store.buildCropGenModelPatch(p.effectiveModel, {}, baseEff)];
        });
        const changes = Store.buildGroupedChanges(pairs);
        const r = await Store.updateCropGen(changes, {
          historyLabel: targets.length > 1 ? `개별 모델 고정 (${targets.length}개)` : `개별 모델 고정 (${targets[0].name})`,
        });
        if (r && r.ok && r.changed) {
          Store.toast(
            targets.length > 1
              ? `${targets.length}개 영역에 개별 모델을 고정했습니다.`
              : `"${targets[0].name}" 영역에 개별 모델을 고정했습니다.`,
            "ok"
          );
        }
      }
    });

    const btnModel = $("btn-model-dropdown");
    if (btnModel) btnModel.addEventListener("click", (e) => {
      if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
      if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
        Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
        return;
      }
      openModelPopover(e.currentTarget);
    });
    const mpSearch = $("mp-search");
    if (mpSearch) mpSearch.addEventListener("input", (e) => renderModelPopoverList(e.target.value));

    const btnProjDef = $("btn-project-defaults");
    if (btnProjDef) btnProjDef.addEventListener("click", () => {
      if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
      if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
        Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
        return;
      }
      if (window.DPV2Overlays && typeof window.DPV2Overlays.openProjectDefaultsModal === "function") {
        window.DPV2Overlays.openProjectDefaultsModal();
      }
    });

    const btnCountInherit = $("btn-count-inherit");
    if (btnCountInherit) btnCountInherit.addEventListener("click", async () => {
      if (!Api.can("v2_crop_model") || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy || Store.state.freeApplyBusy) return;
      if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) return;
      const customIds = Store.selectedPatches()
        .filter((p) => p.effectiveInherit && p.effectiveInherit.n === false)
        .map((p) => p.id);
      if (!customIds.length) return;
      const r = await Store.updateCropGen(
        [{ crop_ids: customIds, patch: { count: null } }],
        { historyLabel: customIds.length > 1 ? `후보 장수 기본값 복원 (${customIds.length}개)` : "후보 장수 기본값 복원" }
      );
      if (r && r.ok && r.changed) {
        Store.toast("프로젝트 기본 후보 장수를 따르도록 되돌렸습니다.", "ok");
      }
    });

    document.querySelectorAll("#seg-count button").forEach((b) => {
      b.addEventListener("click", async () => {
        if (Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.runFlowBusy || Store.state.assistBusy) return;
        const val = Number(b.dataset.val);
        const selList = Store.selectedPatches();
        if (!Api.can("v2_crop_model")) {
          // 플래그 꺼짐: 기존처럼 프로젝트 기본 장수(POST /pipeline/settings) 저장 (#C43-9: 저장+재조회 동안 생성·AI 작성 잠금)
          await Store.saveProjectPrepare({ n: val }, { errorPrefix: "후보 장수 저장 실패" });
          return;
        }
        if (typeof Store.isCropGenUnavailable === "function" && Store.isCropGenUnavailable()) {
          Store.toast("패치별 모델 설정을 먼저 [다시 읽기]로 확인해 주세요.", "err");
          Store.emit("selection");
          return;
        }
        // #C19-4 · R2-3: 플래그 켜짐 시 선택 패치의 개별 count(POST /crop_gen)로 저장
        // 손상된 패치(cropGenBroken)가 포함되면 서버가 손상 항목을 빈 객체로 재구성해 모델 설정이 사라지므로 먼저 복구·재선택을 안내한다
        if (!selList.length) return;
        if (selList.some((p) => p.cropGenBroken)) {
          Store.toast("설정 오류가 있는 영역이 포함되어 장수를 변경할 수 없습니다 — 먼저 모델을 다시 고르거나 [기본값 복구]를 눌러 주세요.", "err");
          Store.emit("selection");
          return;
        }
        const r = await Store.updateCropGen(
          [{ crop_ids: selList.map((p) => p.id), patch: { count: val } }],
          { historyLabel: selList.length > 1 ? `후보 장수 일괄 변경 (${selList.length}개 → ${val}장)` : `후보 장수 변경 (${selList[0].name} → ${val}장)` }
        );
        if (r && r.ok && r.changed) {
          Store.toast(
            selList.length > 1
              ? `${selList.length}개 영역의 후보 장수를 ${val}장으로 설정했습니다.`
              : `"${selList[0].name}" 영역의 후보 장수를 ${val}장으로 설정했습니다.`,
            "ok"
          );
        }
      });
    });

    const chkAutoCrop = $("adv-show-autocrop");
    if (chkAutoCrop) chkAutoCrop.addEventListener("change", (e) => Store.savePrefs({ showAutoCrop: e.target.checked }));
    const advComp = $("adv-complexity");
    if (advComp) advComp.addEventListener("change", async (e) => {
      await applyComplexitySelection(e.target.value);
    });

    // TAB 2 비교 버튼
    const btnFullCmp = $("btn-open-fullscreen-compare");
    if (btnFullCmp) btnFullCmp.addEventListener("click", () => window.DPV2Overlays && window.DPV2Overlays.openCompareOverlay());
    const btnTlFix = $("btn-tl-fix");
    if (btnTlFix) btnTlFix.addEventListener("click", async () => {
      setActiveTab("retouch");
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (!p || !cand) return;
      if (Api.can("v2_mask_stack") && Store.isCandidatePicked(p, cand)) {
        // #C56 P0-②: 서버 스택을 먼저 읽은 뒤 off 에서 edge 만 빼고 페더는 8 미만일 때만 올린다
        await Store.updateMaskStack(p.id, cand.key, (stack) => {
          const curOff = Array.isArray(stack && stack.off) ? stack.off : [];
          const nextOff = curOff.filter((x) => x !== "edge");
          const curFeather = (stack && stack.edge && typeof stack.edge.feather === "number") ? stack.edge.feather : 0;
          const nextFeather = Math.min(32, Math.max(8, curFeather));
          return {
            op: "set",
            off: nextOff,
            edge: { feather: nextFeather },
          };
        });
      } else {
        const f = Store.getCandidateFilters(p, cand);
        f.edgeEnabled = true;
        f.feather = Math.min(32, Math.max(8, f.feather));
        Store.emit("filters");
      }
    });
    const btnReroll = $("btn-reroll-more");
    if (btnReroll) btnReroll.addEventListener("click", async () => {
      const p = Store.primaryPatch();
      if (!p || !p.target) return;
      try {
        const res = await Api.submitStage("reroll", { root: Store.state.root, crop_id: p.id, tid: p.target.tid });
        if (res && res.pendingIntegration) Store.toast(res.message, "accent");
        else if (res && res.ok) {
          // BL-70 ⑦ (#C111 1번): 추가 후보 생성이 시작되면 그룹 되돌리기 바 숨김 및 토스트 되돌리기 만료
          if (typeof Store.clearLastGroupApplyUndo === "function") {
            Store.clearLastGroupApplyUndo({ reason: "run_started" });
          }
          Store.toast("추가 후보 생성을 시작했습니다.", "ok");
          await Store.refreshAll(true);
        }
        else if (res) {
          const msg = res.reason === "unsupported"
            ? "후보 다시 뽑기는 아직 v2에서 지원되지 않습니다 — 지금은 기존 화면(v1)을 이용해 주세요."
            : (res.error || res.message || res.reason || "추가 후보 생성을 시작하지 못했습니다.");
          Store.toast(msg, res.reason === "unsupported" ? "accent" : "err");
        }
      } catch (err) {
        Store.toast(`재생성 실패: ${err.message}`, "err");
      }
    });
    const btnGotoRt = $("btn-goto-retouch");
    if (btnGotoRt) btnGotoRt.addEventListener("click", () => setActiveTab("retouch"));

    // TAB 3 후보정 스마트 필터 바인딩 (#C24 1~7)
    const btnRtPickFirst = $("btn-retouch-pick-first");
    if (btnRtPickFirst) btnRtPickFirst.addEventListener("click", async () => {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (!p || !p.target || !cand) return;
      const res = await Store.pickCandidateGuarded({
        crop_id: p.id,
        tid: p.target.tid,
        key: cand.key,
        mode: "add",
        selectTargetKey: p.target.key,
        successToast: `"${p.name}" 후보를 ★ 채택했습니다 — 이제 마스크 필터를 저장할 수 있습니다.`,
      });
      if (res && res.ok) {
        await Store.loadMaskStack(p.id, cand.key, true);
      }
    });

    const btnFinalReload = $("btn-rt-final-reload");
    if (btnFinalReload) btnFinalReload.addEventListener("click", async () => {
      if (!Api.can("v2_mask_stack")) return;
      await Store.reloadMaskFinal();
    });

    const btnStackUndo = $("btn-rt-stack-undo");
    if (btnStackUndo) btnStackUndo.addEventListener("click", async () => {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (!p || !cand || !Api.can("v2_mask_stack") || !Store.isCandidatePicked(p, cand)) return;
      const r = await Store.updateMaskStack(p.id, cand.key, { op: "undo" });
      if (r && r.ok) Store.toast("마스크 필터 스택을 이전 단계로 되돌렸습니다.", "ok");
    });

    const btnStackReset = $("btn-rt-stack-reset");
    if (btnStackReset) btnStackReset.addEventListener("click", async () => {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (!p || !cand || !Api.can("v2_mask_stack") || !Store.isCandidatePicked(p, cand)) return;
      // BL-21: 되돌릴 수 없는 스택 전체 초기화 전에 DPDialog 확인 상자로 의도를 확인한다
      // 확인창을 여는 시점의 stack.at 을 스냅샷해 전송함으로써, 열어 둔 사이 다른 창이 저장한 스택·이력을 409 changed 로 보호한다
      const reqRoot = Store.state.root;
      const reqKey = cand.key;
      const snapEntry = Store.getMaskStackState(reqKey);
      const snapMask = (Store.state.mask && Store.state.mask.key === reqKey) ? Store.state.mask : null;
      const hasSnapSeen = !!((snapEntry && snapEntry.loaded) || snapMask);
      const snapStack = (snapEntry && snapEntry.loaded) ? snapEntry.stack : (snapMask ? snapMask.stack : null);
      const snapSeen = (snapStack && typeof snapStack.at === "string") ? snapStack.at : "";
      const ok = await Data.askDialogConfirm(
        "마스크 필터 스택(경계 페더·4면 페이드·불투명도·눈 끄기)을 기본값으로 초기화할까요?\n저장된 스택 되돌리기 이력도 함께 지워집니다.",
        { title: "마스크 필터 스택 초기화", ok: "초기화", cancel: "취소", danger: true }
      );
      if (!ok) return;
      const nowP = Store.primaryPatch();
      const nowCand = Store.currentCandidate(nowP);
      if (Store.state.root !== reqRoot || !nowP || !nowCand || nowCand.key !== reqKey || !Store.isCandidatePicked(nowP, nowCand)) {
        return;
      }
      const r = await Store.updateMaskStack(nowP.id, reqKey, hasSnapSeen ? { op: "reset", seen: snapSeen } : { op: "reset" });
      if (r && r.ok) Store.toast("마스크 필터 스택을 초기화했습니다.", "ok");
    });

    document.querySelectorAll("[data-mask-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (Canvas && typeof Canvas.setMaskViewMode === "function") {
          Canvas.setMaskViewMode(btn.dataset.maskView);
        }
      });
    });

    document.querySelectorAll("[data-toggle-filter]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const p = Store.primaryPatch();
        const cand = Store.currentCandidate(p);
        if (!p || !cand) return;
        if (!Store.isCandidatePicked(p, cand)) {
          Store.toast("먼저 ★ 채택한 후보에서만 필터 눈을 전환할 수 있습니다.");
          return;
        }
        const layerKey = btn.dataset.toggleFilter;
        const map = { brush: "brushEnabled", edge: "edgeEnabled", transform: "transformEnabled", color: "colorEnabled" };
        const localKey = map[layerKey];
        const isMaskVisualLayer = layerKey === "brush" || layerKey === "edge" || layerKey === "color";
        // #C24-4 · #C56 P0-②: 플래그 ON 일 때 눈 토글은 서버 스택을 먼저 읽은 뒤 off 목록만 갱신한다
        if (Api.can("v2_mask_stack")) {
          const serverLayer = layerKey === "color" ? "opacity" : layerKey;
          if (!["brush", "edge", "transform", "opacity"].includes(serverLayer)) return;
          if (Store.state.maskStackBusy) return;
          if (isMaskVisualLayer && Canvas && typeof Canvas.ensureMaskSessionForPreview === "function") {
            Canvas.ensureMaskSessionForPreview(p, cand);
          }
          const f = Store.getCandidateFilters(p, cand);
          const prevLocal = localKey ? f[localKey] : null;
          if (isMaskVisualLayer && localKey) {
            f[localKey] = !f[localKey];
            if (!f._stackDraft) f._stackDraft = {};
            f._stackDraft[localKey] = true;
            Store.emit("filters");
          }
          const res = await Store.updateMaskStack(p.id, cand.key, (stack) => {
            const curOff = new Set(Array.isArray(stack && stack.off) ? stack.off : []);
            if (curOff.has(serverLayer)) curOff.delete(serverLayer);
            else curOff.add(serverLayer);
            const orderedOff = ["brush", "edge", "transform", "opacity"].filter((k) => curOff.has(k));
            return { op: "set", off: orderedOff };
          });
          // Codex #10: freshStack === false 인 늦은 POST 포함 모든 응답 경로에서 이 토글의 초안 표지를 해제하고 최신 캐시 off 와 동기화한다
          if (isMaskVisualLayer && localKey) {
            const latestF = Store.getCandidateFilters(p, cand);
            if (latestF && latestF._stackDraft) delete latestF._stackDraft[localKey];
            if (!res || res.reason !== "root_changed") {
              const latestEntry = Store.getMaskStackState(cand.key);
              if (latestEntry && latestEntry.loaded) {
                Store.syncCandidateFiltersFromStack(p.id, cand.key, latestEntry.stack, { preserveDraft: true });
              } else if (!res || !res.ok) {
                latestF[localKey] = prevLocal;
              }
              Store.emit("filters");
              renderInspector();
            }
          }
          return;
        }
        if (isMaskVisualLayer && Canvas && typeof Canvas.ensureMaskSessionForPreview === "function") {
          Canvas.ensureMaskSessionForPreview(p, cand);
        }
        const f = Store.getCandidateFilters(p, cand);
        if (!localKey) return;
        f[localKey] = !f[localKey];
        Store.emit("filters");
        renderInspector();
      });
    });

    document.querySelectorAll("[data-rt-tool]").forEach((b) => {
      b.addEventListener("click", () => Canvas.setTool(b.dataset.rtTool));
    });
    const btnMaskUndo = $("btn-rt-mask-undo");
    if (btnMaskUndo) btnMaskUndo.addEventListener("click", () => { if (Store.undoMaskStroke) Store.undoMaskStroke(); });
    const btnMaskRedo = $("btn-rt-mask-redo");
    if (btnMaskRedo) btnMaskRedo.addEventListener("click", () => { if (Store.redoMaskStroke) Store.redoMaskStroke(); });
    const btnResetMask = $("btn-rt-reset-mask");
    if (btnResetMask) btnResetMask.addEventListener("click", () => {
      const ms = Store.state.mask;
      const activeCand = Store.currentCandidate();
      // BL-35 · BL-26: 현재 선택된 후보와 열린 브러시 세션 키가 같을 때만 초기화한다(타 후보 버퍼 오초기화 방지)
      if (!ms || !activeCand || ms.key !== activeCand.key) return;
      const mp = window.DPV2MaskPreview;
      if (mp && typeof mp.recordWholeMaskOp === "function") {
        mp.recordWholeMaskOp(ms, "처음 마스크로", () => { ms.m.set(ms.base); });
      } else {
        ms.m.set(ms.base);
        ms._dirtyRect = null;
        ms.dirty = true;
        ms.editSeq = (ms.editSeq || 0) + 1;
      }
      Store.emit("mask");
      Store.emit("mask-undo");
      Store.toast("브러시 마스크를 초기 상태로 되돌렸습니다.");
    });
    const btnSaveMask = $("btn-rt-save-mask");
    if (btnSaveMask) btnSaveMask.addEventListener("click", () => Store.saveMaskSession());

    const rtBrushSz = $("rt-brush-size");
    if (rtBrushSz) rtBrushSz.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("rt-brush-size-val").textContent = `${v}px`;
      if (Store.state.brushPrefs) Store.state.brushPrefs.size = v;
      if (Store.state.mask) Store.state.mask.brushSize = v;
      const hud = $("hud-brush-size");
      if (hud) { hud.value = String(v); $("hud-brush-size-val").textContent = `${v}px`; }
      if (Canvas && typeof Canvas.updateBrushCursorRing === "function") Canvas.updateBrushCursorRing();
    });
    const rtBrushHd = $("rt-brush-hard");
    if (rtBrushHd) rtBrushHd.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("rt-brush-hard-val").textContent = `${v}%`;
      if (Store.state.brushPrefs) Store.state.brushPrefs.hard = v / 100;
      if (Store.state.mask) Store.state.mask.brushHard = v / 100;
      const hud = $("hud-brush-hard");
      if (hud) { hud.value = String(v); $("hud-brush-hard-val").textContent = `${v}%`; }
    });
    const rtBrushFl = $("rt-brush-flow");
    if (rtBrushFl) rtBrushFl.addEventListener("input", (e) => {
      const v = Number(e.target.value);
      $("rt-brush-flow-val").textContent = `${v}%`;
      if (Store.state.brushPrefs) Store.state.brushPrefs.flow = v / 100;
      if (Store.state.mask) Store.state.mask.brushFlow = v / 100;
      const hud = $("hud-brush-flow");
      if (hud) { hud.value = String(v); $("hud-brush-flow-val").textContent = `${v}%`; }
    });

    const getSavedStackFieldValue = (stack, key) => {
      const edge = (stack && stack.edge && typeof stack.edge === "object") ? stack.edge : {};
      const fade = (edge.fade && typeof edge.fade === "object") ? edge.fade : {};
      if (key === "feather") return typeof edge.feather === "number" ? edge.feather : 0;
      if (key === "fadeTop") return typeof fade.top === "number" ? Math.round(fade.top) : 0;
      if (key === "fadeBottom") return typeof fade.bottom === "number" ? Math.round(fade.bottom) : 0;
      if (key === "fadeLeft") return typeof fade.left === "number" ? Math.round(fade.left) : 0;
      if (key === "fadeRight") return typeof fade.right === "number" ? Math.round(fade.right) : 0;
      if (key === "opacity") return typeof (stack && stack.opacity) === "number" ? Math.round(stack.opacity) : 100;
      return null;
    };

    const bindFilter = (id, key, suffix = "", stackBuilder = null) => {
      const el = $(id);
      if (!el) return;
      const isMaskStackCtrl = typeof stackBuilder === "function";
      const isTransformCtrl = ["dx", "dy", "scale", "rot"].includes(key);
      // BL-67 ①: 마스크 스택 슬라이더 끌기 시작 시점의 stack.at 을 고정해 드래그 중 타 창 저장이 폴링으로 들어와도 409 없이 덮지 않도록 보호한다
      let pointerDownSeen = null;
      if (isMaskStackCtrl) {
        el.addEventListener("pointerdown", () => {
          const p = Store.primaryPatch();
          const cand = Store.currentCandidate(p);
          if (!p || !cand || !Api.can("v2_mask_stack") || !Store.isCandidatePicked(p, cand)) {
            pointerDownSeen = null;
            return;
          }
          const entry = Store.getMaskStackState(cand.key);
          pointerDownSeen = (entry && entry.loaded && !entry.error)
            ? ((entry.stack && typeof entry.stack.at === "string") ? entry.stack.at : "")
            : null;
        });
      }
      el.addEventListener("input", (e) => {
        const p = Store.primaryPatch();
        const cand = Store.currentCandidate(p);
        if (!p || !cand) return;
        const f = Store.getCandidateFilters(p, cand);
        f[key] = Number(e.target.value);
        if (isTransformCtrl) {
          Store.markTransformDraftTouched(p, cand, [key]);
          if (Store.isCandidatePicked(p, cand) && Canvas && typeof Canvas.ensureMaskSessionForPreview === "function") {
            Canvas.ensureMaskSessionForPreview(p, cand, { silent: true });
          }
        } else if (!f._touched) {
          f._touched = {};
        }
        if (isMaskStackCtrl && Store.isCandidatePicked(p, cand)) {
          if (!f._stackDraft) f._stackDraft = {};
          if (!f._stackDraftSeen) f._stackDraftSeen = {};
          if (!f._stackDraft[key]) {
            let baseSeen = pointerDownSeen;
            const entry = Api.can("v2_mask_stack") ? Store.getMaskStackState(cand.key) : null;
            if (baseSeen === null && entry && entry.loaded && !entry.error) {
              baseSeen = (entry.stack && typeof entry.stack.at === "string") ? entry.stack.at : "";
            }
            if (typeof baseSeen === "string") {
              f._stackDraftSeen[key] = baseSeen;
              if (f._stackDraftNoBase) delete f._stackDraftNoBase[key];
            } else if (entry && entry.error) {
              // Codex #A15-5: 첫 조회 오류 상태에서 시작한 드래그는 시작 판이 없으므로 change 시 덮어쓰지 않고 재조회만 수행한다
              if (!f._stackDraftNoBase) f._stackDraftNoBase = {};
              f._stackDraftNoBase[key] = true;
            }
          }
          f._stackDraft[key] = true;
          if (Canvas && typeof Canvas.ensureMaskSessionForPreview === "function") {
            Canvas.ensureMaskSessionForPreview(p, cand);
          }
        }
        const valEl = $(`${id}-val`);
        if (valEl) {
          const n = f[key];
          valEl.textContent = (key === "bright" || key === "sat") && n > 0 ? `+${n}${suffix}` : `${n}${suffix}`;
        }
        if (key === "feather" || key.startsWith("fade")) {
          const m = $("fm-edge");
          const fadeSum = (f.fadeTop || 0) + (f.fadeBottom || 0) + (f.fadeLeft || 0) + (f.fadeRight || 0);
          if (m) m.textContent = fadeSum > 0 ? `${f.feather}px · 페이드` : `${f.feather}px`;
        }
        if (key === "opacity") {
          const m = $("fm-color");
          if (m) m.textContent = f.colorEnabled ? `${f.opacity}%` : "꺼짐";
        }
        Store.emit("filters");
      });
      // #C24-3 · #C24-5 · BL-67 ①: 마스크 필터 스택 슬라이더(페더·4면 페이드·불투명도)는 놓았을 때(change) 끌기 시작 at 과 함께 바꾼 칸만 1회 저장한다
      if (isMaskStackCtrl) {
        const releaseUnchangedDraft = (isBlur = false) => {
          const p = Store.primaryPatch();
          const cand = Store.currentCandidate(p);
          if (!p || !cand) {
            if (isBlur) pointerDownSeen = null;
            return;
          }
          const f = Store.getCandidateFilters(p, cand);
          if (!f || !f._stackDraft || !f._stackDraft[key]) {
            if (isBlur) pointerDownSeen = null;
            return;
          }
          if (!Api.can("v2_mask_stack")) {
            pointerDownSeen = null;
            delete f._stackDraft[key];
            if (f._stackDraftSeen) delete f._stackDraftSeen[key];
            if (Canvas && typeof Canvas.renderMaskPreview === "function") Canvas.renderMaskPreview();
            return;
          }
          const entry = Store.getMaskStackState(cand.key);
          const curAt = (entry && entry.loaded && entry.stack && typeof entry.stack.at === "string") ? entry.stack.at : "";
          const snapAt = (f._stackDraftSeen && typeof f._stackDraftSeen[key] === "string") ? f._stackDraftSeen[key] : null;
          // 드래그 중 다른 창이 저장해 stack.at 이 바뀌었으면 change 에서 409 를 내야 하므로 초안 스냅샷을 해제하지 않는다
          if (snapAt !== null && entry && entry.loaded && curAt !== snapAt) return;
          const savedVal = getSavedStackFieldValue(entry && entry.loaded ? entry.stack : null, key);
          if (savedVal !== null && Math.abs((Number(f[key]) || 0) - savedVal) < 0.05) {
            pointerDownSeen = null;
            delete f._stackDraft[key];
            if (f._stackDraftSeen) delete f._stackDraftSeen[key];
            if (Canvas && typeof Canvas.renderMaskPreview === "function") Canvas.renderMaskPreview();
          }
        };
        el.addEventListener("pointerup", () => releaseUnchangedDraft(false));
        el.addEventListener("blur", () => releaseUnchangedDraft(true));
        el.addEventListener("change", async (e) => {
          const p = Store.primaryPatch();
          const cand = Store.currentCandidate(p);
          const downSeen = pointerDownSeen;
          pointerDownSeen = null;
          if (!p || !cand) return;
          const f = Store.getCandidateFilters(p, cand);
          const snapSeen = (f && f._stackDraftSeen && typeof f._stackDraftSeen[key] === "string")
            ? f._stackDraftSeen[key]
            : (typeof downSeen === "string" ? downSeen : null);
          const hadNoBaseOnStart = !!(f && f._stackDraftNoBase && f._stackDraftNoBase[key]);
          if (f && f._stackDraft) delete f._stackDraft[key];
          if (f && f._stackDraftSeen) delete f._stackDraftSeen[key];
          if (f && f._stackDraftNoBase) delete f._stackDraftNoBase[key];
          if (!Api.can("v2_mask_stack") || !Store.isCandidatePicked(p, cand)) {
            if (Canvas && typeof Canvas.renderMaskPreview === "function") Canvas.renderMaskPreview();
            return;
          }
          // Codex #A15-5: 첫 조회 실패 등으로 드래그 시작 판(at)을 확보하지 못한 조작은
          // 최신 at 으로 바로 덮어쓰지 않고 재조회만 수행해 최신 서버 값을 화면에 먼저 반영한다
          const entryNow = Store.getMaskStackState(cand.key);
          if (snapSeen === null && (hadNoBaseOnStart || !entryNow || !entryNow.loaded || !!entryNow.error)) {
            await Store.loadMaskStack(p.id, cand.key, true);
            const afterEntry = Store.getMaskStackState(cand.key);
            if (afterEntry && afterEntry.loaded && !afterEntry.error) {
              Store.syncCandidateFiltersFromStack(p.id, cand.key, afterEntry.stack);
              Store.toast("최신 마스크 설정을 먼저 불러왔습니다 — 확인 후 다시 조절해 주세요.");
            } else {
              Store.toast((afterEntry && afterEntry.error) || "마스크 설정을 먼저 읽지 못해 저장을 중단했습니다.", "err");
            }
            Store.emit("filters");
            if (Canvas && typeof Canvas.renderMaskPreview === "function") Canvas.renderMaskPreview();
            return;
          }
          const payload = stackBuilder(Number(e.target.value));
          if (!payload) return;
          const reqBody = Object.assign({ op: "set" }, payload);
          if (snapSeen !== null) reqBody.seen = snapSeen;
          await Store.updateMaskStack(p.id, cand.key, reqBody);
        });
      }
    };
    bindFilter("rt-feather", "feather", "px", (v) => ({ edge: { feather: Math.max(0, Math.min(32, Math.round(v * 10) / 10)) } }));
    bindFilter("rt-fade-top", "fadeTop", "", (v) => ({ edge: { fade: { top: Math.max(0, Math.min(256, Math.round(v))) } } }));
    bindFilter("rt-fade-bottom", "fadeBottom", "", (v) => ({ edge: { fade: { bottom: Math.max(0, Math.min(256, Math.round(v))) } } }));
    bindFilter("rt-fade-left", "fadeLeft", "", (v) => ({ edge: { fade: { left: Math.max(0, Math.min(256, Math.round(v))) } } }));
    bindFilter("rt-fade-right", "fadeRight", "", (v) => ({ edge: { fade: { right: Math.max(0, Math.min(256, Math.round(v))) } } }));
    bindFilter("rt-dx", "dx");
    bindFilter("rt-dy", "dy");
    bindFilter("rt-scale", "scale");
    bindFilter("rt-rot", "rot");
    bindFilter("rt-opacity", "opacity", "%", (v) => ({ opacity: Math.max(0, Math.min(100, Math.round(v))) }));
    bindFilter("rt-bright", "bright");
    bindFilter("rt-sat", "sat");

    const btnResetTf = $("btn-rt-reset-tf");
    if (btnResetTf) btnResetTf.addEventListener("click", () => {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (!p || !cand || !Store.isCandidatePicked(p, cand)) return;
      const f = Store.getCandidateFilters(p, cand);
      f.dx = 0; f.dy = 0; f.scale = 100; f.rot = 0;
      Store.markTransformDraftTouched(p, cand, ["dx", "dy", "scale", "rot"]);
      Store.emit("filters");
      renderInspector();
    });
    const btnApplyTf = $("btn-rt-apply-tf");
    let applyTfBusy = false;
    if (btnApplyTf) btnApplyTf.addEventListener("click", async () => {
      if (applyTfBusy) return;
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (!p || !cand) return;
      if (!Store.isCandidatePicked(p, cand)) {
        Store.toast("먼저 ★ 채택한 후보에서만 변형을 저장할 수 있습니다.", "err");
        return;
      }
      const f = Store.getCandidateFilters(p, cand);
      const reqRoot = Store.state.root;
      let sentSeen = null;
      applyTfBusy = true;
      try {
        let prev = null;
        if (Store.state.mask && Store.state.mask.key === cand.key) {
          // BL-27: 열린 세션의 adjust 가 null 로 초기화된 경우에도 그대로 빈 값(seen="")으로 사용한다
          prev = Store.state.mask.adjust || {};
        } else {
          // BL-42 ① · Codex #1: 무세션 상태에서 이미 화면에 표시된 캐시(판 B)가 있으면 직전 GET 으로
          // 타 창의 후속 수정(판 C)을 받아 덮어쓰지 않고 캐시 기준(판 B)으로 충돌을 감지한다
          const cached = Store.getMaskStackState(cand.key);
          if (cached && (cached.loaded || cached.adjustLoaded)) {
            prev = cached.adjust || {};
          } else {
            const info = await Api.getMask(reqRoot, cand.key);
            if (Store.state.root !== reqRoot) return;
            prev = (info && info.adjust) || {};
          }
        }
        prev = prev || {};
        // BL-23 · BL-37 ② · BL-42 ① · BL-51 ②:
        // 변형 축을 처음 고친 시점의 adjust.at 과 기준 값(_adjustBase)을 함께 써서 다른 창의 변형을 충돌 없이 덮거나
        // 늦은 GET mask 응답의 옛 값으로 안 고친 축을 덮는 일을 차단한다.
        // 특히 첫 조회 실패 뒤 GET mask 지연 중 다른 창 X 저장 + 이 창 Y 수정으로 _adjustSeenAt/_adjustBase 가
        // 잡힌 경우, unpinned 충돌 비교 대상(compareAdj)도 반드시 전송할 seen 과 동일한 판(base)을 사용해
        // prev 와 seen 판 불일치로 다른 창의 X 를 409·확인 없이 덮어쓰는 틈새를 차단한다.
        const hasPinnedSeen = typeof f._adjustSeenAt === "string";
        const hasPinnedBase = !!(hasPinnedSeen && f._adjustBase && typeof f._adjustBase === "object");
        if (hasPinnedSeen && !hasPinnedBase && typeof prev.at === "string" && prev.at !== f._adjustSeenAt) {
          Store.toast("다른 창에서 변형이 변경되어 최신 값을 다시 불러옵니다 — 확인 후 다시 적용해 주세요.", "err");
          Store.loadMaskStack(p.id, cand.key, true).then(() => renderInspector()).catch(() => {});
          return;
        }
        let base = hasPinnedBase ? f._adjustBase : prev;
        if (!hasPinnedSeen) {
          // GET mask 대기 중 세션/캐시가 더 최신 판으로 로드되었고 prev.at 이 비어 있으면 그 판을 단일 기준으로 맞춘다
          const latestEntry = Store.getMaskStackState(cand.key);
          const liveAdj = (Store.state.mask && Store.state.mask.key === cand.key)
            ? Store.state.mask.adjust
            : ((latestEntry && (latestEntry.loaded || latestEntry.adjustLoaded)) ? latestEntry.adjust : null);
          if ((!base || !base.at) && liveAdj && typeof liveAdj.at === "string" && liveAdj.at) {
            base = liveAdj;
          }
        }
        base = base || {};
        const seen = hasPinnedSeen ? f._adjustSeenAt : (base.at || "");
        sentSeen = seen;
        const compareAdj = base;
        // #C24-4 · #C24-5 (D614 · §10.3-4·5):
        //   ① 전체 페더는 mask/stack edge.feather 로 가므로 mask/adjust 의 blur 는 기준 판의 blur 를 그대로 돌려보낸다.
        //   ② 변형 눈 끄기(transformEnabled=false)는 mask/stack off:["transform"] 으로 다루므로,
        //      변형 저장 시 0 / 1.0 으로 값을 덮어쓰지 않고 사용자가 입력한 축(_touched)만 전송한다.
        const touched = f._touched || {};
        const dxChanged = !!touched.dx;
        const dyChanged = !!touched.dy;
        const rotChanged = !!touched.rot;
        const scaleChanged = !!touched.scale;
        const scaleVal = Math.max(0.1, Math.min(4.0, (Number(f.scale) || 100) / 100));

        const blurVal = typeof base.blur === "number" ? base.blur : 0;
        const dxVal = dxChanged ? Number(f.dx || 0) : (typeof base.dx === "number" ? base.dx : 0);
        const dyVal = dyChanged ? Number(f.dy || 0) : (typeof base.dy === "number" ? base.dy : 0);
        const rotVal = rotChanged ? Number(f.rot || 0) : (typeof base.rot === "number" ? base.rot : 0);
        const sxVal = scaleChanged ? scaleVal : (typeof base.sx === "number" ? base.sx : 1.0);
        const syVal = scaleChanged ? scaleVal : (typeof base.sy === "number" ? base.sy : 1.0);

        // BL-48 · BL-51 ②: 첫 GET mask 완료 전에 편집한 축(_unpinnedAxes)이 남아 있는 상태에서
        // 전송할 seen 과 동일한 서버 판(compareAdj)에 이미 저장된 변형(compareAdj.at)이 있고 해당 축이 서버 값과 다르면,
        // 나중에 다른 축을 편집해 _adjustSeenAt 이 잡혔더라도 경고 없이 덮어쓰지 않고 공용 확인 상자로 묻는다
        const unpinned = f._unpinnedAxes || null;
        if (unpinned && compareAdj && typeof compareAdj.at === "string" && compareAdj.at) {
          const prevDx = typeof compareAdj.dx === "number" ? compareAdj.dx : 0;
          const prevDy = typeof compareAdj.dy === "number" ? compareAdj.dy : 0;
          const prevRot = typeof compareAdj.rot === "number" ? compareAdj.rot : 0;
          const prevSx = typeof compareAdj.sx === "number" ? compareAdj.sx : 1.0;
          const prevSy = typeof compareAdj.sy === "number" ? compareAdj.sy : 1.0;
          const conflictAxes = [];
          if (unpinned.dx && dxChanged && dxVal !== prevDx) conflictAxes.push(`X(서버 ${prevDx} → 입력 ${dxVal})`);
          if (unpinned.dy && dyChanged && dyVal !== prevDy) conflictAxes.push(`Y(서버 ${prevDy} → 입력 ${dyVal})`);
          if (unpinned.rot && rotChanged && rotVal !== prevRot) conflictAxes.push(`회전(서버 ${prevRot}° → 입력 ${rotVal}°)`);
          if (unpinned.scale && scaleChanged && (Math.abs(sxVal - prevSx) > 0.001 || Math.abs(syVal - prevSy) > 0.001)) {
            conflictAxes.push(`크기(서버 ${Math.round(prevSx * 100)}% → 입력 ${Math.round(sxVal * 100)}%)`);
          }
          if (conflictAxes.length > 0) {
            // BL-48 · Codex #2: 닫기/Esc/타 대화상자 잠금 실패("cancel")와 명시적 "서버 값 받기"("reload")를 구분해,
            // 확인 상자가 열리지 못했을 때 사용자의 변형 초안을 실수로 폐기하지 않는다
            const choice = await Data.askDialogChoice(
              `초기 변형 정보를 불러오기 전에 편집한 값이 있습니다.\n서버에 이미 저장된 변형과 다릅니다: ${conflictAxes.join(", ")}\n\n지금 입력한 값으로 덮어쓸까요?`,
              [
                { id: "apply", label: "입력값으로 덮어쓰기", danger: true },
                { id: "reload", label: "서버 값 받기" },
                { id: "cancel", label: "닫기(초안 유지)" },
              ],
              { title: "기존 서버 변형 덮어쓰기 확인", cancelId: "cancel", focusId: "cancel" }
            );
            if (Store.state.root !== reqRoot) return;
            if (choice === "reload") {
              Store.syncCandidateFiltersFromAdjust(p.id, cand.key, compareAdj, true);
              Store.loadMaskStack(p.id, cand.key, true).catch(() => {});
              Store.emit("filters");
              renderInspector();
              Store.toast("서버의 최신 변형 값으로 맞췄습니다.", "ok");
              return;
            }
            if (choice !== "apply") {
              return;
            }
          }
        }

        // #C18-6②: 서버 응답을 기다리는 사이 사용자가 만진 축은 응답으로 덮지 않도록 전송 직전 UI 값을 기록한다
        const sentSnapshot = {
          dx: f.dx,
          dy: f.dy,
          rot: f.rot,
          scale: f.scale,
        };

        const res = await Api.adjustMask(reqRoot, {
          key: cand.key,
          op: "set",
          seen,
          blur: blurVal,
          invert: !!base.invert,
          dx: dxVal,
          dy: dyVal,
          rot: rotVal,
          sx: sxVal,
          sy: syVal,
          flip_h: !!base.flip_h,
          flip_v: !!base.flip_v,
        });
        if (Store.state.root !== reqRoot) return;
        // Codex #1: _unpinnedAxes 전체 삭제 대신 아래 syncCandidateFiltersFromAdjust 가 전송 후 안 바뀐 축만 축별로 해제해
        // 전송 대기 중 사용자가 새로 고친 축의 덮어쓰기 확인 보호를 유지한다
        const appliedAdj = (res && res.adjust && typeof res.adjust === "object")
          ? res.adjust
          : { blur: blurVal, dx: dxVal, dy: dyVal, rot: rotVal, sx: sxVal, sy: syVal };
        // Codex #4 · BL-47: 캐시 판 번호 판정(applyMaskAdjustResult)과 저장 완료 축 해제(syncCandidateFiltersFromAdjust)를 분리한다.
        // 이미 더 최신 GET 응답이 캐시에 반영돼 POST 응답을 버리더라도, 전송 뒤 안 바뀐 축의 _touched 는 해제하고 표시는 최신 캐시 값에 맞춘다.
        const appliedFresh = (res && ("adjust" in res))
          ? Store.applyMaskAdjustResult(cand.key, res.adjust || null, res.rev)
          : true;
        let syncAdj = appliedAdj;
        if (!appliedFresh) {
          const latestEntry = Store.getMaskStackState(cand.key);
          const latestAdj = (Store.state.mask && Store.state.mask.key === cand.key)
            ? Store.state.mask.adjust
            : (latestEntry ? latestEntry.adjust : null);
          syncAdj = (latestAdj && typeof latestAdj === "object")
            ? latestAdj
            : { dx: 0, dy: 0, rot: 0, sx: 1, sy: 1, blur: 0 };
        }
        // #C15-6 · #C18-6② · BL-47: 보낼 때의 값과 같은 축만 저장 완료로 보고 _touched 를 해제하며 최신 값에 맞춘다
        Store.syncCandidateFiltersFromAdjust(p.id, cand.key, syncAdj, sentSnapshot);
        Store.emit("filters");
        renderInspector();
        Store.toast("후보정 변형을 서버에 적용했습니다.", "ok");
        await Store.refreshAll(true);
        if (Store.state.mask && Store.state.mask.key === cand.key && !Store.state.mask.dirty) {
          await Store.openMaskSession(cand.key, { forceReopen: true, onlyIfClean: true });
        } else if (Api.can("v2_mask_stack")) {
          await Store.loadMaskStack(p.id, cand.key, true);
        }
      } catch (err) {
        Store.toast(`변형 적용 실패: ${err.message}`, "err");
        if (err && err.status === 409) {
          // BL-43: [지우기] 등과 연타해 더 새 기준(_adjustSeenAt)이 이미 고정된 경우,
          // 늦게 온 옛 요청의 409 처리가 새 기준을 지우지 않도록 보낸 seen 과 같을 때만 초기화한다
          if (sentSeen !== null && f._adjustSeenAt === sentSeen) {
            delete f._adjustSeenAt;
            delete f._adjustBase;
          }
          Store.loadMaskStack(p.id, cand.key, true).then(() => renderInspector()).catch(() => {});
        }
      } finally {
        applyTfBusy = false;
      }
    });

    // BL-20 · BL-37 ①: 구 판 전체 페더가 저장해 둔 잔여 후보 블러(adjust.blur > 0)를 0으로 지운다(변형 값은 그대로 유지)
    const btnClearBlur = $("btn-rt-clear-blur");
    let clearBlurBusy = false;
    if (btnClearBlur) btnClearBlur.addEventListener("click", async () => {
      if (clearBlurBusy) return;
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      if (!p || !cand || !Store.isCandidatePicked(p, cand)) return;
      clearBlurBusy = true;
      btnClearBlur.disabled = true;
      const reqRoot = Store.state.root;
      try {
        let prev = null;
        if (Store.state.mask && Store.state.mask.key === cand.key) {
          prev = Store.state.mask.adjust || {};
        } else {
          const info = await Api.getMask(reqRoot, cand.key);
          prev = (info && info.adjust) || {};
        }
        prev = prev || {};
        const seen = prev.at || "";
        const res = await Api.adjustMask(reqRoot, {
          key: cand.key,
          op: "set",
          seen,
          blur: 0,
          invert: !!prev.invert,
          dx: typeof prev.dx === "number" ? prev.dx : 0,
          dy: typeof prev.dy === "number" ? prev.dy : 0,
          rot: typeof prev.rot === "number" ? prev.rot : 0,
          sx: typeof prev.sx === "number" ? prev.sx : 1.0,
          sy: typeof prev.sy === "number" ? prev.sy : 1.0,
          flip_h: !!prev.flip_h,
          flip_v: !!prev.flip_v,
        });
        if (Store.state.root !== reqRoot) return;
        if (res && ("adjust" in res)) {
          Store.applyMaskAdjustResult(cand.key, res.adjust || null, res.rev);
        }
        const f = Store.getCandidateFilters(p, cand);
        // BL-37 ①: 보낸 seen 이 초안에 고정해 둔 _adjustSeenAt 과 일치할 때만 새 at 과 기준 스냅샷을 갱신한다
        // (다른 창이 변형을 저장해 seen !== _adjustSeenAt 이면 고정 seen 을 유지해 이어지는 변형 저장이 409 충돌을 감지하게 한다)
        if (typeof f._adjustSeenAt === "string" && seen === f._adjustSeenAt
            && res && res.adjust && typeof res.adjust.at === "string") {
          f._adjustSeenAt = res.adjust.at;
          f._adjustBase = Store.snapshotAdjustBase(res.adjust);
        }
        Store.emit("filters");
        renderInspector();
        Store.toast("잔여 후보 블러를 0으로 지웠습니다.", "ok");
        await Store.refreshAll(true);
        if (Store.state.mask && Store.state.mask.key === cand.key && !Store.state.mask.dirty) {
          await Store.openMaskSession(cand.key, { forceReopen: true, onlyIfClean: true });
        } else if (Store.state.mask && Store.state.mask.key === cand.key && Store.state.mask.dirty) {
          // BL-40: 미저장 브러시 획이 남아 있는 상태에서도 잔여 블러 제거 결과를 반영한 새 patch 레이어만 비파괴 재적재한다
          await Store.loadMaskStack(p.id, cand.key, true, { forceReloadLayers: true });
        } else {
          await Store.loadMaskStack(p.id, cand.key, true);
        }
      } catch (err) {
        Store.toast(`후보 블러 지우기 실패: ${err.message}`, "err");
        if (err && err.status === 409) {
          Store.loadMaskStack(p.id, cand.key, true).then(() => renderInspector()).catch(() => {});
        }
      } finally {
        clearBlurBusy = false;
        btnClearBlur.disabled = false;
        renderInspector();
      }
    });

    // ── Forge 후처리 도구 이벤트 (#C24 8~17 · DPSubmit.submitPaid("postprocess", ...) 경로만 사용) ──
    const currentSinglePostKey = () => {
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      const keys = collectPostprocessKeys(p, cand);
      return keys.length === 1 ? keys[0] : null;
    };

    const btnPpRetry = $("btn-pp-retry");
    if (btnPpRetry) btnPpRetry.addEventListener("click", () => Store.loadPostprocess(true));

    const btnPpToggle = $("btn-pp-toggle");
    if (btnPpToggle) btnPpToggle.addEventListener("click", async () => {
      const key = currentSinglePostKey();
      if (!key) return;
      const row = Store.getPostprocessCand(key);
      if (!row || !row.post) return;
      await Store.setPostprocessState(key, row.post.on ? "off" : "on");
    });

    const btnPpUndo = $("btn-pp-undo");
    if (btnPpUndo) btnPpUndo.addEventListener("click", async () => {
      const key = currentSinglePostKey();
      if (!key) return;
      await Store.setPostprocessState(key, "undo");
    });

    const btnPpReset = $("btn-pp-reset");
    if (btnPpReset) btnPpReset.addEventListener("click", async () => {
      const key = currentSinglePostKey();
      if (!key) return;
      await Store.setPostprocessState(key, "reset");
    });

    const btnPpCompare = $("btn-pp-compare");
    if (btnPpCompare) btnPpCompare.addEventListener("click", () => {
      const key = currentSinglePostKey();
      if (!key) return;
      const row = Store.getPostprocessCand(key);
      if (!row || !row.post || !row.post.url) return;
      if (window.DPV2Overlays && typeof window.DPV2Overlays.openCompareOverlay === "function") {
        window.DPV2Overlays.openCompareOverlay(key, {
          mode: "postprocess",
          patchId: row.crop_id || "",
          postUrl: row.post.url,
          postLabel: row.post.label || row.post.tool || "후보정",
          tool: row.post.tool || "",
        });
      }
    });

    const ppUpModel = $("pp-upscale-model");
    if (ppUpModel) ppUpModel.addEventListener("change", (e) => {
      ppUi.model = String(e.target.value || "");
      renderInspector();
    });

    const ppUpScale = $("pp-upscale-scale");
    if (ppUpScale) ppUpScale.addEventListener("change", (e) => {
      const n = Number(e.target.value);
      if (Number.isFinite(n) && n > 0) ppUi.scale = n;
      renderInspector();
    });

    const ppBgOff = $("pp-bg-offset");
    if (ppBgOff) ppBgOff.addEventListener("input", (e) => {
      const n = Math.round(Number(e.target.value));
      if (Number.isFinite(n)) ppUi.maskOffset = n;
      const vEl = $("pp-bg-offset-val");
      if (vEl) vEl.textContent = ppUi.maskOffset > 0 ? `+${ppUi.maskOffset}` : String(ppUi.maskOffset);
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      renderPostprocessSection(p, cand, !!(p && cand && Store.isCandidatePicked(p, cand)));
    });

    const ppBgBlur = $("pp-bg-blur");
    if (ppBgBlur) ppBgBlur.addEventListener("input", (e) => {
      const n = Math.round(Number(e.target.value));
      if (Number.isFinite(n)) ppUi.maskBlur = n;
      const vEl = $("pp-bg-blur-val");
      if (vEl) vEl.textContent = String(ppUi.maskBlur);
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      renderPostprocessSection(p, cand, !!(p && cand && Store.isCandidatePicked(p, cand)));
    });

    document.querySelectorAll("#pp-bg-preview-seg [data-pp-bg]").forEach((b) => {
      b.addEventListener("click", () => {
        Store.setPostBgPreviewMode(b.dataset.ppBg);
      });
    });

    const btnToolUp = $("btn-tool-upscale");
    if (btnToolUp) btnToolUp.addEventListener("click", async () => {
      if (!Api.can("v2_postprocess")) return;
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      const keys = collectPostprocessKeys(p, cand);
      if (!keys.length) {
        Store.toast("먼저 ★ 채택된 후보를 선택해 주세요.", "err");
        return;
      }
      await Store.runPostprocess({
        tool: "upscale",
        keys,
        model: ppUi.model || undefined,
        scale: Number(ppUi.scale),
      });
    });

    const btnToolBg = $("btn-tool-bgremove");
    if (btnToolBg) btnToolBg.addEventListener("click", async () => {
      if (!Api.can("v2_postprocess")) return;
      const p = Store.primaryPatch();
      const cand = Store.currentCandidate(p);
      const keys = collectPostprocessKeys(p, cand);
      if (!keys.length) {
        Store.toast("먼저 ★ 채택된 후보를 선택해 주세요.", "err");
        return;
      }
      await Store.runPostprocess({
        tool: "bg_removal",
        keys,
        opts: {
          mask_offset: Math.round(Number(ppUi.maskOffset)),
          mask_blur: Math.round(Number(ppUi.maskBlur)),
        },
      });
    });

    // 실행 도크 버튼
    const btnRun = $("btn-run-selected");
    if (btnRun) btnRun.addEventListener("click", () => runSelectedGeneration(false));
    const btnReloadPlan = $("btn-reload-plan");
    if (btnReloadPlan) btnReloadPlan.addEventListener("click", () => reloadPlanManually());
    const btnRetryFailed = $("btn-retry-failed");
    if (btnRetryFailed) btnRetryFailed.addEventListener("click", () => {
      const failedTargets = Store.selectedPatches().filter((p) => (
        Array.isArray(p.failures) && p.failures.some((x) => x && typeof x === "object")
      ));
      return retryFailedForPatches(failedTargets);
    });
    const btnApplyFree = $("btn-apply-free");
    if (btnApplyFree) btnApplyFree.addEventListener("click", async () => {
      if (Store.state.runFlowBusy || Store.state.assistBusy || Store.state.cropGenBusy || Store.state.pipelineSettingsBusy || Store.state.freeApplyBusy || getStyleBusyInfo().busy) return;
      const ap = await runGuardedFreeApply(Store.state.root, {
        statusToast: "무료 반영 작업을 실행 중입니다…",
      });
      if (ap && ap.ok) {
        Store.toast("합성 반영을 완료했습니다.", "ok");
      }
    });
    const btnCancel = $("btn-cancel-run");
    if (btnCancel) btnCancel.addEventListener("click", async () => {
      const ok = await Data.askDialogConfirm(
        "새 호출을 멈춥니다. 이미 요청한 것은 끝까지 받습니다. 계속할까요?",
        { ok: "멈추기", cancel: "취소", danger: true }
      );
      if (!ok) return;
      try {
        const res = await Api.drainRun(Store.state.root);
        if (res && res.drain) {
          Store.toast("새 호출을 멈춥니다. 이미 요청한 것은 끝까지 받습니다.", "ok");
        } else {
          Store.toast("진행 중인 생성이 없습니다.");
        }
        await Store.refreshAll(true);
      } catch (err) {
        Store.toast(`중단 요청 실패: ${err.message}`, "err");
      }
    });

    // 팝오버 바깥 클릭 닫기
    document.addEventListener("click", (e) => {
      const pop = $("model-popover");
      if (pop && !pop.classList.contains("hidden") && !pop.contains(e.target)
          && !e.target.closest("#btn-model-dropdown") && !e.target.closest("#fb-model-btn")) {
        pop.classList.add("hidden");
      }
      const rpop = $("ref-role-popover");
      if (rpop && !rpop.classList.contains("hidden") && !rpop.contains(e.target)
          && !e.target.closest(".ref-role-pill-btn") && !e.target.closest(".inline-role-btn")) {
        closeRefRolePopover();
      }
      const gpop = $("ref-group-apply-popover");
      if (gpop && !gpop.classList.contains("hidden") && !gpop.contains(e.target)
          && !e.target.closest(".rg-apply-menu-btn")) {
        closeGroupApplyPopover();
      }
    });
    window.addEventListener("resize", () => {
      closeRefRolePopover();
      closeGroupApplyPopover();
    });
    document.addEventListener("scroll", (e) => {
      const rpop = $("ref-role-popover");
      if (rpop && !rpop.classList.contains("hidden") && Date.now() - refRolePopoverOpenedAt >= 300
          && !rpop.contains(e.target)
          && refRolePopoverAnchor && e.target && typeof e.target.contains === "function" && e.target.contains(refRolePopoverAnchor)) {
        closeRefRolePopover();
      }
      const gpop = $("ref-group-apply-popover");
      if (gpop && !gpop.classList.contains("hidden") && Date.now() - groupApplyPopoverOpenedAt >= 300
          && !gpop.contains(e.target)
          && groupApplyPopoverAnchor && e.target && typeof e.target.contains === "function" && e.target.contains(groupApplyPopoverAnchor)) {
        closeGroupApplyPopover();
      }
    }, true);

    Store.subscribe((reason) => {
      if (reason === "state" || reason === "selection" || reason === "base-image-loaded") {
        renderPatchList();
        renderRefVault();
        renderInspector();
        renderRunDock();
      } else if (reason === "prefs" || reason === "mask-stack" || reason === "postprocess") {
        if (reason === "prefs") renderPatchList();
        renderInspector();
        if (reason === "postprocess") renderRunDock();
      } else if (reason === "tool" || reason === "mask-view" || reason === "mask-undo" || reason === "mask") {
        if (Canvas && typeof Canvas.syncToolButtons === "function") Canvas.syncToolButtons();
        if (Canvas && typeof Canvas.syncMaskViewButtons === "function") Canvas.syncMaskViewButtons();
        if (Canvas && typeof Canvas.syncMaskUndoButtons === "function") Canvas.syncMaskUndoButtons();
      } else if (reason === "style") {
        // Wave 1-B: 백그라운드 loadStyle(emit("style")) 시 화풍 바·영역 화풍 줄·추출 버튼 상태만 부분 갱신해
        // 열려 있는 역할 팝오버(#ref-role-popover)와 연결 목록 DOM 이 불필요하게 닫히지 않도록 보호한다
        renderProjectStyleCard();
        const ps = Store.state.projectStyle || {};
        const styleBusy = !!(ps.saving || ps.describing);
        if (typeof document.querySelectorAll === "function") {
          document.querySelectorAll(".ref-card-extract-btn").forEach((btn) => {
            btn.disabled = styleBusy || isRefWriteLocked();
          });
        }
        const patch = Store.primaryPatch();
        const selList = Store.selectedPatches();
        const isMulti = selList.length > 1;
        const specLocked = !!(Store.state.runFlowBusy || Store.state.assistBusy);
        renderPatchStyleRow(patch, selList, isMulti, specLocked);
        // BL-60 ①: 화풍 추출·저장 시작/종료(emit("style")) 시 하단 생성 버튼·AI 작성 버튼·실패 재시도 버튼 잠금 상태를 즉시 동기화한다
        renderRunDock();
        const aiDraftBtn = $("btn-ai-draft");
        if (aiDraftBtn) {
          aiDraftBtn.disabled = specLocked || !!Store.state.cropGenBusy || !!Store.state.pipelineSettingsBusy || !!Store.state.freeApplyBusy || styleBusy;
        }
        const btnRetry = $("btn-retry-failed");
        if (btnRetry) {
          const lock = getRunRetryLockReason();
          const hasFailures = selList.some((p) => Array.isArray(p.failures) && p.failures.some((x) => x && typeof x === "object"));
          btnRetry.disabled = lock.locked || !hasFailures;
          if (lock.locked) btnRetry.title = lock.msg;
        }
      } else if (reason === "filters") {
        // 캔버스 회전 손잡이 등으로 후보정 값이 바뀔 때 포커스를 깨지 않고 숫자 입력만 동기화한다
        const p = Store.primaryPatch();
        const cand = Store.currentCandidate(p);
        if (p && cand) {
          const f = Store.getCandidateFilters(p, cand);
          const rotEl = $("rt-rot");
          if (rotEl && document.activeElement !== rotEl) rotEl.value = String(f.rot);
          setFilterCardUI("transform", f.transformEnabled, f.transformEnabled ? "" : "꺼짐");
        }
      }
    });
  }

  return {
    setActiveTab,
    renderPatchList,
    renderRefVault,
    renderRefLimitBanner,
    renderPlanRetryBanner,
    reloadPlanManually,
    renderRunFailureCard,
    renderProjectStyleCard,
    renderInspector,
    renderRunDock,
    openModelPopover,
    openRefRolePopover,
    closeRefRolePopover,
    openGroupApplyPopover,
    closeGroupApplyPopover,
    changeRefRole,
    toggleSendAllForPatches,
    triggerExtractProjectStyle,
    hasUnsavedProjectStyleDraft,
    saveStyleFromEditor,
    toggleProjectStyleActive,
    clearProjectStyle,
    toggleUseProjectStyleForPatches,
    setMainRefForPatch,
    linkRefToPatches,
    unlinkRefFromPatch,
    holdLinkedRefForPatch,
    holdPoolFileUi,
    deletePoolFileUi,
    applyGroupToSelectedUi,
    undoLastGroupApplyUi,
    deleteGroupUi,
    insertSubjectIntoInstruction,
    checkRetryCropsMismatch,
    runAssistForSelection,
    runSelectedGeneration,
    retryFailedForPatches,
    bindEvents,
  };
})();
