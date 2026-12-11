// BMK Design Patch Studio v2 — 중앙 상태 저장소 · 설정 동기화 · 선택/해제 · 멀티선택 · 히스토리 · 가시성 인식 폴링.
"use strict";

window.DPV2Store = (() => {
  const Data = window.DPV2Data;
  const Api = window.DPV2Api;
  const PREF_KEY = "bmk-dp-v2-prefs";
  const POLL_MS = 2500; // 계약 §7.3 C3: v1(2000ms)보다 길거나 같고, 탭이 숨으면 중단
  const MAX_HISTORY = 40;

  const DEFAULT_PREFS = {
    themeId: "graphite",
    pointColor: "lime",
    uiScale: 100,
    layoutPreset: "standard",
    focusDimAlpha: 36,
    forgeThemeSync: true,
    showAutoCrop: false,
    snapGrid: true,
    snapStep: 128,
    snapRatio: true,
    historyPanel: { mode: "floating", x: null, y: null, w: 300, h: 420 },
    modelPopoverSize: { w: 640, h: 490 },
    home: { pinnedIds: [], viewMode: "grid", sortBy: "recent" },
  };

  const listeners = new Set();

  function defaultProjectStyle() {
    return {
      loaded: false,
      attemptedOnce: false,
      loading: false,
      saving: false,
      describing: false,
      describingFile: "",
      seen: "null",
      lastLoadedSeen: null,
      active: false,
      style_note_en: "",
      summary_ko: "",
      source: null,      // "vlm" | "manual" | null
      ref_file: null,
      stale_ref: false,
      written_at: null,
      error: null,
    };
  }

  const state = {
    root: "",
    projects: [],
    archivedProjects: [],
    archivedCount: 0,
    S: null,         // GET /state
    L: null,         // GET /layout
    R: null,         // GET /refs
    sheets: [],      // GET /refs/sheets
    P: null,         // GET /pipeline
    CG: null,        // GET /crop_gen (V2-B #C19)
    cropGenById: new Map(),
    cropGenSeen: null,
    cropGenError: null,
    cropGenNeedsManualRetry: false,
    cropGenBusy: false,
    pipelineSettingsBusy: false,
    lastExportIncludeBaseByRoot: new Map(), // root -> true | false (KV-1 묶음 A: 직전 내보내기의 베이스 포함 여부)
    plan: null,      // GET /pipeline/plan
    planBusyRetry: false, // 직전 GET /pipeline/plan 이 busy/오류 여서 자동 재조회가 필요함
    planBusyRetryCount: 0, // BL-53 ①: 연속 자동 재조회 횟수 (MAX_PLAN_BUSY_RETRIES 상한)
    planBusyRetryExhausted: false, // BL-55 ①: 자동 재조회 상한 도달 → 수동 [계획 다시 읽기] 표지 노출
    planBusyRetryError: "", // BL-55 ①: 최근 계획 조회 지연/오류 메시지
    planReloadBusy: false, // BL-55 ①: 수동 [계획 다시 읽기] 진행 중
    progress: null,  // GET /pipeline/progress
    seams: null,     // GET /seams
    seamsByCrop: new Map(),
    mask: null,      // 활성 마스크 편집 세션
    maskStackByKey: new Map(), // candKey -> { loaded, loading, saving, error, stack, final, adjust, rect, composite_sig, rev }
    maskStackBusy: false,
    postprocess: {
      loaded: false,
      loading: false,
      error: null,
      rev: null,
      tools: null,
      limits: { per_request: 8 },
      candsByKey: new Map(),
      running: null,
      busy: false,
      submitting: false,
      waitingPromptId: null,
      bgPreviewBg: "checker", // checker | light | dark (화면 전용 — 서버 미전송)
      feedbackByKey: new Map(), // candKey -> { failed: [], warnings: [], blocked: "" }
    },
    selectedIds: new Set(),
    primaryId: null,
    lastClickedId: null,
    initialSelectionDone: false,     // 최초 로드 1회만 자동 선택 (이후 선택 해제 시 강제 재선택 금지)
    runUncheckedIds: new Set(),      // 생성 대상에서 명시적으로 체크 해제한 crop_id 집합
    selectedTargetByCrop: new Map(), // crop_id -> target.key (다중 타깃 A/B/C 지원)
    selectedCandByTarget: new Map(), // target.key -> cand.key
    rightTab: "instruct",            // instruct | compare | retouch
    tool: "select",                  // select | rect | brush | eraser | soften | pan
    brushPrefs: {
      size: 48,
      hard: 0.65,
      flow: 1,
    },
    viewFlags: {
      beforeHeld: false,
      splitOn: false,
      splitRatio: 0.5,
      guidesOn: true,
      seamsOn: false,
      maskViewMode: "composite",     // composite | red | checker | bw
      maskOrigHeld: false,           // W 홀드: 이 패치만 뺀 원본 보기
      maskOrigPinned: false,         // 원본 보기 버튼 고정 토글
      maskShowBase: false,           // Q: 처음 기준 마스크와 비교
      maskDiff: false,               // D: 패치와 원본 아래층 색 차이
    },
    prefs: Object.assign({}, DEFAULT_PREFS, {
      historyPanel: Object.assign({}, DEFAULT_PREFS.historyPanel),
      modelPopoverSize: Object.assign({}, DEFAULT_PREFS.modelPopoverSize),
      home: { pinnedIds: [], viewMode: "grid", sortBy: "recent" },
    }),
    patchMeta: new Map(),
    history: [],
    histIndex: -1,
    assistBusy: false,
    runFlowBusy: false,
    freeApplyBusy: false,
    refWriteBusy: false,
    vaultRoleFilter: "all", // all | design | style | pose_guide | groups (Wave 1-A · 1-C)
    refGroups: [],          // Wave 1-C (#C100): GET /refs groups[] 정규화 보관
    lastGroupApplyUndo: null, // Wave 1-C (D740 ③ · §14.2 5절): 최근 그룹 적용 1건 되돌리기 스냅샷
    projectStyle: defaultProjectStyle(), // Wave 1-B (#C99 · D728-D735 · D745)
    pickBusyKeys: new Set(),
    syncState: "idle", // idle | syncing | err
    syncMsg: "준비 중",
    pollTimer: null,
    polling: false,
    layoutQueue: Promise.resolve(),
  };

  function emit(reason = "update") {
    for (const fn of listeners) {
      try { fn(reason, state); } catch (e) { console.error("v2 store listener error:", e); }
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // ── 토스트 알림 (선택적 액션 버튼 지원) ──
  function toast(message, kind = "", action = null) {
    const host = document.getElementById("toast-host");
    if (!host) return;
    const item = Data.el("div", { className: `toast-item ${kind}`.trim() },
      Data.el("span", { text: message }),
    );
    if (action && action.label && typeof action.onClick === "function") {
      const btnAttrs = {
        type: "button",
        text: action.label,
        onClick: () => {
          if (action.onClick() !== false) item.remove();
        },
      };
      if (action.dataset && typeof action.dataset === "object") btnAttrs.dataset = action.dataset;
      item.append(Data.el("button", btnAttrs));
    }
    host.append(item);
    const ttl = action ? 7500 : (kind === "err" ? 5400 : 3400);
    setTimeout(() => { if (item.parentNode) item.remove(); }, ttl);
    return item;
  }

  // ── 설정 불러오기 · 저장 · DOM 적용 ──
  const PREFS_CHANNEL_NAME = "bmk-dp-v2-prefs";
  let syncedPrefsDelta = {};
  let prefsChannel = null;

  function currentAccountTag() {
    return String((window.DPEnv && window.DPEnv.account && window.DPEnv.account.tag) || "");
  }

  function mergePrefsObjects(base, patch) {
    const out = Object.assign({}, base && typeof base === "object" ? base : {});
    if (!patch || typeof patch !== "object") return out;
    for (const [k, v] of Object.entries(patch)) {
      if ((k === "historyPanel" || k === "home") && v && typeof v === "object" && !Array.isArray(v)) {
        out[k] = Object.assign({}, out[k] && typeof out[k] === "object" ? out[k] : {}, v);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function ensurePrefsSyncChannel() {
    if (prefsChannel || typeof BroadcastChannel !== "function") return prefsChannel;
    try {
      prefsChannel = new BroadcastChannel(PREFS_CHANNEL_NAME);
      prefsChannel.onmessage = (ev) => {
        const msg = ev && ev.data;
        if (!msg || typeof msg !== "object" || !msg.patch || typeof msg.patch !== "object") return;
        // 서버 모드에서 계정 태그가 다르면 다른 계정의 설정을 섞지 않는다
        if (String(msg.accountTag || "") !== currentAccountTag()) return;
        syncedPrefsDelta = mergePrefsObjects(syncedPrefsDelta, msg.patch);
        if (msg.patch.historyPanel && typeof msg.patch.historyPanel === "object") {
          state.prefs.historyPanel = Object.assign({}, state.prefs.historyPanel || DEFAULT_PREFS.historyPanel, msg.patch.historyPanel);
        }
        if (msg.patch.home && typeof msg.patch.home === "object") {
          state.prefs.home = normalizeHomePrefs(Object.assign({}, getHomePrefs(), msg.patch.home));
        }
      };
    } catch (_) { prefsChannel = null; }
    return prefsChannel;
  }

  function broadcastPrefsDelta(patch) {
    if (!patch || typeof patch !== "object") return;
    const ch = ensurePrefsSyncChannel();
    if (!ch) return;
    try {
      ch.postMessage({ accountTag: currentAccountTag(), patch });
    } catch (_) { /* 채널 차단 환경 무시 */ }
  }

  function storageObj() {
    if (window.DPEnv && window.DPEnv.store) return window.DPEnv.store;
    try { return window.localStorage; } catch (_) { return null; }
  }

  function readStoredPrefsRaw(st) {
    if (!st) return null;
    try {
      const raw = st.getItem(PREF_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function readMergedStoredPrefs(st) {
    const raw = readStoredPrefsRaw(st);
    const hasDelta = Object.keys(syncedPrefsDelta).length > 0;
    if (!raw && !hasDelta) return null;
    return mergePrefsObjects(raw || {}, syncedPrefsDelta);
  }

  function normalizeHomePrefs(rawHome) {
    const h = (rawHome && typeof rawHome === "object") ? rawHome : {};
    return {
      pinnedIds: Array.isArray(h.pinnedIds)
        ? h.pinnedIds.filter((id) => typeof id === "string" && id).slice(0, 100)
        : [],
      viewMode: h.viewMode === "list" ? "list" : "grid",
      sortBy: ["recent", "name", "stars", "crops"].includes(h.sortBy) ? h.sortBy : "recent",
    };
  }

  function loadPrefs() {
    ensurePrefsSyncChannel();
    const st = storageObj();
    if (!st) return;
    try {
      const parsed = readMergedStoredPrefs(st);
      if (parsed) {
        Object.assign(state.prefs, DEFAULT_PREFS, parsed);
        // 기존 snapGrid(boolean)만 있던 설정을 snapStep으로 호환 마이그레이션
        if (parsed.snapStep === undefined && parsed.snapGrid === false) {
          state.prefs.snapStep = 1;
        }
        if (![1, 16, 32, 64, 128].includes(Number(state.prefs.snapStep))) {
          state.prefs.snapStep = 128;
        }
        state.prefs.historyPanel = Object.assign({}, DEFAULT_PREFS.historyPanel, parsed.historyPanel || {});
        state.prefs.modelPopoverSize = Object.assign({}, DEFAULT_PREFS.modelPopoverSize, parsed.modelPopoverSize || {});
        state.prefs.home = normalizeHomePrefs(parsed.home);
      } else {
        state.prefs.home = normalizeHomePrefs(null);
      }
    } catch (_) { /* 손상된 설정은 기본값 사용 */ }
  }

  function getHomePrefs() {
    if (!state.prefs.home || typeof state.prefs.home !== "object") {
      state.prefs.home = normalizeHomePrefs(null);
    }
    return state.prefs.home;
  }

  function latestHomePrefs() {
    const latest = readMergedStoredPrefs(storageObj());
    if (latest && latest.home && typeof latest.home === "object") {
      return normalizeHomePrefs(latest.home);
    }
    return normalizeHomePrefs(getHomePrefs());
  }

  function saveHomePrefs(patch) {
    // #C36-7: 저장 직전 최신 저장소의 home 값을 읽어 바뀐 항목만 합친다
    const cur = latestHomePrefs();
    const homeDelta = {};
    if (Array.isArray(patch && patch.pinnedIds)) {
      homeDelta.pinnedIds = patch.pinnedIds.filter((id) => typeof id === "string" && id).slice(0, 100);
    }
    if (patch && patch.viewMode !== undefined) {
      homeDelta.viewMode = patch.viewMode === "list" ? "list" : "grid";
    }
    if (patch && patch.sortBy !== undefined && ["recent", "name", "stars", "crops"].includes(patch.sortBy)) {
      homeDelta.sortBy = patch.sortBy;
    }
    const next = Object.assign({}, cur, homeDelta);
    savePrefs({ home: next }, { broadcastPatch: { home: homeDelta } });
    return next;
  }

  // #C40-6: 히스토리 패널 도킹/위치 변경 시 다른 탭이 저장한 크기(w/h) 등을 덮어쓰지 않도록 최신 저장 값에 변경분만 합친다
  function saveHistoryPanelPrefs(patch) {
    const latest = readMergedStoredPrefs(storageObj());
    const base = Object.assign(
      {},
      DEFAULT_PREFS.historyPanel,
      (latest && latest.historyPanel && typeof latest.historyPanel === "object")
        ? latest.historyPanel
        : (state.prefs.historyPanel || {})
    );
    const delta = (patch && typeof patch === "object") ? patch : {};
    const next = Object.assign({}, base, delta);
    savePrefs({ historyPanel: next }, { broadcastPatch: { historyPanel: delta } });
    return next;
  }

  function togglePinnedProject(projectId) {
    const id = String(projectId || "");
    if (!id) return false;
    const cur = latestHomePrefs();
    const exists = cur.pinnedIds.includes(id);
    const nextIds = exists
      ? cur.pinnedIds.filter((x) => x !== id)
      : [id, ...cur.pinnedIds].slice(0, 100);
    saveHomePrefs({ pinnedIds: nextIds });
    return !exists;
  }

  function savePrefs(patch, opts = {}) {
    const delta = (patch && typeof patch === "object") ? patch : {};
    Object.assign(state.prefs, delta);
    applyPrefsToDom();
    const st = storageObj();
    if (st) {
      try {
        // #C36-7 · #C40-6: 오래 열어 둔 탭이 다른 탭의 설정(테마·포인트·히스토리 크기 등)을 통째로 덮어쓰지 않도록 최신 저장·동기화 값에 변경분만 합친다
        const latest = readMergedStoredPrefs(st);
        const toSave = latest ? Object.assign({}, latest, delta) : Object.assign({}, state.prefs);
        st.setItem(PREF_KEY, JSON.stringify(toSave));
        syncedPrefsDelta = {};
      } catch (_) { /* 저장소 차단 무시 */ }
    }
    broadcastPrefsDelta((opts && opts.broadcastPatch) || delta);
    emit("prefs");
  }

  function activeTheme() {
    return Data.THEMES.find((t) => t.id === state.prefs.themeId) || Data.THEMES[0];
  }

  function activeAccentHex() {
    const theme = activeTheme();
    const point = Data.POINT_COLORS.find((p) => p.id === state.prefs.pointColor) || Data.POINT_COLORS[0];
    return point[theme.mode] || point.hex;
  }

  function applyPrefsToDom() {
    const rootEl = document.documentElement;
    const theme = activeTheme();
    const isLight = theme.mode === "light";
    const accent = activeAccentHex();
    const bg = theme.vars["--bg"] || (isLight ? "#f4f6f9" : "#09090b");

    rootEl.dataset.theme = theme.mode;
    rootEl.dataset.themeId = theme.id;
    rootEl.dataset.pointColor = state.prefs.pointColor || "lime";

    for (const [k, v] of Object.entries(theme.vars)) rootEl.style.setProperty(k, v);
    rootEl.style.setProperty("--accent", accent);
    rootEl.style.setProperty("--accent-hover", Data.hexMix(accent, isLight ? "#000000" : "#ffffff", 0.14));
    rootEl.style.setProperty("--accent-soft", isLight ? Data.hexMix("#ffffff", accent, 0.13) : Data.hexMix(bg, accent, 0.14));
    rootEl.style.setProperty("--accent-border", Data.hexMix(bg, accent, 0.48));
    rootEl.style.setProperty("--on-accent", isLight ? "#ffffff" : "#09090b");

    const scale = Math.min(140, Math.max(85, Number(state.prefs.uiScale) || 100));
    rootEl.style.setProperty("--ui-scale", String(scale / 100));

    const layoutCls = "layout-" + (state.prefs.layoutPreset || "standard");
    const ws = document.getElementById("workspace");
    if (ws) {
      ws.classList.remove("layout-standard", "layout-right-stack", "layout-left-stack", "layout-focus");
      ws.classList.add(layoutCls);
    }
    if (document.body && document.body.classList) {
      document.body.classList.remove("layout-standard", "layout-right-stack", "layout-left-stack", "layout-focus");
      document.body.classList.add(layoutCls);
    }

    const dimValNum = state.prefs.focusDimAlpha ?? 36;
    const dimInput = document.getElementById("input-focus-dim");
    const dimVal = document.getElementById("val-focus-dim");
    if (dimInput) dimInput.value = String(dimValNum);
    if (dimVal) dimVal.textContent = `${dimValNum}%`;
  }

  // 계약 §7.1 A4: forge-theme-sync 는 반드시 부모 창(event.source)이자 DPEnv.parent_origins 에 속한 출처만 수용
  function initForgeThemeListener() {
    window.addEventListener("message", (event) => {
      if (!state.prefs.forgeThemeSync) return;
      if (window.parent && window.parent !== window && event.source !== window.parent) return;
      const allowed = window.DPEnv && Array.isArray(window.DPEnv.parent_origins) ? window.DPEnv.parent_origins : [];
      if (!allowed.includes(event.origin)) return;
      const d = event.data;
      if (!d || typeof d !== "object" || d.type !== "forge-theme-sync") return;
      const patch = {};
      if (typeof d.themeId === "string" && Data.THEMES.some((t) => t.id === d.themeId)) patch.themeId = d.themeId;
      else if (d.mode === "light" || d.mode === "dark") {
        patch.themeId = d.mode === "light" ? "cloud" : "graphite";
      }
      if (typeof d.pointColor === "string" && Data.POINT_COLORS.some((p) => p.id === d.pointColor)) {
        patch.pointColor = d.pointColor;
      }
      if (Object.keys(patch).length) savePrefs(patch);
    });
  }

  // ── 패치 메타 · 스펙 동기화(§3.1–§3.3) ──
  function defaultFilters() {
    return {
      brushEnabled: true,
      edgeEnabled: true,
      feather: 0,
      fadeTop: 0,
      fadeBottom: 0,
      fadeLeft: 0,
      fadeRight: 0,
      transformEnabled: true,
      dx: 0,
      dy: 0,
      scale: 100,
      rot: 0,
      colorEnabled: true,
      opacity: 100,
      bright: 0,
      sat: 0,
    };
  }

  function ensurePatchMeta(cropId, cropObj) {
    let m = state.patchMeta.get(cropId);
    if (!m) {
      const targetText = !Api.can("v2_spec_edit")
        ? ((cropObj && Array.isArray(cropObj.targets) && cropObj.targets[0] && cropObj.targets[0].text)
          || (cropObj && cropObj.note) || "")
        : "";
      m = {
        purpose: "correct",
        user_instruction_ko: targetText,
        aiAuto: true,
        summary_ko: "",
        body_en: "",
        prompt_en: "",
        promptSource: "",
        skill_ids: [],
        seen: "null",
        lastSpecSeen: null,
        crop_sig: "",
        specLoaded: false,
        needsApplyForSpec: false,
        specModel: "",
        specState: "template", // template | body | blocked
        specWhy: null,
        lastAssistError: null,
        lastAssistErrorSig: null,
        specInputHash: "",
        promptInputHash: "",
        specImages: [],
        specSendAll: false,
        specIsFull: false, // Wave 2-A (#C103 · D756): GET /spec 최상위 is_full
        specRequestSize: null, // Wave 2-A (#C103 · D758): 서버 계산 request_size [W, H]
        specLowResWarn: false, // Wave 2-A (#C103 · D758): 서버 계산 low_res_warn
        specRequestProblem: "", // Wave 2-A (#C103 · D758): 서버 계산 request_problem
        projectStyle: "", // Wave 1-B (#C99): GET /spec 최상위 project_style (적용 시에만 문자열)
        useProjectStyle: true, // Wave 1-B (#C99): GET /spec v2.use_project_style === false 일 때만 false
        dirtySpec: false,
        rawDirty: false,
        rawNeedsConfirm: false,
        dirtyFields: { purpose: false, instruction: false, aiAuto: false, raw: false },
        editBaseSeen: null,
        instEditBaseSeen: null,
        instFocusBaseSeen: null,
        rawFocusBaseSeen: null,
        _lastServerSpecSig: null,
        _selfShiftPreSeen: null,
        forgeCalls: 0,
        cached: false,
        modelOverride: "", // "" = 프로젝트 기본 모델 상속
        quality: "",
        count: 0,
        opts: {},
        hidden: false,
        rotDeg: 0,
        filters: defaultFilters(),
        filtersByCand: Object.create(null),
      };
      state.patchMeta.set(cropId, m);
    }
    return m;
  }

  // #C13-6②: 후보정 슬라이더 초안과 _touched 를 영역 단위가 아니라 후보 key 단위로 분리한다
  function getCandidateFilters(patch, cand = null) {
    if (!patch || !patch.meta) return defaultFilters();
    const c = cand || currentCandidate(patch);
    const key = c && c.key ? c.key : "";
    if (!key) return patch.meta.filters;
    if (!patch.meta.filtersByCand) patch.meta.filtersByCand = Object.create(null);
    if (!patch.meta.filtersByCand[key]) {
      patch.meta.filtersByCand[key] = defaultFilters();
    }
    return patch.meta.filtersByCand[key];
  }

  // BL-37 ②: 변형 초안의 seen 고정 시점에 그 판의 adjust 값(blur/invert/flip/미편집 축)을 함께 스냅샷해
  // 늦은 GET mask 응답 역전으로 안 고친 축이 옛 값으로 실리는 일을 차단한다
  function snapshotAdjustBase(adj) {
    if (!adj || typeof adj !== "object") {
      return {
        at: "",
        blur: 0,
        invert: false,
        dx: 0,
        dy: 0,
        rot: 0,
        sx: 1.0,
        sy: 1.0,
        flip_h: false,
        flip_v: false,
      };
    }
    return {
      at: typeof adj.at === "string" ? adj.at : "",
      blur: typeof adj.blur === "number" ? adj.blur : 0,
      invert: !!adj.invert,
      dx: typeof adj.dx === "number" ? adj.dx : 0,
      dy: typeof adj.dy === "number" ? adj.dy : 0,
      rot: typeof adj.rot === "number" ? adj.rot : 0,
      sx: typeof adj.sx === "number" ? adj.sx : 1.0,
      sy: typeof adj.sy === "number" ? adj.sy : 1.0,
      flip_h: !!adj.flip_h,
      flip_v: !!adj.flip_v,
    };
  }

  function markTransformDraftTouched(patch, cand, axes) {
    const f = getCandidateFilters(patch, cand);
    if (!f._touched) f._touched = {};
    const list = Array.isArray(axes) ? axes : (axes ? [axes] : []);
    for (const ax of list) {
      if (ax) f._touched[ax] = true;
    }
    // BL-23 · BL-37 ② · BL-42 ① · BL-48: 변형 축을 처음 고친 시점에 화면이 보고 있던 adjust.at 과 기준 값(_adjustBase)을 함께 고정한다.
    // 브러시 세션이 열려 있으면 state.mask.adjust 를, 세션이 없어도 해당 후보의 mask 캐시가 로드돼 있으면 entry.adjust 를 고정한다.
    // 아직 첫 GET mask 가 끝나기 전이라면 축별 _unpinnedAxes 표지를 남겨(이후 캐시 로드 뒤 다른 축을 고쳐도 유지),
    // 적용 시점에 서버 기존 값과 대조·확인 없이 덮어쓰지 못하게 차단한다.
    const tfAxes = list.filter((ax) => ax === "dx" || ax === "dy" || ax === "rot" || ax === "scale");
    if (cand && cand.key) {
      const hasSession = !!(state.mask && state.mask.key === cand.key);
      const entry = hasSession ? null : state.maskStackByKey.get(cand.key);
      const hasLoadedCache = !!(entry && (entry.loaded || entry.adjustLoaded));
      if (f._adjustSeenAt === undefined) {
        if (hasSession) {
          const base = snapshotAdjustBase(state.mask.adjust);
          f._adjustSeenAt = base.at;
          f._adjustBase = base;
        } else if (hasLoadedCache) {
          const base = snapshotAdjustBase(entry.adjust);
          f._adjustSeenAt = base.at;
          f._adjustBase = base;
        } else if (tfAxes.length > 0) {
          if (!f._unpinnedAxes) f._unpinnedAxes = {};
          for (const ax of tfAxes) f._unpinnedAxes[ax] = true;
        }
      } else if (!hasSession && !hasLoadedCache && tfAxes.length > 0) {
        if (!f._unpinnedAxes) f._unpinnedAxes = {};
        for (const ax of tfAxes) f._unpinnedAxes[ax] = true;
      }
    }
    return f;
  }

  // #C11-3 · #C13-6② · #C15-6 · #C18-6② · #C24-5: 서버 adjust 응답을 해당 후보 key 의 변형 초안에 동기화한다
  // - #C24-5 (D614): adjust.blur 는 후보 이미지 블러이며 마스크 페더(mask/stack edge.feather)가 아니므로 f.feather 를 덮지 않는다
  function syncCandidateFiltersFromAdjust(cropId, candKey, adjust, forceOrSent = false) {
    if (!cropId || !candKey || !adjust || typeof adjust !== "object") return null;
    const pm = ensurePatchMeta(cropId);
    if (!pm.filtersByCand) pm.filtersByCand = Object.create(null);
    if (!pm.filtersByCand[candKey]) pm.filtersByCand[candKey] = defaultFilters();
    const f = pm.filtersByCand[candKey];
    const isSentObj = !!(forceOrSent && typeof forceOrSent === "object");
    const forceAll = forceOrSent === true;
    const t = f._touched || {};

    const canSyncDx = forceAll
      || (isSentObj ? f.dx === forceOrSent.dx : !t.dx);
    const canSyncDy = forceAll
      || (isSentObj ? f.dy === forceOrSent.dy : !t.dy);
    const canSyncRot = forceAll
      || (isSentObj ? f.rot === forceOrSent.rot : !t.rot);
    const canSyncScale = forceAll
      || (isSentObj ? f.scale === forceOrSent.scale : !t.scale);

    if (canSyncDx && typeof adjust.dx === "number") f.dx = adjust.dx;
    if (canSyncDy && typeof adjust.dy === "number") f.dy = adjust.dy;
    if (canSyncRot && typeof adjust.rot === "number") f.rot = adjust.rot;
    if (canSyncScale && typeof adjust.sx === "number" && typeof adjust.sy === "number"
        && Math.abs(adjust.sx - adjust.sy) < 0.001) {
      f.scale = Math.round(adjust.sx * 100);
    }

    if (forceAll) {
      f._touched = {};
      f._tfTouched = false;
      f._edgeTouched = false;
      delete f._adjustSeenAt;
      delete f._adjustBase;
      delete f._unpinnedAxes;
    } else if (isSentObj) {
      const nextTouched = Object.assign({}, t);
      if (canSyncDx) delete nextTouched.dx;
      if (canSyncDy) delete nextTouched.dy;
      if (canSyncRot) delete nextTouched.rot;
      if (canSyncScale) delete nextTouched.scale;
      if (f._unpinnedAxes) {
        if (canSyncDx) delete f._unpinnedAxes.dx;
        if (canSyncDy) delete f._unpinnedAxes.dy;
        if (canSyncRot) delete f._unpinnedAxes.rot;
        if (canSyncScale) delete f._unpinnedAxes.scale;
        if (!f._unpinnedAxes.dx && !f._unpinnedAxes.dy && !f._unpinnedAxes.rot && !f._unpinnedAxes.scale) {
          delete f._unpinnedAxes;
        }
      }
      if (canSyncDx && canSyncDy && canSyncRot && canSyncScale) f._tfTouched = false;
      f._touched = nextTouched;
      if (!nextTouched.dx && !nextTouched.dy && !nextTouched.rot && !nextTouched.scale) {
        delete f._adjustSeenAt;
        delete f._adjustBase;
        delete f._unpinnedAxes;
      }
    }
    return f;
  }

  // #C24-2 · #C24-4 (STUDIO_UX_V2C_SPEC §10.3-2): 서버 mask_stack 기록(또는 null)을 후보 필터 UI 값에 정확히 동기화한다
  // preserveDraft: true 일 때는 슬라이더 드래그(input) 중인 필드를 서버 조회(GET /mask) 응답이 덮어쓰지 않도록 보존한다
  function syncCandidateFiltersFromStack(cropId, candKey, stack, opts = null) {
    if (!cropId || !candKey) return null;
    const pm = ensurePatchMeta(cropId);
    if (!pm.filtersByCand) pm.filtersByCand = Object.create(null);
    if (!pm.filtersByCand[candKey]) pm.filtersByCand[candKey] = defaultFilters();
    const f = pm.filtersByCand[candKey];
    const preserveDraft = !!(opts && opts.preserveDraft);
    const draft = (preserveDraft && f._stackDraft && typeof f._stackDraft === "object") ? f._stackDraft : null;
    const offSet = new Set((stack && Array.isArray(stack.off)) ? stack.off : []);
    const edge = (stack && stack.edge && typeof stack.edge === "object") ? stack.edge : {};
    const fade = (edge.fade && typeof edge.fade === "object") ? edge.fade : {};
    if (!draft || !draft.brushEnabled) f.brushEnabled = !offSet.has("brush");
    if (!draft || !draft.edgeEnabled) f.edgeEnabled = !offSet.has("edge");
    f.transformEnabled = !offSet.has("transform");
    if (!draft || !draft.colorEnabled) f.colorEnabled = !offSet.has("opacity");
    if (!draft || !draft.feather) f.feather = typeof edge.feather === "number" ? edge.feather : 0;
    if (!draft || !draft.fadeTop) f.fadeTop = typeof fade.top === "number" ? Math.round(fade.top) : 0;
    if (!draft || !draft.fadeBottom) f.fadeBottom = typeof fade.bottom === "number" ? Math.round(fade.bottom) : 0;
    if (!draft || !draft.fadeLeft) f.fadeLeft = typeof fade.left === "number" ? Math.round(fade.left) : 0;
    if (!draft || !draft.fadeRight) f.fadeRight = typeof fade.right === "number" ? Math.round(fade.right) : 0;
    if (!draft || !draft.opacity) f.opacity = typeof (stack && stack.opacity) === "number" ? Math.round(stack.opacity) : 100;
    if (!preserveDraft && f._stackDraft) delete f._stackDraft;
    if (!preserveDraft && f._stackDraftSeen) delete f._stackDraftSeen;
    if (!preserveDraft && f._stackDraftNoBase) delete f._stackDraftNoBase;
    return f;
  }

  function isCandidatePicked(patch, cand) {
    if (!patch || !cand || !cand.key) return false;
    if (Array.isArray(patch.pickedKeys) && patch.pickedKeys.includes(cand.key)) return true;
    return Array.isArray(patch.targets)
      && patch.targets.some((t) => Array.isArray(t.pick_keys) && t.pick_keys.includes(cand.key));
  }

  function getMaskStackState(candKey) {
    if (!candKey) return null;
    return state.maskStackByKey.get(candKey) || null;
  }

  function specAssistErrorSig(m) {
    if (!m || typeof m !== "object") return "";
    return `${m.specModel || ""}|${m.specInputHash || ""}|${m.seen || ""}|${m.crop_sig || ""}|${m.specState || ""}`;
  }

  function setPatchAssistError(patchOrId, message, expectedSig = null) {
    const m = (patchOrId && typeof patchOrId === "object" && patchOrId.meta)
      ? patchOrId.meta
      : (typeof patchOrId === "string" ? ensurePatchMeta(patchOrId) : patchOrId);
    if (!m || typeof m !== "object") return false;
    // Codex #7: 호출 도중 모델·입력 해시·seen·상태가 이미 바뀐 뒤 늦게 도착한 이전 모델의 작성 실패는 기록하지 않는다
    const curSig = specAssistErrorSig(m);
    if (expectedSig !== null && curSig !== expectedSig) return false;
    const text = String(message || "").trim();
    m.lastAssistError = text || null;
    m.lastAssistErrorSig = text ? curSig : null;
    return !!m.lastAssistError;
  }

  function getSpecAssistErrorSig(patchOrId) {
    const m = (patchOrId && typeof patchOrId === "object" && patchOrId.meta)
      ? patchOrId.meta
      : (typeof patchOrId === "string" ? ensurePatchMeta(patchOrId) : patchOrId);
    return specAssistErrorSig(m);
  }

  function clearPatchAssistError(patchOrId) {
    const m = (patchOrId && typeof patchOrId === "object" && patchOrId.meta)
      ? patchOrId.meta
      : (typeof patchOrId === "string" ? state.patchMeta.get(patchOrId) : patchOrId);
    if (!m || typeof m !== "object") return;
    m.lastAssistError = null;
    m.lastAssistErrorSig = null;
  }

  // BL-59: 서버 _token ("<spec_fp>.<12hex>") 에서 스펙 파일 지문 앞부분을 추출한다.
  // 같은 창이 레퍼런스 쓰기·무료 반영을 수행한 뒤 재조회할 때 다른 창이 스펙 파일을 바꿨는지 판별하는 데 사용한다.
  function extractSpecFileFp(seenStr) {
    if (typeof seenStr !== "string" || !seenStr) return null;
    const match = /^(.+)\.([0-9a-f]{12})$/.exec(seenStr);
    return match ? match[1] : null;
  }

  function computeServerSpecSig(res) {
    if (!res || typeof res !== "object") return null;
    if (res.v2 === null) return "__null__";
    if (res.v2 && typeof res.v2 === "object") {
      const pr = (res.v2.prompt && typeof res.v2.prompt === "object") ? res.v2.prompt : null;
      return JSON.stringify([
        res.v2.purpose || "correct",
        typeof res.v2.user_instruction_ko === "string" ? res.v2.user_instruction_ko : "",
        typeof res.v2.ai_auto === "boolean" ? res.v2.ai_auto : true,
        res.v2.use_project_style !== false,
        pr ? (pr.body_en || "") : "",
      ]);
    }
    return null;
  }

  // BL-60 ②: 입력 칸 포커스 시점(화면에 실제로 보고 있던 판)의 seen 을 고정해
  // 포커스 중 폴링으로 서버 값이 바뀐 뒤 첫 입력에서 최신 seen 으로 무확인 덮어쓰는 일을 차단한다.
  function captureFieldFocusSeen(meta, field) {
    if (!meta || typeof meta !== "object") return;
    if (field === "instruction") {
      const dirtyInst = !!(meta.dirtyFields && meta.dirtyFields.instruction);
      if (meta.instEditBaseSeen || dirtyInst || meta.instFocusBaseSeen) return;
      const cand = (meta.specLoaded && typeof meta.seen === "string" && meta.seen)
        ? meta.seen
        : ((typeof meta.lastSpecSeen === "string" && meta.lastSpecSeen) ? meta.lastSpecSeen : null);
      if (cand) meta.instFocusBaseSeen = cand;
    } else if (field === "raw") {
      const dirtyRaw = !!((meta.dirtyFields && meta.dirtyFields.raw) || meta.rawDirty);
      if (meta.editBaseSeen || dirtyRaw || meta.rawFocusBaseSeen) return;
      if (meta.specLoaded && typeof meta.seen === "string" && meta.seen && meta.seen !== "null") {
        meta.rawFocusBaseSeen = meta.seen;
      }
    }
  }

  function releaseFieldFocusSeen(meta, field) {
    if (!meta || typeof meta !== "object") return;
    if (field === "instruction") {
      meta.instFocusBaseSeen = null;
    } else if (field === "raw") {
      meta.rawFocusBaseSeen = null;
    }
  }

  function clearAllFocusSeen(exceptCropId = null) {
    for (const [cid, m] of state.patchMeta.entries()) {
      if (exceptCropId && cid === exceptCropId) continue;
      if (!m) continue;
      m.instFocusBaseSeen = null;
      m.rawFocusBaseSeen = null;
    }
  }

  function markFieldDirty(meta, field) {
    if (!meta) return;
    if (!meta.dirtyFields) {
      meta.dirtyFields = { purpose: false, instruction: false, aiAuto: false, raw: false };
    }
    if (!meta._dirtyVer || typeof meta._dirtyVer !== "object") {
      meta._dirtyVer = { purpose: 0, instruction: 0, aiAuto: 0, raw: 0 };
    }
    // #C11-2 · BL-60 ②: 원문 편집(또는 포커스) 시작 시점의 seen 스냅샷을 기억해 두 창 간 레퍼런스 변경 충돌을 서버 409로 안전하게 감지한다
    const rawBaseCandidate = (typeof meta.rawFocusBaseSeen === "string" && meta.rawFocusBaseSeen)
      ? meta.rawFocusBaseSeen
      : ((meta.specLoaded && meta.seen && meta.seen !== "null") ? meta.seen : null);
    if (field === "raw" && !meta.editBaseSeen && rawBaseCandidate) {
      meta.editBaseSeen = rawBaseCandidate;
    }
    if (field === "raw") meta.rawFocusBaseSeen = null;
    // BL-57 ① · Codex #4 · BL-60 ②: 한국어 지시문 포커스/편집 시작 시점의 seen 스냅샷을 기억해 폴링 invalidateAllSpecs · 선행 반영 재조회 뒤
    // 다른 창이 저장한 지시문을 409 없이 덮어쓰는 일을 차단한다 (스펙 무효화 직후 specLoaded=false 구간에도 lastSpecSeen 사용)
    const instBaseCandidate = (typeof meta.instFocusBaseSeen === "string" && meta.instFocusBaseSeen)
      ? meta.instFocusBaseSeen
      : ((meta.specLoaded && typeof meta.seen === "string" && meta.seen)
        ? meta.seen
        : ((typeof meta.lastSpecSeen === "string" && meta.lastSpecSeen) ? meta.lastSpecSeen : null));
    if (field === "instruction" && !meta.instEditBaseSeen && instBaseCandidate) {
      meta.instEditBaseSeen = instBaseCandidate;
    }
    if (field === "instruction") meta.instFocusBaseSeen = null;
    const hadAssistErr = !!meta.lastAssistError;
    if (hadAssistErr) {
      // BL-45 (#C76): 지시문·목적·AI 자동·원문 중 어느 칸이라도 고치면 이전 AI 작성 실패 문구를 지운다
      meta.lastAssistError = null;
      meta.lastAssistErrorSig = null;
    }
    if (field in meta.dirtyFields) meta.dirtyFields[field] = true;
    if (field in meta._dirtyVer) meta._dirtyVer[field] = (meta._dirtyVer[field] || 0) + 1;
    meta.dirtySpec = !!(meta.dirtyFields.purpose || meta.dirtyFields.instruction || meta.dirtyFields.aiAuto);
    meta.rawDirty = !!meta.dirtyFields.raw;
    if (hadAssistErr) emit("selection");
  }

  function applySpecResponse(cropId, res, opts = {}) {
    if (!res || typeof res !== "object") return;
    const m = ensurePatchMeta(cropId);
    if (!m.dirtyFields) {
      m.dirtyFields = { purpose: false, instruction: false, aiAuto: false, raw: false };
    }
    const wasLoaded = !!m.specLoaded;
    const fromSave = !!opts.fromSave;
    const includedRaw = !!opts.includedRaw;
    const sent = opts.sent || null;
    const sentFields = opts.sentFields || null;
    const seenSent = opts.seenSent || null;

    // #C09-1: 칸별 dirty 플래그 판정 (레거시 코드/테스트가 dirtySpec만 단독 세팅한 경우도 호환)
    const df = m.dirtyFields;
    const hasFieldFlag = !!(df.purpose || df.instruction || df.aiAuto);
    const dirtyPurpose = df.purpose || (m.dirtySpec && !hasFieldFlag);
    const dirtyInstruction = df.instruction || (m.dirtySpec && !hasFieldFlag);
    const dirtyAiAuto = df.aiAuto || (m.dirtySpec && !hasFieldFlag);
    const dirtyRaw = !!(df.raw || m.rawDirty);

    // 서버 메타(동시성 토큰·판정 상태·이미지 목록) 갱신
    m.specLoaded = true;
    m._lastLoadOk = true;
    m._lastLoadErr = null;
    m.needsApplyForSpec = false;
    const sentPurpose = fromSave && (!sentFields || sentFields.has("purpose"));
    const sentInst = fromSave && (!sentFields || sentFields.has("instruction"));
    const sentAiAuto = fromSave && (!sentFields || sentFields.has("aiAuto"));
    const sentRaw = fromSave && includedRaw;

    // #C11-2 · #C18-2 · BL-57 ① · Codex #5 · BL-59: 미저장 원문(rawDirty) · 미저장 지시문(dirtyInstruction) 편집 중에는
    // 편집 시작 시점의 seen(editBaseSeen · instEditBaseSeen)을 보존해 다른 창의 변경을 409 로 감지한다.
    // 단 (1) 자기 저장이 그 기준 seen 과 같은 값으로 통과했거나,
    //    (2) 이 창 자신이 수행한 레퍼런스 쓰기·무료 반영 직후 재조회(m._selfShiftPreSeen 일치 + refs_rev 일치 + 스펙 파일 지문/내용 불변)라면
    //        다른 창 변경이 없음이 검증된 것이므로 지시문 기준 seen 만 새 판으로 안전 전진한다(원문 editBaseSeen 은 그림 번호 확인을 위해 유지).
    const incomingSpecSig = computeServerSpecSig(res);
    let selfShiftedInstSeen = false;
    if ("seen" in res) {
      const incomingSeen = res.seen ?? "null";
      if (fromSave) {
        if (!includedRaw && m.editBaseSeen && seenSent && seenSent === m.editBaseSeen) {
          m.editBaseSeen = incomingSeen;
        }
        // BL-62: 자기 즉시 저장(목적 변경 등) 응답 전 포커스로 고정된 기준 seen 도 함께 전진해 거짓 409 를 막는다
        if (!includedRaw && m.rawFocusBaseSeen && seenSent && seenSent === m.rawFocusBaseSeen) {
          m.rawFocusBaseSeen = incomingSeen;
        }
        if (m.instEditBaseSeen && seenSent && seenSent === m.instEditBaseSeen) {
          m.instEditBaseSeen = incomingSeen;
        }
        if (m.instFocusBaseSeen && seenSent && seenSent === m.instFocusBaseSeen) {
          m.instFocusBaseSeen = incomingSeen;
        }
        m._selfShiftPreSeen = null;
        m.seen = incomingSeen;
      } else {
        if (typeof m._selfShiftPreSeen === "string" && m._selfShiftPreSeen && selfShiftVerified) {
          const pre = m._selfShiftPreSeen;
          const actualRefsRev = (state.R && typeof state.R.rev === "number")
            ? state.R.rev
            : (state.S && typeof state.S.refs_rev === "number" ? state.S.refs_rev : null);
          const refsRevOk = pendingSelfShiftExpectedRefsRev === null
            || actualRefsRev === null
            || actualRefsRev === pendingSelfShiftExpectedRefsRev;
          const preFp = extractSpecFileFp(pre);
          const nextFp = extractSpecFileFp(incomingSeen);
          const specFileUnchanged = (preFp !== null && nextFp !== null)
            ? (preFp === nextFp)
            : (m._lastServerSpecSig !== null && incomingSpecSig !== null && m._lastServerSpecSig === incomingSpecSig);
          if (refsRevOk && specFileUnchanged) {
            if (m.instEditBaseSeen && m.instEditBaseSeen === pre) {
              m.instEditBaseSeen = incomingSeen;
              selfShiftedInstSeen = true;
            }
            if (m.instFocusBaseSeen && m.instFocusBaseSeen === pre) {
              m.instFocusBaseSeen = incomingSeen;
              selfShiftedInstSeen = true;
            }
            if (m.lastSpecSeen && m.lastSpecSeen === pre) {
              m.lastSpecSeen = incomingSeen;
            }
            if (incomingSeen !== pre) {
              m._selfShiftPreSeen = activeRefWritePromises.size > 0 ? incomingSeen : null;
            }
          } else {
            // 다른 창이 스펙 파일이나 레퍼런스를 변경함 — 기준 seen 전진 거부(409 보호 유지)
            m._selfShiftPreSeen = null;
          }
        }
        if (!wasLoaded || !dirtyRaw || !m.editBaseSeen) {
          m.seen = incomingSeen;
        }
      }
    }
    if (incomingSpecSig !== null) {
      m._lastServerSpecSig = incomingSpecSig;
    }
    if ("crop_sig" in res) m.crop_sig = res.crop_sig ?? "";
    if ("state" in res) m.specState = res.state || "template";
    if ("why" in res) m.specWhy = res.why || null;
    if ("prompt_en" in res) m.prompt_en = res.prompt_en || "";
    if ("input_hash" in res) m.specInputHash = res.input_hash || "";
    if ("model" in res && typeof res.model === "string") m.specModel = res.model;
    if (Array.isArray(res.images)) m.specImages = res.images;
    // Wave 1-A (#C94 §12.2 5절): GET /spec 의 최상위 send_all: true 는 마지막 반영 매니페스트 기준
    m.specSendAll = res.send_all === true;
    // Wave 2-A (#C103 §12.2 · D758): GET /spec 최상위 is_full · 서버 계산 request_size · low_res_warn · request_problem
    m.specIsFull = res.is_full === true;
    m.specRequestSize = (Array.isArray(res.request_size) && res.request_size.length === 2
      && Number.isFinite(Number(res.request_size[0])) && Number.isFinite(Number(res.request_size[1])))
      ? [Number(res.request_size[0]), Number(res.request_size[1])]
      : null;
    m.specLowResWarn = res.low_res_warn === true;
    m.specRequestProblem = (typeof res.request_problem === "string" && res.request_problem.trim())
      ? res.request_problem.trim()
      : "";
    // Wave 1-B (#C99 §13.2 6절): GET /spec 최상위 project_style (이 영역에서 AI 작성 시 실릴 화풍 글)
    m.projectStyle = (typeof res.project_style === "string" && res.project_style) ? res.project_style : "";
    // BL-45 (#C76): 저장 직후이거나, 스펙 상태·모델·입력 해시·seen 이 실패 시점과 달라졌으면(스펙 해소 포함) 이전 AI 작성 실패 사유를 지운다
    if (m.lastAssistError) {
      const curSig = specAssistErrorSig(m);
      if (fromSave || (m.lastAssistErrorSig && curSig !== m.lastAssistErrorSig)) {
        m.lastAssistError = null;
        m.lastAssistErrorSig = null;
      }
    }

    const directValues = !!opts.directFieldValues;
    const preValues = opts.preSendValues || null;
    const preVer = opts.preSendDirtyVer || null;
    const curVer = m._dirtyVer || {};
    // #C23-6: 실행 취소(fieldValues) 응답은 전송 직전 화면 값·편집 버전과 현재가 모두 같을 때만 반영해
    // 응답 대기 중 사용자가 새로 고친 값과 dirty 상태를 덮어쓰지 않는다
    const sameDirect = (fieldKey, curVal, preVal) => {
      if (!preValues) return true;
      const valSame = curVal === preVal;
      const verSame = !preVer || ((curVer[fieldKey] || 0) === (preVer[fieldKey] || 0));
      return valSame && verSame;
    };

    const purposeSameAsSent = sentPurpose && (directValues
      ? sameDirect("purpose", m.purpose, preValues ? preValues.purpose : undefined)
      : (!sent || m.purpose === sent.purpose));
    const instSameAsSent = sentInst && (directValues
      ? sameDirect("instruction", m.user_instruction_ko || "", preValues ? preValues.user_instruction_ko : undefined)
      : (!sent || (m.user_instruction_ko || "") === (sent.user_instruction_ko || "")));
    const aiAutoSameAsSent = sentAiAuto && (directValues
      ? sameDirect("aiAuto", !!m.aiAuto, preValues ? !!preValues.aiAuto : undefined)
      : (!sent || !!m.aiAuto === !!sent.aiAuto));
    const rawSameAsSent = sentRaw && (directValues
      ? sameDirect("raw", m.body_en || "", preValues ? preValues.body_en : undefined)
      : (!sent || (m.body_en || "") === (sent.body_en || "")));

    const canOverwritePurpose = (directValues && sentPurpose) ? purposeSameAsSent : (!dirtyPurpose || purposeSameAsSent);
    const canOverwriteInst = (directValues && sentInst) ? instSameAsSent : (!dirtyInstruction || instSameAsSent);
    const canOverwriteAiAuto = (directValues && sentAiAuto) ? aiAutoSameAsSent : (!dirtyAiAuto || aiAutoSameAsSent);
    const canOverwriteRaw = (directValues && sentRaw) ? rawSameAsSent : (!dirtyRaw || rawSameAsSent);

    // Codex #4 · BL-59: 화면 지시문이 서버 판으로 갱신되거나 자기 저장·자기 레퍼런스/반영 shift 가 검증 통과했을 때 마지막 표시 판(lastSpecSeen)을 갱신한다
    if ("seen" in res) {
      const incomingSeen = res.seen ?? "null";
      if (canOverwriteInst) {
        m.lastSpecSeen = incomingSeen;
      } else if (fromSave && seenSent && m.lastSpecSeen && seenSent === m.lastSpecSeen) {
        m.lastSpecSeen = incomingSeen;
      } else if (selfShiftedInstSeen) {
        m.lastSpecSeen = incomingSeen;
      }
    }

    if (res.v2 && typeof res.v2 === "object") {
      if (canOverwritePurpose) m.purpose = res.v2.purpose || "correct";
      if (canOverwriteInst) m.user_instruction_ko = typeof res.v2.user_instruction_ko === "string" ? res.v2.user_instruction_ko : "";
      if (canOverwriteAiAuto) m.aiAuto = typeof res.v2.ai_auto === "boolean" ? res.v2.ai_auto : true;
      m.useProjectStyle = res.v2.use_project_style !== false;
      if (canOverwriteRaw) {
        const pr = res.v2.prompt;
        if (pr && typeof pr === "object") {
          m.promptSource = pr.source || "";
          m.body_en = pr.body_en || "";
          m.summary_ko = pr.summary_ko || "";
          m.promptInputHash = pr.input_hash || "";
          m.skill_ids = Array.isArray(pr.skill_ids) ? pr.skill_ids : [];
        } else {
          m.promptSource = "";
          m.body_en = "";
          m.summary_ko = "";
          m.promptInputHash = "";
          m.skill_ids = [];
        }
      }
    } else if (res.v2 === null) {
      if (canOverwritePurpose) m.purpose = "correct";
      if (canOverwriteInst) m.user_instruction_ko = "";
      if (canOverwriteAiAuto) m.aiAuto = true;
      m.useProjectStyle = true;
      if (canOverwriteRaw) {
        m.promptSource = "";
        m.body_en = "";
        m.summary_ko = "";
        m.promptInputHash = "";
        m.skill_ids = [];
      }
    }

    if (purposeSameAsSent) df.purpose = false;
    if (instSameAsSent) {
      df.instruction = false;
      m.instEditBaseSeen = null;
      m.instFocusBaseSeen = null;
    } else if (!fromSave && !dirtyInstruction) {
      m.instEditBaseSeen = null;
    }
    if (aiAutoSameAsSent) df.aiAuto = false;
    if (rawSameAsSent) {
      df.raw = false;
      m.editBaseSeen = null;
      m.rawFocusBaseSeen = null;
      if (!m.rawNeedsConfirm || opts.confirmStaleRaw) {
        m.rawNeedsConfirm = false;
      }
    }
    // 레거시 dirtySpec 단독 플래그 호환 갱신 (D778: 목적 미변경 부분 저장 시 sentFields 에 purpose 가 없어도 정상 해제)
    if (fromSave && (!sentFields || (sentPurpose && sentInst && sentAiAuto)) && purposeSameAsSent && instSameAsSent && aiAutoSameAsSent) {
      m.dirtySpec = false;
    } else {
      m.dirtySpec = !!(df.purpose || df.instruction || df.aiAuto || (!hasFieldFlag && m.dirtySpec && (!fromSave || !sentInst)));
    }
    m.rawDirty = !!(df.raw || (!rawSameAsSent && m.rawDirty));
  }

  const inflightSpecLoads = new Map();

  function invalidateAllSpecs() {
    for (const m of state.patchMeta.values()) {
      m.specLoaded = false;
    }
  }

  async function loadSpec(cropId, force = false) {
    if (!state.root || !cropId || !Api.can("v2_spec_edit")) return null;
    const m = ensurePatchMeta(cropId);
    // #C30-2: 직전 조회가 실패(_lastLoadOk === false)했으면 캐시된 specLoaded 로 건너뛰지 않고 다시 읽는다
    if (m.specLoaded && m._lastLoadOk !== false && !force) {
      m._lastLoadOk = true;
      m._lastLoadErr = null;
      return m;
    }
    if (!force && inflightSpecLoads.has(cropId)) return inflightSpecLoads.get(cropId);
    // 비강제 조회 시 매니페스트(state.S.crops)에 아직 없는 새 크롭은 불필요한 GET /spec 409 왕복을 생략한다
    // (force=true 인 savePatchSpec·명시적 갱신은 항상 실제 서버에 조회)
    if (!force && state.S && Array.isArray(state.S.crops) && !state.S.crops.some((c) => c.id === cropId)) {
      m.needsApplyForSpec = true;
      m.specLoaded = false;
      m._lastLoadOk = false;
      m._lastLoadErr = "apply_needed";
      emit("selection");
      return m;
    }
    const run = (async () => {
      try {
        const res = await Api.getSpec(state.root, cropId);
        if (res) {
          applySpecResponse(cropId, res);
          m._lastLoadOk = true;
          m._lastLoadErr = null;
          emit("selection");
        } else {
          m._lastLoadOk = false;
          m._lastLoadErr = "empty_response";
          emit("selection");
        }
        return m;
      } catch (err) {
        m._lastLoadOk = false;
        m._lastLoadErr = (err && err.message) || "load_failed";
        if (err && err.status === 409 && err.data && err.data.reason === "apply_needed") {
          m.needsApplyForSpec = true;
          m.specLoaded = false;
        }
        emit("selection");
        return m;
      }
    })();
    inflightSpecLoads.set(cropId, run);
    try {
      return await run;
    } finally {
      if (inflightSpecLoads.get(cropId) === run) inflightSpecLoads.delete(cropId);
    }
  }

  async function savePatchSpec(patch, opts = {}) {
    if (!state.root || !patch) return null;
    if (!Api.can("v2_spec_edit")) {
      return { ok: false, unsupported: true, reason: "지시문 저장은 아직 연결되지 않았습니다." };
    }
    const m = patch.meta;
    // #C09-1: 읽지 않은 패치는 반드시 GET /spec 으로 나머지 칸(지시문·목적·AI 자동)을 채운 뒤 저장한다
    if (!m.specLoaded) {
      await loadSpec(patch.id, true);
      if (m.needsApplyForSpec) {
        throw Object.assign(new Error("새로 추가한 영역입니다 — 먼저 무료 [합성 적용] 후 지시문을 저장할 수 있습니다."), {
          status: 409,
          data: { reason: "apply_needed" },
        });
      }
      if (!m.specLoaded) {
        throw new Error("서버에서 기존 스펙을 읽지 못했습니다 — 잠시 후 다시 시도해 주세요.");
      }
    }
    const hasFieldsFilter = Array.isArray(opts.fields) && opts.fields.length > 0;
    const fieldsSet = hasFieldsFilter ? new Set(opts.fields) : null;
    const dfBefore = m.dirtyFields || {};
    const hasFieldFlagBefore = !!(dfBefore.purpose || dfBefore.instruction || dfBefore.aiAuto);
    const fieldValues = (opts.fieldValues && typeof opts.fieldValues === "object") ? opts.fieldValues : null;
    // Wave 2-C (D778 · #C103 §12.2 5번): 목적을 바꾸지 않은 부분 저장에서는 purpose 키를 생략해
    // v2_full_edit OFF 환경에서도 이미 extract_solo 로 저장된 크롭의 지시문·원문을 안전하게 저장한다
    const purposeDirtyBefore = !!(dfBefore.purpose || (m.dirtySpec && !hasFieldFlagBefore));
    const wantPurpose = fieldsSet
      ? fieldsSet.has("purpose")
      : !!(purposeDirtyBefore || (fieldValues && "purpose" in fieldValues));
    const wantInst = !fieldsSet || fieldsSet.has("instruction");
    const wantAiAuto = !fieldsSet || fieldsSet.has("aiAuto");
    const wantUseStyle = !!(fieldsSet && fieldsSet.has("useProjectStyle")) || opts.includeUseProjectStyle === true;
    const includeRaw = hasFieldsFilter
      ? fieldsSet.has("raw")
      : !!(
        opts.includeRaw
        || m.rawDirty
        || (opts.confirmStaleRaw && m.rawNeedsConfirm)
        || (opts.reconfirmBlockedManual && m.promptSource === "manual" && m.specState === "blocked" && !!(m.body_en || "").trim())
      );

    // #C18-5: 레퍼런스 변경 409 충돌 뒤 미저장 원문은 그 영역을 단일 선택해 확인·저장(confirmStaleRaw)하기 전까지 보내지 않는다
    if (includeRaw && m.rawNeedsConfirm && !opts.confirmStaleRaw) {
      const msg = "레퍼런스가 바뀐 뒤 원문 프롬프트 확인이 필요합니다 — 이 영역을 선택해 그림 번호를 확인하고 [저장]해 주세요.";
      throw Object.assign(new Error(msg), { staleRaw: true, rawNeedsConfirm: true, userMessage: msg });
    }

    const instIsDirty = !!(dfBefore.instruction || (m.dirtySpec && !hasFieldFlagBefore));
    const savingChangedPurpose = wantPurpose && !!(dfBefore.purpose || (m.dirtySpec && !dfBefore.instruction && !dfBefore.aiAuto));
    const savingChangedAiAuto = wantAiAuto && !!(dfBefore.aiAuto || (m.dirtySpec && !dfBefore.purpose && !dfBefore.instruction));

    const useRawBase = !!(includeRaw && m.editBaseSeen);
    const useInstBase = !!(wantInst && !fieldValues && instIsDirty && m.instEditBaseSeen);
    let seenToSend = m.seen;
    if (useRawBase && useInstBase) {
      seenToSend = (m.editBaseSeen !== m.seen) ? m.editBaseSeen : m.instEditBaseSeen;
    } else if (useRawBase) {
      seenToSend = m.editBaseSeen;
    } else if (useInstBase) {
      seenToSend = m.instEditBaseSeen;
    }
    const preSendValues = fieldValues ? {
      purpose: m.purpose,
      user_instruction_ko: m.user_instruction_ko || "",
      aiAuto: !!m.aiAuto,
      body_en: m.body_en || "",
    } : null;
    const preSendDirtyVer = fieldValues ? Object.assign(
      { purpose: 0, instruction: 0, aiAuto: 0, raw: 0 },
      m._dirtyVer || {}
    ) : null;
    const sent = {};
    const actualSentFields = new Set();
    const payload = {
      crop_id: patch.id,
      seen: seenToSend,
      crop_sig: m.crop_sig,
    };
    if (wantPurpose) {
      sent.purpose = (fieldValues && "purpose" in fieldValues) ? fieldValues.purpose : m.purpose;
      payload.purpose = sent.purpose;
      actualSentFields.add("purpose");
    }
    if (wantInst) {
      sent.user_instruction_ko = (fieldValues && "instruction" in fieldValues) ? (fieldValues.instruction || "") : (m.user_instruction_ko || "");
      payload.user_instruction_ko = sent.user_instruction_ko;
      actualSentFields.add("instruction");
    }
    if (wantAiAuto) {
      sent.aiAuto = (fieldValues && "aiAuto" in fieldValues) ? !!fieldValues.aiAuto : !!m.aiAuto;
      payload.ai_auto = sent.aiAuto;
      actualSentFields.add("aiAuto");
    }
    if (wantUseStyle) {
      sent.useProjectStyle = (fieldValues && "useProjectStyle" in fieldValues)
        ? !!fieldValues.useProjectStyle
        : (m.useProjectStyle !== false);
      payload.use_project_style = sent.useProjectStyle;
      actualSentFields.add("useProjectStyle");
    }
    if (includeRaw) {
      sent.body_en = (fieldValues && "raw" in fieldValues) ? (fieldValues.raw || "") : (m.body_en || "");
      payload.raw_prompt_override = sent.body_en;
      actualSentFields.add("raw");
    }
    try {
      const res = await Api.saveSpec(state.root, payload);
      if (res && !res.unsupported) {
        applySpecResponse(patch.id, res, {
          fromSave: true,
          includedRaw: includeRaw,
          sent,
          sentFields: actualSentFields,
          seenSent: seenToSend,
          confirmStaleRaw: !!opts.confirmStaleRaw,
          directFieldValues: !!fieldValues,
          preSendValues,
          preSendDirtyVer,
        });
        // #C18-4: 목적·AI 자동이 즉시 저장이 아닌 다른 길(다중 저장 등)로 바뀌어 저장되면 낡은 실행 취소 기록을 정리한다
        if (!opts.fromQuickSpec) {
          if (savingChangedPurpose) invalidateSpecHistory(patch.id, "purpose");
          if (savingChangedAiAuto) invalidateSpecHistory(patch.id, "aiAuto");
        }
        // #C43-8 보강: 지시문/목적 저장으로 서버 prompt_stale 이 달라질 수 있으므로 다음 동기화에서 crop_gen 을 다시 읽는다
        invalidateCropGen();
      }
      emit("selection");
      return res;
    } catch (err) {
      if (err && err.status === 409 && err.data && err.data.reason === "stale") {
        const hadRawConflict = !!(includeRaw || m.rawDirty);
        const hadInstConflict = !!(useInstBase || (wantInst && instIsDirty));
        const prevRawBase = m.editBaseSeen;
        const prevInstBase = m.instEditBaseSeen;
        m._selfShiftPreSeen = null;
        // Codex #2 · BL-60 ④:
        // - 지시문/원문을 보내지 않은 부분 저장(화풍 토글·목적·AI 자동 등)의 409 에서는 미저장 지시문/원문의 기준 seen 을 건드리지 않는다.
        // - 지시문(또는 원문) 저장이 409 충돌한 경우 기준 seen 을 비우지 않고, 재조회한 서버 최신 판으로 안전하게 재고정해
        //   두 번째 타 창 변경도 409 로 차단한다(재조회 실패 시 기존 기준 seen 유지).
        if (includeRaw) m.editBaseSeen = null;
        if (hadRawConflict) {
          m.rawNeedsConfirm = true;
        }
        await loadSpec(patch.id, true);
        const reloadedOk = !!(m._lastLoadOk && m.specLoaded && typeof m.seen === "string" && m.seen);
        if (includeRaw) {
          if (reloadedOk) {
            m.editBaseSeen = (m.rawDirty && m.seen !== "null") ? m.seen : null;
          } else {
            m.editBaseSeen = prevRawBase;
          }
        }
        if (hadInstConflict) {
          if (reloadedOk) {
            const stillDirtyInst = !!(
              (m.dirtyFields && m.dirtyFields.instruction)
              || (m.dirtySpec && (!m.dirtyFields || (!m.dirtyFields.purpose && !m.dirtyFields.aiAuto)))
            );
            m.instEditBaseSeen = stillDirtyInst ? m.seen : null;
          } else {
            m.instEditBaseSeen = prevInstBase;
          }
        }
        // #C15-4 · #C18-5: 원문 전송 중 409(stale) 가 나면 충돌한 영역을 단일 선택 중일 때만 원문 칸을 펼치고 확인을 안내한다
        if (includeRaw) {
          if (state.primaryId === patch.id && state.selectedIds.size === 1) {
            const det = document.getElementById("raw-prompt-details");
            if (det) det.open = true;
          }
          err.staleRaw = true;
          err.rawNeedsConfirm = true;
          err.userMessage = "레퍼런스가 바뀌었습니다 — 그림 번호를 확인한 뒤 다시 [저장]해 주세요";
        } else if (hadInstConflict) {
          err.staleInstruction = true;
          err.userMessage = "다른 곳에서 스펙이나 레퍼런스가 바뀌었습니다 — 최신 상태로 다시 읽었으니 지시문을 확인한 뒤 다시 [저장]해 주세요.";
        }
      }
      throw err;
    }
  }

  // #C21-3② · #C23-5 · #C30-4: 읽지 않은 영역의 목적·AI 자동을 누르고 응답 전에 생성·작성을 눌러도 빠지지 않도록 추적하며,
  // 서로 다른 두 칸을 잇달아 바꿔도 앞의 것이 취소되거나 같은 seen 으로 409 나지 않게 크롭별 직렬 큐 + 칸별 시퀀스로 처리하고
  // 선행 조회·저장이 실패로 끝난 크롭 ID 를 호출자에게 돌려줘 옛 값으로 작성이 나가지 않게 막는다
  const pendingQuickSpecPromises = new Set();
  const quickSpecQueues = new Map();

  async function awaitPendingQuickSpecs() {
    const failedCropIds = new Set();
    while (pendingQuickSpecPromises.size > 0) {
      const batch = [...pendingQuickSpecPromises];
      await Promise.allSettled(batch.map((entry) => entry.promise));
      for (const entry of batch) {
        if (entry.failed) failedCropIds.add(entry.cropId);
      }
    }
    return { failedCropIds: [...failedCropIds] };
  }

  // #C13-11 · #C18-2 · #C18-3 · #C18-4 · #C18-6① · #C21-2 · #C21-3② · #C21-4 · #C23-5 · #C30-4:
  // 단일 선택에서 목적·AI 자동을 바꿀 때 그 칸만 즉시 저장하고 정확한 이전 값 기준으로 토스트 [되돌리기] + Ctrl+Z 실행 취소를 제공한다
  function applyQuickSpecChange(patch, field, nextVal) {
    if (!patch || !patch.meta) return Promise.resolve(null);
    if (field !== "purpose" && field !== "aiAuto") return Promise.resolve(null);
    if (state.runFlowBusy || state.assistBusy) return Promise.resolve(null);
    const cropId = patch.id;
    const m = patch.meta;
    const normNext = field === "purpose" ? nextVal : !!nextVal;
    if (!m._quickSpecSeqByField || typeof m._quickSpecSeqByField !== "object") {
      m._quickSpecSeqByField = {};
    }
    const seq = (m._quickSpecSeqByField[field] = (m._quickSpecSeqByField[field] || 0) + 1);
    const entry = { promise: null, cropId, failed: false };

    const prevChain = quickSpecQueues.get(cropId) || Promise.resolve();
    const task = prevChain.catch(() => null).then(async () => {
      if (m._quickSpecSeqByField[field] !== seq) return null;
      // #C18-6① · #C21-3② · #C23-5 · #C26-4: 이미 접수된 즉시 저장은 뒤이어 생성/AI 작성이 눌려도
      // awaitPendingQuickSpecs() 가 끝날 때까지 기다려 주므로 assistBusy 로 취소하지 않고 끝까지 완료한다
      if (Api.can("v2_spec_edit") && !m.specLoaded && !m.needsApplyForSpec) {
        await loadSpec(cropId, false);
        if (m._quickSpecSeqByField[field] !== seq) return null;
        if (!m.specLoaded && !m.needsApplyForSpec) {
          await loadSpec(cropId, true);
          if (m._quickSpecSeqByField[field] !== seq) return null;
        }
        if (!m.specLoaded && !m.needsApplyForSpec) {
          entry.failed = true;
          toast("서버에서 기존 스펙을 읽지 못했습니다 — 잠시 후 다시 시도해 주세요.", "err");
          // #C33-1: 브라우저가 이미 뒤집어 둔 체크박스(#chk-ai-auto)와 목적 단추를 실제 값으로 되돌린다
          emit("selection");
          return null;
        }
      }

      const prevVal = field === "purpose" ? m.purpose : !!m.aiAuto;
      const wasDirty = !!(m.dirtyFields && m.dirtyFields[field]);
      if (prevVal === normNext && !wasDirty) return null;

      m[field] = normNext;
      markFieldDirty(m, field);
      emit("selection");
      if (!Api.can("v2_spec_edit")) return null;

      try {
        const res = await savePatchSpec(patch, {
          fields: [field],
          fromQuickSpec: true,
        });
        if (!res || res.unsupported) return res;
        if (prevVal !== normNext) {
          const patchName = patch.name;
          const restoreField = async (targetVal, expectedCurVal) => {
            const curPatch = getPatch(cropId);
            if (!curPatch) throw new Error("해당 수정 영역을 찾을 수 없습니다.");
            // #C21-4: 강제 GET /spec 의 실제 서버 응답 값과 기대값을 직접 대조해 다른 창의 변경을 놓치지 않는다
            if (Api.can("v2_spec_edit")) {
              const freshRes = await Api.getSpec(state.root, cropId);
              if (!freshRes) throw new Error("서버에서 최신 스펙을 읽지 못했습니다.");
              applySpecResponse(cropId, freshRes);
              const sv2 = (freshRes.v2 && typeof freshRes.v2 === "object") ? freshRes.v2 : null;
              const serverVal = field === "purpose"
                ? ((sv2 && sv2.purpose) || "correct")
                : (sv2 && typeof sv2.ai_auto === "boolean" ? sv2.ai_auto : true);
              if (serverVal !== expectedCurVal) {
                throw Object.assign(new Error("이미 다른 값으로 변경되어 실행 취소를 건너뛰었습니다."), {
                  skippedStaleHistory: true,
                });
              }
            }
            const localDirty = !!(curPatch.meta.dirtyFields && curPatch.meta.dirtyFields[field]);
            const localVal = field === "purpose" ? curPatch.meta.purpose : !!curPatch.meta.aiAuto;
            if (localDirty && localVal !== expectedCurVal) {
              throw Object.assign(new Error("이미 다른 값으로 변경되어 실행 취소를 건너뛰었습니다."), {
                skippedStaleHistory: true,
              });
            }
            // #C21-2 · #C23-6: 서버 저장이 성공한 뒤에만 화면 값이 바뀌도록 fieldValues 로 전송하고 저장 전에는 화면/dirty 를 건드리지 않는다
            await savePatchSpec(curPatch, {
              fields: [field],
              fieldValues: { [field]: targetVal },
              fromQuickSpec: true,
            });
            emit("selection");
          };
          const label = field === "purpose"
            ? `목적 변경 (${patchName}: ${Data.purposeInfo(prevVal).short} → ${Data.purposeInfo(normNext).short})`
            : `AI 자동 ${normNext ? "켜기" : "끄기"} (${patchName})`;
          pushHistory(
            label,
            () => restoreField(prevVal, normNext),
            () => restoreField(normNext, prevVal),
            { kind: "spec-field", cropId, field, beforeVal: prevVal, afterVal: normNext }
          );
          const histEntryId = state.history[state.histIndex] && state.history[state.histIndex].id;
          const msg = field === "purpose"
            ? `"${patchName}" 목적을 「${Data.purposeInfo(normNext).label}」(으)로 저장했습니다.`
            : `"${patchName}" AI 자동 최적화를 ${normNext ? "켰습니다" : "껐습니다"}.`;
          toast(msg, "ok", {
            label: "되돌리기",
            onClick: () => {
              if (state.runFlowBusy || state.assistBusy) {
                toast(state.assistBusy ? "AI 프롬프트 작성이 끝난 뒤 되돌려 주세요." : "생성 흐름이 진행 중일 때는 되돌릴 수 없습니다.");
                return false;
              }
              const top = state.history[state.histIndex];
              if (top && top.id === histEntryId) undoHistory();
              else toast("이후 다른 변경이 있어 히스토리 패널에서 되돌려 주세요.");
            },
          });
        }
        return res;
      } catch (err) {
        if (m._quickSpecSeqByField[field] === seq && !m.needsApplyForSpec) {
          entry.failed = true;
        }
        toast(`지시문 저장 실패: ${(err && (err.userMessage || err.message)) || "저장 실패"}`, "err");
        emit("selection");
        return null;
      }
    });

    const tracked = task.finally(() => {
      pendingQuickSpecPromises.delete(entry);
      if (quickSpecQueues.get(cropId) === tracked) quickSpecQueues.delete(cropId);
    });
    entry.promise = tracked;
    quickSpecQueues.set(cropId, tracked);
    pendingQuickSpecPromises.add(entry);
    return tracked;
  }

  function projectPrepareRaw() {
    const P = state.P;
    if (!P) return {};
    return (P.settings && P.settings.prepare)
      || (P.derived && P.derived.settings && P.derived.settings.prepare)
      || (P.values && P.values.prepare)
      || {};
  }

  function projectPrepare() {
    const p = projectPrepareRaw();
    const catalog = Data.modelCatalog();
    const defModel = (p && p.model) || (catalog[0] && catalog[0].name) || "gpt-image-2.6-sunburst";
    const info = Data.findModel(defModel);
    const mergedOpts = Object.assign({}, info ? info.opt_defaults : {}, (p && p.opts) || {});
    if (p && p.image_size !== undefined) mergedOpts.image_size = p.image_size;
    if (p && p.thinking_level !== undefined) mergedOpts.thinking_level = p.thinking_level;
    return {
      model: defModel,
      quality: (p && p.quality) || (info && info.default_quality) || "max",
      n: Number((p && p.n) || 4),
      complexity: (p && p.complexity) || "high",
      opts: mergedOpts,
    };
  }

  function buildPreparePayload(patch = {}) {
    const base = Object.assign({}, projectPrepareRaw());
    const next = Object.assign({}, base, patch);
    delete next.opts;
    const modelChanged = ("model" in patch) && patch.model !== base.model;
    const m = Data.findModel(next.model || projectPrepare().model);
    if (m) {
      if ((modelChanged || ("quality" in patch)) && Array.isArray(m.qualities) && m.qualities.length && !m.qualities.includes(next.quality)) {
        next.quality = m.default_quality || m.qualities[0];
      }
      if ((modelChanged || ("n" in patch)) && Number(next.n) > m.max_n) {
        next.n = m.max_n;
      }
      // #C07-8: 사용자가 바꾸지 않은 다른 모델 전용 옵션(image_size·thinking_level)은 기존 저장값을 보존한다
      for (const optKey of ["image_size", "thinking_level"]) {
        if (!modelChanged && !(optKey in patch)) continue;
        const choices = m.opts && m.opts[optKey];
        if (choices && choices.length && !choices.includes(next[optKey])) {
          next[optKey] = (m.opt_defaults && m.opt_defaults[optKey]) || choices[0];
        }
      }
    }
    return next;
  }

  function isPatchCheckedForRun(cropId) {
    return !state.runUncheckedIds.has(cropId);
  }

  function setPatchCheckedForRun(cropId, on) {
    if (on) state.runUncheckedIds.delete(cropId);
    else state.runUncheckedIds.add(cropId);
    emit("selection");
  }

  function setAllCheckedForRun(on) {
    state.runUncheckedIds.clear();
    if (!on) {
      for (const p of getPatches()) state.runUncheckedIds.add(p.id);
    }
    emit("selection");
  }

  // BL-46 (#C89): 서버 모드 계획(run.by_crop[cropId].failures)을 읽는다.
  // failures 키가 없는 옛 서버/로컬판 응답이면 null 을 반환해 실패 표시·재시도 단추를 그리지 않는다.
  function getCropFailures(cropId) {
    const byCrop = state.plan && state.plan.run && state.plan.run.by_crop;
    if (!byCrop || typeof byCrop !== "object") return null;
    const row = byCrop[cropId];
    if (!row || typeof row !== "object" || !Object.prototype.hasOwnProperty.call(row, "failures")) return null;
    if (!Array.isArray(row.failures)) return null;
    return row.failures;
  }

  function getPatches() {
    const layoutCrops = (state.L && Array.isArray(state.L.crops)) ? state.L.crops : [];
    const stateCrops = (state.S && Array.isArray(state.S.crops)) ? state.S.crops : [];
    const targets = (state.S && Array.isArray(state.S.targets)) ? state.S.targets : [];
    const refCrops = (state.R && Array.isArray(state.R.crops)) ? state.R.crops : [];

    const stateMap = new Map(stateCrops.map((c) => [c.id, c]));
    const refMap = new Map(refCrops.map((c) => [c.id, c]));
    let sourceList = layoutCrops.length ? layoutCrops.slice() : stateCrops.slice();

    // S.z.crops 기준 위→아래 (Z-order 높은 레이어가 목록 위쪽)
    const zIds = state.S && state.S.z && Array.isArray(state.S.z.crops) ? state.S.z.crops : null;
    if (zIds && zIds.length) {
      const ranks = new Map(zIds.map((id, i) => [id, i]));
      sourceList.sort((a, b) => {
        const az = ranks.get(a.id), bz = ranks.get(b.id);
        if (az !== undefined || bz !== undefined) return (bz ?? -1) - (az ?? -1);
        return (a.name || a.id).localeCompare(b.name || b.id, undefined, { numeric: true });
      });
    }

    const prep = projectPrepare();
    const canCropModel = Api.can("v2_crop_model");

    return sourceList.map((raw, idx) => {
      const sc = stateMap.get(raw.id) || raw;
      const rc = refMap.get(raw.id) || null;
      const cropTargets = targets.filter((t) => t.crop_id === raw.id);
      const chosenKey = state.selectedTargetByCrop.get(raw.id);
      const activeTarget = (chosenKey && cropTargets.find((t) => t.key === chosenKey)) || cropTargets[0] || null;
      const meta = ensurePatchMeta(raw.id, raw);
      const cg = canCropModel ? (state.cropGenById.get(raw.id) || null) : null;
      const eff = (cg && cg.effective && typeof cg.effective === "object") ? cg.effective : null;
      const cropGenBroken = !!(cg && cg.effective === null && cg.error);
      const effectiveModel = eff ? eff.model : (cropGenBroken ? "" : prep.model);
      const modelInfo = effectiveModel ? Data.findModelExact(effectiveModel) : null;
      const effectiveQuality = eff ? eff.quality : (cropGenBroken ? "" : prep.quality);
      const effectiveCount = eff ? eff.n : (cropGenBroken ? 0 : prep.n);
      const effectiveOpts = eff ? (eff.opts || {}) : (cropGenBroken ? {} : (prep.opts || {}));
      const effectiveComplexity = eff ? (eff.complexity ?? null) : (cropGenBroken ? null : (prep.complexity ?? null));
      const effectiveInherit = (eff && eff.inherit && typeof eff.inherit === "object")
        ? { model: !!eff.inherit.model, n: !!eff.inherit.n }
        : { model: !cropGenBroken, n: true };
      const effectiveClamped = (eff && eff.clamped !== undefined && eff.clamped !== null) ? eff.clamped : null;
      const rect = Array.isArray(raw.rect) ? raw.rect : (Array.isArray(sc.rect) ? sc.rect : [0, 0, 512, 512]);
      const pickedKeys = activeTarget && Array.isArray(activeTarget.pick_keys) ? activeTarget.pick_keys : [];
      const pickedCand = pickedKeys.length
        ? (activeTarget.candidates || []).find((c) => c.key === pickedKeys[0]) || null : null;
      const anyPicked = cropTargets.some((t) => Array.isArray(t.pick_keys) && t.pick_keys.length > 0);
      const cropFailures = getCropFailures(raw.id);
      // Wave 2-A (#C103 §12.2 · D756 · D758): 저장된 is_full 표시 및 서버 계산 요청 크기·저해상도 경고는 플래그와 무관하게 읽는다
      const isFull = raw.is_full === true;
      const cgHasFullSize = !!(canCropModel && cg && !cropGenBroken
        && Array.isArray(cg.request_size) && cg.request_size.length === 2
        && Number.isFinite(Number(cg.request_size[0])) && Number.isFinite(Number(cg.request_size[1])));
      const specHasFullSize = !!(meta && !cropGenBroken
        && Array.isArray(meta.specRequestSize) && meta.specRequestSize.length === 2);
      const requestSize = isFull
        ? (cgHasFullSize
          ? [Number(cg.request_size[0]), Number(cg.request_size[1])]
          : (specHasFullSize ? meta.specRequestSize.slice(0, 2) : null))
        : null;
      const lowResWarn = isFull && !cropGenBroken
        ? (cgHasFullSize ? cg.low_res_warn === true : (specHasFullSize ? meta.specLowResWarn === true : false))
        : false;
      const requestProblem = isFull && !cropGenBroken
        ? (cgHasFullSize
          ? ((typeof cg.request_problem === "string" && cg.request_problem.trim()) ? cg.request_problem.trim() : "")
          : (specHasFullSize ? (meta.specRequestProblem || "") : ""))
        : "";
      return {
        index: idx + 1,
        id: raw.id,
        name: raw.name || sc.name || raw.id,
        rect,
        isFull,
        requestSize,
        lowResWarn,
        requestProblem,
        locked: !!(raw.locked ?? sc.locked),
        note: raw.note ?? sc.note ?? "",
        layoutTargets: Array.isArray(raw.targets) ? raw.targets : [],
        stateCrop: sc,
        refCrop: rc,
        sendAll: Api.can("v2_smart_refs") ? !!(rc && rc.send_all === true) : false,
        refStatus: (rc && typeof rc.status === "string") ? rc.status : "same",
        targets: cropTargets,
        target: activeTarget,
        candidates: activeTarget ? (activeTarget.candidates || []) : [],
        pickedKeys,
        pickedCand,
        anyPicked,
        failures: cropFailures,
        failureCount: Array.isArray(cropFailures) ? cropFailures.length : 0,
        seam: state.seamsByCrop.get(raw.id) || null,
        meta,
        selectedForRun: isPatchCheckedForRun(raw.id),
        effectiveModel,
        modelInfo,
        effectiveQuality,
        effectiveCount,
        effectiveOpts,
        effectiveComplexity,
        effectiveInherit,
        effectiveClamped,
        cropGen: cg,
        cropGenApplied: cg ? !!cg.applied : true,
        cropGenRatio: cg ? (cg.ratio || null) : null,
        cropGenAvailable: cg ? cg.available !== false : (modelInfo ? modelInfo.available !== false : true),
        cropGenWhy: cg ? (cg.why || null) : (modelInfo ? modelInfo.why : null),
        cropGenPromptStale: cg ? !!cg.prompt_stale : false,
        cropGenError: cg ? (cg.error || null) : null,
        cropGenBroken,
      };
    });
  }

  let maskSwitchAsking = false;
  let maskOpenInFlight = null;
  let maskOpenSeq = 0;
  let maskOpenErrorKey = "";

  function clearMaskFinalRetryTimer(ms) {
    if (!ms || !ms.finalRetryTimer) return;
    clearTimeout(ms.finalRetryTimer);
    ms.finalRetryTimer = null;
  }

  function closeMaskSession() {
    // BL-29: 로딩 중인 openMaskSession 이 닫기 이후 뒤늦게 도착해 세션을 되살리지 못하도록 세대를 무효화한다
    maskOpenSeq += 1;
    maskOpenInFlight = null;
    if (!state.mask) return;
    clearMaskFinalRetryTimer(state.mask);
    state.mask = null;
    emit("mask");
    emit("mask-stack");
  }

  function restoreSelectionToMask(ms) {
    if (!ms || !ms.key) return false;
    for (const p of getPatches()) {
      for (const tg of (p.targets || [])) {
        if ((tg.candidates || []).some((c) => c.key === ms.key)) {
          state.selectedIds = new Set([p.id]);
          state.primaryId = p.id;
          state.selectedTargetByCrop.set(p.id, tg.key);
          state.selectedCandByTarget.set(tg.key, ms.key);
          emit("selection");
          return true;
        }
      }
    }
    return false;
  }

  function askUnsavedMaskChoice() {
    return Data.askDialogChoice(
      "이전 후보에 저장하지 않은 마스크 붓 편집이 있습니다. 어떻게 할까요?",
      [
        { id: "save", label: "저장하기", primary: true },
        { id: "discard", label: "버리기", danger: true },
        { id: "cancel", label: "계속 편집" },
      ],
      { title: "마스크 편집 확인", cancelId: "cancel", focusId: "save" }
    );
  }

  function syncMaskWithActiveCandidate(opts = {}) {
    const patch = primaryPatch();
    const cand = currentCandidate(patch);
    const candPicked = !!(cand && isCandidatePicked(patch, cand));
    // BL-35: 아직 state.mask 가 생성되기 전(로딩 중)에 다른 후보로 바뀌거나 선택이 풀리거나 ★ 해제되면 진행 중 열기 요청을 무효화한다
    if (maskOpenInFlight && (!cand || !candPicked || cand.key !== maskOpenInFlight.key)) {
      maskOpenSeq += 1;
      maskOpenInFlight = null;
    }
    if (!state.mask) return;
    if (cand && candPicked && cand.key === state.mask.key) return;
    // #C13-7 · #C15-5: 미저장 획이 없으면 즉시 닫고, 있으면 명시적 「버리기」나 저장 성공 전까지 편집 판을 유지한다
    //                  Esc/닫기는 「계속 편집(cancel)」으로 처리해 획을 절대 버리지 않는다
    if (!state.mask.dirty) {
      closeMaskSession();
      return;
    }
    if (opts.fromPoll || maskSwitchAsking) return;
    const pendingMask = state.mask;
    maskSwitchAsking = true;
    askUnsavedMaskChoice().then(async (choice) => {
      if (choice === "discard") {
        if (state.mask === pendingMask) closeMaskSession();
        return;
      }
      if (choice !== "save") {
        if (state.mask === pendingMask) {
          restoreSelectionToMask(pendingMask);
          toast("마스크 편집을 유지합니다 — 저장하거나 [버리기]를 선택해 주세요.");
        }
        return;
      }
      const res = await saveMaskSession(pendingMask);
      // 저장이 실제로 성공(dirty 해제)했을 때만 닫는다 — 409 거절·실패·저장 중 추가 획 시 편집 판과 획을 보존하고 선택을 복원한다(BL-26)
      if (res && res.ok && !res.conflict && !pendingMask.dirty) {
        const latestP = primaryPatch();
        const latest = currentCandidate(latestP);
        if (state.mask === pendingMask && (!latest || !isCandidatePicked(latestP, latest) || latest.key !== pendingMask.key)) {
          closeMaskSession();
        }
      } else if (state.mask === pendingMask && pendingMask.dirty) {
        restoreSelectionToMask(pendingMask);
      }
    }).finally(() => {
      maskSwitchAsking = false;
      if (state.mask && !state.mask.dirty) {
        const latestP = primaryPatch();
        const latest = currentCandidate(latestP);
        if (!latest || !isCandidatePicked(latestP, latest) || latest.key !== state.mask.key) closeMaskSession();
      }
      // Codex #5: 확인창이 끝난 뒤 새 채택 후보로 마스크 미리보기를 자동 복원할 수 있도록 알린다
      emit("mask-switch-done");
    });
  }

  function selectTargetForCrop(cropId, targetKey) {
    if (!cropId || !targetKey) return;
    state.selectedTargetByCrop.set(cropId, targetKey);
    syncMaskWithActiveCandidate();
    emit("selection");
  }

  async function moveCropZ(cropId, side, anchor, skipHistory = false) {
    if (!state.root || !state.S || !cropId || !anchor) return null;
    if (side !== "step" && cropId === anchor) return null;
    try {
      const res = await Api.reorderZ(state.root, {
        scope: "crops", op: "move", item: cropId, [side]: anchor, seen: state.S.rev,
      });
      if (!res || !res.ok) return null;
      if (Array.isArray(res.effective)) {
        state.S.z = { crops: res.effective, manual: !!(res.order && res.order.length) };
      }
      if (!skipHistory && side === "step" && (anchor === "up" || anchor === "down") && res.changed !== false) {
        const inv = anchor === "up" ? "down" : "up";
        pushHistory(`레이어 순서 ${anchor === "up" ? "위로" : "아래로"}`,
          () => moveCropZ(cropId, "step", inv, true),
          () => moveCropZ(cropId, "step", anchor, true));
      }
      if (res.moved !== false) {
        toast(res.changed === false
          ? "겹치지 않는 패치끼리는 합성 결과가 같아 순서를 바꾸지 않았습니다."
          : "패치 겹침 순서를 적용했습니다.", res.changed === false ? "" : "ok");
      }
      await refreshAll(true);
      // Codex #7: 패치 겹침 순서 변경 후 열린 마스크 세션이 있으면 layers.sig(under/over)를 비파괴 갱신한다
      if (res.changed !== false && state.mask && state.mask.info && state.mask.info.crop_id) {
        loadMaskStack(state.mask.info.crop_id, state.mask.key, true).catch(() => {});
      }
      return res;
    } catch (err) {
      toast(`레이어 순서 변경 실패: ${err.message}`, "err");
      await refreshAll(true);
      return null;
    }
  }

  function getPatch(id) {
    return getPatches().find((p) => p.id === id) || null;
  }

  // 버그 2 영구 수정: 선택 해제(primaryId === null) 시 절대 list[0]을 강제 반환하지 않음!
  function primaryPatch() {
    if (!state.primaryId) return null;
    return getPatches().find((p) => p.id === state.primaryId) || null;
  }

  function selectedPatches() {
    if (!state.selectedIds.size) return [];
    const list = getPatches();
    return list.filter((p) => state.selectedIds.has(p.id));
  }

  function clearSelection() {
    clearAllFocusSeen(null);
    state.primaryId = null;
    state.selectedIds.clear();
    state.initialSelectionDone = true;
    syncMaskWithActiveCandidate();
    emit("selection");
  }

  function currentCandidate(patch) {
    const p = patch === undefined ? primaryPatch() : patch;
    if (!p || !p.target || !p.candidates.length) return null;
    const key = state.selectedCandByTarget.get(p.target.key);
    return p.candidates.find((c) => c.key === key) || p.pickedCand || p.candidates[0] || null;
  }

  function selectCandidate(targetKey, candKey) {
    state.selectedCandByTarget.set(targetKey, candKey);
    syncMaskWithActiveCandidate();
    emit("selection");
  }

  // ── 유니티식 다중 선택 (Shift 범위 · Ctrl 토글 · 마지막 1개 Ctrl 클릭 시 선택 해제) ──
  function selectPatch(id, opts = {}) {
    if (!id) {
      clearSelection();
      return;
    }
    const list = getPatches();
    if (!list.some((p) => p.id === id)) return;
    state.initialSelectionDone = true;

    if (opts.shift && state.lastClickedId) {
      const a = list.findIndex((p) => p.id === state.lastClickedId);
      const b = list.findIndex((p) => p.id === id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        if (!opts.ctrl) state.selectedIds.clear();
        for (let i = lo; i <= hi; i++) state.selectedIds.add(list[i].id);
        if (state.primaryId !== id) clearAllFocusSeen(id);
        state.primaryId = id;
        syncMaskWithActiveCandidate();
        emit("selection");
        if (Api.can("v2_spec_edit")) {
          for (const sid of state.selectedIds) loadSpec(sid);
        }
        return;
      }
    }
    if (opts.ctrl) {
      if (state.selectedIds.has(id)) {
        state.selectedIds.delete(id);
        if (state.primaryId === id) {
          const nextPrimary = state.selectedIds.size ? [...state.selectedIds][0] : null;
          clearAllFocusSeen(nextPrimary);
          state.primaryId = nextPrimary;
        }
      } else {
        state.selectedIds.add(id);
        if (state.primaryId !== id) clearAllFocusSeen(id);
        state.primaryId = id;
      }
      state.lastClickedId = id;
      syncMaskWithActiveCandidate();
      emit("selection");
      if (Api.can("v2_spec_edit")) {
        for (const sid of state.selectedIds) loadSpec(sid);
      }
      return;
    }
    if (state.primaryId !== id) clearAllFocusSeen(id);
    state.selectedIds = new Set([id]);
    state.primaryId = id;
    state.lastClickedId = id;
    syncMaskWithActiveCandidate();
    emit("selection");
    if (Api.can("v2_spec_edit")) loadSpec(id);
  }

  function selectAllPatches() {
    const list = getPatches();
    state.initialSelectionDone = true;
    state.selectedIds = new Set(list.map((p) => p.id));
    if (!state.primaryId && list[0]) state.primaryId = list[0].id;
    emit("selection");
  }

  function getCommonOrMixed(patches, getter) {
    if (!patches.length) return { mixed: false, value: null };
    const first = getter(patches[0]);
    for (let i = 1; i < patches.length; i++) {
      if (getter(patches[i]) !== first) return { mixed: true, value: null };
    }
    return { mixed: false, value: first };
  }

  // ── 포토샵식 히스토리 타임라인 ──
  let historyBusy = false;

  function pushHistory(label, undoFn, redoFn, meta = null) {
    const entry = {
      id: Date.now() + "-" + Math.random().toString(36).slice(2, 6),
      label,
      time: new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }),
      undoFn,
      redoFn,
      meta: meta || null,
    };
    if (state.histIndex < state.history.length - 1) {
      state.history = state.history.slice(0, state.histIndex + 1);
    }
    state.history.push(entry);
    if (state.history.length > MAX_HISTORY) state.history.shift();
    state.histIndex = state.history.length - 1;
    emit("history");
  }

  // #C18-4: 같은 영역·칸이 다른 길(다중 저장 등)로 저장되면 그 칸에 대한 낡은 실행 취소 기록을 제거한다
  function invalidateSpecHistory(cropId, field) {
    if (!cropId || !field || !state.history.length) return;
    let nextIdx = state.histIndex;
    const kept = [];
    for (let i = 0; i < state.history.length; i++) {
      const h = state.history[i];
      const match = !!(h && h.meta && h.meta.kind === "spec-field"
        && h.meta.cropId === cropId && h.meta.field === field);
      if (match) {
        if (i <= state.histIndex) nextIdx -= 1;
      } else {
        kept.push(h);
      }
    }
    if (kept.length !== state.history.length) {
      state.history = kept;
      state.histIndex = Math.max(-1, Math.min(kept.length - 1, nextIdx));
      emit("history");
    }
  }

  async function undoHistory() {
    // #C18-3 · R2-4 · #C43-9 · #C46-1: 생성 흐름·무료 반영·AI 프롬프트 작성·모델/기본 설정 저장 진행 중에는 실행 취소를 잠근다
    if (state.runFlowBusy || state.assistBusy || state.cropGenBusy || state.pipelineSettingsBusy || state.freeApplyBusy) {
      toast(
        (state.cropGenBusy || state.pipelineSettingsBusy)
          ? "모델 설정 저장이 끝난 뒤 실행 취소해 주세요."
          : state.freeApplyBusy ? "합성 적용이 끝난 뒤 실행 취소해 주세요."
          : state.assistBusy ? "AI 프롬프트 작성이 끝난 뒤 실행 취소해 주세요." : "생성 흐름이 진행 중일 때는 실행 취소할 수 없습니다."
      );
      return false;
    }
    if (historyBusy || state.histIndex < 0) return false;
    historyBusy = true;
    const entry = state.history[state.histIndex];
    try {
      // #C21-2: 서버 저장이 성공한 뒤에만 기록 위치(histIndex)를 옮긴다
      if (typeof entry.undoFn === "function") await entry.undoFn();
      state.histIndex -= 1;
      toast(`실행 취소: ${entry.label}`);
      return true;
    } catch (err) {
      if (err && err.skippedStaleHistory) {
        // #C43-5 보강 · BL-08: 상한 초과·이미 바뀐 값 등으로 영구 복원 불가능한 기록을 indexOf 로 정확히 찾아 제거한다
        const idx = state.history.indexOf(entry);
        if (idx >= 0) {
          state.history.splice(idx, 1);
          if (idx <= state.histIndex) state.histIndex -= 1;
        }
        toast(err.message);
      } else {
        toast(`실행 취소 실패: ${err.message}`, "err");
      }
      return false;
    } finally {
      historyBusy = false;
      emit("history");
    }
  }

  async function redoHistory() {
    // #C18-3 · R2-4 · #C43-9 · #C46-1: 생성 흐름·무료 반영·AI 프롬프트 작성·모델/기본 설정 저장 진행 중에는 다시 실행을 잠근다
    if (state.runFlowBusy || state.assistBusy || state.cropGenBusy || state.pipelineSettingsBusy || state.freeApplyBusy) {
      toast(
        (state.cropGenBusy || state.pipelineSettingsBusy)
          ? "모델 설정 저장이 끝난 뒤 다시 실행해 주세요."
          : state.freeApplyBusy ? "합성 적용이 끝난 뒤 다시 실행해 주세요."
          : state.assistBusy ? "AI 프롬프트 작성이 끝난 뒤 다시 실행해 주세요." : "생성 흐름이 진행 중일 때는 다시 실행할 수 없습니다."
      );
      return false;
    }
    if (historyBusy || state.histIndex >= state.history.length - 1) return false;
    historyBusy = true;
    const entry = state.history[state.histIndex + 1];
    try {
      // #C21-2: 서버 저장이 성공한 뒤에만 기록 위치(histIndex)를 옮긴다
      if (typeof entry.redoFn === "function") await entry.redoFn();
      state.histIndex += 1;
      toast(`다시 실행: ${entry.label}`);
      return true;
    } catch (err) {
      if (err && err.skippedStaleHistory) {
        // #C43-5 보강 · BL-08: 다시 실행에서 건너뛴 영구 불가 기록도 indexOf 로 정확히 찾아 제거한다
        const idx = state.history.indexOf(entry);
        if (idx >= 0) {
          state.history.splice(idx, 1);
          if (idx <= state.histIndex) state.histIndex -= 1;
        }
        toast(err.message);
      } else {
        toast(`다시 실행 실패: ${err.message}`, "err");
      }
      return false;
    } finally {
      historyBusy = false;
      emit("history");
    }
  }

  async function jumpHistory(targetIdx) {
    if (state.runFlowBusy || state.assistBusy || state.cropGenBusy || state.pipelineSettingsBusy || state.freeApplyBusy) {
      toast(
        (state.cropGenBusy || state.pipelineSettingsBusy)
          ? "모델 설정 저장이 끝난 뒤 히스토리를 이동해 주세요."
          : state.freeApplyBusy ? "합성 적용이 끝난 뒤 히스토리를 이동해 주세요."
          : state.assistBusy ? "AI 프롬프트 작성이 끝난 뒤 히스토리를 이동해 주세요." : "생성 흐름이 진행 중일 때는 히스토리를 이동할 수 없습니다."
      );
      return false;
    }
    // #C43-5 보강: 중간 기록이 건너뛰기(제거)되어도 원래 목표 기록까지 계속 이동하되,
    // 사용자가 고른 목표 기록 자체가 제거된 경우에는 다음 기록을 대신 실행하지 않고 즉시 멈춘다
    const targetEntry = (targetIdx >= 0 && targetIdx < state.history.length) ? state.history[targetIdx] : null;
    const resolveTarget = () => {
      if (targetIdx < 0) return -1;
      if (!targetEntry) return Math.min(targetIdx, state.history.length - 1);
      const idx = state.history.indexOf(targetEntry);
      return idx >= 0 ? idx : null;
    };
    while (true) {
      const t = resolveTarget();
      if (t === null || state.histIndex <= t) break;
      const prevIdx = state.histIndex;
      const prevLen = state.history.length;
      const ok = await undoHistory();
      if (!ok && state.histIndex === prevIdx && state.history.length === prevLen) break;
    }
    while (true) {
      const t = resolveTarget();
      if (t === null || state.histIndex >= t) break;
      const prevIdx = state.histIndex;
      const prevLen = state.history.length;
      const ok = await redoHistory();
      if (!ok && state.histIndex === prevIdx && state.history.length === prevLen) break;
    }
    return true;
  }

  // ── 서버 상태 동기화 & 레이아웃 쓰기 큐 ──
  let layoutWritePendingCount = 0;
  const activeLayoutWriteEntries = new Set();

  function enqueueLayout(fn) {
    layoutWritePendingCount += 1;
    const entry = { promise: null, failed: false, error: "" };
    const run = state.layoutQueue.then(fn);
    const done = run.then((v) => v, (err) => {
      entry.failed = true;
      entry.error = (err && (err.userMessage || err.message)) || "영역(레이아웃) 저장 실패";
      throw err;
    }).finally(() => {
      layoutWritePendingCount = Math.max(0, layoutWritePendingCount - 1);
      activeLayoutWriteEntries.delete(entry);
    });
    entry.promise = done;
    activeLayoutWriteEntries.add(entry);
    state.layoutQueue = done.catch(() => {});
    return done;
  }

  function hasPendingLayoutWrite() {
    return layoutWritePendingCount > 0;
  }

  function captureActiveLayoutWrites() {
    return [...activeLayoutWriteEntries];
  }

  async function awaitLayoutWrites(opts = {}) {
    const returnDetail = !!(opts && opts.returnDetail);
    const waited = [];
    const seen = new Set();
    const collect = (e) => {
      if (e && !seen.has(e)) {
        seen.add(e);
        waited.push(e);
      }
    };
    if (opts && Array.isArray(opts.preCaptured)) {
      for (const e of opts.preCaptured) collect(e);
    }
    while (activeLayoutWriteEntries.size > 0) {
      const batch = [...activeLayoutWriteEntries];
      for (const e of batch) collect(e);
      await Promise.allSettled(batch.map((e) => e.promise));
    }
    await state.layoutQueue.catch(() => {});
    if (!returnDetail) return;
    const failedEntry = waited.find((e) => e && e.failed);
    return failedEntry
      ? { ok: false, failed: true, error: failedEntry.error || "영역(레이아웃) 저장 실패" }
      : { ok: true, failed: false, error: "" };
  }

  let lastKnownLayoutRev = null;
  let lastOwnLayoutRev = null;
  let pollGen = 0;

  async function loadLayout() {
    if (!state.root) return false;
    try {
      const nextL = await Api.getLayout(state.root);
      const nextRev = nextL && nextL.rev !== undefined ? nextL.rev : null;
      // #C07-7: 바깥(다른 탭·v1 등)에서 레이아웃 판이 바뀌었으면 오래된 실행 취소 기록을 비운다
      if (lastKnownLayoutRev !== null && nextRev !== lastKnownLayoutRev && nextRev !== lastOwnLayoutRev) {
        if (state.history.length) {
          state.history = [];
          state.histIndex = -1;
          emit("history");
        }
      }
      lastKnownLayoutRev = nextRev;
      state.L = nextL;
      return true;
    } catch (_) {
      /* layout 라우트 없는 환경이면 state.S.crops 로 유지 */
      return false;
    }
  }

  // #C30-3 · #C33-2 · #C33-3 · #C33-4:
  // - 첫 레퍼런스 쓰기 전부터 진행 중 표지(activeRefWritePromises)와 쓰기 세대(refsWriteEpoch)를 올려 다중 연결 도중 생성 클릭을 대기시킨다
  // - 조회 순번(refsLoadSeq)과 세대 번호로 쓰기 전에 떠났거나 더 최신 조회보다 늦게 온 GET /refs 응답을 폐기한다
  // - 첫 프로젝트 진입에서 /refs 조회가 실패해 state.R 이 비어 있으면 생성 전에 다시 읽고 실패 시 중단한다
  let refsDirtyAfterWrite = false;
  let refsWriteEpoch = 0;
  let refsLoadSeq = 0;
  let refsLoadedOnce = false;
  const activeRefWritePromises = new Set();
  const activeRefWriteMeta = new Map();
  const pendingRefRefreshPromises = new Set();
  const pendingRefRefreshMeta = new Map();
  let pendingSelfShiftExpectedRefsRev = null;
  let selfShiftVerified = false;

  // BL-59: 이 창 자신이 레퍼런스 쓰기 또는 무료 반영을 시작하기 직전 각 영역의 기준 seen 스냅샷을 기록한다.
  // 쓰기 직전에 이미 다른 창 변경으로 불일치가 난 영역(instEditBaseSeen !== preSeen)은 절대 전진 대상에 넣지 않는다.
  function beginSelfSpecShift(cropIds = null) {
    selfShiftVerified = false;
    const ids = Array.isArray(cropIds)
      ? cropIds.filter((cid) => typeof cid === "string" && cid)
      : [...state.patchMeta.keys()];
    for (const cid of ids) {
      const m = state.patchMeta.get(cid);
      if (!m) continue;
      const preSeen = (m.specLoaded && typeof m.seen === "string" && m.seen)
        ? m.seen
        : ((typeof m.lastSpecSeen === "string" && m.lastSpecSeen) ? m.lastSpecSeen : null);
      if (!preSeen) continue;
      if (m.instEditBaseSeen && m.instEditBaseSeen !== preSeen && m.instEditBaseSeen !== m._selfShiftPreSeen) {
        continue;
      }
      if (m.instFocusBaseSeen && m.instFocusBaseSeen !== preSeen && m.instFocusBaseSeen !== m._selfShiftPreSeen) {
        continue;
      }
      if (!m._selfShiftPreSeen) {
        m._selfShiftPreSeen = preSeen;
      }
    }
  }

  function clearSelfSpecShift(cropIds = null) {
    if (Array.isArray(cropIds)) {
      for (const cid of cropIds) {
        const m = state.patchMeta.get(cid);
        if (m) m._selfShiftPreSeen = null;
      }
      return;
    }
    selfShiftVerified = false;
    for (const m of state.patchMeta.values()) {
      if (m) m._selfShiftPreSeen = null;
    }
  }

  function setSelfShiftExpectedRefsRev(rev) {
    pendingSelfShiftExpectedRefsRev = (typeof rev === "number") ? rev : null;
    selfShiftVerified = false;
  }

  async function syncSelfShiftedSpecs(opts = {}) {
    const expectedRefsRev = (opts && typeof opts.expectedRefsRev === "number") ? opts.expectedRefsRev : null;
    const cropIds = (opts && Array.isArray(opts.cropIds)) ? opts.cropIds : null;
    const actualRefsRev = (state.R && typeof state.R.rev === "number")
      ? state.R.rev
      : (state.S && typeof state.S.refs_rev === "number" ? state.S.refs_rev : null);
    if (expectedRefsRev !== null && actualRefsRev !== null && actualRefsRev !== expectedRefsRev) {
      clearSelfSpecShift();
      return false;
    }
    selfShiftVerified = true;
    if (!state.root || !Api.can("v2_spec_edit")) return true;
    const appliedIds = new Set(
      (state.S && Array.isArray(state.S.crops)) ? state.S.crops.map((c) => c.id) : []
    );
    const ids = cropIds ? cropIds : [...state.patchMeta.keys()];
    const toLoad = [];
    for (const cid of ids) {
      const m = state.patchMeta.get(cid);
      if (!m || !m._selfShiftPreSeen || m.needsApplyForSpec) continue;
      if (appliedIds.size && !appliedIds.has(cid)) continue;
      const hasInstAnchor = !!((m.dirtyFields && m.dirtyFields.instruction) || m.instEditBaseSeen || m.instFocusBaseSeen);
      if (!hasInstAnchor) continue;
      toLoad.push(cid);
    }
    if (toLoad.length) {
      await Promise.allSettled(toLoad.map((cid) => loadSpec(cid, true)));
    }
    return true;
  }

  function setVaultRoleFilter(role) {
    const smart = Api.can("v2_smart_refs");
    const valid = (role === "design" || role === "style" || role === "pose_guide" || (smart && role === "groups"))
      ? role
      : "all";
    if (state.vaultRoleFilter === valid) return;
    state.vaultRoleFilter = valid;
    emit("selection");
  }

  // ── Wave 1-C 캐릭터 프리셋 그룹 상태 · 헬퍼 · CRUD · 적용 · 되돌리기 (STUDIO_UX_V2_SMART_REFS_SPEC §14.2 · #C100) ──
  function refNameKey(name) {
    const s = String(name || "");
    return (typeof s.normalize === "function" ? s.normalize("NFC") : s).toLowerCase();
  }

  function normalizeRefGroup(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) return null;
    const out = {
      id,
      name: typeof raw.name === "string" ? raw.name : "",
      subject_ko: typeof raw.subject_ko === "string" ? raw.subject_ko : "",
      subject_en: typeof raw.subject_en === "string" ? raw.subject_en : "",
      files: Array.isArray(raw.files) ? raw.files.filter((x) => typeof x === "string") : [],
      main: typeof raw.main === "string" ? raw.main : null,
      missing: Array.isArray(raw.missing) ? raw.missing.filter((x) => typeof x === "string") : [],
    };
    if (typeof raw.color === "string" && raw.color.trim()) out.color = raw.color.trim();
    return out;
  }

  function setRefGroupsList(rawList) {
    if (!Api.can("v2_smart_refs")) {
      state.refGroups = [];
      return state.refGroups;
    }
    const list = Array.isArray(rawList) ? rawList.map(normalizeRefGroup).filter(Boolean) : [];
    state.refGroups = list;
    if (state.R && typeof state.R === "object") {
      state.R.groups = list;
    }
    return list;
  }

  function syncRefGroupsFromR() {
    if (!Api.can("v2_smart_refs")) {
      state.refGroups = [];
      return state.refGroups;
    }
    const raw = (state.R && Array.isArray(state.R.groups)) ? state.R.groups : [];
    state.refGroups = raw.map(normalizeRefGroup).filter(Boolean);
    return state.refGroups;
  }

  function getRefGroups() {
    if (!Api.can("v2_smart_refs")) return [];
    if (state.R && Array.isArray(state.R.groups) && state.R.groups !== state.refGroups) {
      return syncRefGroupsFromR();
    }
    return Array.isArray(state.refGroups) ? state.refGroups : [];
  }

  // 레퍼런스 폴더 바로 아래 실존 이미지 전체(보관함 미연결 + 크롭 연결 파일 합집합 — 그룹 피커·썸네일 단일 출처)
  function getAllRefFiles() {
    const out = [];
    const seen = new Set();
    const pushRow = (item) => {
      if (!item || typeof item !== "object" || !item.name || item.missing) return;
      const k = refNameKey(item.name);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(item);
    };
    if (state.R && Array.isArray(state.R.all_files) && state.R.all_files.length) {
      for (const f of state.R.all_files) pushRow(f);
    }
    if (state.R && Array.isArray(state.R.pool)) {
      for (const f of state.R.pool) pushRow(f);
    }
    if (state.R && Array.isArray(state.R.crops)) {
      for (const c of state.R.crops) {
        if (!c || !Array.isArray(c.files)) continue;
        for (const f of c.files) pushRow(f);
      }
    }
    return out;
  }

  function findGroupsContainingFile(fileName) {
    const key = refNameKey(fileName);
    if (!key) return [];
    const groups = getRefGroups();
    return groups.filter((g) => Array.isArray(g.files) && g.files.some((f) => refNameKey(f) === key));
  }

  function buildGroupsDropWarning(fileNames) {
    const list = Array.isArray(fileNames) ? fileNames : [fileNames];
    const hitById = new Map();
    for (const fname of list) {
      for (const g of findGroupsContainingFile(fname)) {
        if (!hitById.has(g.id)) hitById.set(g.id, g.name || g.id);
      }
    }
    const names = [...hitById.values()];
    if (!names.length) return "";
    const quoted = names.map((n) => `'${n}'`).join(", ");
    return list.length > 1
      ? `이 파일들은 그룹 ${quoted}에서도 빠집니다.`
      : `이 파일은 그룹 ${quoted}에서도 빠집니다.`;
  }

  // D738: 파일 보류·삭제 응답의 groups_dropped: [{id, name, file}] 사후 안내 토스트
  function notifyGroupsDropped(res) {
    const dropped = res && Array.isArray(res.groups_dropped) ? res.groups_dropped : [];
    if (!dropped.length) return false;
    const byGroup = new Map();
    for (const row of dropped) {
      if (!row || typeof row !== "object") continue;
      const gname = String(row.name || row.id || "").trim();
      const fname = String(row.file || "").trim();
      if (!gname) continue;
      if (!byGroup.has(gname)) byGroup.set(gname, []);
      if (fname && !byGroup.get(gname).includes(fname)) byGroup.get(gname).push(fname);
    }
    if (!byGroup.size) return false;
    const parts = [];
    for (const [gname, files] of byGroup.entries()) {
      parts.push(files.length ? `'${gname}'(${files.join(", ")})` : `'${gname}'`);
    }
    toast(`그룹에서도 빠졌습니다: ${parts.join(" · ")}`);
    return true;
  }

  // apply · undo 응답의 rev · crops · checks 를 즉시 state.R 에 반영
  function applyGroupCropsReply(res) {
    if (!res || typeof res !== "object") return;
    if (!state.R || typeof state.R !== "object") state.R = { rev: null, crops: [], pool: [], groups: [] };
    if (Object.prototype.hasOwnProperty.call(res, "rev")) {
      state.R.rev = res.rev;
    }
    if (Array.isArray(res.crops)) {
      if (!Array.isArray(state.R.crops)) state.R.crops = [];
      const idxById = new Map();
      state.R.crops.forEach((c, idx) => { if (c && c.id) idxById.set(c.id, idx); });
      for (const nextCrop of res.crops) {
        if (!nextCrop || !nextCrop.id) continue;
        if (idxById.has(nextCrop.id)) {
          state.R.crops[idxById.get(nextCrop.id)] = nextCrop;
        } else {
          idxById.set(nextCrop.id, state.R.crops.length);
          state.R.crops.push(nextCrop);
        }
      }
    }
    if (res.checks && typeof res.checks === "object" && Array.isArray(state.R.crops)) {
      for (const c of state.R.crops) {
        if (c && c.id && Object.prototype.hasOwnProperty.call(res.checks, c.id)) {
          c.checks = res.checks[c.id];
        }
      }
    }
    invalidateAllSpecs();
  }

  // D740 ②: 현재 영역에 연결된 실존 파일이 속한 그룹 중 subject_ko 가 있는 그룹 목록(매칭 수 우선)
  function findGroupsForPatch(patch) {
    if (!Api.can("v2_smart_refs") || !patch || !patch.refCrop) return [];
    const files = Array.isArray(patch.refCrop.files) ? patch.refCrop.files : [];
    const linkedKeys = new Set();
    for (const f of files) {
      if (f && f.name && !f.missing) linkedKeys.add(refNameKey(f.name));
    }
    if (!linkedKeys.size) return [];
    const groups = getRefGroups();
    const hits = [];
    groups.forEach((g, orderIdx) => {
      const subjectKo = typeof g.subject_ko === "string" ? g.subject_ko.trim() : "";
      if (!subjectKo) return;
      const gFiles = Array.isArray(g.files) ? g.files : [];
      let hitCount = 0;
      for (const gf of gFiles) {
        if (linkedKeys.has(refNameKey(gf))) hitCount += 1;
      }
      if (hitCount > 0) {
        hits.push({
          groupId: g.id,
          groupName: g.name || g.id,
          subject_ko: subjectKo,
          color: g.color || "",
          hitCount,
          orderIdx,
        });
      }
    });
    hits.sort((a, b) => (b.hitCount - a.hitCount) || (a.orderIdx - b.orderIdx));
    const dedup = [];
    const seenSubj = new Set();
    for (const item of hits) {
      if (seenSubj.has(item.subject_ko)) continue;
      seenSubj.add(item.subject_ko);
      dedup.push(item);
    }
    return dedup;
  }

  function classifyGroupError(err) {
    const status = err && typeof err.status === "number" ? err.status : 0;
    const reason = (err && err.data && typeof err.data.reason === "string") ? err.data.reason : "";
    const isTimeout = !!(err && err.isTimeout);
    let kind = reason || "";
    if (!kind) {
      if (isTimeout) kind = "timeout";
      else if (status === 409) kind = "stale";
      else if (status === 413) kind = "too_large";
      else if (status === 404) kind = "not_found";
      else if (status === 400) kind = "bad_request";
      else kind = "error";
    }
    return {
      ok: false,
      status,
      reason: kind,
      isTimeout,
      error: (err && err.message) || "레퍼런스 그룹 요청에 실패했습니다.",
      data: err && err.data,
    };
  }

  let groupApplyUndoSeq = 0;
  let lastGroupApplyUndoClearedReason = "";

  function syncStaleGroupUndoToasts() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
    const activeToken = state.lastGroupApplyUndo && state.lastGroupApplyUndo.token != null
      ? String(state.lastGroupApplyUndo.token)
      : "";
    try {
      document.querySelectorAll("#toast-host button[data-group-undo-token]").forEach((btn) => {
        const tok = btn && btn.dataset ? String(btn.dataset.groupUndoToken || "") : "";
        if (!activeToken || tok !== activeToken) {
          btn.disabled = true;
        }
      });
    } catch (_) { /* 가상 DOM 무시 */ }
  }

  function clearLastGroupApplyUndo(opts = {}) {
    const nextReason = (opts && typeof opts.reason === "string") ? opts.reason : "";
    if (!state.lastGroupApplyUndo) {
      if (nextReason && !lastGroupApplyUndoClearedReason) lastGroupApplyUndoClearedReason = nextReason;
      syncStaleGroupUndoToasts();
      return;
    }
    state.lastGroupApplyUndo = null;
    lastGroupApplyUndoClearedReason = nextReason;
    syncStaleGroupUndoToasts();
    emit("selection");
  }

  async function createRefGroup(fields = {}) {
    if (!state.root || !Api.can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    const doWrite = async () => {
      try {
        const rev = state.R ? (state.R.rev ?? null) : null;
        return await Api.createRefGroup(state.root, rev, fields);
      } catch (err) {
        return { __err: err };
      }
    };
    const res = await trackRefWrite(doWrite(), {
      kind: "group_create",
      isNoWrite: (v) => !!(v && (v.unsupported || (v.__err && !v.__err.isTimeout))),
      cropIds: null,
    });
    if (res && res.__err) {
      const info = classifyGroupError(res.__err);
      if (info.status === 409 && info.reason === "stale") {
        await trackFailedRefRecovery(loadRefsDetailed(true), info, "group_create");
        emit("selection");
      }
      return info;
    }
    if (res && res.unsupported) return res;
    if (state.R && Object.prototype.hasOwnProperty.call(res, "rev")) state.R.rev = res.rev;
    if (res && Array.isArray(res.groups)) setRefGroupsList(res.groups);
    emit("selection");
    await refreshAfterRefWrite({
      expectedRefsRev: typeof res.rev === "number" ? res.rev : null,
      cropIds: null,
      allowSelfShift: true,
    });
    return { ok: true, rev: res.rev, group: normalizeRefGroup(res.group), groups: getRefGroups() };
  }

  async function updateRefGroup(id, patchFields = {}, opts = {}) {
    if (!state.root || !Api.can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    const hasExpectedRev = !!(opts && Object.prototype.hasOwnProperty.call(opts, "expectedRev") && opts.expectedRev !== undefined);
    const prevRev = hasExpectedRev ? opts.expectedRev : (state.R ? (state.R.rev ?? null) : null);
    const doWrite = async () => {
      try {
        const rev = hasExpectedRev ? opts.expectedRev : (state.R ? (state.R.rev ?? null) : null);
        return await Api.updateRefGroup(state.root, rev, Object.assign({ id }, patchFields));
      } catch (err) {
        return { __err: err };
      }
    };
    const res = await trackRefWrite(doWrite(), {
      kind: "group_update",
      isNoWrite: (v) => !!(v && (v.unsupported || (v.__err && !v.__err.isTimeout) || (prevRev !== null && v.rev === prevRev))),
      cropIds: null,
    });
    if (res && res.__err) {
      const info = classifyGroupError(res.__err);
      if (info.status === 409 && info.reason === "stale") {
        await trackFailedRefRecovery(loadRefsDetailed(true), info, "group_update");
        emit("selection");
      }
      return info;
    }
    if (res && res.unsupported) return res;
    if (state.R && Object.prototype.hasOwnProperty.call(res, "rev")) state.R.rev = res.rev;
    if (res && Array.isArray(res.groups)) setRefGroupsList(res.groups);
    emit("selection");
    if (prevRev === null || res.rev !== prevRev) {
      await refreshAfterRefWrite({
        expectedRefsRev: typeof res.rev === "number" ? res.rev : null,
        cropIds: null,
        allowSelfShift: true,
      });
    }
    return { ok: true, rev: res.rev, group: normalizeRefGroup(res.group), groups: getRefGroups() };
  }

  async function deleteRefGroup(id, opts = {}) {
    if (!state.root || !Api.can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    const reqRoot = state.root;
    // BL-69 ②: 삭제 확인 상자를 열기 전 스냅샷한 rev 를 우선 사용해 확인 대기 중 타 창 변경을 409 로 보호한다
    const hasExpectedRev = !!(opts && Object.prototype.hasOwnProperty.call(opts, "expectedRev") && opts.expectedRev !== undefined);
    const revToSend = hasExpectedRev ? opts.expectedRev : (state.R ? (state.R.rev ?? null) : null);
    const doWrite = async () => {
      try {
        return await Api.deleteRefGroup(reqRoot, revToSend, id);
      } catch (err) {
        return { __err: err };
      }
    };
    const res = await trackRefWrite(doWrite(), {
      kind: "group_delete",
      isNoWrite: (v) => !!(v && (v.unsupported || (v.__err && !v.__err.isTimeout))),
      cropIds: null,
    });
    if (state.root !== reqRoot) return { ok: false, reason: "root_changed" };
    if (res && res.__err) {
      const info = classifyGroupError(res.__err);
      if (info.status === 409 && info.reason === "stale") {
        await trackFailedRefRecovery(loadRefsDetailed(true), info, "group_delete");
        emit("selection");
      }
      return info;
    }
    if (res && res.unsupported) return res;
    if (state.R && Object.prototype.hasOwnProperty.call(res, "rev")) state.R.rev = res.rev;
    if (res && Array.isArray(res.groups)) setRefGroupsList(res.groups);
    emit("selection");
    await refreshAfterRefWrite({
      expectedRefsRev: typeof res.rev === "number" ? res.rev : null,
      cropIds: null,
      allowSelfShift: true,
    });
    return { ok: true, rev: res.rev, groups: getRefGroups() };
  }

  async function applyRefGroup(id, cropIds, opts = {}) {
    if (!state.root || !Api.can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    const ids = [...new Set((cropIds || []).filter((c) => typeof c === "string" && c.trim()))];
    if (!ids.length) {
      return { ok: false, reason: "no_selection", error: "그룹을 적용할 영역을 먼저 선택해 주세요." };
    }
    const reqRoot = state.root;
    const mode = opts.mode === "replace" ? "replace" : "append";
    const groupObj = getRefGroups().find((g) => g.id === id) || null;
    const groupName = opts.groupName || (groupObj ? groupObj.name : id);
    const body = { id, crop_ids: ids, mode };
    if (typeof opts.sendAll === "boolean") body.send_all = opts.sendAll;
    // BL-69 ②: [기존 연결 교체] 확인 상자 열기 전 스냅샷한 expectedRev 가 있으면 그대로 전송해 409 로 보호한다
    const hasExpectedRev = !!(opts && Object.prototype.hasOwnProperty.call(opts, "expectedRev") && opts.expectedRev !== undefined);
    const prevRev = hasExpectedRev ? opts.expectedRev : (state.R ? (state.R.rev ?? null) : null);

    const doWrite = async () => {
      try {
        return await Api.applyRefGroup(reqRoot, prevRev, body);
      } catch (err) {
        return { __err: err };
      }
    };
    const res = await trackRefWrite(doWrite(), {
      kind: "group_apply",
      // BL-69 ④: 같은 그룹 재적용 등으로 서버 rev 가 변하지 않은 no-op 응답은 refsDirtyAfterWrite 를 세우지 않는다
      isNoWrite: (v) => !!(
        v && (
          v.unsupported
          || (v.__err && !v.__err.isTimeout)
          || (Array.isArray(v.applied) && v.applied.length === 0)
          || (prevRev !== null && Object.prototype.hasOwnProperty.call(v, "rev") && v.rev === prevRev)
        )
      ),
      cropIds: ids,
    });
    if (state.root !== reqRoot) return { ok: false, reason: "root_changed" };
    if (res && res.__err) {
      const info = classifyGroupError(res.__err);
      if (info.status === 409 && info.reason === "stale") {
        await trackFailedRefRecovery(loadRefsDetailed(true), info, "group_apply");
        emit("selection");
      }
      return info;
    }
    if (res && res.unsupported) return res;
    const applied = Array.isArray(res.applied) ? res.applied : [];
    const skippedMissing = Array.isArray(res.skipped_missing) ? res.skipped_missing : [];
    const revUnchanged = prevRev !== null && Object.prototype.hasOwnProperty.call(res, "rev") && res.rev === prevRev;
    if (applied.length > 0) {
      applyGroupCropsReply(res);
      // BL-69 ④: 서버가 rev 불변 + 현재 연결을 undo 로 돌려주는 같은 그룹 재적용에서는 기존 lastGroupApplyUndo 를 보존한다
      if (!revUnchanged && res.undo && typeof res.undo === "object" && Object.keys(res.undo).length > 0) {
        groupApplyUndoSeq += 1;
        lastGroupApplyUndoClearedReason = "";
        state.lastGroupApplyUndo = {
          token: groupApplyUndoSeq,
          root: state.root,
          groupId: id,
          groupName,
          mode,
          rev: res.rev,
          links: res.undo,
          appliedIds: applied.slice(),
          cropCount: applied.length,
          at: Date.now(),
        };
        syncStaleGroupUndoToasts();
      }
      emit("selection");
      if (!revUnchanged) {
        await refreshAfterRefWrite({
          expectedRefsRev: typeof res.rev === "number" ? res.rev : null,
          cropIds: ids,
          allowSelfShift: true,
        });
      } else if (refsDirtyAfterWrite || !refsLoadedOnce) {
        // 기존에 남아 있던 dirty 상태가 있었다면 재조회로 정리해 @참조 칩 잠금 잔류를 차단한다
        await refreshAfterRefWrite({ allowSelfShift: false });
      }
    }
    return {
      ok: true,
      rev: res.rev,
      unchanged: revUnchanged,
      applied,
      skipped_missing: skippedMissing,
      undo: revUnchanged ? {} : (res.undo || {}),
      crops: Array.isArray(res.crops) ? res.crops : [],
      checks: (res.checks && typeof res.checks === "object") ? res.checks : {},
    };
  }

  // 계약 §14.2 5절: undo 1회 전송 → 413(1MiB 초과) 시 영역별 1개씩 순차 분할 폴백
  async function sendGroupUndoWithChunkFallback(startRev, linksObj) {
    try {
      const res = await Api.undoRefGroup(state.root, startRev, linksObj);
      if (res && res.unsupported) return res;
      return Object.assign({ chunked: false }, res);
    } catch (err) {
      if (!err || err.status !== 413) throw err;
      const entries = Object.entries(linksObj || {});
      if (entries.length <= 1) throw err;
      let curRev = startRev;
      const restored = [];
      const skipped = [];
      const doneIds = new Set();
      const cropsById = new Map();
      let checks = {};
      let wroteAny = false;
      for (const [cid, snap] of entries) {
        try {
          const sub = await Api.undoRefGroup(state.root, curRev, { [cid]: snap });
          if (sub && sub.unsupported) return sub;
          wroteAny = true;
          doneIds.add(cid);
          if (sub && Object.prototype.hasOwnProperty.call(sub, "rev")) curRev = sub.rev;
          if (Array.isArray(sub && sub.restored)) restored.push(...sub.restored);
          if (Array.isArray(sub && sub.skipped)) skipped.push(...sub.skipped);
          if (Array.isArray(sub && sub.crops)) {
            for (const c of sub.crops) if (c && c.id) cropsById.set(c.id, c);
          }
          if (sub && sub.checks && typeof sub.checks === "object") checks = sub.checks;
        } catch (subErr) {
          if (wroteAny && subErr && typeof subErr === "object") {
            const remainingLinks = {};
            for (const [rcid, rsnap] of entries) {
              if (!doneIds.has(rcid)) remainingLinks[rcid] = rsnap;
            }
            subErr.partialWrite = true;
            subErr.partialRestored = restored.slice();
            subErr.partialSkipped = skipped.slice();
            subErr.partialRev = curRev;
            subErr.remainingLinks = remainingLinks;
          }
          throw subErr;
        }
      }
      return {
        ok: true,
        rev: curRev,
        restored,
        skipped,
        crops: [...cropsById.values()],
        checks,
        chunked: true,
      };
    }
  }

  async function undoLastGroupApply(opts = {}) {
    if (!state.root || !Api.can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    const rec = state.lastGroupApplyUndo;
    const expectedToken = (opts && opts.expectedToken !== undefined && opts.expectedToken !== null) ? opts.expectedToken : null;
    if (!rec || rec.root !== state.root || !rec.links || !Object.keys(rec.links).length) {
      syncStaleGroupUndoToasts();
      if (expectedToken !== null) {
        const fromRun = lastGroupApplyUndoClearedReason === "run_started";
        return {
          ok: false,
          staleToken: true,
          reason: fromRun ? "run_started" : "superseded",
          error: fromRun
            ? "생성이 시작되어 이전 그룹 적용 되돌리기가 만료되었습니다."
            : "이전 그룹 적용 되돌리기가 만료되었습니다.",
        };
      }
      return { ok: false, reason: "no_undo", error: "되돌릴 최근 그룹 적용 기록이 없습니다." };
    }
    // Codex #A14-3: 이전 토스트의 [되돌리기] 버튼이 이후 다른 그룹 적용을 잘못 취소하지 않도록 토큰 일치 검증
    if (expectedToken !== null && rec.token !== expectedToken) {
      syncStaleGroupUndoToasts();
      return {
        ok: false,
        staleToken: true,
        reason: "superseded",
        error: "이후 다른 그룹 적용이 있어 이전 알림의 되돌리기가 만료되었습니다.",
      };
    }
    const askOverwrite = typeof opts.askOverwrite === "function"
      ? opts.askOverwrite
      : ((msg, dlgOpts) => Data.askDialogConfirm(msg, dlgOpts));

    const applyPartialUndoProgress = (err) => {
      if (!err || !err.partialWrite) return;
      const rem = (err.remainingLinks && typeof err.remainingLinks === "object") ? err.remainingLinks : {};
      const remIds = Object.keys(rem);
      if (remIds.length > 0 && state.lastGroupApplyUndo === rec) {
        state.lastGroupApplyUndo = Object.assign({}, rec, {
          rev: err.partialRev !== undefined ? err.partialRev : rec.rev,
          links: rem,
          appliedIds: remIds,
          cropCount: remIds.length,
        });
      } else if (state.lastGroupApplyUndo === rec) {
        state.lastGroupApplyUndo = null;
      }
      syncStaleGroupUndoToasts();
      emit("selection");
    };

    const undoCropIds = Object.keys(rec.links);
    const finishUndoSuccess = async (res, allowSelfShift = false) => {
      applyGroupCropsReply(res);
      if (state.lastGroupApplyUndo === rec) state.lastGroupApplyUndo = null;
      syncStaleGroupUndoToasts();
      emit("selection");
      await refreshAfterRefWrite(allowSelfShift
        ? { expectedRefsRev: typeof res.rev === "number" ? res.rev : null, cropIds: undoCropIds, allowSelfShift: true }
        : {});
      return {
        ok: true,
        rev: res.rev,
        restored: Array.isArray(res.restored) ? res.restored : [],
        skipped: Array.isArray(res.skipped) ? res.skipped : [],
        chunked: !!res.chunked,
      };
    };

    const runAttempt = async (revToUse, trackOpts = {}) => {
      const wrapped = async () => {
        try {
          return await sendGroupUndoWithChunkFallback(revToUse, rec.links);
        } catch (err) {
          return { __err: err };
        }
      };
      return trackRefWrite(wrapped(), Object.assign({
        isNoWrite: (v) => !!(v && (v.unsupported || (v.__err && !v.__err.isTimeout && !v.__err.partialWrite))),
      }, trackOpts));
    };

    // 1차 시도: apply 직후 rev(rec.rev) 그대로 전송해 그 사이 다른 편집이 있었으면 서버 409 로 확실히 감지한다
    const r1 = await runAttempt(rec.rev, { cropIds: undoCropIds });
    if (!r1 || !r1.__err) {
      if (r1 && r1.unsupported) return r1;
      return finishUndoSuccess(r1, true);
    }

    const info = classifyGroupError(r1.__err);
    if (r1.__err && r1.__err.partialWrite) {
      applyPartialUndoProgress(r1.__err);
      await refreshAfterRefWrite();
      return Object.assign(info, {
        partialWrite: true,
        partialRestored: r1.__err.partialRestored || [],
        remainingCount: Object.keys(r1.__err.remainingLinks || {}).length,
      });
    }
    if (info.status !== 409) {
      return info;
    }

    // 409 stale: 최신 rev 를 다시 읽고 덮어쓰기 확인 전의 rev 스냅샷을 고정한다 (§14.2 5절 · Codex #A14-4)
    await loadRefsDetailed(true);
    emit("selection");
    const revBeforeOverwrite = state.R ? (state.R.rev ?? null) : null;
    const proceed = await askOverwrite(
      `그룹 '${rec.groupName}' 적용 이후 레퍼런스 구성이 변경되었습니다.\n지금 되돌리면 해당 ${rec.cropCount}개 영역의 최근 레퍼런스 편집이 직전 상태로 덮어써집니다.\n그래도 되돌릴까요?`,
      { title: "그룹 적용 되돌리기 (덮어쓰기 확인)", ok: "덮어쓰고 되돌리기", cancel: "취소" }
    );
    if (!proceed) {
      return { ok: false, cancelled: true, stale: true, reason: "cancelled" };
    }
    const r2 = await runAttempt(revBeforeOverwrite);
    if (!r2 || !r2.__err) {
      if (r2 && r2.unsupported) return r2;
      return finishUndoSuccess(r2);
    }
    const info2 = classifyGroupError(r2.__err);
    if (r2.__err && r2.__err.partialWrite) {
      applyPartialUndoProgress(r2.__err);
      await refreshAfterRefWrite();
      return Object.assign(info2, {
        partialWrite: true,
        partialRestored: r2.__err.partialRestored || [],
        remainingCount: Object.keys(r2.__err.remainingLinks || {}).length,
      });
    } else if (info2.status === 409) {
      await loadRefsDetailed(true);
      emit("selection");
    }
    return info2;
  }

  async function holdPoolRefFile(fileName, opts = {}) {
    if (!state.root || !fileName) return { ok: false, reason: "invalid" };
    const skipConfirm = !!opts.skipConfirm;
    // Codex #A14-4: 확인 문구를 만든 시점의 rev 를 고정해 확인창 대기 중 타 창이 그룹에 추가한 파일을 안내 없이 빼지 않도록 409 보호
    const revBeforeConfirm = state.R ? (state.R.rev ?? null) : null;
    if (!skipConfirm) {
      const warn = buildGroupsDropWarning(fileName);
      const msg = warn
        ? `레퍼런스 '${fileName}'을(를) 보류 폴더로 옮길까요?\n${warn}`
        : `레퍼런스 '${fileName}'을(를) 보류 폴더로 옮길까요?`;
      const ok = await Data.askDialogConfirm(msg, { title: "레퍼런스 보류", ok: "보류로 이동", cancel: "취소" });
      if (!ok) return { ok: false, cancelled: true, reason: "cancelled" };
    }
    const wrapped = async () => {
      try {
        return await Api.holdPoolRef(state.root, revBeforeConfirm, fileName);
      } catch (err) {
        return { __err: err };
      }
    };
    const res = await trackRefWrite(wrapped(), {
      kind: "pool_hold",
      isNoWrite: (v) => !!(v && v.__err && !v.__err.isTimeout),
      cropIds: null,
    });
    if (res && res.__err) {
      const info = classifyGroupError(res.__err);
      if (info.status === 409) {
        await trackFailedRefRecovery(loadRefsDetailed(true), info, "pool_hold");
        emit("selection");
      }
      return info;
    }
    if (state.R && Object.prototype.hasOwnProperty.call(res, "rev")) state.R.rev = res.rev;
    notifyGroupsDropped(res);
    invalidateAllSpecs();
    await refreshAfterRefWrite({
      expectedRefsRev: typeof res.rev === "number" ? res.rev : null,
      cropIds: null,
      allowSelfShift: true,
    });
    return { ok: true, res };
  }

  async function deletePoolRefFile(fileName, opts = {}) {
    if (!state.root || !fileName) return { ok: false, reason: "invalid" };
    const skipConfirm = !!opts.skipConfirm;
    // Codex #A14-4: 확인 문구를 만든 시점의 rev 를 고정해 확인창 대기 중 타 창이 그룹에 추가한 파일을 안내 없이 삭제하지 않도록 409 보호
    const revBeforeConfirm = state.R ? (state.R.rev ?? null) : null;
    if (!skipConfirm) {
      const warn = buildGroupsDropWarning(fileName);
      const msg = warn
        ? `레퍼런스 '${fileName}'을(를) 보관함에서 삭제(휴지통 이동)할까요?\n${warn}`
        : `레퍼런스 '${fileName}'을(를) 보관함에서 삭제(휴지통 이동)할까요?`;
      const ok = await Data.askDialogConfirm(msg, { title: "레퍼런스 삭제", ok: "삭제", cancel: "취소" });
      if (!ok) return { ok: false, cancelled: true, reason: "cancelled" };
    }
    const wrapped = async () => {
      try {
        return await Api.deletePoolRefs(state.root, revBeforeConfirm, [{ name: fileName }]);
      } catch (err) {
        return { __err: err };
      }
    };
    const res = await trackRefWrite(wrapped(), {
      kind: "pool_delete",
      isNoWrite: (v) => !!(v && v.__err && !v.__err.isTimeout),
      cropIds: null,
    });
    if (res && res.__err) {
      const info = classifyGroupError(res.__err);
      if (info.status === 409) {
        await trackFailedRefRecovery(loadRefsDetailed(true), info, "pool_delete");
        emit("selection");
      }
      return info;
    }
    if (state.R && Object.prototype.hasOwnProperty.call(res, "rev")) state.R.rev = res.rev;
    notifyGroupsDropped(res);
    invalidateAllSpecs();
    await refreshAfterRefWrite({
      expectedRefsRev: typeof res.rev === "number" ? res.rev : null,
      cropIds: null,
      allowSelfShift: true,
    });
    return { ok: true, res };
  }

  // Wave 1-A (D725 · D726 · #C94 §12.5 ② · Codex #3/#4):
  // 반영 완료 상태(!refPending && specLoaded)에서는 서버가 확정한 GET /spec images 를 단일 출처로 사용해
  // 타깃 명시적 refs·self_restore·guide·before_paste 까지 정확히 반영하고,
  // 미반영 구간에서는 self_restore·명시적 refs·대표 우선(main first) 순서로 예상치를 계산한다.
  function getPatchRefSummary(patch) {
    const smart = Api.can("v2_smart_refs");
    const rc = patch && patch.refCrop;
    const files = (rc && Array.isArray(rc.files)) ? rc.files : [];
    const sendAll = smart && !!(rc && rc.send_all === true);
    const refPending = !!(rc && rc.status === "pending");
    const specReady = !!(patch && patch.meta && patch.meta.specLoaded && !patch.meta.needsApplyForSpec);
    const specImgs = (patch && patch.meta && Array.isArray(patch.meta.specImages)) ? patch.meta.specImages : [];

    // 대표(role==="main") 우선 정렬 — 사라진 파일(missing:true)은 전송 목록에서 제외하고 서버 pick 을 사용한다(Codex #5 · #C97 ①)
    const presentFiles = files.filter((f) => f && !f.missing);
    const mainFile = presentFiles.find((f) => f.role === "main")
      || (rc && rc.pick ? presentFiles.find((f) => f.name === rc.pick) : null)
      || presentFiles[0]
      || null;
    const orderedFiles = mainFile
      ? [mainFile, ...presentFiles.filter((f) => f !== mainFile)]
      : [];
    const fileByName = new Map();
    for (const f of files) {
      if (f && f.name) fileByName.set(f.name, f);
    }

    const fromSpec = !!(smart && !refPending && specReady && specImgs.length > 0);
    let sentFiles;
    let extraInputs;
    let totalInputs;
    let isEstimated = false;
    if (fromSpec) {
      const specRefImgs = specImgs.filter((im) => im && im.role === "ref");
      extraInputs = specImgs.filter((im) => im && im.role && im.role !== "canvas" && im.role !== "ref").length;
      sentFiles = specRefImgs.map((im) => {
        const matched = im.label ? fileByName.get(im.label) : null;
        return {
          name: im.label || (matched ? matched.name : ""),
          role: matched ? matched.role : "aux",
          ref_role: im.ref_role || "design",
          thumb_url: matched ? matched.thumb_url : "",
        };
      });
      totalInputs = Math.max(1, specImgs.length);
    } else {
      // 미반영 구간(refPending 또는 /spec 미로드): S.targets[].refs 는 직전 매니페스트 스냅샷(자동 연결 포함)이므로
      // 명시적 오버라이드로 오인하면 안 되며, self_restore · refCrop.explicit(타깃 명시 참조 · Codex #3)를 우선 반영한다.
      const targets = (patch && Array.isArray(patch.targets) && patch.targets.length)
        ? patch.targets
        : (patch && Array.isArray(patch.layoutTargets) ? patch.layoutTargets : []);
      const allSelfRestore = targets.length > 0 && targets.every((t) => t && t.mode === "self_restore");
      const cropExplicit = (rc && Array.isArray(rc.explicit))
        ? rc.explicit.filter((e) => e && e.crop_id === patch.id && e.file)
        : [];
      let explicitMatched = [];
      if (cropExplicit.length > 0) {
        const selKey = state.selectedTargetByCrop.get(patch.id);
        const activeTarget = targets.find((t) => t && (t.key === selKey || t.id === selKey)) || targets[0] || null;
        const activeTid = activeTarget && (activeTarget.tid || activeTarget.id) ? String(activeTarget.tid || activeTarget.id) : null;
        if (activeTid) {
          explicitMatched = cropExplicit.filter((e) => !e.tid || String(e.tid) === activeTid);
        } else if (targets.length <= 1) {
          explicitMatched = cropExplicit;
        }
        if (targets.length > 1 && explicitMatched.length !== cropExplicit.length) {
          isEstimated = true;
        }
      }
      if (allSelfRestore) {
        sentFiles = [];
      } else if (explicitMatched.length > 0) {
        const seenNames = new Set();
        sentFiles = [];
        for (const e of explicitMatched) {
          const fname = String(e.file || "");
          if (!fname || seenNames.has(fname)) continue;
          seenNames.add(fname);
          const matched = fileByName.get(fname);
          if (matched && matched.missing) continue;
          sentFiles.push(matched ? {
            name: matched.name,
            role: matched.role || "aux",
            ref_role: matched.ref_role || "design",
            thumb_url: matched.thumb_url || "",
          } : {
            name: fname,
            role: "aux",
            ref_role: "design",
            thumb_url: "",
          });
        }
      } else if (!orderedFiles.length) {
        sentFiles = [];
      } else if (sendAll) {
        sentFiles = orderedFiles.slice();
      } else {
        sentFiles = [orderedFiles[0]];
      }
      extraInputs = specImgs.filter((im) => im && im.role && im.role !== "canvas" && im.role !== "ref").length;
      totalInputs = 1 + extraInputs + sentFiles.length;
    }

    const mi = patch && patch.modelInfo;
    const maxInputs = (mi && Number.isFinite(mi.max_inputs) && mi.max_inputs > 0) ? mi.max_inputs : null;
    const maxRefs = (mi && Number.isFinite(mi.max_refs) && mi.max_refs >= 0)
      ? mi.max_refs
      : (maxInputs !== null ? Math.max(0, maxInputs - 1) : null);
    const overLimit = smart && maxInputs !== null && totalInputs > maxInputs;
    const overCount = overLimit ? (totalInputs - maxInputs) : 0;
    let designCount = 0;
    let styleCount = 0;
    let poseCount = 0;
    for (const f of sentFiles) {
      const role = Data.normalizeRefRole(f && f.ref_role);
      if (role === "style") styleCount += 1;
      else if (role === "pose_guide") poseCount += 1;
      else designCount += 1;
    }
    const instText = (patch && patch.meta && typeof patch.meta.user_instruction_ko === "string")
      ? patch.meta.user_instruction_ko.trim()
      : "";
    const manualBody = (patch && patch.meta && patch.meta.promptSource === "manual" && typeof patch.meta.body_en === "string")
      ? patch.meta.body_en.trim()
      : "";
    const noDesignWarn = smart && sentFiles.length > 0 && designCount === 0 && !instText && !manualBody;
    return {
      smart,
      files,
      orderedFiles,
      sendAll,
      sentFiles,
      fromSpec,
      isEstimated,
      extraInputs,
      totalInputs,
      maxInputs,
      maxRefs,
      overLimit,
      overCount,
      designCount,
      styleCount,
      poseCount,
      noDesignWarn,
      refPending,
    };
  }

  // Wave 1-A (#C94 §12.3 12번 · Codex #7): 서버 undelete 응답의 문자열 role_dropped + file 및 객체 형태 모두 안내한다
  function notifyRoleDropped(res) {
    const dropped = res && res.role_dropped;
    if (!dropped) return false;
    if (typeof dropped === "string") {
      const roleLabel = Data.refRoleInfo(dropped).label;
      const fileName = (res && typeof res.file === "string" && res.file.trim()) ? res.file.trim() : "";
      const who = fileName ? `${fileName}(${roleLabel})` : roleLabel;
      toast(`레퍼런스 복원 과정에서 역할 태그가 기본(디자인)으로 초기화되었습니다: ${who}`);
      return true;
    }
    if (typeof dropped !== "object") return false;
    const entries = Object.entries(dropped);
    if (!entries.length) return false;
    const parts = entries.map(([name, role]) => `${name}(${Data.refRoleInfo(role).label})`);
    toast(`레퍼런스 복원 과정에서 역할 태그가 기본(디자인)으로 초기화되었습니다: ${parts.join(", ")}`);
    return true;
  }

  function syncRefWriteBusy() {
    const nextBusy = activeRefWritePromises.size > 0 || pendingRefRefreshPromises.size > 0;
    if (state.refWriteBusy !== nextBusy) {
      state.refWriteBusy = nextBusy;
      emit("selection");
    }
  }

  function vErrOf(v) {
    if (!v || typeof v !== "object") return null;
    return v.err || v.roleErr || v.autoErr || v._autoSendAllErr || null;
  }

  function trackFailedRefRecovery(promise, info = null, kind = "ref") {
    const meta = {
      failed: true,
      reason: (info && info.reason) || "stale",
      error: (info && info.error) || "요청 실패",
      kind: kind || "ref",
    };
    const p = Promise.resolve(promise).finally(() => {
      pendingRefRefreshPromises.delete(p);
      pendingRefRefreshMeta.delete(p);
      syncRefWriteBusy();
    });
    pendingRefRefreshPromises.add(p);
    pendingRefRefreshMeta.set(p, meta);
    syncRefWriteBusy();
    return p;
  }

  function trackRefWrite(promise, opts = {}) {
    const prevDirty = refsDirtyAfterWrite;
    const startEpoch = refsWriteEpoch + 1;
    refsWriteEpoch = startEpoch;
    refsDirtyAfterWrite = true;
    if (opts && ("cropIds" in opts)) {
      beginSelfSpecShift(opts.cropIds);
    }
    const isNoWrite = typeof opts.isNoWrite === "function" ? opts.isNoWrite : null;
    // Codex #A15-1 · BL-72 ②: { __err } 뿐 아니라 link/unlink/main/role/send_all 및 시트 오리기 _autoSendAllErr 도 실패로 통일 기록한다
    const isFailedFn = typeof opts.isFailed === "function"
      ? opts.isFailed
      : ((v) => !!(v && (v.__err || v.err || v.roleErr || v.autoErr || v._autoSendAllErr)));
    const meta = {
      failed: false,
      reason: "",
      error: "",
      kind: (opts && opts.kind) || "ref",
    };
    let wrote = true;
    const p = Promise.resolve(promise).then((val) => {
      if (isNoWrite && isNoWrite(val)) wrote = false;
      if (isFailedFn(val) && !(val && val.cancelled)) {
        meta.failed = true;
        const e = val && (val.__err || vErrOf(val));
        meta.reason = (e && e.data && e.data.reason)
          || (e && e.isTimeout ? "timeout" : "")
          || (val && val.reason)
          || "write_failed";
        meta.error = (e && e.data && e.data.error)
          || (e && e.message)
          || (val && val.error)
          || "요청 실패";
      }
      return val;
    }, (err) => {
      meta.failed = true;
      meta.reason = (err && err.data && err.data.reason)
        || (err && err.isTimeout ? "timeout" : "")
        || "write_failed";
      meta.error = (err && err.data && err.data.error)
        || (err && err.message)
        || "요청 실패";
      throw err;
    }).finally(() => {
      activeRefWritePromises.delete(p);
      activeRefWriteMeta.delete(p);
      if (wrote) {
        // 쓰기 도중 출발한 GET /refs 가 쓰기 종료(또는 응답 유실) 직후 도착해 옛 스냅샷으로 dirty 를 지우지 못하게 종료 시점에도 세대를 올린다
        refsWriteEpoch += 1;
        refsDirtyAfterWrite = true;
      } else if (!prevDirty && activeRefWritePromises.size === 0 && pendingRefRefreshPromises.size === 0 && refsWriteEpoch === startEpoch) {
        // BL-57 ②: 실제 서버 쓰기 없이 취소/중단된 경우 이 작업이 새로 세운 refsDirtyAfterWrite 만 복원해 @참조N 칩 잠금 잔류를 차단한다
        refsDirtyAfterWrite = false;
        clearSelfSpecShift();
      }
      syncRefWriteBusy();
    });
    activeRefWritePromises.add(p);
    activeRefWriteMeta.set(p, meta);
    syncRefWriteBusy();
    return p;
  }

  function captureActiveRefWrites() {
    const out = [];
    for (const p of activeRefWritePromises) {
      const m = activeRefWriteMeta.get(p);
      if (m) out.push(m);
    }
    for (const p of pendingRefRefreshPromises) {
      const m = pendingRefRefreshMeta.get(p);
      if (m) out.push(m);
    }
    return out;
  }

  async function loadRefsDetailed(force = false) {
    if (!state.root) return { ok: false, superseded: false };
    const startEpoch = refsWriteEpoch;
    const mySeq = ++refsLoadSeq;
    let ok = false;
    try {
      const d = await Api.getRefs(state.root, force ? undefined : (state.R && state.R.rev));
      if (startEpoch !== refsWriteEpoch || mySeq !== refsLoadSeq) {
        return { ok: false, superseded: true };
      }
      if (d && !d.unchanged) {
        state.R = d;
        syncRefGroupsFromR();
      }
      if (d) {
        ok = true;
        if (state.R) refsLoadedOnce = true;
        if ((force || !d.unchanged) && activeRefWritePromises.size === 0) {
          refsDirtyAfterWrite = false;
        }
      }
    } catch (_) { /* 무시 — refsDirtyAfterWrite 는 유지되어 생성 전 재시도됨 */ }
    try {
      const sh = await Api.listSheets(state.root);
      if (startEpoch === refsWriteEpoch && mySeq === refsLoadSeq) {
        // #C07-1: GET /refs/sheets 는 배열을 그대로 반환 (테스트/호환용 { sheets: [...] } 도 함께 수용)
        if (Array.isArray(sh)) state.sheets = sh;
        else if (sh && Array.isArray(sh.sheets)) state.sheets = sh.sheets;
      }
    } catch (_) { /* 무시 */ }
    const superseded = startEpoch !== refsWriteEpoch || mySeq !== refsLoadSeq;
    return { ok: ok && !superseded, superseded };
  }

  async function loadRefs(force = false) {
    return (await loadRefsDetailed(force)).ok;
  }

  function refreshAfterRefWrite(opts = {}) {
    refsWriteEpoch += 1;
    refsDirtyAfterWrite = true;
    const hasExpected = !!(opts && typeof opts.expectedRefsRev === "number");
    const expectedRefsRev = hasExpected ? opts.expectedRefsRev : null;
    const cropIds = (opts && Array.isArray(opts.cropIds)) ? opts.cropIds : null;
    // Codex #A15-1: 실패한 레퍼런스 쓰기 뒤 후속 재조회 완료까지 실패 메타를 보존해 그 틈새의 생성/AI 작성을 차단한다
    const failedInfo = (opts && opts.failedWriteInfo && typeof opts.failedWriteInfo === "object")
      ? opts.failedWriteInfo
      : null;
    selfShiftVerified = false;
    if (hasExpected) {
      pendingSelfShiftExpectedRefsRev = expectedRefsRev;
    } else if (opts && opts.allowSelfShift !== true) {
      // 외부 모달(Forge 가져오기) · 실패 복구 등 이 창 단일 쓰기 rev 가 확정되지 않은 재조회는 기준 seen 을 전진시키지 않는다
      pendingSelfShiftExpectedRefsRev = null;
      clearSelfSpecShift();
    }
    // Codex #6 · BL-59: 후속 /refs 재조회로 최신 rev 를 받기 전까지 refWriteBusy 를 유지해 연타 시 낡은 rev 409 를 방지하고,
    // 이 창 쓰기 직후 미저장 지시문 영역의 스펙을 동기화한 뒤 _selfShiftPreSeen 수명을 즉시 종료한다.
    const p = (async () => {
      const ok = await refreshAll(true);
      if (hasExpected || (opts && opts.allowSelfShift === true)) {
        await syncSelfShiftedSpecs({ expectedRefsRev, cropIds });
      }
      return ok;
    })().finally(() => {
      pendingRefRefreshPromises.delete(p);
      pendingRefRefreshMeta.delete(p);
      if (activeRefWritePromises.size === 0 && pendingRefRefreshPromises.size === 0) {
        pendingSelfShiftExpectedRefsRev = null;
        clearSelfSpecShift();
      }
      syncRefWriteBusy();
    });
    pendingRefRefreshPromises.add(p);
    if (failedInfo) {
      pendingRefRefreshMeta.set(p, {
        failed: true,
        reason: failedInfo.reason || "write_failed",
        error: failedInfo.error || "요청 실패",
        kind: failedInfo.kind || "ref",
      });
    }
    syncRefWriteBusy();
    return p;
  }

  function getRefsWriteEpoch() {
    return refsWriteEpoch;
  }

  function hasActiveRefWrite() {
    return activeRefWritePromises.size > 0 || pendingRefRefreshPromises.size > 0 || refsDirtyAfterWrite;
  }

  async function ensureFreshRefsAfterWrite(opts = {}) {
    const returnDetail = !!(opts && opts.returnDetail);
    const makeResult = (ok, extra = null) => (returnDetail
      ? Object.assign({ ok: !!ok, writeFailed: false }, extra || {})
      : !!ok);
    const waitedMetas = [];
    const seenMetas = new Set();
    const collectMeta = (m) => {
      if (m && !seenMetas.has(m)) {
        seenMetas.add(m);
        waitedMetas.push(m);
      }
    };
    if (opts && Array.isArray(opts.preCapturedWrites)) {
      for (const m of opts.preCapturedWrites) collectMeta(m);
    }
    let needForce = !!(opts && opts.forceReload);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      while (activeRefWritePromises.size > 0 || pendingRefRefreshPromises.size > 0) {
        for (const p of activeRefWritePromises) collectMeta(activeRefWriteMeta.get(p));
        for (const p of pendingRefRefreshPromises) collectMeta(pendingRefRefreshMeta.get(p));
        const batch = [...activeRefWritePromises, ...pendingRefRefreshPromises];
        await Promise.allSettled(batch);
      }
      // BL-69 ③: 대기하던 선행 그룹/레퍼런스 쓰기가 409 또는 실패로 끝났으면 옛 연결로 진행하지 않도록 차단한다
      const failedMeta = waitedMetas.find((m) => m && m.failed);
      if (failedMeta) {
        if (refsDirtyAfterWrite || !refsLoadedOnce || !state.R) {
          await loadRefsDetailed(true).catch(() => {});
        }
        return makeResult(false, {
          writeFailed: true,
          reason: failedMeta.reason || "write_failed",
          error: failedMeta.error || "",
          kind: failedMeta.kind || "ref",
        });
      }
      if (!needForce && !refsDirtyAfterWrite && refsLoadedOnce && state.R) return makeResult(true);
      const res = await loadRefsDetailed(true);
      if (res.ok && !refsDirtyAfterWrite && refsLoadedOnce && state.R) {
        needForce = false;
        return makeResult(true);
      }
      if (!res.superseded && activeRefWritePromises.size === 0 && pendingRefRefreshPromises.size === 0) {
        return makeResult(false);
      }
    }
    const failedMetaEnd = waitedMetas.find((m) => m && m.failed);
    if (failedMetaEnd) {
      return makeResult(false, {
        writeFailed: true,
        reason: failedMetaEnd.reason || "write_failed",
        error: failedMetaEnd.error || "",
        kind: failedMetaEnd.kind || "ref",
      });
    }
    return makeResult(!needForce && !refsDirtyAfterWrite && refsLoadedOnce && !!state.R);
  }

  // ── V2-B 패치별 생성 설정(crop_gen · STUDIO_UX_V2B_SPEC §10.3 · #C19) ──
  // R1-5: 뒤늦게 도착한 GET /crop_gen 응답이 더 최신 쓰기/조회 응답을 덮어쓰지 않도록 세대 번호로 보호한다
  let cropGenWriteEpoch = 0;
  let cropGenGetSeq = 0;
  let cropGenDirty = false;

  function invalidateCropGen() {
    cropGenDirty = true;
  }

  function applyCropGenResponse(res, opts = {}) {
    if (!res || typeof res !== "object") return null;
    if (opts.fromWrite) cropGenWriteEpoch += 1;
    state.CG = res;
    if (Number.isInteger(res.seen)) state.cropGenSeen = res.seen;
    state.cropGenError = null;
    state.cropGenNeedsManualRetry = false;
    cropGenDirty = false;
    const map = new Map();
    if (Array.isArray(res.crops)) {
      for (const row of res.crops) {
        if (row && typeof row.crop_id === "string") map.set(row.crop_id, row);
      }
    }
    state.cropGenById = map;
    if (state.S && Number.isInteger(res.seen)) {
      state.S.crop_gen_rev = res.seen;
    }
    return res;
  }

  // #C43-2: 플래그가 켜졌을 때 첫 GET /crop_gen 이 실패했거나 파일 오류(422)·수동 재시도 대기 상태면 모델 카드를 잠그고 재조회로만 푼다
  function isCropGenUnavailable() {
    return !!(Api.can("v2_crop_model") && (!state.CG || !!state.cropGenError || !!state.cropGenNeedsManualRetry));
  }

  async function loadCropGen() {
    if (!state.root || !Api.can("v2_crop_model")) return null;
    const startEpoch = cropGenWriteEpoch;
    const mySeq = ++cropGenGetSeq;
    try {
      const res = await Api.getCropGen(state.root);
      if (startEpoch !== cropGenWriteEpoch || mySeq !== cropGenGetSeq) {
        return state.CG;
      }
      if (res && typeof res === "object") {
        applyCropGenResponse(res);
        return res;
      }
      state.cropGenError = "패치별 모델 설정 응답 형식이 올바르지 않습니다";
      if (!state.CG) state.cropGenNeedsManualRetry = true;
      return null;
    } catch (err) {
      if (startEpoch !== cropGenWriteEpoch || mySeq !== cropGenGetSeq) {
        return state.CG;
      }
      state.cropGenError = (err && err.message) || "패치별 모델 설정을 읽지 못했습니다";
      // #C43-2 보강: 첫 조회가 실패한 경우 다음 자동 폴링이 몰래 잠금을 풀지 않도록 [다시 읽기] 수동 복구 대기를 표시한다
      if (!state.CG) state.cropGenNeedsManualRetry = true;
      return null;
    }
  }

  // #C43-9: 프로젝트 기본 설정 저장(POST /pipeline/settings) 응답과 후속 재조회가 끝날 때까지 생성·AI 작성·실행 취소를 잠근다
  async function saveProjectPrepare(patchObj, opts = {}) {
    const {
      expectedPipeRev = null,
      successToast = "",
      errorPrefix = "프로젝트 기본 설정 저장 실패",
      onBeforeRefresh = null,
    } = opts || {};
    if (!state.root) return { ok: false, error: "프로젝트가 열려 있지 않습니다." };
    if (state.pipelineSettingsBusy || state.cropGenBusy || state.runFlowBusy || state.assistBusy || state.freeApplyBusy) {
      const msg = "다른 설정 저장이나 작업이 진행 중입니다 — 끝난 뒤 다시 시도해 주세요.";
      toast(msg);
      return { ok: false, busy: true, error: msg };
    }
    const curPipeRev = state.P?.rev ?? 0;
    if (Number.isInteger(expectedPipeRev) && curPipeRev !== expectedPipeRev) {
      const msg = "다른 창에서 프로젝트 기본 설정이 변경되어 저장을 중단했습니다 — 최신 값을 확인한 뒤 다시 시도해 주세요.";
      toast(msg, "err");
      emit("selection");
      return { ok: false, stale: true, error: msg };
    }
    state.pipelineSettingsBusy = true;
    emit("selection");
    try {
      const nextVals = buildPreparePayload(patchObj);
      await Api.savePipelineSettings(state.root, Number.isInteger(expectedPipeRev) ? expectedPipeRev : curPipeRev, "prepare", nextVals);
      invalidateAllSpecs();
      invalidateCropGen();
      if (successToast) toast(successToast, "ok");
      if (typeof onBeforeRefresh === "function") {
        try { onBeforeRefresh(); } catch (_) {}
      }
      await refreshAll(true);
      return { ok: true };
    } catch (err) {
      const msg = (err && err.message) || "요청 실패";
      toast(`${errorPrefix}: ${msg}`, "err");
      emit("selection");
      return { ok: false, status: err && err.status, error: msg };
    } finally {
      state.pipelineSettingsBusy = false;
      emit("selection");
    }
  }

  // BL-36 ①: 서버 GET pipeline 의 derived.settings.export.include_base(마지막 Export 기록 기준)를 우선 사용한다
  function getDerivedExportIncludeBase() {
    const exp = state.P && state.P.derived && state.P.derived.settings && state.P.derived.settings.export;
    return exp && typeof exp.include_base === "boolean" ? exp.include_base : null;
  }

  function getLastExportIncludeBase(root = state.root) {
    if (!root) return null;
    if (root === state.root) {
      const derivedVal = getDerivedExportIncludeBase();
      if (derivedVal !== null) return derivedVal;
    }
    if (!state.lastExportIncludeBaseByRoot.has(root)) return null;
    return state.lastExportIncludeBaseByRoot.get(root);
  }

  function setLastExportIncludeBase(root, val) {
    if (!root) return;
    if (val === null || val === undefined) {
      state.lastExportIncludeBaseByRoot.delete(root);
      return;
    }
    const boolVal = !!val;
    state.lastExportIncludeBaseByRoot.set(root, boolVal);
    if (root === state.root && state.P && state.P.derived && state.P.derived.settings && state.P.derived.settings.export) {
      state.P.derived.settings.export.include_base = boolVal;
    }
  }

  // KV-1 묶음 A (STUDIO_KV1_SPEC §2.4 · D673~D675): 실행 설정 Export 절 저장(POST /pipeline/settings)
  async function saveExportSettings(patchObj, opts = {}) {
    const {
      expectedPipeRev = null,
      silent409 = false,
      errorPrefix = "Export 설정 저장 실패",
    } = opts || {};
    if (!state.root) return { ok: false, error: "프로젝트가 열려 있지 않습니다." };
    if (state.pipelineSettingsBusy || state.cropGenBusy || state.runFlowBusy || state.assistBusy || state.freeApplyBusy) {
      const msg = "다른 설정 저장이나 작업이 진행 중입니다 — 끝난 뒤 다시 시도해 주세요.";
      toast(msg);
      return { ok: false, busy: true, error: msg };
    }
    state.pipelineSettingsBusy = true;
    emit("selection");
    try {
      if (!state.P || !state.P.settings || !state.P.settings.export || state.P.error) {
        try {
          state.P = await Api.getPipeline(state.root);
        } catch (err) {
          const msg = (err && err.message) || "실행 설정을 불러오지 못했습니다.";
          toast(`${errorPrefix}: ${msg}`, "err");
          return { ok: false, error: msg };
        }
      }
      if (!state.P || !state.P.settings || !state.P.settings.export || state.P.error) {
        const msg = (state.P && state.P.error) || "실행 설정(Export)을 읽지 못했습니다.";
        toast(`${errorPrefix}: ${msg}`, "err");
        return { ok: false, error: msg };
      }
      const curPipeRev = Number.isInteger(state.P.rev) ? state.P.rev : 0;
      const sendRev = Number.isInteger(expectedPipeRev) ? expectedPipeRev : curPipeRev;
      const nextVals = Object.assign({}, state.P.settings.export, patchObj || {});
      const res = await Api.savePipelineSettings(state.root, sendRev, "export", nextVals);
      // 최신 rev·settings.export 동기화
      try {
        state.P = await Api.getPipeline(state.root);
      } catch (_) {
        state.P = Object.assign({}, state.P, {
          rev: (res && Number.isInteger(res.rev)) ? res.rev : (sendRev + 1),
          saved: true,
          settings: Object.assign({}, state.P.settings, { export: nextVals }),
        });
      }
      emit("selection");
      return { ok: true, res, exportSettings: state.P && state.P.settings ? state.P.settings.export : nextVals };
    } catch (err) {
      const status = err && err.status;
      const msg = (err && err.message) || "요청 실패";
      if (status === 409) {
        if (!silent409) toast(`${errorPrefix}: ${msg}`, "err");
        return { ok: false, status: 409, conflict: true, error: msg };
      }
      toast(`${errorPrefix}: ${msg}`, "err");
      return { ok: false, status, error: msg };
    } finally {
      state.pipelineSettingsBusy = false;
      emit("selection");
    }
  }

  function cloneGenEntry(gen) {
    if (!gen || typeof gen !== "object") return null;
    const out = {};
    if (typeof gen.model === "string") out.model = gen.model;
    if (typeof gen.quality === "string") out.quality = gen.quality;
    if (gen.opts && typeof gen.opts === "object") out.opts = Object.assign({}, gen.opts);
    if (typeof gen.complexity === "string") out.complexity = gen.complexity;
    if (Number.isInteger(gen.n)) out.n = gen.n;
    return Object.keys(out).length ? out : null;
  }

  function canonicalGenKey(gen) {
    const g = cloneGenEntry(gen);
    return g ? canonicalPatchKey(g) : "null";
  }

  function buildCropGenModelPatch(modelId, overrides = {}, baseEffective = null) {
    const patch = { model_id: modelId };
    const m = Data.findModelExact(modelId);
    if (!m) {
      if (overrides.quality !== undefined) patch.quality = overrides.quality;
      if (overrides.opts !== undefined) patch.opts = overrides.opts;
      if (overrides.complexity !== undefined) patch.complexity = overrides.complexity;
      return patch;
    }
    const sameModel = !!(baseEffective && baseEffective.model === modelId);
    if (m.supports_quality && Array.isArray(m.qualities) && m.qualities.length) {
      const candQ = overrides.quality !== undefined
        ? overrides.quality
        : (sameModel && m.qualities.includes(baseEffective.quality) ? baseEffective.quality : (m.default_quality || m.qualities[0]));
      patch.quality = m.qualities.includes(candQ) ? candQ : (m.default_quality || m.qualities[0]);
    }
    const optKeys = m.opts && typeof m.opts === "object"
      ? Object.keys(m.opts).filter((k) => k !== "aspect_ratio" && Array.isArray(m.opts[k]) && m.opts[k].length)
      : [];
    if (optKeys.length) {
      const nextOpts = {};
      const ovOpts = (overrides.opts && typeof overrides.opts === "object") ? overrides.opts : {};
      const baseOpts = (sameModel && baseEffective && baseEffective.opts && typeof baseEffective.opts === "object")
        ? baseEffective.opts : {};
      for (const k of optKeys) {
        const choices = m.opts[k];
        const v = ovOpts[k] !== undefined
          ? ovOpts[k]
          : (baseOpts[k] !== undefined ? baseOpts[k] : ((m.opt_defaults && m.opt_defaults[k]) || choices[0]));
        nextOpts[k] = choices.includes(v) ? v : ((m.opt_defaults && m.opt_defaults[k]) || choices[0]);
      }
      patch.opts = nextOpts;
    }
    if (Array.isArray(m.complexities) && m.complexities.length) {
      const candC = overrides.complexity !== undefined
        ? overrides.complexity
        : (sameModel && m.complexities.includes(baseEffective.complexity) ? baseEffective.complexity : "high");
      patch.complexity = m.complexities.includes(candC) ? candC : (m.complexities.includes("high") ? "high" : m.complexities[0]);
    }
    return patch;
  }

  // R1-2 · R1-3: 변경한 묶음(모델 묶음 / 장수 묶음)만 복원 패치에 담아
  // (1) 장수 일괄 변경이 20개 묶음 상한에 걸려 히스토리에서 빠지지 않게 하고
  // (2) 모델만 바꿔 서버가 장수 상한으로 낮춘(clamped) 패치를 다시 실행(Redo)할 때 원래 큰 n 을 count 로 보내 400 나는 결함을 막는다
  function genEntryToPatch(entry, opts = null) {
    const includeModel = !opts || opts.includeModel !== false;
    const includeCount = !opts || opts.includeCount !== false;
    const patch = {};
    if (includeModel) {
      if (entry && typeof entry === "object" && typeof entry.model === "string" && entry.model) {
        patch.model_id = entry.model;
        if (typeof entry.quality === "string") patch.quality = entry.quality;
        if (entry.opts && typeof entry.opts === "object") {
          const cleanOpts = {};
          for (const [k, v] of Object.entries(entry.opts)) {
            if (k !== "aspect_ratio") cleanOpts[k] = v;
          }
          if (Object.keys(cleanOpts).length) patch.opts = cleanOpts;
        }
        if (typeof entry.complexity === "string") patch.complexity = entry.complexity;
      } else {
        patch.inherit_model = true;
      }
    }
    if (includeCount) {
      patch.count = (entry && typeof entry === "object" && Number.isInteger(entry.n)) ? entry.n : null;
    }
    return patch;
  }

  function canonicalPatchKey(patch) {
    const keys = Object.keys(patch || {}).sort();
    const norm = {};
    for (const k of keys) {
      const v = patch[k];
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const inner = {};
        for (const ik of Object.keys(v).sort()) inner[ik] = v[ik];
        norm[k] = inner;
      } else {
        norm[k] = v;
      }
    }
    return JSON.stringify(norm);
  }

  function buildGroupedChanges(pairs) {
    const byId = new Map();
    for (const [cid, patch] of (pairs || [])) {
      if (typeof cid === "string" && cid && patch && typeof patch === "object") {
        byId.set(cid, patch);
      }
    }
    const groups = new Map();
    for (const [cid, patch] of byId.entries()) {
      const key = canonicalPatchKey(patch);
      let g = groups.get(key);
      if (!g) {
        g = { crop_ids: [], patch };
        groups.set(key, g);
      }
      g.crop_ids.push(cid);
    }
    return [...groups.values()];
  }

  async function updateCropGen(changes, opts = {}) {
    const {
      historyLabel = "",
      skipHistory = false,
      throwOnError = false,
      fromHistory = false,
      expectedSeen = null,
      expectedGenById = null,
    } = opts || {};
    if (!state.root || !Api.can("v2_crop_model")) {
      return { ok: false, unsupported: true, error: "패치별 모델 선택 기능이 아직 켜져 있지 않습니다." };
    }
    if (state.cropGenBusy || state.pipelineSettingsBusy || state.runFlowBusy || state.assistBusy || state.freeApplyBusy) {
      const msg = (state.runFlowBusy || state.assistBusy || state.freeApplyBusy)
        ? "생성 흐름·합성 적용·AI 프롬프트 작성이 진행 중입니다 — 끝난 뒤 모델 설정을 변경해 주세요."
        : "이전 모델 설정을 저장하는 중입니다 — 잠시 후 다시 시도해 주세요.";
      if (!throwOnError) toast(msg);
      if (throwOnError) throw new Error(msg);
      return { ok: false, busy: true, error: msg };
    }
    if (!Array.isArray(changes) || !changes.length) {
      return { ok: true, changed: false, staleCount: 0 };
    }
    if (changes.length > 20) {
      const msg = "한 번에 최대 20개 변경 묶음까지만 저장할 수 있습니다 — 나눠서 적용해 주세요.";
      if (!throwOnError) toast(msg, "err");
      if (throwOnError) throw new Error(msg);
      return { ok: false, error: msg };
    }
    const changedIds = [];
    const seenIds = new Set();
    const touchedById = new Map();
    for (const ch of changes) {
      if (!ch || !Array.isArray(ch.crop_ids) || !ch.crop_ids.length || !ch.patch || typeof ch.patch !== "object") {
        const msg = "패치별 생성 설정 요청 형식이 올바르지 않습니다.";
        if (!throwOnError) toast(msg, "err");
        if (throwOnError) throw new Error(msg);
        return { ok: false, error: msg };
      }
      const incM = ("model_id" in ch.patch) || ("inherit_model" in ch.patch);
      const incN = ("count" in ch.patch);
      for (const cid of ch.crop_ids) {
        if (seenIds.has(cid)) {
          const msg = `같은 영역이 중복 지정되었습니다: ${cid}`;
          if (!throwOnError) toast(msg, "err");
          if (throwOnError) throw new Error(msg);
          return { ok: false, error: msg };
        }
        seenIds.add(cid);
        changedIds.push(cid);
        touchedById.set(cid, { includeModel: incM, includeCount: incN });
      }
    }
    if (changedIds.length > 200) {
      const msg = "한 번에 최대 200개 영역까지만 변경할 수 있습니다 — 나눠서 선택해 주세요.";
      if (!throwOnError) toast(msg, "err");
      if (throwOnError) throw new Error(msg);
      return { ok: false, error: msg };
    }

    // R2-2: 확인 상자를 열어 둔 사이 다른 창이 저장해 폴링으로 판이 바뀌었으면 저장 전에 중단한다
    if (Number.isInteger(expectedSeen) && Number.isInteger(state.cropGenSeen) && state.cropGenSeen !== expectedSeen) {
      const msg = "다른 창에서 패치별 모델 설정이 변경되어 저장을 중단했습니다 — 최신 값을 확인한 뒤 다시 시도해 주세요.";
      if (!throwOnError) toast(msg, "err");
      if (throwOnError) throw new Error(msg);
      return { ok: false, stale: true, error: msg };
    }

    // R1-2: 변경한 필드 기준 복원 묶음이 20개를 넘으면(서로 다른 모델 조합 21개+ 동시 덮어쓰기) POST 전에 확인을 받는다
    if (!skipHistory && historyLabel && Number.isInteger(state.cropGenSeen)) {
      const preCheckPairs = changedIds.map((cid) => {
        const row = state.cropGenById.get(cid);
        const gen = (row && !row.error) ? cloneGenEntry(row.gen) : null;
        return [cid, genEntryToPatch(gen, touchedById.get(cid))];
      });
      const preGroups = buildGroupedChanges(preCheckPairs);
      if (preGroups.length > 20) {
        const okProceed = await Data.askDialogConfirm(
          `선택한 영역의 기존 모델 조합이 ${preGroups.length}종(20종 초과)이라 저장 후 실행 취소(Ctrl+Z) 한 번으로 되돌릴 수 없습니다.\n그래도 일괄 적용할까요?`,
          { ok: "일괄 적용", cancel: "취소" }
        );
        if (!okProceed) return { ok: false, cancelled: true };
        // 확인 창 대기 중 다른 창이 수정했는지 다시 대조
        if (Number.isInteger(expectedSeen) && state.cropGenSeen !== expectedSeen) {
          const msg = "다른 창에서 패치별 모델 설정이 변경되어 저장을 중단했습니다 — 최신 값을 확인한 뒤 다시 시도해 주세요.";
          if (!throwOnError) toast(msg, "err");
          return { ok: false, stale: true, error: msg };
        }
      }
    }

    // #C43-3 · #C46-1 보강: 확인 창·비동기 대기 사이 AI 작성·생성·합성 적용·다른 저장이 시작되었으면 쓰기 잠금 진입 직전에 중단한다
    if (state.cropGenBusy || state.pipelineSettingsBusy || state.runFlowBusy || state.assistBusy || state.freeApplyBusy) {
      const msg = (state.runFlowBusy || state.assistBusy || state.freeApplyBusy)
        ? "생성 흐름·합성 적용·AI 프롬프트 작성이 시작되어 모델 설정 저장을 중단했습니다."
        : "다른 모델 설정 저장이 진행 중이어서 중단했습니다.";
      if (!throwOnError) toast(msg);
      if (throwOnError) throw new Error(msg);
      return { ok: false, busy: true, error: msg };
    }

    state.cropGenBusy = true;
    emit("selection");
    try {
      if (!Number.isInteger(state.cropGenSeen)) {
        await loadCropGen();
        if (!Number.isInteger(state.cropGenSeen)) {
          const msg = state.cropGenError || "서버에서 패치별 모델 설정을 읽지 못했습니다 — 잠시 후 다시 시도해 주세요.";
          if (!throwOnError) toast(msg, "err");
          if (throwOnError) throw new Error(msg);
          return { ok: false, error: msg };
        }
      }

      // R1-1: 실행 취소·다시 실행 시 현재 서버/스토어 gen 이 기록이 기대하는 상태와 다르면 다른 창의 수정을 덮어쓰지 않고 중단(histIndex 유지)
      if (expectedGenById && typeof expectedGenById === "object") {
        for (const cid of changedIds) {
          const row = state.cropGenById.get(cid);
          const curKey = canonicalGenKey(row && !row.error ? row.gen : null);
          const expKey = expectedGenById[cid] !== undefined ? expectedGenById[cid] : "null";
          if (!row || row.error || curKey !== expKey) {
            throw new Error("다른 창이나 이후 작업에서 패치별 모델 설정이 변경되어 되돌릴 수 없습니다.");
          }
        }
      }

      // #C43-5: 실행 취소/다시 실행으로 복원할 개별 장 수가 현재(또는 복원 대상) 모델의 max_n 상한을 넘으면
      // 400 으로 히스토리가 막히지 않도록 안내하고 해당 기록을 건너뛴다
      if (fromHistory) {
        const projModel = projectPrepare().model;
        for (const ch of changes) {
          if (!Number.isInteger(ch.patch.count)) continue;
          for (const cid of ch.crop_ids) {
            const row = state.cropGenById.get(cid);
            const targetModel = typeof ch.patch.model_id === "string" && ch.patch.model_id
              ? ch.patch.model_id
              : (ch.patch.inherit_model ? projModel : ((row && row.effective && row.effective.model) || projModel));
            const mi = Data.findModelExact(targetModel);
            const maxN = (mi && Number.isInteger(mi.max_n) && mi.max_n > 0) ? mi.max_n : null;
            if (maxN !== null && ch.patch.count > maxN) {
              const p = getPatch(cid);
              const pName = p ? p.name : cid;
              throw Object.assign(
                new Error(`${pName}: 되돌릴 장 수(${ch.patch.count}장)가 현재 모델 상한(${maxN}장)을 넘어 이 기록을 건너뜁니다.`),
                { skippedStaleHistory: true }
              );
            }
          }
        }
      }

      const beforeGenMap = Object.create(null);
      const beforeGenPairs = changedIds.map((cid) => {
        const row = state.cropGenById.get(cid);
        const gen = (row && !row.error) ? cloneGenEntry(row.gen) : null;
        beforeGenMap[cid] = canonicalGenKey(gen);
        return [cid, genEntryToPatch(gen, touchedById.get(cid))];
      });
      const beforeStaleIds = new Set(
        changedIds.filter((cid) => {
          const row = state.cropGenById.get(cid);
          return !!(row && row.prompt_stale);
        })
      );

      const seenToSend = Number.isInteger(expectedSeen) ? expectedSeen : state.cropGenSeen;
      const res = await Api.postCropGen(state.root, seenToSend, changes);
      if (res && res.unsupported) {
        if (!throwOnError) toast(res.error || "패치별 모델 선택 기능이 아직 켜져 있지 않습니다.", "err");
        if (throwOnError) throw new Error(res.error || "unsupported");
        return res;
      }
      applyCropGenResponse(res, { fromWrite: true });

      let staleCount = 0;
      if (res && res.changed) {
        const afterGenMap = Object.create(null);
        const afterGenPairs = changedIds.map((cid) => {
          const row = state.cropGenById.get(cid);
          const gen = (row && !row.error) ? cloneGenEntry(row.gen) : null;
          afterGenMap[cid] = canonicalGenKey(gen);
          return [cid, genEntryToPatch(gen, touchedById.get(cid))];
        });
        // R1-7: 이번 변경 전에는 prompt_stale=false 였고 응답에서 새로 true 가 된 패치만 집계한다
        const staleIds = changedIds.filter((cid) => {
          const row = state.cropGenById.get(cid);
          return !!(row && row.prompt_stale && !beforeStaleIds.has(cid));
        });
        staleCount = staleIds.length;

        invalidateAllSpecs();
        if (!skipHistory && historyLabel) {
          const undoChanges = buildGroupedChanges(beforeGenPairs);
          const redoChanges = buildGroupedChanges(afterGenPairs);
          const diffFromBefore = JSON.stringify(undoChanges) !== JSON.stringify(redoChanges);
          if (diffFromBefore && undoChanges.length >= 1 && undoChanges.length <= 20 && redoChanges.length >= 1 && redoChanges.length <= 20) {
            pushHistory(
              historyLabel,
              () => updateCropGen(undoChanges, { skipHistory: true, throwOnError: true, fromHistory: true, expectedGenById: afterGenMap }),
              () => updateCropGen(redoChanges, { skipHistory: true, throwOnError: true, fromHistory: true, expectedGenById: beforeGenMap }),
              { kind: "crop-gen", cropIds: changedIds.slice() }
            );
          }
        }
        if (staleCount > 0 && !skipHistory) {
          toast(`AI 작성본 ${staleCount}개가 다시 작성됩니다(경량 LLM 호출)`);
        }
        // R2-4: 최신 스펙과 계획을 받은 뒤 busy 를 풀어 직후 생성/AI 작성이 옛 모델 계획을 보지 않게 한다
        const syncTasks = [loadPipelineAndPlan()];
        if (state.primaryId && seenIds.has(state.primaryId) && Api.can("v2_spec_edit")) {
          syncTasks.push(loadSpec(state.primaryId, true));
        }
        await Promise.all(syncTasks);
      }
      emit("selection");
      return { ok: true, res, changed: !!(res && res.changed), staleCount };
    } catch (err) {
      if (err && err.skippedStaleHistory) {
        if (!throwOnError) toast(err.message);
        emit("selection");
        if (throwOnError) throw err;
        return { ok: false, skippedStaleHistory: true, error: err.message };
      }
      if (err && err.status === 409 && err.data && err.data.reason === "stale") {
        // R1-4: 409 충돌에서 최신 crop_gen 판을 수용할 때 스펙 캐시·활성 스펙·계획도 함께 갱신한다
        if (Array.isArray(err.data.crops)) {
          applyCropGenResponse(err.data, { fromWrite: true });
          invalidateAllSpecs();
          const syncTasks = [loadPipelineAndPlan()];
          if (state.primaryId && Api.can("v2_spec_edit")) {
            syncTasks.push(loadSpec(state.primaryId, true));
          }
          await Promise.all(syncTasks);
        }
        const msg = "다른 창에서 패치별 모델 설정이 변경되어 최신 값으로 다시 불러왔습니다 — 확인 후 다시 시도해 주세요.";
        if (!throwOnError) toast(msg, "err");
        emit("selection");
        if (throwOnError) throw new Error(msg);
        return { ok: false, stale: true, error: msg };
      }
      if (err && err.status === 400 && err.data && Array.isArray(err.data.rejected) && err.data.rejected.length) {
        const rej = err.data.rejected;
        const fmt = rej.slice(0, 3).map((item) => {
          const p = getPatch(item.crop_id);
          const pName = p ? p.name : item.crop_id;
          return `${pName}(${item.key}): ${item.error}`;
        }).join(" · ");
        const suffix = rej.length > 3 ? ` 외 ${rej.length - 3}건` : "";
        const msg = `${fmt}${suffix}`;
        if (!throwOnError) toast(`모델 설정 거절(저장되지 않음): ${msg}`, "err");
        emit("selection");
        if (throwOnError) {
          if (fromHistory && rej.some((item) => item && item.key === "count")) {
            throw Object.assign(
              new Error(`되돌릴 장 수가 현재 모델 상한을 넘어 이 기록을 건너뜁니다 (${msg})`),
              { skippedStaleHistory: true }
            );
          }
          throw new Error(msg);
        }
        return { ok: false, rejected: rej, reason: err.data.reason || null, error: msg };
      }
      if (err && err.status === 422) {
        state.cropGenError = err.message || "패치별 생성 설정 파일이 손상되었습니다";
      } else if (err && err.status === 404) {
        loadCropGen();
        refreshAll(true);
      }
      const msg = (err && err.message) || "패치별 모델 설정을 저장하지 못했습니다.";
      if (!throwOnError) toast(`모델 설정 저장 실패: ${msg}`, "err");
      emit("selection");
      if (throwOnError) throw new Error(msg);
      return { ok: false, error: msg };
    } finally {
      state.cropGenBusy = false;
      emit("selection");
    }
  }

  // R2-7: 개별 모델·개별 장수·「모델만 개별이고 장수는 상속」 영역 수를 구분 집계한다
  function countCropGenOverrides() {
    const out = { customModel: 0, customN: 0, customModelInheritN: 0 };
    if (!Api.can("v2_crop_model")) return out;
    for (const row of state.cropGenById.values()) {
      const inh = row && row.effective && row.effective.inherit;
      if (!inh) continue;
      if (inh.model === false) {
        out.customModel += 1;
        if (inh.n === true) out.customModelInheritN += 1;
      }
      if (inh.n === false) out.customN += 1;
    }
    return out;
  }

  function countCustomModelOverrides() {
    return countCropGenOverrides().customModel;
  }

  const MAX_PLAN_BUSY_RETRIES = 3; // BL-53 ①: 연속 202/500/오류 시 계획 단독 재조회 상한
  let planLoadSeq = 0;
  let lastPlanRoot = "";
  let planInFlight = null;

  function isValidPlanResponse(plan) {
    if (!plan || typeof plan !== "object") return false;
    if (plan.busy || plan.error) return false;
    const run = plan.run;
    if (!run || typeof run !== "object") return false;
    if (run.error) return false;
    return true;
  }

  function resetPlanBusyRetry() {
    state.planBusyRetry = false;
    state.planBusyRetryCount = 0;
    state.planBusyRetryExhausted = false;
    state.planBusyRetryError = "";
  }

  function syncPlanRoot() {
    const curRoot = state.root || "";
    if (lastPlanRoot !== curRoot) {
      const hadPrevRoot = !!lastPlanRoot;
      lastPlanRoot = curRoot;
      planLoadSeq += 1;
      planInFlight = null;
      state.planReloadBusy = false;
      resetPlanBusyRetry();
      if (hadPrevRoot) {
        state.S = null;
        state.L = null;
        state.R = null;
        state.refGroups = [];
        state.lastGroupApplyUndo = null;
        lastGroupApplyUndoClearedReason = "";
        syncStaleGroupUndoToasts();
        state.vaultRoleFilter = "all";
        state.plan = null;
        state.P = null;
        state.progress = null;
        pendingSelfShiftExpectedRefsRev = null;
        clearSelfSpecShift();
        clearAllFocusSeen(null);
        resetProjectStyle();
      }
    }
  }

  // BL-53 ①②③ · Codex #1·#5: 계획(pipeline/plan) 단독 조회
  // - 자동 폴링(fromAutoRetry)은 진행 중인 수동·선행 조회를 덮어쓰지 않고 완료를 공유한다
  // - 202 busy·HTTP 오류·200+run.error 시 기존 유효 state.plan 을 보존하고 재조회 연동
  async function loadPlanOnly(opts = {}) {
    syncPlanRoot();
    if (!state.root) return { ok: false, busy: false, error: "프로젝트가 선택되지 않았습니다." };
    const reqRoot = state.root;
    const fromAutoRetry = !!opts.fromAutoRetry;
    if (fromAutoRetry && planInFlight && planInFlight.reqRoot === reqRoot) {
      return planInFlight.promise;
    }
    while (!fromAutoRetry && planInFlight && planInFlight.reqRoot === reqRoot) {
      try { await planInFlight.promise; } catch (_) { /* 무시 */ }
      syncPlanRoot();
      if (state.root !== reqRoot) return { ok: false, superseded: true, busy: false, error: "" };
    }
    const mySeq = ++planLoadSeq;
    if (opts.resetRetry) {
      state.planBusyRetryCount = 0;
      state.planBusyRetryExhausted = false;
    } else if (fromAutoRetry || opts.countRetry) {
      state.planBusyRetryCount += 1;
    }
    const runFetch = (async () => {
      let busy = false;
      let errMsg = "";
      try {
        // BL-46 (Codex #3·#4): by_crop·failures 는 only 없는 전체 계획에 항상 실린다.
        const plan = await Api.getPlan(reqRoot, null, false);
        if (state.root !== reqRoot || mySeq !== planLoadSeq) {
          return { ok: false, superseded: true, busy: false, error: "" };
        }
        if (isValidPlanResponse(plan)) {
          state.plan = plan;
          resetPlanBusyRetry();
          return { ok: true, busy: false, plan };
        }
        busy = !!(plan && plan.busy);
        errMsg = (plan && ((plan.run && plan.run.error) || plan.error))
          || (busy ? "서버가 계획을 계산하는 중입니다." : "유효한 실행 계획을 받지 못했습니다.");
      } catch (err) {
        if (state.root !== reqRoot || mySeq !== planLoadSeq) {
          return { ok: false, superseded: true, busy: false, error: "" };
        }
        errMsg = (err && err.message) || "계획 조회 실패";
      }
      state.planBusyRetry = true;
      state.planBusyRetryError = errMsg;
      state.planBusyRetryExhausted = (state.planBusyRetryCount >= MAX_PLAN_BUSY_RETRIES);
      return { ok: false, busy, error: errMsg, exhausted: state.planBusyRetryExhausted };
    })();
    const slot = { reqRoot, seq: mySeq, manual: !fromAutoRetry, promise: runFetch };
    planInFlight = slot;
    try {
      return await runFetch;
    } finally {
      if (planInFlight === slot) planInFlight = null;
    }
  }

  async function loadPipelineAndPlan(opts = {}) {
    syncPlanRoot();
    if (!state.root) return { ok: false, pipeOk: false, planOk: false };
    const reqRoot = state.root;
    if (opts.resetRetry !== false) {
      state.planBusyRetryCount = 0;
      state.planBusyRetryExhausted = false;
    }
    let pipeOk = false;
    try {
      const p = await Api.getPipeline(reqRoot);
      if (state.root === reqRoot) {
        state.P = p;
        pipeOk = !!(p && !p.error && p.settings);
      }
    } catch (_) { /* 무시 */ }
    const planRes = await loadPlanOnly({ resetRetry: false });
    if (state.root !== reqRoot) return { ok: false, pipeOk: false, planOk: false };
    try {
      const prog = await Api.getProgress(reqRoot);
      if (state.root === reqRoot) state.progress = prog;
    } catch (_) { /* 무시 */ }
    return { ok: pipeOk, pipeOk, planOk: !!planRes.ok, planRes };
  }

  async function loadSeams() {
    if (!state.root || !state.S || !state.S.canvas) return;
    const rel = state.S.canvas.seams_url;
    const sig = state.S.canvas.composite_sig;
    if (!rel && !sig) return;
    try {
      let res;
      if (rel) {
        const u = Api.apiUrl(rel);
        const r = u ? await fetch(u, { cache: "no-store" }) : null;
        if (!r || !r.ok) return;
        res = await r.json();
      } else {
        res = await Api.getSeams(state.root, sig);
      }
      state.seams = res;
      const map = new Map();
      for (const seg of (res && res.segments) || []) {
        const cur = map.get(seg.crop_id) || { n: 0, bad: 0, segments: [] };
        cur.n += 1;
        if (seg.severity === "bad") cur.bad += 1;
        cur.segments.push(seg);
        map.set(seg.crop_id, cur);
      }
      state.seamsByCrop = map;
    } catch (_) { /* 이음매 계산 전/미지원 무시 */ }
  }

  // ── 4.5 Wave 1-B 프로젝트 화풍 증류 상태 · 동기화 (STUDIO_UX_V2_SMART_REFS_SPEC §13.2 · #C99 · D745) ──
  let styleWriteEpoch = 0;
  let styleLoadSeq = 0;

  function resetProjectStyle() {
    styleWriteEpoch += 1;
    styleLoadSeq += 1;
    Object.assign(state.projectStyle, defaultProjectStyle());
  }

  function isProjectStyleBusy() {
    const ps = state.projectStyle;
    return !!(ps && (ps.saving || ps.describing));
  }

  // #C113 (§15.4 1절): POST /style · POST /style/describe 응답의 rewrite_needed 키는 저장 결과 전용이므로
  // GET /style 상태와 비교·보관할 때 제외하고 순수 스타일 뷰만 추출한다.
  function pickStyleView(res) {
    if (!res || typeof res !== "object") return null;
    return {
      seen: (typeof res.seen === "string" && res.seen) ? res.seen : "null",
      active: res.active === true,
      style_note_en: typeof res.style_note_en === "string" ? res.style_note_en : "",
      summary_ko: typeof res.summary_ko === "string" ? res.summary_ko : "",
      source: (res.source === "vlm" || res.source === "manual") ? res.source : null,
      ref_file: (typeof res.ref_file === "string" && res.ref_file) ? res.ref_file : null,
      stale_ref: res.stale_ref === true,
      written_at: typeof res.written_at === "string" ? res.written_at : null,
    };
  }

  function isSameStyleView(a, b) {
    const va = pickStyleView(a);
    const vb = pickStyleView(b);
    if (!va || !vb) return va === vb;
    return va.seen === vb.seen
      && va.active === vb.active
      && va.style_note_en === vb.style_note_en
      && va.summary_ko === vb.summary_ko
      && va.source === vb.source
      && va.ref_file === vb.ref_file
      && va.stale_ref === vb.stale_ref
      && va.written_at === vb.written_at;
  }

  function extractRewriteNeeded(res, requireWritten = false) {
    if (!res || typeof res !== "object") return { present: false, value: undefined };
    if (requireWritten && res.status !== "written") return { present: false, value: undefined };
    if (!Object.prototype.hasOwnProperty.call(res, "rewrite_needed")) {
      return { present: false, value: undefined };
    }
    const raw = res.rewrite_needed;
    if (raw === null) return { present: true, value: null };
    if (Number.isInteger(raw) && raw >= 0) return { present: true, value: raw };
    return { present: false, value: undefined };
  }

  function applyStyleResponse(res, opts = {}) {
    const view = pickStyleView(res);
    if (!view) return null;
    const ps = state.projectStyle;
    if (opts.fromWrite) styleWriteEpoch += 1;
    ps.loaded = true;
    ps.attemptedOnce = true;
    ps.error = null;
    ps.seen = view.seen;
    ps.lastLoadedSeen = view.seen;
    ps.active = view.active;
    ps.style_note_en = view.style_note_en;
    ps.summary_ko = view.summary_ko;
    ps.source = view.source;
    ps.ref_file = view.ref_file;
    ps.stale_ref = view.stale_ref;
    ps.written_at = view.written_at;
    return ps;
  }

  async function reloadSelectedSpecsForStyle() {
    if (!state.root || !Api.can("v2_spec_edit")) return;
    const appliedIds = new Set(
      (state.S && Array.isArray(state.S.crops)) ? state.S.crops.map((c) => c.id) : []
    );
    const targetIds = [];
    const seenIds = new Set();
    if (state.primaryId && (!appliedIds.size || appliedIds.has(state.primaryId))) {
      seenIds.add(state.primaryId);
      targetIds.push(state.primaryId);
    }
    for (const sid of state.selectedIds) {
      if (targetIds.length >= 16) break;
      if (sid && !seenIds.has(sid) && (!appliedIds.size || appliedIds.has(sid))) {
        seenIds.add(sid);
        targetIds.push(sid);
      }
    }
    if (!targetIds.length) return;
    await Promise.allSettled(targetIds.map((cid) => loadSpec(cid, true)));
  }

  async function loadStyle(force = false) {
    if (!state.root || !Api.can("v2_smart_refs")) return null;
    const ps = state.projectStyle;
    if (ps.loaded && !ps.error && !force) return ps;
    const reqRoot = state.root;
    const startEpoch = styleWriteEpoch;
    const mySeq = ++styleLoadSeq;
    ps.loading = true;
    emit("style");
    try {
      const res = await Api.getStyle(reqRoot);
      if (state.root !== reqRoot || startEpoch !== styleWriteEpoch || mySeq !== styleLoadSeq) {
        return null;
      }
      if (res && typeof res === "object") {
        applyStyleResponse(res);
      } else {
        ps.attemptedOnce = true;
      }
      return ps;
    } catch (err) {
      if (state.root !== reqRoot || startEpoch !== styleWriteEpoch || mySeq !== styleLoadSeq) {
        return null;
      }
      ps.attemptedOnce = true;
      ps.loaded = false;
      ps.error = (err && err.message) || "프로젝트 화풍을 읽지 못했습니다.";
      return null;
    } finally {
      if (mySeq === styleLoadSeq) {
        ps.loading = false;
        emit("style");
      }
    }
  }

  async function syncAfterStyleChange() {
    invalidateAllSpecs();
    invalidateCropGen();
    const tasks = [
      reloadSelectedSpecsForStyle(),
      loadPipelineAndPlan({ resetRetry: true }),
    ];
    if (Api.can("v2_crop_model") && !state.cropGenNeedsManualRetry) {
      tasks.push(loadCropGen());
    }
    await Promise.allSettled(tasks);
  }

  async function saveProjectStyle(patchBody, opts = {}) {
    if (!state.root || !Api.can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "프로젝트 화풍 기능이 아직 켜져 있지 않습니다." };
    }
    const ps = state.projectStyle;
    if (ps.saving || ps.describing) {
      return { ok: false, busy: true, error: "진행 중인 화풍 작업이 끝난 뒤 다시 시도해 주세요." };
    }
    const reqRoot = state.root;
    ps.saving = true;
    emit("style");
    try {
      if (!ps.loaded) {
        const loaded = await loadStyle(true);
        if (state.root !== reqRoot) return { ok: false, superseded: true };
        if (!loaded) {
          return { ok: false, error: ps.error || "프로젝트 화풍 상태를 읽지 못했습니다 — 잠시 후 다시 시도해 주세요." };
        }
      }
      // Codex #1: 편집 초안 저장 시 편집 시작 시점의 seen(opts.seen)을 우선 전송해 폴링 뒤 무확인 덮어쓰기를 차단한다
      const reqSeen = (opts && typeof opts.seen === "string" && opts.seen)
        ? opts.seen
        : ((typeof ps.seen === "string" && ps.seen) ? ps.seen : "null");
      const reqBody = Object.assign({}, patchBody || {}, {
        seen: reqSeen,
      });
      const res = await Api.saveStyle(reqRoot, reqBody);
      if (state.root !== reqRoot) return { ok: false, superseded: true };
      if (res && res.unsupported) {
        return { ok: false, unsupported: true, error: res.error || "프로젝트 화풍 기능이 아직 켜져 있지 않습니다." };
      }
      applyStyleResponse(res, { fromWrite: true });
      await syncAfterStyleChange();
      emit("style");
      emit("selection");
      const rn = extractRewriteNeeded(res, false);
      const out = { ok: true, res, styleView: pickStyleView(res), seenSent: reqSeen };
      if (rn.present) out.rewrite_needed = rn.value;
      return out;
    } catch (err) {
      if (state.root !== reqRoot) return { ok: false, superseded: true };
      if (err && err.status === 409 && err.data && err.data.reason === "stale") {
        if (err.data.style && typeof err.data.style === "object") {
          applyStyleResponse(err.data.style, { fromWrite: true });
        }
        await syncAfterStyleChange();
        emit("style");
        emit("selection");
        return {
          ok: false,
          stale: true,
          reason: "stale",
          error: (err.data && err.data.error) || err.message || "프로젝트 설정이 다른 곳에서 바뀌었습니다 — 다시 읽어 주세요.",
          style: err.data.style || null,
        };
      }
      if (err && err.isTimeout) {
        loadStyle(true).catch(() => {});
      }
      return {
        ok: false,
        status: err && err.status,
        reason: err && err.data && err.data.reason,
        isTimeout: !!(err && err.isTimeout),
        error: (err && ((err.data && err.data.error) || err.message)) || "프로젝트 화풍을 저장하지 못했습니다.",
      };
    } finally {
      ps.saving = false;
      emit("style");
    }
  }

  async function describeProjectStyle(refFile, opts = {}) {
    if (!state.root || !Api.can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "프로젝트 화풍 기능이 아직 켜져 있지 않습니다." };
    }
    const targetRef = String(refFile || "").trim();
    if (!targetRef) {
      return { ok: false, error: "화풍을 추출할 이미지를 먼저 선택해 주세요." };
    }
    const ps = state.projectStyle;
    if (ps.saving || ps.describing) {
      return { ok: false, busy: true, error: "진행 중인 화풍 작업이 끝난 뒤 다시 시도해 주세요." };
    }
    const reqRoot = state.root;
    ps.describing = true;
    ps.describingFile = targetRef;
    emit("style");
    try {
      if (!ps.loaded) {
        const loaded = await loadStyle(true);
        if (state.root !== reqRoot) return { ok: false, superseded: true };
        if (!loaded) {
          return { ok: false, error: ps.error || "프로젝트 화풍 상태를 읽지 못했습니다 — 잠시 후 다시 시도해 주세요." };
        }
      }
      const reqBody = {
        seen: (typeof ps.seen === "string" && ps.seen) ? ps.seen : "null",
        ref_file: targetRef,
      };
      if (opts && opts.force === true) reqBody.force = true;
      const res = await Api.describeStyle(reqRoot, reqBody);
      if (state.root !== reqRoot) return { ok: false, superseded: true };
      if (res && res.unsupported) {
        return { ok: false, unsupported: true, error: res.error || "프로젝트 화풍 기능이 아직 켜져 있지 않습니다." };
      }
      if (res && res.status === "failed") {
        // #C99 §13.2 3절: 추출 실패는 HTTP 200 status:"failed" — 파일을 쓰지 않으므로 seen 유지
        return {
          ok: false,
          failed: true,
          reason: res.reason || "failed",
          error: res.error || "화풍 추출에 실패했습니다.",
          seen: res.seen,
          cached: false,
          forge_calls: Number(res.forge_calls || 0),
        };
      }
      applyStyleResponse(res, { fromWrite: true });
      await syncAfterStyleChange();
      emit("style");
      emit("selection");
      const rn = extractRewriteNeeded(res, true);
      const out = {
        ok: true,
        res,
        styleView: pickStyleView(res),
        cached: !!(res && res.cached),
        forge_calls: Number((res && res.forge_calls) || 0),
      };
      if (rn.present) out.rewrite_needed = rn.value;
      return out;
    } catch (err) {
      if (state.root !== reqRoot) return { ok: false, superseded: true };
      if (err && err.status === 409 && err.data && err.data.reason === "stale") {
        if (err.data.style && typeof err.data.style === "object") {
          applyStyleResponse(err.data.style, { fromWrite: true });
        }
        await syncAfterStyleChange();
        emit("style");
        emit("selection");
        return {
          ok: false,
          stale: true,
          reason: "stale",
          error: (err.data && err.data.error) || err.message || "프로젝트 설정이 다른 곳에서 바뀌었습니다 — 다시 읽어 주세요.",
          style: err.data.style || null,
        };
      }
      if (err && err.isTimeout) {
        loadStyle(true).catch(() => {});
      }
      return {
        ok: false,
        status: err && err.status,
        reason: err && err.data && err.data.reason,
        isTimeout: !!(err && err.isTimeout),
        error: (err && ((err.data && err.data.error) || err.message)) || "화풍 추출에 실패했습니다.",
      };
    } finally {
      ps.describing = false;
      ps.describingFile = "";
      emit("style");
    }
  }

  async function setPatchesUseProjectStyle(patches, nextOn) {
    if (!state.root || !Api.can("v2_spec_edit")) {
      return { ok: false, saved: 0, skippedNew: [], failed: [] };
    }
    const want = !!nextOn;
    const list = (patches || []).filter(Boolean);
    const skippedNew = [];
    const failed = [];
    let saved = 0;
    const targets = [];
    for (const p of list) {
      if (!p || !p.meta) continue;
      if (p.meta.needsApplyForSpec) {
        skippedNew.push(p.name || p.id);
        continue;
      }
      if (p.meta.specLoaded && (p.meta.useProjectStyle !== false) === want) {
        continue;
      }
      targets.push(p);
    }
    // Codex #7: 일괄 저장 대상 전체를 루프 진입 전에 동기적으로 pendingQuickSpecPromises · quickSpecQueues 에 등록해
    // 앞 영역 저장 중 뒤쪽 영역에 [AI 프롬프트 미리 작성]을 눌러도 모든 화풍 토글 저장이 끝날 때까지 대기하고 실패 ID 도 전달한다
    const entries = [];
    let batchChain = Promise.resolve();
    for (const p of targets) {
      const cropId = p.id;
      const entry = { promise: null, cropId, failed: false };
      const prevCropChain = quickSpecQueues.get(cropId) || Promise.resolve();
      const prevBatch = batchChain;
      const step = Promise.allSettled([prevBatch, prevCropChain]).then(async () => {
        const cur = getPatch(cropId) || p;
        if (!cur || !cur.meta) return;
        if (cur.meta.needsApplyForSpec) {
          skippedNew.push(cur.name || cropId);
          return;
        }
        if (cur.meta.specLoaded && (cur.meta.useProjectStyle !== false) === want) {
          return;
        }
        try {
          const res = await savePatchSpec(cur, {
            fields: ["useProjectStyle"],
            fieldValues: { useProjectStyle: want },
            fromQuickSpec: true,
          });
          if (res && !res.unsupported) saved += 1;
        } catch (err) {
          if (err && err.status === 409 && err.data && err.data.reason === "apply_needed") {
            skippedNew.push(cur.name || cur.id);
            return;
          }
          entry.failed = true;
          failed.push({
            id: cur.id,
            name: cur.name || cur.id,
            error: (err && (err.userMessage || err.message)) || "저장 실패",
          });
        }
      });
      const tracked = step.finally(() => {
        pendingQuickSpecPromises.delete(entry);
        if (quickSpecQueues.get(cropId) === tracked) quickSpecQueues.delete(cropId);
      });
      entry.promise = tracked;
      quickSpecQueues.set(cropId, tracked);
      pendingQuickSpecPromises.add(entry);
      entries.push(entry);
      batchChain = tracked;
    }
    if (entries.length) {
      await Promise.allSettled(entries.map((e) => e.promise));
    }
    if (saved > 0) {
      invalidateCropGen();
      await loadPipelineAndPlan({ resetRetry: true });
      emit("selection");
    }
    return { ok: failed.length === 0, saved, skippedNew, failed };
  }

  // #C99 11절: 화풍 변경 시 영향받는 AI 작성 영역 수 집계 (서버 미리 보기 없음 — 로컬 보유 스펙 기준)
  function getStyleImpactSummary() {
    const patches = getPatches();
    let loadedCount = 0;
    let assistCount = 0;
    let assistFollowCount = 0;
    for (const p of patches) {
      const m = p && p.meta;
      if (!m || !m.specLoaded) continue;
      loadedCount += 1;
      if (m.promptSource === "assist") {
        assistCount += 1;
        if (m.useProjectStyle !== false) assistFollowCount += 1;
      }
    }
    return { total: patches.length, loadedCount, assistCount, assistFollowCount };
  }

  let activeRefreshPromise = null;
  let queuedForceRefresh = false;
  let refreshStartSeq = 0;

  async function refreshAll(force = false, opts = {}) {
    syncPlanRoot();
    if (!state.root) return false;
    if (force) state.planBusyRetryCount = 0;
    if (state.polling) {
      if (force) {
        queuedForceRefresh = true;
        if (activeRefreshPromise) {
          await activeRefreshPromise;
          if (queuedForceRefresh) {
            queuedForceRefresh = false;
            return refreshAll(true);
          }
          if (activeRefreshPromise) {
            return !!(await activeRefreshPromise);
          }
        }
      } else if (opts && opts.awaitInFlight) {
        // #C43-3 보강: 진행 중 폴링 뒤에 예약된 강제 갱신이 이어서 시작되더라도
        // 대기 시작 이후 새로 출발한 조회가 끝날 때까지 기다려 최신 판을 보장한다
        const targetSeq = refreshStartSeq;
        for (let i = 0; i < 6; i++) {
          if (state.polling && activeRefreshPromise) {
            const awaitedSeq = refreshStartSeq;
            const ok = !!(await activeRefreshPromise);
            if (awaitedSeq > targetSeq) return ok;
            continue;
          }
          return refreshAll(false, { awaitInFlight: false });
        }
        return false;
      }
      return state.syncState !== "err";
    }
    state.polling = true;
    refreshStartSeq += 1;
    let resolveRun;
    activeRefreshPromise = new Promise((r) => { resolveRun = r; });
    const isInitial = !state.S;
    let slowTimer = null;
    if (isInitial) {
      state.syncState = "syncing";
      state.syncMsg = "불러오는 중";
      emit("sync");
    } else if (force) {
      // 빠른 응답(450ms 이하)에서는 헤더 점멸 없이 rev 숫자만 매끄럽게 갱신
      slowTimer = setTimeout(() => {
        if (state.polling) {
          state.syncState = "syncing";
          emit("sync");
        }
      }, 450);
    }
    let refreshedOk = false;
    try {
      const prev = state.S;
      const prevRunning = !!(prev && prev.running);
      const prevDrain = !!(prev && prev.drain);
      const prevDrafting = !!(prev && prev.drafting);
      const prevExport = prev ? prev.export_state : undefined;
      // #C43-4: unchanged 분기에서 prev.crop_gen_rev 를 갱신하기 전에 직전 판 번호를 따로 쥐어 fullReload 스펙 무효화 누락을 막는다
      const prevStateRevBefore = prev ? prev.rev : undefined;
      const prevCropGenRevBefore = prev ? prev.crop_gen_rev : undefined;
      const prevLayoutRevBefore = prev ? prev.layout_rev : undefined;
      const prevRefsRevBefore = prev ? prev.refs_rev : undefined;
      const prevRefsFilesVBefore = prev ? prev.refs_files_v : undefined;
      const prevPipeRevBefore = prev ? prev.pipeline_rev : undefined;
      const prevPlanVBefore = prev ? prev.plan_v : undefined;
      const prevStyleVBefore = (prev && ("style_v" in prev)) ? prev.style_v : undefined;
      const prevAppliedIdsSig = prev && Array.isArray(prev.crops)
        ? prev.crops.map((c) => `${c.id}:${Array.isArray(c.rect) ? c.rect.join(",") : ""}`).join("|")
        : "";
      const prevSyncState = state.syncState;
      const prevSyncMsg = state.syncMsg;
      const d = await Api.getState(state.root, force || !prev ? undefined : prev.rev);
      let fullReload = !d.unchanged;
      let statusChanged = false;
      let runningChanged = false;
      if (d.unchanged && prev) {
        const prevTitle = prev.title;
        const prevRoundInfoSig = prev.round_info ? JSON.stringify(prev.round_info) : "";
        prev.running = d.running;
        prev.drain = d.drain;
        prev.drafting = d.drafting;
        if ("title" in d) prev.title = d.title;
        if ("crop_gen_rev" in d) prev.crop_gen_rev = d.crop_gen_rev;
        if ("style_v" in d) prev.style_v = d.style_v;
        // Wave 2-B (D775 · D783 · R11): unchanged 응답의 round_info 변화를 병합해 parent_changed 배너를 라이브 갱신한다
        if ("round_info" in d) {
          if (d.round_info && typeof d.round_info === "object") prev.round_info = d.round_info;
          else delete prev.round_info;
        }
        const nextRoundInfoSig = prev.round_info ? JSON.stringify(prev.round_info) : "";
        if ("export_state" in d) {
          prev.export_state = d.export_state;
          prev.export_last = d.export_last;
        }
        runningChanged = (!!prev.running !== prevRunning);
        statusChanged = runningChanged
          || (!!prev.drain !== prevDrain)
          || (!!prev.drafting !== prevDrafting)
          || (prev.export_state !== prevExport)
          || (prev.title !== prevTitle)
          || (nextRoundInfoSig !== prevRoundInfoSig);
        if (d.layout_rev !== prevLayoutRevBefore || d.refs_rev !== prevRefsRevBefore
            || d.refs_files_v !== prevRefsFilesVBefore || d.pipeline_rev !== prevPipeRevBefore
            || d.plan_v !== prevPlanVBefore) {
          fullReload = true;
        } else {
          let planAttemptedInTick = false;
          // Wave 1-B (#C99 §13.2 5절·12절): unchanged 응답의 style_v 가 달라지면 GET /style 재조회 +
          // 모든 영역 스펙 캐시 무효화(invalidateAllSpecs) + 선택 영역 스펙·계획 재조회
          if (Api.can("v2_smart_refs") && ("style_v" in d) && prevStyleVBefore !== undefined && d.style_v !== prevStyleVBefore) {
            await loadStyle(true);
            invalidateAllSpecs();
            await reloadSelectedSpecsForStyle();
            await loadPipelineAndPlan({ resetRetry: true });
            planAttemptedInTick = true;
            statusChanged = true;
            if (Api.can("v2_crop_model") && !state.cropGenNeedsManualRetry) {
              invalidateCropGen();
              await loadCropGen();
            }
          }
          if (Api.can("v2_crop_model") && !state.cropGenNeedsManualRetry && ("crop_gen_rev" in d)) {
            // #C19-2 · R1-6 · #C43-2: unchanged 응답의 crop_gen_rev 가 직전 seen 과 다르거나,
            // 손상(null)에서 정수로 복구(같은 판 번호 포함)되었을 때만 GET /crop_gen 을 다시 읽는다(첫 조회 실패 뒤에는 [다시 읽기]로만 복구)
            const recoveredFromNull = (prevCropGenRevBefore === null && d.crop_gen_rev !== null);
            const revDiff = d.crop_gen_rev !== null
              ? (d.crop_gen_rev !== state.cropGenSeen || recoveredFromNull || !!state.cropGenError)
              : prevCropGenRevBefore !== null;
            if (revDiff) {
              const hadCropGenError = !!state.cropGenError;
              const prevCropGenSeen = state.cropGenSeen;
              await loadCropGen();
              const cropGenVersionChanged = (prevCropGenRevBefore !== d.crop_gen_rev) || recoveredFromNull;
              const cropGenErrorRecovered = hadCropGenError && !state.cropGenError;
              const cropGenUpdated = cropGenVersionChanged || cropGenErrorRecovered
                || (!state.cropGenError && state.cropGenSeen !== prevCropGenSeen);
              if (cropGenVersionChanged) {
                invalidateAllSpecs();
                if (state.primaryId && Api.can("v2_spec_edit")) {
                  await loadSpec(state.primaryId, true);
                }
              }
              // BL-53 Codex #4: crop_gen 조회 오류만 반복될 때는 계획 3회 상한을 리셋하거나 재조회 폭주를 일으키지 않는다
              if (cropGenUpdated) {
                await loadPipelineAndPlan({ resetRetry: true });
                planAttemptedInTick = true;
                statusChanged = true;
                if (runningChanged && !prev.running) {
                  state.planBusyRetryCount = 0;
                  state.planBusyRetryExhausted = false;
                }
              }
            }
          }
          // BL-46 · BL-53 ①② · BL-55 ①: 실행 종료 시 전체(pipeline·plan·progress) 1회 재조회,
          // 직전 계획 조회 실패/busy 시에는 pipeline/plan 단독만 최대 MAX_PLAN_BUSY_RETRIES 회 재조회 후 정지하고 표지 노출
          if (!planAttemptedInTick && runningChanged && !prev.running) {
            state.planBusyRetryCount = 0;
            state.planBusyRetryExhausted = false;
            await loadPipelineAndPlan({ resetRetry: false });
            statusChanged = true;
          } else if (!planAttemptedInTick && state.planBusyRetry && !prev.running && state.planBusyRetryCount < MAX_PLAN_BUSY_RETRIES) {
            const prevExhausted = !!state.planBusyRetryExhausted;
            const planRes = await loadPlanOnly({ fromAutoRetry: true });
            if (planRes.ok || !!state.planBusyRetryExhausted !== prevExhausted) {
              statusChanged = true;
            }
          }
          // 다른 창이 후보정 작업을 시작·종료해 S.running 이 바뀌면 rev 변화 전이라도 1회 후보정 상태를 동기화한다(주기 호출 없음)
          // Codex #A16-5 (BL-70 ⑦): 그룹 되돌리기 기록이 있을 때 running 이 켜지면 후보정 탭을 연 적이 없어도 후보정 여부를 확인한다
          const needPostCheck = runningChanged && Api.can("v2_postprocess")
            && (state.rightTab === "retouch" || state.postprocess.loaded || (!!prev.running && !!state.lastGroupApplyUndo));
          if (needPostCheck) {
            await loadPostprocess(true);
            statusChanged = true;
          }
          // BL-70 ⑦ (#C111 1번): 생성이 시작(running: false → true, 후보정 제외)되면 그룹 되돌리기 바를 숨기고 토스트 되돌리기를 만료시킨다
          if (runningChanged && prev.running && !(state.postprocess && (state.postprocess.submitting || state.postprocess.running))) {
            clearLastGroupApplyUndo({ reason: "run_started" });
          }
        }
      }
      if (fullReload) {
        state.S = d.unchanged ? await Api.getState(state.root) : d;
        const nextAppliedIdsSig = state.S && Array.isArray(state.S.crops)
          ? state.S.crops.map((c) => `${c.id}:${Array.isArray(c.rect) ? c.rect.join(",") : ""}`).join("|")
          : "";
        // #C08-2 · #C30-3 · #C19-2 · #C43-4 · BL-59: 모델·레퍼런스·패치별 설정 판이 바뀌면 스펙 캐시를 무효화한다
        if (prevRefsRevBefore !== undefined && state.S.refs_rev !== prevRefsRevBefore) {
          refsDirtyAfterWrite = true;
          // 이 창 쓰기·반영 중이 아닌 외부 폴링에서 refs_rev 변화가 감지되면 잔류 shift 후보를 즉시 폐기한다
          if (activeRefWritePromises.size === 0 && pendingRefRefreshPromises.size === 0 && !state.freeApplyBusy) {
            pendingSelfShiftExpectedRefsRev = null;
            clearSelfSpecShift();
          }
        }
        const styleVChanged = Api.can("v2_smart_refs")
          && prevStyleVBefore !== undefined
          && ("style_v" in state.S)
          && state.S.style_v !== prevStyleVBefore;
        const refsFilesVChanged = prevRefsFilesVBefore !== undefined
          && (state.S.refs_files_v !== prevRefsFilesVBefore || (d && ("refs_files_v" in d) && d.refs_files_v !== prevRefsFilesVBefore));
        if ((prevRefsRevBefore !== undefined && state.S.refs_rev !== prevRefsRevBefore)
            || (prevPipeRevBefore !== undefined && state.S.pipeline_rev !== prevPipeRevBefore)
            || (prevCropGenRevBefore !== undefined && state.S.crop_gen_rev !== prevCropGenRevBefore)
            || styleVChanged) {
          invalidateAllSpecs();
        }
        // #C43-8 보강: 후보 채택·마스크·순서 변경 등 무관한 rev 변화에서는 GET /crop_gen 을 생략하되,
        // 스펙·레퍼런스·plan_v·미반영 적용(applied/prompt_stale) 변화가 있으면 누락 없이 다시 읽는다
        let hasPendingCropGen = false;
        for (const row of state.cropGenById.values()) {
          if (row && (row.applied === false || row.prompt_stale === true)) {
            hasPendingCropGen = true;
            break;
          }
        }
        const needCropGen = Api.can("v2_crop_model") && !state.cropGenNeedsManualRetry && (
          !state.CG
          || !!state.cropGenError
          || cropGenDirty
          || !("crop_gen_rev" in state.S)
          || state.S.crop_gen_rev !== state.cropGenSeen
          || (prevCropGenRevBefore === null && state.S.crop_gen_rev !== null)
          || (prevLayoutRevBefore !== undefined && state.S.layout_rev !== prevLayoutRevBefore)
          || (prevPipeRevBefore !== undefined && state.S.pipeline_rev !== prevPipeRevBefore)
          || (prevRefsRevBefore !== undefined && state.S.refs_rev !== prevRefsRevBefore)
          || (prevRefsFilesVBefore !== undefined && state.S.refs_files_v !== prevRefsFilesVBefore)
          || (prevPlanVBefore !== undefined && state.S.plan_v !== prevPlanVBefore)
          || styleVChanged
          || (prev !== null && prevAppliedIdsSig !== nextAppliedIdsSig)
          || (hasPendingCropGen && prevStateRevBefore !== undefined && state.S.rev !== prevStateRevBefore)
        );
        const fullRunningChanged = !!(state.S && state.S.running) !== prevRunning;
        const planVChanged = prevPlanVBefore !== undefined && state.S && state.S.plan_v !== prevPlanVBefore;
        const shouldResetPlanRetry = !!(force || isInitial || planVChanged || styleVChanged || runningChanged || fullRunningChanged);
        // Wave 1-B (#C99 §13.2 5절): 최초 로드·강제 갱신·style_v 변화·refs_files_v 변화(stale_ref 최신화) 시 GET /style 재조회
        const needStyle = Api.can("v2_smart_refs") && (
          !state.projectStyle.attemptedOnce
          || force
          || styleVChanged
          || refsFilesVChanged
        );
        await Promise.all([
          loadLayout(),
          loadRefs(true),
          needStyle ? loadStyle(true) : Promise.resolve(),
          loadPipelineAndPlan({ resetRetry: shouldResetPlanRetry }),
          needCropGen ? loadCropGen() : Promise.resolve(),
          (Api.can("v2_postprocess")
            && (state.rightTab === "retouch" || state.postprocess.loaded
              || (fullRunningChanged && !!(state.S && state.S.running) && !!state.lastGroupApplyUndo))
            && state.S && (state.S.rev !== state.postprocess.rev || fullRunningChanged || runningChanged))
            ? loadPostprocess(true)
            : Promise.resolve(),
        ]);
        // BL-70 ⑦ (#C111 1번): 폴링·강제 갱신에서 생성 시작(running: false → true, 후보정 제외) 감지 시 그룹 되돌리기 바 숨김
        if (fullRunningChanged && state.S && state.S.running
            && !(state.postprocess && (state.postprocess.submitting || state.postprocess.running))) {
          clearLastGroupApplyUndo({ reason: "run_started" });
        }
        await loadSeams();
        // BL-59: 이 창 쓰기·반영의 후속 loadSpec 직전, 실제 서버 refs_rev 가 예상 판과 일치할 때만 전진을 허용하고
        // 불일치(그 사이 다른 창 변경)면 전진 후보를 즉시 취소한다.
        if (pendingSelfShiftExpectedRefsRev !== null) {
          const actualRefsRev = (state.R && typeof state.R.rev === "number")
            ? state.R.rev
            : (state.S && typeof state.S.refs_rev === "number" ? state.S.refs_rev : null);
          if (actualRefsRev !== null && actualRefsRev !== pendingSelfShiftExpectedRefsRev) {
            clearSelfSpecShift();
          } else {
            selfShiftVerified = true;
          }
        } else if (pendingRefRefreshPromises.size > 0 || state.freeApplyBusy) {
          selfShiftVerified = true;
        }
        const patches = getPatches();
        const validIds = new Set(patches.map((p) => p.id));
        // 삭제된 id 만 선택 집합에서 정리
        for (const sid of [...state.selectedIds]) {
          if (!validIds.has(sid)) state.selectedIds.delete(sid);
        }
        if (state.primaryId && !validIds.has(state.primaryId)) {
          state.primaryId = state.selectedIds.size ? [...state.selectedIds][0] : null;
        }
        // 최초 로드 1회만 기본 선택 (사용자가 선택 해제한 뒤에는 절대 강제 재선택하지 않음!)
        if (!state.initialSelectionDone && patches.length) {
          state.primaryId = patches[0].id;
          state.selectedIds = new Set([patches[0].id]);
          state.initialSelectionDone = true;
        }
        syncMaskWithActiveCandidate({ fromPoll: !force });
        if (state.primaryId && Api.can("v2_spec_edit")) {
          if (styleVChanged && state.selectedIds.size > 1) {
            await reloadSelectedSpecsForStyle();
          } else {
            const primInManifest = !!(state.S && Array.isArray(state.S.crops) && state.S.crops.some((c) => c.id === state.primaryId));
            await loadSpec(state.primaryId, primInManifest);
          }
        }
      } else if (state.S && state.S.running) {
        try { state.progress = await Api.getProgress(state.root); statusChanged = true; } catch (_) {}
      }
      state.syncState = "idle";
      state.syncMsg = state.S ? "동기화됨" : "연결됨";
      refreshedOk = true;
      if (fullReload || statusChanged || isInitial) {
        emit("state");
      } else if (prevSyncState !== "idle" || prevSyncMsg !== state.syncMsg) {
        emit("sync");
      }
    } catch (err) {
      state.syncState = "err";
      state.syncMsg = err.message || "연결 오류";
      emit("sync");
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
      state.polling = false;
      activeRefreshPromise = null;
      if (resolveRun) resolveRun(refreshedOk);
    }
    return refreshedOk;
  }

  // 계약 §7.3 C3 · #C08-6: 탭이 숨으면 폴링 완전 정지, 세대 번호로 중복 타이머 방지
  function startPolling() {
    stopPolling();
    const myGen = ++pollGen;
    const tick = async () => {
      if (myGen !== pollGen || document.hidden || !state.root) return;
      await refreshAll(false);
      if (myGen === pollGen && !document.hidden && state.root) {
        state.pollTimer = setTimeout(tick, POLL_MS);
      }
    };
    state.pollTimer = setTimeout(tick, POLL_MS);
  }

  function stopPolling() {
    pollGen += 1;
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPolling();
    } else if (state.root) {
      const myGen = ++pollGen;
      refreshAll(false).finally(() => {
        if (myGen === pollGen && !document.hidden && state.root) startPolling();
      });
    }
  });

  // ── 레이아웃 CRUD (자동 /layout/start 투명 호출 + 히스토리 기록) ──
  function isLayoutMissing(lay) {
    if (!lay) return true;
    if (typeof lay.exists === "boolean") return !lay.exists;
    return lay.rev === null || lay.rev === undefined;
  }

  async function ensureLayoutStarted() {
    if (!state.L) await loadLayout();
    if (isLayoutMissing(state.L)) {
      await Api.startLayout(state.root);
      await loadLayout();
    }
  }

  function nextCropName() {
    const list = getPatches();
    let maxN = 0;
    for (const p of list) {
      const m = /^(\d{3})_/.exec(p.name || "");
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
    const nnn = String(maxN + 1).padStart(3, "0");
    return `${nnn}_패치`;
  }

  function plainTargets(crop) {
    const list = crop && Array.isArray(crop.targets) ? crop.targets : [];
    return list.map((t) => ({
      tid: t.tid || "A",
      text: t.text || "",
      box: Array.isArray(t.box) ? t.box.slice() : null,
    }));
  }

  function addCrop(rect, customName = null, skipHistory = false, extraFields = null) {
    return enqueueLayout(async () => {
      await ensureLayoutStarted();
      const name = customName || nextCropName();
      const body = Object.assign({
        op: "add",
        name,
        rect: rect.map((v) => Math.round(v)),
        targets: [{ tid: "A", text: "", box: null }],
        note: "",
      }, extraFields || {});
      const res = await Api.mutateCrop(state.root, state.L.rev, body);
      // #C11-5② · #C13-8①: 자기 쓰기 응답 rev 와 다시 읽은 rev 가 다르면(그 사이 다른 창이 고침) 되돌리기를 등록하지 않는다
      const writeRev = res && res.rev !== undefined ? res.rev : null;
      if (writeRev !== null) lastOwnLayoutRev = writeRev;
      await loadLayout();
      const layoutChangedExternally = writeRev !== null && state.L && state.L.rev !== undefined && state.L.rev !== writeRev;
      if (res.crop && res.crop.id) {
        const ref = { id: res.crop.id };
        selectPatch(ref.id);
        if (!skipHistory && !layoutChangedExternally) {
          pushHistory(`영역 추가 (${name})`,
            () => deleteCrop(ref.id, true),
            async () => {
              const r = await addCrop(rect, name, true);
              if (r && r.crop && r.crop.id) ref.id = r.crop.id;
            });
        }
      }
      await refreshAll(true);
      return res;
    });
  }

  // Wave 2-A (#C103 §12.2 1번 · D756 · D781): 전체 화면 편집 크롭 추가 (caps.v2_full_edit 게이트)
  function addFullCrop(skipHistory = false) {
    if (!Api.can("v2_full_edit")) {
      return Promise.resolve({ ok: false, unsupported: true, error: "전체 화면 편집 기능이 아직 켜져 있지 않습니다." });
    }
    return enqueueLayout(async () => {
      await ensureLayoutStarted();
      let res;
      try {
        res = await Api.mutateCrop(state.root, state.L.rev, { op: "add", is_full: true });
      } catch (err) {
        const reason = err && err.data && err.data.reason;
        if (err && err.status === 409 && reason === "full_exists") {
          await loadLayout();
          invalidateCropGen();
          await refreshAll(true);
          const msg = (err.data && err.data.error) || "전체 화면 크롭이 이미 있습니다(프로젝트에 하나만)";
          toast(msg, "err");
          return { ok: false, fullExists: true, status: 409, reason: "full_exists", error: msg };
        }
        // Codex #A15-6: 실제 백엔드 LayoutConflict 는 reason 없이 { error } 만 409 로 반환하므로
        // reason === "full_exists" 외의 모든 레이아웃 409 에서 즉시 재조회해 전체 영역 존재 여부와 버튼 상태를 동기화한다
        if (err && err.status === 409 && (!reason || reason === "stale")) {
          await loadLayout();
          invalidateCropGen();
          await refreshAll(true);
          const alreadyFull = !!(state.L && Array.isArray(state.L.crops) && state.L.crops.some((c) => c && c.is_full === true));
          const msg = alreadyFull
            ? "다른 창에서 이미 전체 화면 편집 영역을 추가했습니다 — 최신 상태로 갱신했습니다."
            : "다른 창에서 영역이 변경되었습니다 — 최신 상태로 갱신했으니 다시 눌러 주세요.";
          toast(msg, "err");
          return {
            ok: false,
            fullExists: alreadyFull,
            stale: !alreadyFull,
            status: 409,
            reason: alreadyFull ? "full_exists" : "stale",
            error: msg,
          };
        }
        throw err;
      }
      const writeRev = res && res.rev !== undefined ? res.rev : null;
      if (writeRev !== null) lastOwnLayoutRev = writeRev;
      invalidateCropGen();
      await loadLayout();
      const layoutChangedExternally = writeRev !== null && state.L && state.L.rev !== undefined && state.L.rev !== writeRev;
      if (res && res.crop && res.crop.id) {
        const ref = { id: res.crop.id };
        const cropName = res.crop.name || "000_전체화면";
        selectPatch(ref.id);
        if (!skipHistory && !layoutChangedExternally) {
          pushHistory(`전체 화면 영역 추가 (${cropName})`,
            () => deleteCrop(ref.id, true),
            async () => {
              const r = await addFullCrop(true);
              if (r && r.crop && r.crop.id) ref.id = r.crop.id;
            });
        }
      }
      await refreshAll(true);
      return res;
    });
  }

  function updateCrop(id, changes, historyLabel = null, skipHistory = false, beforeOverride = null) {
    return enqueueLayout(async () => {
      await ensureLayoutStarted();
      const prev = state.L && (state.L.crops || []).find((c) => c.id === id);
      if (!prev) return null;
      const before = ("locked" in changes && Object.keys(changes).length === 1) ? {} : { restore_rev: state.L.rev };
      for (const k of Object.keys(changes)) {
        // #C11-5①: 방향키 이동 등 제자리 수정 후 커밋할 때는 beforeOverride 의 원래 좌표를 실행 취소 기준값으로 기록한다
        if (beforeOverride && k in beforeOverride) {
          before[k] = Array.isArray(beforeOverride[k]) ? beforeOverride[k].slice() : beforeOverride[k];
        } else {
          before[k] = k === "targets" ? plainTargets(prev) : k === "locked" ? !!prev.locked : (Array.isArray(prev[k]) ? prev[k].slice() : prev[k]);
        }
      }
      const payload = Object.assign({ op: "update", id }, changes);
      const res = await Api.mutateCrop(state.root, state.L.rev, payload);
      const writeRev = res && res.rev !== undefined ? res.rev : null;
      if (writeRev !== null) lastOwnLayoutRev = writeRev;
      await loadLayout();
      const layoutChangedExternally = writeRev !== null && state.L && state.L.rev !== undefined && state.L.rev !== writeRev;
      if (!skipHistory && historyLabel && !layoutChangedExternally) {
        pushHistory(historyLabel,
          () => updateCrop(id, before, null, true),
          () => updateCrop(id, changes, null, true));
      }
      await refreshAll(true);
      return res;
    });
  }

  // #C43-6 보강: 레이아웃 조회·잠금 확인·좌표 계산·저장을 같은 쓰기 큐 슬롯 안에서 수행하고,
  // 실제 변경이 필요할 때만 /layout/start 를 호출하며 계산에 사용한 판 번호(baseRev)로 전송한다
  function updateCropFresh(id, computeFn) {
    return enqueueLayout(async () => {
      const loaded = await loadLayout();
      if (!loaded) {
        return { ok: false, reason: "layout_load_failed", error: "최신 영역 좌표를 서버에서 읽지 못했습니다 — 잠시 후 다시 시도해 주세요." };
      }
      let patch = getPatch(id);
      if (!patch) return { ok: false, reason: "no_patch" };
      let plan = typeof computeFn === "function" ? computeFn(patch, state.L) : null;
      if (!plan || plan.abort) {
        return (plan && plan.result) || { ok: false, reason: "aborted" };
      }
      if (isLayoutMissing(state.L)) {
        await ensureLayoutStarted();
        patch = getPatch(id);
        if (!patch) return { ok: false, reason: "no_patch" };
        plan = typeof computeFn === "function" ? computeFn(patch, state.L) : null;
        if (!plan || plan.abort) {
          return (plan && plan.result) || { ok: false, reason: "aborted" };
        }
      }
      const baseRev = state.L && state.L.rev;
      const prev = state.L && (state.L.crops || []).find((c) => c.id === id);
      if (!prev) return { ok: false, reason: "no_patch" };
      const changes = plan.changes || {};
      const historyLabel = plan.historyLabel || null;
      const before = ("locked" in changes && Object.keys(changes).length === 1) ? {} : { restore_rev: baseRev };
      for (const k of Object.keys(changes)) {
        before[k] = k === "targets" ? plainTargets(prev) : k === "locked" ? !!prev.locked : (Array.isArray(prev[k]) ? prev[k].slice() : prev[k]);
      }
      const payload = Object.assign({ op: "update", id }, changes);
      const res = await Api.mutateCrop(state.root, baseRev, payload);
      const writeRev = res && res.rev !== undefined ? res.rev : null;
      if (writeRev !== null) lastOwnLayoutRev = writeRev;
      await loadLayout();
      const layoutChangedExternally = writeRev !== null && state.L && state.L.rev !== undefined && state.L.rev !== writeRev;
      if (historyLabel && !layoutChangedExternally) {
        pushHistory(historyLabel,
          () => updateCrop(id, before, null, true),
          () => updateCrop(id, changes, null, true));
      }
      await refreshAll(true);
      return Object.assign({ ok: true, res }, plan.result || {});
    });
  }

  function deleteCrop(id, skipHistory = false) {
    return enqueueLayout(async () => {
      await ensureLayoutStarted();
      const cropsArr = (state.L && Array.isArray(state.L.crops)) ? state.L.crops : [];
      const prevIdx = cropsArr.findIndex((c) => c.id === id);
      const prev = prevIdx >= 0 ? cropsArr[prevIdx] : null;
      if (!prev) return null;
      const delRev = state.L.rev;
      // #C07-7: 되살리기 시 원래 ID·타깃·메모·psd_name·restore_rev·index 를 모두 보존한다
      const restoreExtra = {
        id: prev.id,
        targets: plainTargets(prev),
        note: prev.note || "",
        restore_rev: delRev,
        index: prevIdx,
      };
      if (prev.psd_name !== undefined) restoreExtra.psd_name = prev.psd_name;
      const prevRect = Array.isArray(prev.rect) ? prev.rect.slice() : [0, 0, 256, 256];
      const prevName = prev.name || id;
      const res = await Api.mutateCrop(state.root, state.L.rev, { op: "delete", id });
      const writeRev = res && res.rev !== undefined ? res.rev : null;
      if (writeRev !== null) lastOwnLayoutRev = writeRev;
      await loadLayout();
      const layoutChangedExternally = writeRev !== null && state.L && state.L.rev !== undefined && state.L.rev !== writeRev;
      state.selectedIds.delete(id);
      if (state.primaryId === id) {
        state.primaryId = state.selectedIds.size ? [...state.selectedIds][0] : null;
      }
      syncMaskWithActiveCandidate();
      if (!skipHistory && !layoutChangedExternally) {
        const ref = { id };
        pushHistory(`영역 삭제 (${prevName})`,
          async () => {
            const r = await addCrop(prevRect, prevName, true, Object.assign({}, restoreExtra, { id: ref.id }));
            if (r && r.crop && r.crop.id) ref.id = r.crop.id;
          },
          () => deleteCrop(ref.id, true));
      }
      await refreshAll(true);
      return res;
    });
  }

  // ── 마스크 필터 스택 (#C24 1~7 · STUDIO_UX_V2C_SPEC §10.3) · 마스크 편집 세션 열기/저장 ──
  const maskStackLoadInFlight = new Map(); // candKey -> { seq, root, promise }
  let maskInfoSeqCounter = 0;
  // BL-42 ①② · Codex #2/#4/#5: stack 쓰기(adjust 미포함)가 adjust 조회를 폐기하지 않도록 두 채널의 세대·서버 rev·rev 없는 409 순번을 분리 추적한다
  const appliedMaskStackSeqByKey = new Map();
  const appliedMaskStackRevByKey = new Map();
  const appliedMaskStackUnrevSeqByKey = new Map();
  const appliedMaskAdjustSeqByKey = new Map();
  const appliedMaskAdjustRevByKey = new Map();
  const appliedMaskAdjustUnrevSeqByKey = new Map();

  function maskTrackKey(candKey, root = state.root) {
    return `${root || ""}|${candKey || ""}`;
  }

  function nextMaskInfoSeq() {
    maskInfoSeqCounter += 1;
    return maskInfoSeqCounter;
  }

  function extractMaskInfoRev(info) {
    if (!info || typeof info !== "object") return null;
    if (info.z && typeof info.z.rev === "number" && Number.isFinite(info.z.rev)) return info.z.rev;
    if (typeof info.rev === "number" && Number.isFinite(info.rev)) return info.rev;
    return null;
  }

  function sameMaskRect(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.length >= 4 && b.length >= 4
      && a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
  }

  function syncMaskEntryCombinedRev(entry) {
    if (!entry) return;
    const hasS = typeof entry.stackRev === "number" && Number.isFinite(entry.stackRev);
    const hasA = typeof entry.adjustRev === "number" && Number.isFinite(entry.adjustRev);
    if (hasS && hasA) {
      entry.rev = Math.min(entry.stackRev, entry.adjustRev);
    } else if (hasS && !entry.adjustLoaded) {
      entry.rev = entry.stackRev;
    } else if (hasA && !entry.loaded) {
      entry.rev = entry.adjustRev;
    } else if (!hasS || !hasA) {
      entry.rev = null;
    }
  }

  function recordMaskChannelApplied(candKey, seq, incomingRev, seqMap, revMap, unrevSeqMap = null, root = state.root) {
    if (!candKey) return 0;
    const tk = maskTrackKey(candKey, root);
    const prevSeq = seqMap.get(tk) || 0;
    const nextSeq = (typeof seq === "number")
      ? Math.max(prevSeq, seq)
      : Math.max(prevSeq, nextMaskInfoSeq());
    seqMap.set(tk, nextSeq);
    if (typeof incomingRev === "number" && Number.isFinite(incomingRev)) {
      const prevRev = revMap.has(tk) ? revMap.get(tk) : null;
      if (prevRev === null || incomingRev > prevRev) {
        revMap.set(tk, incomingRev);
      }
      if (unrevSeqMap && unrevSeqMap.has(tk)) {
        const uSeq = unrevSeqMap.get(tk) || 0;
        if (typeof seq !== "number" || seq >= uSeq) {
          unrevSeqMap.delete(tk);
        }
      }
    } else if (unrevSeqMap && seq === null) {
      // Codex #2: rev 없는 쓰기/409 changed 반영 시점의 순번을 기록해, 그 이전에 출발한 옛 GET 이 구 rev 비교로 덮지 못하게 한다
      const prevU = unrevSeqMap.get(tk) || 0;
      unrevSeqMap.set(tk, Math.max(prevU, nextSeq));
    }
    return nextSeq;
  }

  function canApplyMaskChannel(candKey, seq, incomingRev, seqMap, revMap, unrevSeqMap = null, root = state.root) {
    if (!candKey) return false;
    const tk = maskTrackKey(candKey, root);
    // Codex #2: rev 없는 409 changed 등 최신 상태가 반영된 순번보다 먼저 출발한 GET 은 rev 를 비교할 수 없으므로 반드시 폐기한다
    if (unrevSeqMap && unrevSeqMap.has(tk) && typeof seq === "number") {
      const uSeq = unrevSeqMap.get(tk) || 0;
      if (seq < uSeq) return false;
    }
    const appliedRev = revMap.has(tk) ? revMap.get(tk) : null;
    const hasIncRev = typeof incomingRev === "number" && Number.isFinite(incomingRev);
    // BL-42 ② · Codex #4: 서버 판 번호(z.rev/res.rev)가 둘 다 있으면 더 새 판을 우선 채택하고 더 옛 판은 폐기한다
    if (hasIncRev && appliedRev !== null) {
      if (incomingRev > appliedRev) return true;
      if (incomingRev < appliedRev) return false;
    }
    if (typeof seq !== "number") return true;
    const appliedSeq = seqMap.get(tk) || 0;
    return seq >= appliedSeq;
  }

  function isStaleMaskSeqOnly(candKey, seq, seqMap, root = state.root) {
    if (!candKey || typeof seq !== "number") return false;
    const applied = seqMap.get(maskTrackKey(candKey, root)) || 0;
    return seq < applied;
  }

  // BL-37 ② · BL-42 ① · Codex #4/#5: POST mask/adjust 성공 결과를 캐시·세션에 반영(더 최신 rev 가 이미 반영됐으면 무시하고 false 반환)
  function applyMaskAdjustResult(candKey, adjust, rev = null) {
    if (!candKey) return false;
    const numRev = (typeof rev === "number" && Number.isFinite(rev)) ? rev : null;
    if (!canApplyMaskChannel(candKey, null, numRev, appliedMaskAdjustSeqByKey, appliedMaskAdjustRevByKey, appliedMaskAdjustUnrevSeqByKey, state.root)) {
      return false;
    }
    recordMaskChannelApplied(candKey, null, numRev, appliedMaskAdjustSeqByKey, appliedMaskAdjustRevByKey, appliedMaskAdjustUnrevSeqByKey, state.root);
    const stackEntry = ensureMaskStackEntry(candKey);
    stackEntry.adjust = adjust || null;
    stackEntry.adjustLoaded = true;
    if (numRev !== null) {
      stackEntry.adjustRev = typeof stackEntry.adjustRev === "number" ? Math.max(stackEntry.adjustRev, numRev) : numRev;
      syncMaskEntryCombinedRev(stackEntry);
    }
    if (state.mask && state.mask.key === candKey) {
      state.mask.adjust = adjust || null;
    }
    return true;
  }

  function ensureMaskStackEntry(candKey) {
    let e = state.maskStackByKey.get(candKey);
    if (!e) {
      e = {
        loaded: false,
        adjustLoaded: false,
        loading: false,
        saving: false,
        error: null,
        stack: null,
        final: null,
        adjust: null,
        rect: null,
        composite_sig: "",
        rev: null,
        stackRev: null,
        adjustRev: null,
        staleRevTarget: null,
        staleRevAttempts: 0,
      };
      state.maskStackByKey.set(candKey, e);
    }
    return e;
  }

  function rgbaToMaskF32(img, w, h) {
    const out = new Float32Array(w * h);
    if (!img || !img.data || img.w !== w || img.h !== h) return null;
    for (let i = 0; i < out.length; i++) out[i] = img.data[i * 4] / 255;
    return out;
  }

  // #C61 (BL-22): 한 브러시 세션에서 409 stale 자동 재조회 상한(최대 2회) 및 간격(300ms → 1000ms)
  const MASK_FINAL_STALE_DELAYS = [300, 1000];

  // #C24-6 · #C61 (BL-22): final.sig 가 바뀔 때만 final.url(L PNG)을 다시 받아 3층 미리보기의 마스크로 사용한다
  async function loadMaskFinalToSession(ms, finalInfo) {
    if (!ms || state.mask !== ms || !Api.can("v2_mask_stack")) return false;
    clearMaskFinalRetryTimer(ms);
    ms.finalReqSeq = (ms.finalReqSeq || 0) + 1;
    const seq = ms.finalReqSeq;
    const reqRoot = state.root;
    if (!finalInfo || !finalInfo.url || !finalInfo.sig) {
      ms.final = null;
      ms.finalSig = "";
      ms.finalPx = null;
      ms.finalStaleRetries = 0;
      ms.finalStaleExhausted = false;
      ms.finalStaleNotified = false;
      ms.finalFailedSig = "";
      emit("mask");
      emit("mask-stack");
      return false;
    }
    if (ms.finalStaleExhausted && ms.finalFailedSig === finalInfo.sig) {
      return false;
    }
    if (ms.finalSig === finalInfo.sig && ms.finalPx && ms.finalPx.length === ms.w * ms.h) {
      ms.final = finalInfo;
      ms.finalStaleRetries = 0;
      ms.finalStaleExhausted = false;
      ms.finalStaleNotified = false;
      ms.finalFailedSig = "";
      return true;
    }
    const targetSig = finalInfo.sig;
    try {
      const finImg = await Api.fetchImageRgba(finalInfo.url);
      if (state.mask !== ms || state.root !== reqRoot || ms.finalReqSeq !== seq) return false;
      const arr = rgbaToMaskF32(finImg, ms.w, ms.h);
      if (arr) {
        ms.final = finalInfo;
        ms.finalSig = targetSig;
        ms.finalPx = arr;
        ms.finalStaleRetries = 0;
        ms.finalStaleExhausted = false;
        ms.finalStaleNotified = false;
        ms.finalFailedSig = "";
        emit("mask");
        emit("mask-stack");
        return true;
      }
    } catch (err) {
      if (state.mask !== ms || state.root !== reqRoot || ms.finalReqSeq !== seq) return false;
      // #C61 (BL-22): 409 stale 자동 재조회는 세션당 최대 2회(300ms → 1000ms)로 제한하고, 넘으면 편집 마스크 폴백 + 1회 알림
      if (err && err.stale && ms.info && ms.info.crop_id) {
        const tried = ms.finalStaleRetries || 0;
        if (tried < MASK_FINAL_STALE_DELAYS.length) {
          const waitMs = MASK_FINAL_STALE_DELAYS[tried];
          ms.finalStaleRetries = tried + 1;
          ms.finalStaleExhausted = false;
          ms.finalRetryTimer = setTimeout(() => {
            ms.finalRetryTimer = null;
            if (state.mask !== ms || state.root !== reqRoot) return;
            loadMaskStack(ms.info.crop_id, ms.key, true);
          }, waitMs);
        } else {
          // BL-30 ①: 상한 도달 시 옛 finalPx 를 확실히 비워 캔버스가 현재 편집 마스크(+실시간 스택)로 즉시 전환되게 한다
          ms.final = null;
          ms.finalSig = "";
          ms.finalPx = null;
          ms.finalStaleExhausted = true;
          ms.finalFailedSig = targetSig;
          emit("mask");
          emit("mask-stack");
          if (!ms.finalStaleNotified) {
            ms.finalStaleNotified = true;
            const targetKey = ms.key;
            toast("마스크 미리보기를 새로 받지 못했습니다 — 편집 마스크로 표시합니다.", "err", {
              label: "다시 불러오기",
              onClick: () => { reloadMaskFinal(targetKey); },
            });
          }
        }
      }
    }
    return false;
  }

  // Codex #7 · BL-40 · BL-34 ③: z-order · 잔여 블러 제거 · 후보정 눈 전환 등으로 layers 가 바뀐 경우
  // 미저장 브러시 버퍼(ms.m·ms.dirty·ms.undo)를 보존한 채 under/patch/over 3층만 교체한다
  async function reloadMaskLayersToSession(ms, layersInfo, force = false, quad = null) {
    if (!ms || state.mask !== ms || !layersInfo) return false;
    if (!layersInfo.under_url || !layersInfo.patch_url || !layersInfo.over_url) return false;
    if (!force && ms.layers && layersInfo.sig && ms.layers.sig === layersInfo.sig) return false;
    ms.layersReqSeq = (ms.layersReqSeq || 0) + 1;
    const seq = ms.layersReqSeq;
    const reqRoot = state.root;
    const fetchOpts = force ? { noStore: true } : null;
    try {
      const [under, patch, over] = await Promise.all([
        Api.fetchImageRgba(layersInfo.under_url, fetchOpts),
        Api.fetchImageRgba(layersInfo.patch_url, fetchOpts),
        Api.fetchImageRgba(layersInfo.over_url, fetchOpts),
      ]);
      if (state.mask !== ms || state.root !== reqRoot || ms.layersReqSeq !== seq) return false;
      const nextQuad = Array.isArray(quad)
        ? quad.slice()
        : ((ms.layers && ms.layers.quad) || (ms.info && Array.isArray(ms.info.quad) ? ms.info.quad.slice() : null));
      ms.layers = {
        box: layersInfo.box,
        sig: layersInfo.sig || "",
        quad: nextQuad,
        under: under.data,
        patch: patch.data,
        over: over.data,
      };
      emit("mask");
      return true;
    } catch (_) {
      return false;
    }
  }

  async function reloadMaskFinal(expectedKey = null) {
    const ms = state.mask;
    if (!ms || !ms.info || !ms.info.crop_id || !Api.can("v2_mask_stack")) return false;
    // BL-30 ④: 후보 A 의 알림 버튼을 후보 B 세션에서 눌렀을 때 B 를 덮어 재조회하지 않도록 키를 대조한다
    if (expectedKey && ms.key !== expectedKey) return false;
    // BL-30 ⑤: 수동 복구가 중복 실행되지 않도록 잠근다
    if (ms.finalReloading) return false;
    ms.finalReloading = true;
    try {
      clearMaskFinalRetryTimer(ms);
      ms.finalStaleRetries = 0;
      ms.finalStaleExhausted = false;
      ms.finalStaleNotified = false;
      ms.finalFailedSig = "";
      emit("mask-stack");
      const entry = await loadMaskStack(ms.info.crop_id, ms.key, true, { skipFinalLoad: true });
      if (state.mask !== ms) return false;
      if (!entry || entry.error || !entry.final) {
        // BL-30 ②: 수동 복구 중 GET mask 일시 실패 시 [다시 불러오기] 버튼이 사라지지 않도록 상태를 복원한다
        ms.finalStaleExhausted = true;
        emit("mask-stack");
        return false;
      }
      return await loadMaskFinalToSession(ms, entry.final);
    } finally {
      ms.finalReloading = false;
    }
  }

  function applyMaskInfoToStackCache(cropId, candKey, info, opts = null) {
    if (!candKey || !info || typeof info !== "object") return null;
    const applyStack = !opts || opts.applyStack !== false;
    const applyAdjust = !opts || opts.applyAdjust !== false;
    if (!applyStack && !applyAdjust) return ensureMaskStackEntry(candKey);
    const entry = ensureMaskStackEntry(candKey);
    const resolvedCropId = cropId || info.crop_id || "";
    const infoRev = extractMaskInfoRev(info);
    const fallbackRev = (state.S && typeof state.S.rev === "number") ? state.S.rev : null;
    const effectiveRev = infoRev !== null ? infoRev : fallbackRev;
    const wasLoadedBefore = !!entry.loaded;
    const hadErrorBefore = !!entry.error;
    if (applyStack) {
      entry.loaded = true;
      entry.error = null;
      entry.rect = Array.isArray(info.rect) ? info.rect.slice() : entry.rect;
      entry.composite_sig = info.composite_sig || "";
      if (typeof effectiveRev === "number") {
        entry.stackRev = typeof entry.stackRev === "number" ? Math.max(entry.stackRev, effectiveRev) : effectiveRev;
      }
      if ("stack" in info) entry.stack = info.stack ?? null;
      if ("final" in info) entry.final = info.final ?? null;
    }
    if (applyAdjust) {
      entry.adjust = info.adjust || null;
      entry.adjustLoaded = true;
      if (typeof effectiveRev === "number") {
        entry.adjustRev = typeof entry.adjustRev === "number" ? Math.max(entry.adjustRev, effectiveRev) : effectiveRev;
      }
      if (!applyStack && Array.isArray(info.rect) && !entry.rect) {
        entry.rect = info.rect.slice();
      }
    }
    syncMaskEntryCombinedRev(entry);
    if (resolvedCropId) {
      if (applyStack && Api.can("v2_mask_stack") && ("stack" in info)) {
        const fSynced = syncCandidateFiltersFromStack(resolvedCropId, candKey, entry.stack, { preserveDraft: true });
        // 초기 정상 조회가 드래그 도중 처음 완료된 경우(오류 복구 제외) 첫 로드 at 을 빈 _stackDraftSeen 에 기록해 후속 타 창 변경을 409 보호
        if (!wasLoadedBefore && !hadErrorBefore && fSynced && fSynced._stackDraft) {
          const loadedAt = (entry.stack && typeof entry.stack.at === "string") ? entry.stack.at : "";
          if (!fSynced._stackDraftSeen) fSynced._stackDraftSeen = {};
          for (const dk of Object.keys(fSynced._stackDraft)) {
            if (fSynced._stackDraft[dk] && typeof fSynced._stackDraftSeen[dk] !== "string" && !(fSynced._stackDraftNoBase && fSynced._stackDraftNoBase[dk])) {
              fSynced._stackDraftSeen[dk] = loadedAt;
            }
          }
        }
      }
      if (applyAdjust && ("adjust" in info)) {
        // BL-27: 다른 창이 변형을 보정 없음(null)으로 지운 경우 미편집 축을 기본값으로 되돌린다
        const adjObj = (info.adjust && typeof info.adjust === "object")
          ? info.adjust
          : { dx: 0, dy: 0, rot: 0, sx: 1, sy: 1, blur: 0 };
        syncCandidateFiltersFromAdjust(resolvedCropId, candKey, adjObj, false);
      }
    }
    return entry;
  }

  // #C24-2 · BL-37 ② · BL-42 ①②: 후보정 탭에서 ★ 후보 선택·변경 시 GET mask?root=&key= 1회 조회(주기 호출 금지 · 채널 분리 세대·z.rev 역전 보호)
  async function loadMaskStack(cropId, candKey, force = false, opts = null) {
    if (!state.root || !candKey) return null;
    const reqRoot = state.root;
    const entry = ensureMaskStackEntry(candKey);
    const curRev = state.S && typeof state.S.rev === "number" ? state.S.rev : null;
    if (force || entry.staleRevTarget !== curRev) {
      entry.staleRevTarget = curRev;
      entry.staleRevAttempts = 0;
    }
    if (!force && entry.loaded && entry.adjustLoaded && !entry.error) {
      if (curRev === null || (typeof entry.rev === "number" && entry.rev >= curRev)) {
        return entry;
      }
      // BL-49 ③: 같은 S.rev 에 대해 서버가 계속 낮은 판 번호를 주는 비정상 상황에서도 자동 재조회를 최대 2회로 제한한다
      if (entry.staleRevTarget === curRev && (entry.staleRevAttempts || 0) >= 2) {
        return entry;
      }
    }
    const existing = maskStackLoadInFlight.get(candKey);
    if (!force && existing && existing.root === reqRoot
        && !isStaleMaskSeqOnly(candKey, existing.seq, appliedMaskStackSeqByKey, reqRoot)
        && !isStaleMaskSeqOnly(candKey, existing.seq, appliedMaskAdjustSeqByKey, reqRoot)) {
      return existing.promise;
    }
    const mySeq = nextMaskInfoSeq();
    entry.loading = true;
    queueMicrotask(() => {
      if (entry.loading) emit("mask-stack");
    });
    const p = (async () => {
      try {
        const info = await Api.getMask(reqRoot, candKey);
        if (state.root !== reqRoot) return entry;
        const infoRev = extractMaskInfoRev(info);
        // BL-42 ①② · Codex #2: stack 과 adjust 의 fresh 여부를 각 채널 세대·z.rev·unrevSeq 로 독립 판정한다
        const canApplyStack = canApplyMaskChannel(candKey, mySeq, infoRev, appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot);
        const canApplyAdjust = canApplyMaskChannel(candKey, mySeq, infoRev, appliedMaskAdjustSeqByKey, appliedMaskAdjustRevByKey, appliedMaskAdjustUnrevSeqByKey, reqRoot);
        // BL-49 ③ · Codex #4: 요청 출발 시점의 S.rev(curRev)가 응답 시점의 최신 S.rev 와 같을 때만 그 판의 재시도 횟수를 올린다
        // (이전 판에서 출발한 지연 GET 이 새 판의 재시도 상한을 소진하지 않도록 방어)
        const updateStaleRevLagCounter = () => {
          const latestCurRev = state.S && typeof state.S.rev === "number" ? state.S.rev : null;
          if (latestCurRev !== null && entry.loaded && entry.adjustLoaded && !entry.error) {
            if (typeof entry.rev === "number" && entry.rev >= latestCurRev) {
              entry.staleRevTarget = latestCurRev;
              entry.staleRevAttempts = 0;
            } else if (curRev !== null && latestCurRev === curRev) {
              if (entry.staleRevTarget === latestCurRev) {
                entry.staleRevAttempts = (entry.staleRevAttempts || 0) + 1;
              } else {
                entry.staleRevTarget = latestCurRev;
                entry.staleRevAttempts = 1;
              }
            }
          }
        };
        if (!canApplyStack && !canApplyAdjust) {
          updateStaleRevLagCounter();
          return entry;
        }
        if (canApplyStack) {
          recordMaskChannelApplied(candKey, mySeq, infoRev, appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot);
        }
        if (canApplyAdjust) {
          recordMaskChannelApplied(candKey, mySeq, infoRev, appliedMaskAdjustSeqByKey, appliedMaskAdjustRevByKey, appliedMaskAdjustUnrevSeqByKey, reqRoot);
        }
        applyMaskInfoToStackCache(cropId, candKey, info, { applyStack: canApplyStack, applyAdjust: canApplyAdjust });
        entry.lastInfo = info;
        updateStaleRevLagCounter();
        if (state.mask && state.mask.key === candKey) {
          if (canApplyStack) {
            state.mask.stack = entry.stack;
          }
          // BL-27: info.adjust 가 null 이면 옛 adjust(at)를 남기지 않고 비운다
          if (canApplyAdjust && ("adjust" in info)) {
            state.mask.adjust = info.adjust || null;
          }
          if (state.mask.info) {
            if (Array.isArray(info.quad)) state.mask.info.quad = info.quad.slice();
            if (Array.isArray(info.base_quad)) state.mask.info.base_quad = info.base_quad.slice();
          }
          // BL-49 ① · Codex #3: 최신 GET mask 의 편집 창(rect)이 열린 깨끗한 세션의 win 과 달라졌으면
          // 새 이미지 수신 중 옛 좌표에 획이 그려지지 않도록 reopening 표지를 세운 뒤 즉시 재열기한다
          const rectChanged = Array.isArray(info.rect) && info.rect.length >= 4
            && !sameMaskRect(state.mask.win, info.rect);
          if (rectChanged && !state.mask.dirty) {
            state.mask.reopening = true;
            openMaskSession(candKey, { forceReopen: true, onlyIfClean: true, preloadedInfo: info });
          } else {
            // Codex #7 · BL-40 · BL-34 ③: z-order·잔여 블러 해제·후보정 눈 변경 시 미저장 붓 버퍼를 보존하며 3층만 갱신한다
            const forceLayers = !!(opts && opts.forceReloadLayers);
            const sigChanged = !!(info.layers && info.layers.sig && (!state.mask.layers || state.mask.layers.sig !== info.layers.sig));
            if (info.layers && (forceLayers || sigChanged)) {
              reloadMaskLayersToSession(state.mask, info.layers, forceLayers, info.quad || null);
            }
            if (canApplyStack && Api.can("v2_mask_stack") && !(opts && opts.skipFinalLoad)) {
              loadMaskFinalToSession(state.mask, info.final || null);
            }
          }
        } else if (state.rightTab === "retouch"
            && info.layers && info.layers.under_url && info.layers.patch_url && info.layers.over_url
            && (!state.mask || !state.mask.dirty) && !maskSwitchAsking
            && !(opts && opts.skipAutoPreview)) {
          // 후보정 탭 ★ 후보 선택 시 이미 조회한 info 를 그대로 재사용해(추가 GET /mask 0회) 3층 프리뷰 세션을 자동 준비한다
          const curP = primaryPatch();
          const curC = currentCandidate(curP);
          if (curP && curC && curC.key === candKey && isCandidatePicked(curP, curC)) {
            openMaskSession(candKey, { preloadedInfo: info, silent: true });
          }
        }
        return entry;
      } catch (err) {
        if (state.root === reqRoot
            && (!isStaleMaskSeqOnly(candKey, mySeq, appliedMaskStackSeqByKey, reqRoot)
                || !isStaleMaskSeqOnly(candKey, mySeq, appliedMaskAdjustSeqByKey, reqRoot))) {
          entry.error = (err && err.message) || "마스크 설정을 읽지 못했습니다.";
        }
        return entry;
      } finally {
        const cur = maskStackLoadInFlight.get(candKey);
        if (cur && cur.seq === mySeq) {
          entry.loading = false;
          maskStackLoadInFlight.delete(candKey);
          emit("mask-stack");
        }
      }
    })();
    maskStackLoadInFlight.set(candKey, { seq: mySeq, root: reqRoot, promise: p });
    return p;
  }

  // #C24-3 · #C24-4 · #C24-5 · #C56 P0-②: POST mask/stack (미조회 시 선조회 후 본문 계산 · 실패 시 미전송 · 409 changed 재동기화)
  async function updateMaskStack(cropId, candKey, bodyOrBuilder) {
    if (!Api.can("v2_mask_stack")) {
      return { ok: false, unsupported: true, error: "마스크 필터 스택 기능이 아직 켜져 있지 않습니다." };
    }
    if (!state.root || !candKey || !bodyOrBuilder) {
      return { ok: false, reason: "invalid" };
    }
    if (typeof bodyOrBuilder !== "function" && !bodyOrBuilder.op) {
      return { ok: false, reason: "invalid" };
    }
    if (state.maskStackBusy) {
      return { ok: false, busy: true };
    }
    let entry = ensureMaskStackEntry(candKey);
    state.maskStackBusy = true;
    emit("mask-stack");
    let prevStack = entry.stack;
    const reqRoot = state.root;
    let myPostSeq = 0;
    const explicitSeenParam = (typeof bodyOrBuilder === "object" && bodyOrBuilder && typeof bodyOrBuilder.seen === "string")
      ? bodyOrBuilder.seen
      : null;
    try {
      const curRev = state.S && typeof state.S.rev === "number" ? state.S.rev : null;
      const needsLoad = !entry.loaded || !!entry.error
        || (explicitSeenParam === null && curRev !== null && (typeof entry.stackRev !== "number" || entry.stackRev < curRev));
      if (needsLoad) {
        await loadMaskStack(cropId, candKey, !!entry.error);
        entry = ensureMaskStackEntry(candKey);
        if (!entry.loaded || entry.error) {
          const loadErr = entry.error || "마스크 설정을 먼저 읽지 못해 저장을 중단했습니다.";
          toast(loadErr, "err");
          return { ok: false, reason: "load_failed", error: loadErr };
        }
      }
      prevStack = entry.stack;
      const body = (typeof bodyOrBuilder === "function") ? bodyOrBuilder(prevStack, entry) : bodyOrBuilder;
      if (!body || !body.op) {
        return { ok: false, reason: "invalid" };
      }
      const prevOff = Array.isArray(prevStack && prevStack.off) ? prevStack.off : [];
      // BL-21: 확인 상자 등에서 스냅샷한 명시적 seen 이 전달되면 폴링으로 바뀐 최신 at 으로 덮어쓰지 않고 그대로 전송해 409 로 보호한다
      const seen = (typeof body.seen === "string")
        ? body.seen
        : ((prevStack && typeof prevStack.at === "string") ? prevStack.at : "");

      entry.saving = true;
      emit("mask-stack");
      myPostSeq = nextMaskInfoSeq();
      const res = await Api.postMaskStack(reqRoot, Object.assign({ key: candKey, seen }, body));
      if (state.root !== reqRoot) return { ok: false, reason: "root_changed" };
      if (res && res.unsupported) {
        syncCandidateFiltersFromStack(cropId, candKey, prevStack);
        toast(res.error || "마스크 필터 스택 기능이 아직 켜져 있지 않습니다.", "err");
        return { ok: false, unsupported: true };
      }
      // BL-42 ① · Codex #4/#5: POST mask/stack 응답은 adjust 를 싣지 않으므로 stack 채널만 갱신하며,
      // 더 최신 stack rev 가 이미 반영된 상태라면 늦은 POST 응답으로 덮어쓰지 않는다
      const resRev = extractMaskInfoRev(res);
      const freshStack = canApplyMaskChannel(candKey, null, resRev, appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot);
      if (freshStack) {
        recordMaskChannelApplied(candKey, null, resRev, appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot);
        entry.stack = ("stack" in res) ? (res.stack ?? null) : entry.stack;
        entry.final = ("final" in res) ? (res.final ?? null) : entry.final;
        if (resRev !== null) {
          entry.stackRev = typeof entry.stackRev === "number" ? Math.max(entry.stackRev, resRev) : resRev;
          syncMaskEntryCombinedRev(entry);
        }
        entry.composite_sig = res.composite_sig || entry.composite_sig;
        entry.loaded = true;
        entry.error = null;
        syncCandidateFiltersFromStack(cropId, candKey, entry.stack);

        const nextOff = Array.isArray(entry.stack && entry.stack.off) ? entry.stack.off : [];
        const tfToggled = prevOff.includes("transform") !== nextOff.includes("transform");
        if (state.mask && state.mask.key === candKey) {
          state.mask.stack = entry.stack;
          state.mask.final = entry.final;
          if (tfToggled && !state.mask.dirty) {
            // 변형 눈이 바뀌면 편집 창(rect)·3층 그림(layers)이 달라지므로 미저장 획이 없을 때만 세션을 재열기한다(#C56 P0-①b)
            openMaskSession(candKey, { forceReopen: true, onlyIfClean: true });
          } else {
            loadMaskFinalToSession(state.mask, entry.final || null);
          }
        }
      } else if (state.mask && state.mask.key === candKey && !state.mask.dirty
          && Array.isArray(entry.rect) && !sameMaskRect(state.mask.win, entry.rect)) {
        // BL-49 ① · Codex #3: 더 새 GET 이 먼저 도착해 freshStack 이 거짓이어도 편집 창이 달라진 깨끗한 세션은 재열기한다
        state.mask.reopening = true;
        openMaskSession(candKey, { forceReopen: true, onlyIfClean: true });
      }
      emit("mask-stack");
      await refreshAll(true);
      return { ok: true, res };
    } catch (err) {
      const data = err && err.data && typeof err.data === "object" ? err.data : null;
      const reason = data && data.reason ? String(data.reason) : "";
      const msg = (data && data.error) || (err && err.message) || "마스크 필터 저장 실패";
      if (err && err.status === 409 && reason === "changed" && data && ("stack" in data)) {
        if (state.root !== reqRoot) return { ok: false, status: 409, reason: "root_changed", error: msg, data };
        const errRev = extractMaskInfoRev(data);
        // BL-42 ① · Codex #2 · BL-49 ②: POST 출발 이후 이미 더 최신 GET/POST 가 반영됐다면 늦은 409 의 옛 stack 으로 덮지 않고 강제 재조회한다
        const freshConflict = canApplyMaskChannel(
          candKey, myPostSeq || null, errRev,
          appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot
        );
        if (freshConflict) {
          recordMaskChannelApplied(
            candKey, null, errRev,
            appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot
          );
          entry.stack = data.stack ?? null;
          entry.loaded = true;
          entry.error = null;
          if (errRev === null) {
            // rev 없는 409 는 stackRev 를 무효화해 후속 갱신에서 최신 z.rev 를 다시 받게 한다
            entry.stackRev = null;
          } else {
            entry.stackRev = typeof entry.stackRev === "number" ? Math.max(entry.stackRev, errRev) : errRev;
          }
          syncMaskEntryCombinedRev(entry);
          syncCandidateFiltersFromStack(cropId, candKey, entry.stack);
          if (state.mask && state.mask.key === candKey) state.mask.stack = entry.stack;
        } else {
          loadMaskStack(cropId, candKey, true).catch(() => {});
        }
        toast(msg, "err");
        // 합성본·final 마스크도 최신 상태로 맞추기 위해 백그라운드 갱신한다
        refreshAll(true).catch(() => {});
      } else {
        syncCandidateFiltersFromStack(cropId, candKey, prevStack);
        toast(msg, "err");
        if (err && err.status === 409 && reason === "not_picked") {
          refreshAll(true).catch(() => {});
        }
      }
      emit("mask-stack");
      return { ok: false, status: err && err.status, reason, error: msg, data };
    } finally {
      state.maskStackBusy = false;
      entry.saving = false;
      emit("mask-stack");
    }
  }

  let maskRectConfirming = false;
  // BL-24: 최근 디코드한 3층 RGBA 버퍼를 (root|key) 단위로 최대 4개 보관해 재오픈 시 GET /mask 최신 확인 후 layers.sig 가 같으면 3층 PNG 재다운로드만 생략한다
  const decodedLayersCache = new Map();
  function rememberDecodedLayers(root, candKey, layersObj) {
    if (!root || !candKey || !layersObj || !layersObj.sig) return;
    const ck = `${root}|${candKey}`;
    decodedLayersCache.delete(ck);
    decodedLayersCache.set(ck, layersObj);
    while (decodedLayersCache.size > 4) {
      const oldest = decodedLayersCache.keys().next().value;
      if (oldest === undefined) break;
      decodedLayersCache.delete(oldest);
    }
  }

  async function openMaskSession(candKey, opts = {}) {
    if (!state.root || !candKey) {
      if (!state.mask || !state.mask.dirty) closeMaskSession();
      return null;
    }
    const forceReopen = !!(opts && opts.forceReopen);
    const onlyIfClean = !!(opts && opts.onlyIfClean);
    const reqRoot = state.root;
    const hadActiveCandAtStart = !!currentCandidate();
    // BL-29: 이미 같은 후보 세션이 열려 있거나 같은 후보의 일반 열기가 진행 중이면 중복 열기를 막아 미저장 획 덮어쓰기를 방지한다
    if (!forceReopen && state.mask && state.mask.key === candKey) {
      return state.mask;
    }
    if (!forceReopen && maskOpenInFlight
        && maskOpenInFlight.key === candKey
        && maskOpenInFlight.root === reqRoot
        && !maskOpenInFlight.onlyIfClean) {
      return maskOpenInFlight.promise;
    }
    const startMask = state.mask;
    // #C13-7 · #C15-5: 다른 후보로 마스크를 열 때 앞 미저장 획이 있으면 저장 성공 또는 명시적 「버리기」 전까지 덮어쓰지 않는다
    if (!forceReopen && state.mask && state.mask.dirty && state.mask.key !== candKey) {
      if (maskSwitchAsking) {
        toast("이전 마스크 저장 확인이 끝난 뒤 다시 시도해 주세요.");
        return null;
      }
      const pendingMask = state.mask;
      maskSwitchAsking = true;
      try {
        const choice = await askUnsavedMaskChoice();
        if (choice === "save") {
          const saved = await saveMaskSession(pendingMask);
          if (!saved || !saved.ok || saved.conflict || pendingMask.dirty) {
            if (state.mask === pendingMask && pendingMask.dirty) {
              restoreSelectionToMask(pendingMask);
            }
            return null;
          }
          if (state.mask === pendingMask) closeMaskSession();
        } else if (choice === "discard") {
          if (state.mask === pendingMask) closeMaskSession();
        } else {
          if (state.mask === pendingMask) restoreSelectionToMask(pendingMask);
          toast("마스크 편집을 유지합니다 — 저장하거나 [버리기]를 선택해 주세요.");
          return null;
        }
      } finally {
        maskSwitchAsking = false;
      }
    }
    const mySeq = ++maskOpenSeq;
    const myInfoSeq = nextMaskInfoSeq();
    const preloadedInfo = (opts && opts.preloadedInfo && typeof opts.preloadedInfo === "object") ? opts.preloadedInfo : null;
    const silentOpen = !!(opts && opts.silent);
    maskOpenErrorKey = "";
    const runOpen = async () => {
      try {
        const info = preloadedInfo || await Api.getMask(reqRoot, candKey);
        const baseImg = await Api.fetchImageRgba(info.base.url);
        const edImg = info.edit ? await Api.fetchImageRgba(info.edit.url) : null;
        const w = info.rect[2] - info.rect[0];
        const h = info.rect[3] - info.rect[1];
        const toF32 = (img) => {
          const out = new Float32Array(w * h);
          for (let i = 0; i < out.length; i++) out[i] = img.data[i * 4] / 255;
          return out;
        };
        const base = toF32(baseImg);
        const cur = edImg ? toF32(edImg) : base.slice();
        let layers = null;
        if (info.layers) {
          // BL-24: 동일 후보·동일 layers.sig 재열기 시 이미 디코드된 3층 RGBA 버퍼를 재사용해 중복 다운로드 방지
          const prevLayers = (startMask && startMask.key === candKey && startMask.layers)
            ? startMask.layers
            : (decodedLayersCache.get(`${reqRoot}|${candKey}`) || null);
          const reusePrev = !!(prevLayers && info.layers.sig && prevLayers.sig === info.layers.sig
            && sameMaskRect(prevLayers.box, info.layers.box));
          if (reusePrev) {
            layers = Object.assign({}, prevLayers, {
              quad: Array.isArray(info.quad) ? info.quad.slice() : prevLayers.quad,
            });
          } else {
            const [under, patch, over] = await Promise.all([
              Api.fetchImageRgba(info.layers.under_url),
              Api.fetchImageRgba(info.layers.patch_url),
              Api.fetchImageRgba(info.layers.over_url),
            ]);
            layers = {
              box: info.layers.box,
              sig: info.layers.sig || "",
              quad: Array.isArray(info.quad) ? info.quad.slice() : null,
              under: under.data,
              patch: patch.data,
              over: over.data,
            };
          }
          rememberDecodedLayers(reqRoot, candKey, layers);
        }
        // BL-29 · #C56 P0-①(b): 그림 수신 중 세션이 닫혔거나 새 열기가 시작되었거나 프로젝트가 바뀌었으면 구 응답을 버린다
        if (state.root !== reqRoot || mySeq !== maskOpenSeq) {
          return null;
        }
        if (onlyIfClean && (state.mask !== startMask || (state.mask && state.mask.dirty))) {
          return null;
        }
        // BL-28 ①: [획을 버리고 다시 열기] 확인 직후 새 그림 수신 중 사용자가 더 그린 획을 덮어쓰지 않는다
        if (opts && opts.expectMask && state.mask === opts.expectMask
            && typeof opts.expectEditSeq === "number"
            && (opts.expectMask.editSeq || 0) !== opts.expectEditSeq) {
          return null;
        }
        // BL-35: 대입 직전 현재 활성 후보가 다른 후보로 바뀌었거나 선택이 풀렸으면 늦은 응답을 폐기한다
        const activeCand = currentCandidate();
        if ((activeCand && activeCand.key !== candKey)
            || (!activeCand && (hadActiveCandAtStart || getPatches().length > 0))) {
          return null;
        }
        if (!forceReopen && state.mask && state.mask.dirty) {
          return null;
        }
        clearMaskFinalRetryTimer(state.mask);
        // BL-37 ② · BL-42 ①② · Codex #2: 그림 수신 중 더 최신의 stack/adjust 조회·쓰기가 반영됐으면 각 채널별로 옛 값을 덮지 않는다
        const infoRev = extractMaskInfoRev(info);
        const canApplyStack = canApplyMaskChannel(candKey, myInfoSeq, infoRev, appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot);
        const canApplyAdjust = canApplyMaskChannel(candKey, myInfoSeq, infoRev, appliedMaskAdjustSeqByKey, appliedMaskAdjustRevByKey, appliedMaskAdjustUnrevSeqByKey, reqRoot);
        const prevEntry = state.maskStackByKey.get(candKey);
        const resolvedAdjust = (!canApplyAdjust && prevEntry && (prevEntry.loaded || prevEntry.adjustLoaded))
          ? prevEntry.adjust
          : (info.adjust || null);
        const resolvedStack = (!canApplyStack && prevEntry && prevEntry.loaded)
          ? prevEntry.stack
          : (("stack" in info) ? (info.stack ?? null) : null);
        const resolvedFinal = (!canApplyStack && prevEntry && prevEntry.loaded)
          ? prevEntry.final
          : (info.final || null);
        state.mask = {
          key: candKey,
          info,
          win: info.rect.slice(),
          w, h,
          base,
          m: cur,
          start: cur.slice(),
          file: info.edit ? info.edit.file : "",
          adjust: resolvedAdjust,
          stack: resolvedStack,
          final: resolvedFinal,
          finalSig: "",
          finalPx: null,
          finalStaleRetries: 0,
          finalStaleExhausted: false,
          finalStaleNotified: false,
          finalFailedSig: "",
          finalRetryTimer: null,
          finalReqSeq: 0,
          layers,
          dirty: false,
          reopening: false,
          editSeq: 0,
          saving: false,
          ops: [],
          undo: [],
          redo: [],
          droppedOps: [],
          stroke: null,
          brushSize: state.brushPrefs ? state.brushPrefs.size : 48,
          brushHard: state.brushPrefs ? state.brushPrefs.hard : 0.65,
          brushFlow: state.brushPrefs ? state.brushPrefs.flow : 1,
        };
        // #C11-3 · #C13-6② · #C15-6 · #C24-2 · BL-37 ② · BL-42 ①②: 각 채널이 최신일 때만 캐시·UI 동기화
        if (canApplyStack) {
          recordMaskChannelApplied(candKey, myInfoSeq, infoRev, appliedMaskStackSeqByKey, appliedMaskStackRevByKey, appliedMaskStackUnrevSeqByKey, reqRoot);
        }
        if (canApplyAdjust) {
          recordMaskChannelApplied(candKey, myInfoSeq, infoRev, appliedMaskAdjustSeqByKey, appliedMaskAdjustRevByKey, appliedMaskAdjustUnrevSeqByKey, reqRoot);
        }
        if (canApplyStack || canApplyAdjust) {
          const cachedEntry = applyMaskInfoToStackCache(info.crop_id, candKey, info, { applyStack: canApplyStack, applyAdjust: canApplyAdjust });
          if (cachedEntry) cachedEntry.lastInfo = info;
        }
        if (Api.can("v2_mask_stack") && resolvedFinal) {
          await loadMaskFinalToSession(state.mask, resolvedFinal);
        }
        emit("mask");
        emit("mask-stack");
        return state.mask;
      } catch (err) {
        if (state.root === reqRoot && mySeq === maskOpenSeq) {
          maskOpenErrorKey = candKey;
          if (!silentOpen) toast(`마스크를 열 수 없습니다: ${err.message}`, "err");
        }
        return null;
      } finally {
        if (maskOpenInFlight && maskOpenInFlight.seq === mySeq) {
          maskOpenInFlight = null;
          if (startMask && state.mask === startMask && startMask.reopening) {
            startMask.reopening = false;
          }
        }
      }
    };
    const promise = runOpen();
    maskOpenInFlight = { seq: mySeq, key: candKey, root: reqRoot, onlyIfClean, promise };
    return promise;
  }

  async function saveMaskSession(targetMask = null) {
    const ms = targetMask || state.mask;
    if (!ms || !state.root) return null;
    if (ms.saving) {
      toast("마스크를 저장하는 중입니다…");
      return { ok: false, busy: true };
    }
    // #C07-5 · #C13-7: 현재 열린 세션 저장 시 활성 후보와 다르면 다른 후보에 잘못 저장하지 않되 미저장 획은 닫지 않고 보존한다
    if (!targetMask) {
      const activeCand = currentCandidate();
      if (activeCand && activeCand.key !== ms.key) {
        toast("현재 선택한 후보와 마스크 편집 대상이 다릅니다 — 원래 후보를 다시 선택해 저장해 주세요.", "err");
        if (!ms.dirty) closeMaskSession();
        return null;
      }
    }
    // BL-25: 저장 시작 시점의 편집 세대(editSeq)와 버퍼 스냅샷을 고정해, 저장 중 추가로 그린 획이 "저장됨"으로 덮이지 않게 한다
    if (ms.stroke && window.DPV2MaskPreview && typeof window.DPV2MaskPreview.endStroke === "function") {
      window.DPV2MaskPreview.endStroke(ms);
    }
    const startEditSeq = ms.editSeq || 0;
    const sentOpsLen = Array.isArray(ms.ops) ? ms.ops.length : 0;
    const sentBuf = ms.m.slice();
    const px = new Uint8Array(ms.w * ms.h);
    for (let i = 0; i < px.length; i++) px[i] = Math.floor(Math.min(1, Math.max(0, sentBuf[i])) * 255 + 0.5);
    ms.saving = true;
    ms.lastSaveError = null;
    emit("mask");
    try {
      const opsText = (window.DPV2MaskPreview && typeof window.DPV2MaskPreview.formatMaskOpsText === "function"
        && ((Array.isArray(ms.undo) && ms.undo.length > 0) || (Array.isArray(ms.droppedOps) && ms.droppedOps.length > 0)))
        ? window.DPV2MaskPreview.formatMaskOpsText(ms)
        : (ms.ops && ms.ops.length ? ms.ops.join(" · ") : "붓 편집").slice(0, 200);
      const res = await Api.saveMaskPng(state.root, {
        key: ms.key,
        seen: ms.file || "",
        ops: opsText,
        rect: ms.win.join(","),
      }, px, ms.w, ms.h);
      if (res && res.conflict) {
        // #C24-7 · #C56 P0-①(a): 변형으로 편집 창이 달라진 409 rect_changed — 미저장 획이 있으면 자동 재열기하지 않고 사용자 확인 뒤에만 버린다
        if (res.reason === "rect_changed") {
          if (ms.dirty) {
            toast("변형으로 편집 창이 바뀌어 지금 그린 획은 이 창에 저장할 수 없습니다.", "err");
            if (!maskRectConfirming) {
              maskRectConfirming = true;
              let reopenOk = false;
              try {
                reopenOk = await Data.askDialogConfirm(
                  "변형으로 편집 창이 바뀌어 지금 그린 획은 이 창에 저장할 수 없습니다.\n그린 획을 버리고 최신 편집 창으로 마스크를 다시 열까요?",
                  { ok: "획을 버리고 다시 열기", cancel: "현재 획 유지", danger: true }
                );
              } finally {
                maskRectConfirming = false;
              }
              if (reopenOk && state.mask === ms) {
                const confirmEditSeq = ms.editSeq || 0;
                restoreSelectionToMask(ms);
                await openMaskSession(ms.key, { forceReopen: true, expectMask: ms, expectEditSeq: confirmEditSeq });
              }
            }
            return res;
          }
          toast("변형으로 편집 창이 바뀌어 최신 편집 창으로 마스크를 다시 엽니다.", "err");
          await openMaskSession(ms.key, { forceReopen: true, onlyIfClean: true });
          return res;
        }
        toast(res.error || "다른 창에서 마스크가 변경되었습니다 — 최신 상태로 다시 열어주세요.", "err");
        return res;
      }
      ms.start = sentBuf;
      if (res && res.edit && res.edit.file) {
        ms.file = res.edit.file;
        if (ms.info) ms.info.edit = res.edit;
      }
      const editedDuringSave = (ms.editSeq || 0) !== startEditSeq;
      if (editedDuringSave) {
        // BL-25: 저장 요청 중 추가로 그린 획이 있으므로 서버 파일명만 최신화하고 dirty 상태를 유지한다
        ms.dirty = true;
        ms.ops = Array.isArray(ms.ops) ? ms.ops.slice(sentOpsLen) : [];
        toast("이전 획을 저장했습니다 — 저장 중 추가로 그린 획은 아직 저장되지 않았습니다.");
      } else {
        ms.dirty = false;
        ms.ops = [];
        ms.undo = [];
        ms.redo = [];
        ms.droppedOps = [];
        toast("마스크를 저장했습니다.", "ok");
      }
      emit("mask");
      await refreshAll(true);
      if (Api.can("v2_mask_stack")) {
        await loadMaskStack(ms.info && ms.info.crop_id, ms.key, true);
      }
      return res;
    } catch (err) {
      // Wave 2-A (#C103 §12.2 7번 · D785): 24MP 마스크 PNG > 8 MiB 로 413 too_large 수신 시
      // 서버 에러 문구를 그대로 표시하고 미저장 브러시 획(ms.m · ms.dirty · undo/redo)을 절대 버리지 않는다
      const errReason = (err && err.data && err.data.reason) || (err && err.reason) || "";
      const isTooLarge = !!(err && (err.status === 413 || errReason === "too_large"));
      if (isTooLarge) {
        const serverMsg = (err.data && typeof err.data.error === "string" && err.data.error.trim())
          ? err.data.error.trim()
          : ((err && err.message) || "요청 본문이 너무 큽니다");
        ms.lastSaveError = serverMsg;
        toast(serverMsg, "err");
        return { ok: false, tooLarge: true, status: 413, reason: errReason || "too_large", error: serverMsg };
      }
      const errMsg = (err && err.message) || "저장 실패";
      ms.lastSaveError = errMsg;
      toast(`마스크 저장 실패: ${errMsg}`, "err");
      return null;
    } finally {
      ms.saving = false;
      emit("mask");
    }
  }

  function undoMaskStroke() {
    const ms = state.mask;
    if (!ms || ms.reopening || ms.saving) return false;
    const MP = window.DPV2MaskPreview;
    if (!MP || typeof MP.stepStrokeHistory !== "function") return false;
    const rect = MP.stepStrokeHistory(ms, true);
    if (!rect) return false;
    emit("mask");
    return true;
  }

  function redoMaskStroke() {
    const ms = state.mask;
    if (!ms || ms.reopening || ms.saving) return false;
    const MP = window.DPV2MaskPreview;
    if (!MP || typeof MP.stepStrokeHistory !== "function") return false;
    const rect = MP.stepStrokeHistory(ms, false);
    if (!rect) return false;
    emit("mask");
    return true;
  }

  // ── 8.5 V2-C Forge 후보정 브릿지 (#C24 8~17 · STUDIO_UX_V2C_SPEC §10.9) ──
  let postLoadInFlight = null;
  let postLoadSeq = 0;

  function getPostprocessCand(candKey) {
    if (!candKey) return null;
    return state.postprocess.candsByKey.get(candKey) || null;
  }

  function clearPostprocessFeedback(keys = null) {
    if (!keys) {
      state.postprocess.feedbackByKey.clear();
    } else {
      for (const k of keys) state.postprocess.feedbackByKey.delete(k);
    }
    emit("postprocess");
  }

  function setPostBgPreviewMode(mode) {
    if (!["checker", "light", "dark"].includes(mode)) return;
    if (state.postprocess.bgPreviewBg === mode) return;
    state.postprocess.bgPreviewBg = mode;
    emit("postprocess");
  }

  function recordPostFeedback(candKey, patchObj) {
    if (!candKey) return;
    const prev = state.postprocess.feedbackByKey.get(candKey) || { failed: [], warnings: [], blocked: "" };
    const next = {
      failed: Array.isArray(patchObj.failed) ? patchObj.failed.slice() : prev.failed.slice(),
      warnings: Array.isArray(patchObj.warnings) ? patchObj.warnings.slice() : prev.warnings.slice(),
      blocked: typeof patchObj.blocked === "string" ? patchObj.blocked : prev.blocked,
    };
    if (!next.failed.length && !next.warnings.length && !next.blocked) {
      state.postprocess.feedbackByKey.delete(candKey);
    } else {
      state.postprocess.feedbackByKey.set(candKey, next);
    }
  }

  function applyPostprocessView(res, revAtFetch) {
    const pp = state.postprocess;
    pp.loaded = true;
    pp.error = null;
    pp.rev = revAtFetch !== undefined ? revAtFetch : (state.S && state.S.rev !== undefined ? state.S.rev : pp.rev);
    pp.tools = (res && res.tools) || null;
    pp.limits = (res && res.limits && Number.isFinite(res.limits.per_request))
      ? { per_request: Number(res.limits.per_request) }
      : { per_request: 8 };
    const nextMap = new Map();
    for (const row of (res && Array.isArray(res.cands) ? res.cands : [])) {
      if (row && typeof row.key === "string") nextMap.set(row.key, row);
    }
    pp.candsByKey = nextMap;
    pp.running = (res && res.running && typeof res.running === "object") ? res.running : null;
  }

  async function waitPostprocessJob(root, promptId, meta = null) {
    const pp = state.postprocess;
    if (!root || !promptId) return null;
    if (pp.waitingPromptId === promptId) return null;
    pp.waitingPromptId = promptId;
    if (!pp.running && meta) {
      pp.running = { prompt_id: promptId, tool: meta.tool || "", done: 0, total: meta.total || 0 };
    }
    emit("postprocess");
    try {
      // #C24-12: 업스케일은 Forge 마감(900초)까지 걸릴 수 있어 timeoutMs 를 넉넉히(960초) 준다
      const waitRes = await Api.waitJob(root, promptId, { timeoutMs: 960000, intervalMs: 1200 });
      if (state.root !== root) return waitRes;
      if (!waitRes || !waitRes.done) {
        const msg = waitRes && waitRes.reason === "timeout"
          ? "후보정 대기 시간이 초과되었습니다 — 서버에서 계속 진행 중일 수 있으니 잠시 뒤 확인해 주세요."
          : "후보정 진행 상태를 확인하지 못했습니다 — 잠시 뒤 다시 확인해 주세요.";
        toast(msg, "err");
        return waitRes;
      }
      const dpPost = waitRes.record && waitRes.record.outputs && waitRes.record.outputs.dp_post;
      if (dpPost && typeof dpPost === "object") {
        const doneArr = Array.isArray(dpPost.done) ? dpPost.done : [];
        const reusedArr = Array.isArray(dpPost.reused) ? dpPost.reused : [];
        const recoveredArr = Array.isArray(dpPost.recovered) ? dpPost.recovered : [];
        const failedArr = Array.isArray(dpPost.failed) ? dpPost.failed : [];
        const warnArr = Array.isArray(dpPost.warnings) ? dpPost.warnings : [];

        for (const k of [...doneArr, ...reusedArr, ...recoveredArr]) {
          state.postprocess.feedbackByKey.delete(k);
        }
        const failMap = new Map();
        for (const f of failedArr) {
          if (!f || !f.key) continue;
          const arr = failMap.get(f.key) || [];
          arr.push(f.error || "후보정 처리 실패");
          failMap.set(f.key, arr);
        }
        for (const [k, errs] of failMap.entries()) {
          recordPostFeedback(k, { failed: errs });
        }
        const warnMap = new Map();
        for (const w of warnArr) {
          if (!w || !w.key || !w.text) continue;
          const arr = warnMap.get(w.key) || [];
          arr.push(w.text);
          warnMap.set(w.key, arr);
        }
        for (const [k, ws] of warnMap.entries()) {
          recordPostFeedback(k, { warnings: ws });
        }

        const parts = [];
        if (doneArr.length) parts.push(`완료 ${doneArr.length}건`);
        if (reusedArr.length) parts.push(`재사용 ${reusedArr.length}건`);
        if (recoveredArr.length) parts.push(`복구 ${recoveredArr.length}건`);
        if (failedArr.length) parts.push(`실패 ${failedArr.length}건`);
        if (dpPost.stopped_reason === "drain") {
          toast("중단 요청으로 남은 후보정 작업을 멈췄습니다.", "err");
        } else if (dpPost.stopped_reason === "overload") {
          toast("Forge 서버 과부하로 남은 후보정 작업을 멈췄습니다.", "err");
        } else if (failedArr.length) {
          const firstErr = failedArr[0] && failedArr[0].error ? ` — ${failedArr[0].error}` : "";
          toast(`후보정 일부 실패 (${parts.join(" · ")})${firstErr}`, "err");
        } else if (warnArr.length) {
          toast(`후보정 완료 (${parts.join(" · ")}) — 주의 사항을 확인해 주세요.`, "ok");
        } else if (parts.length) {
          toast(`후보정 완료 (${parts.join(" · ")})`, "ok");
        }
      } else if (!waitRes.ok) {
        const msgs = waitRes.record && waitRes.record.status && Array.isArray(waitRes.record.status.messages)
          ? waitRes.record.status.messages
          : [];
        const errEntry = msgs.find((row) => Array.isArray(row) && row[0] === "execution_error");
        const detail = errEntry && errEntry[1] && errEntry[1].exception_message;
        toast(detail || "후보정 작업이 실패로 끝났습니다.", "err");
      }
      return waitRes;
    } finally {
      if (pp.waitingPromptId === promptId) pp.waitingPromptId = null;
      pp.running = null;
      if (state.root === root) {
        await refreshAll(true).catch(() => {});
        await loadPostprocess(true).catch(() => {});
        // BL-34 ③: 후보정 완료 시 열린 브러시 세션이 있으면 미저장 획을 보존한 채 patch 3층 픽셀을 갱신한다
        if (state.mask && state.mask.key) {
          const cid = (state.mask.info && state.mask.info.crop_id) || "";
          loadMaskStack(cid, state.mask.key, true, { forceReloadLayers: true }).catch(() => {});
        }
      }
      emit("postprocess");
    }
  }

  async function loadPostprocess(force = false) {
    if (!state.root || !Api.can("v2_postprocess")) return null;
    const pp = state.postprocess;
    const curRev = state.S && state.S.rev !== undefined ? state.S.rev : null;
    if (!force && pp.loaded && !pp.error && pp.rev === curRev) {
      return pp;
    }
    if (!force && postLoadInFlight) return postLoadInFlight;
    const reqRoot = state.root;
    const seq = ++postLoadSeq;
    pp.loading = true;
    emit("postprocess");
    const p = (async () => {
      try {
        const res = await Api.getPostprocess(reqRoot);
        if (state.root !== reqRoot || seq !== postLoadSeq) return null;
        if (!res) return null;
        applyPostprocessView(res, state.S && state.S.rev !== undefined ? state.S.rev : curRev);
        // 다른 창이나 새로고침 시점에 이미 서버에서 후보정이 돌고 있으면 끝을 기다려 자동 갱신한다
        if (pp.running && pp.running.prompt_id && !pp.submitting && pp.waitingPromptId !== pp.running.prompt_id) {
          waitPostprocessJob(reqRoot, pp.running.prompt_id, pp.running).catch(() => {});
        }
        return pp;
      } catch (err) {
        if (state.root === reqRoot && seq === postLoadSeq) {
          pp.error = (err && err.message) || "후보정 상태를 불러오지 못했습니다.";
        }
        return null;
      } finally {
        if (seq === postLoadSeq) {
          pp.loading = false;
          postLoadInFlight = null;
        }
        emit("postprocess");
      }
    })();
    postLoadInFlight = p;
    return p;
  }

  async function setPostprocessState(candKey, op) {
    if (!state.root || !candKey || !Api.can("v2_postprocess")) return null;
    if (!["on", "off", "undo", "reset"].includes(op)) return null;
    const pp = state.postprocess;
    if (pp.busy || pp.submitting || pp.running || pp.loading) {
      toast("후보정 상태를 불러오거나 처리하는 중입니다 — 잠시 뒤 다시 눌러 주세요.");
      return null;
    }
    // 클릭 시점에 화면이 보고 있던 post.at 스냅샷을 보존한다(재조회로 최신 at 을 덮어써 409 충돌 감지를 무력화하지 않도록)
    const prevRow = pp.candsByKey.get(candKey) || null;
    const hadDisplayedPost = !!(prevRow && prevRow.post);
    const displayedAt = (prevRow && prevRow.post && typeof prevRow.post.at === "string") ? prevRow.post.at : "";
    const reqRoot = state.root;

    pp.busy = true;
    emit("postprocess");
    try {
      const curRev = state.S && state.S.rev !== undefined ? state.S.rev : null;
      if (!pp.loaded || pp.error || (curRev !== null && pp.rev !== curRev)) {
        const loaded = await loadPostprocess(true);
        if (state.root !== reqRoot) return null;
        if (!loaded || pp.error) {
          toast(`후보정 상태를 읽지 못했습니다: ${pp.error || "조회 실패"}`, "err");
          return null;
        }
        if (pp.running) {
          toast("다른 창에서 후보정 작업이 진행 중입니다 — 끝난 뒤 다시 눌러 주세요.", "err");
          return null;
        }
        const freshRow = pp.candsByKey.get(candKey) || null;
        const freshHasPost = !!(freshRow && freshRow.post);
        const freshAt = (freshRow && freshRow.post && typeof freshRow.post.at === "string") ? freshRow.post.at : "";
        if (freshHasPost !== hadDisplayedPost || freshAt !== displayedAt) {
          toast("다른 창에서 후보정 상태가 변경되어 최신 값으로 갱신했습니다. 확인 뒤 다시 눌러 주세요.", "err");
          return null;
        }
      }
      const curRow = pp.candsByKey.get(candKey);
      const seen = hadDisplayedPost ? displayedAt : ((curRow && curRow.post && typeof curRow.post.at === "string") ? curRow.post.at : "");
      const res = await Api.setPostprocess(reqRoot, { key: candKey, seen, op });
      if (state.root !== reqRoot) return null;
      if (res && res.unsupported) {
        toast(res.error || "후보정 기능이 아직 켜져 있지 않습니다.", "err");
        return null;
      }
      if (curRow && res && "post" in res) {
        curRow.post = res.post;
      }
      if (res && res.rev !== undefined) pp.rev = res.rev;
      if (op === "off") {
        toast("후보정 표시를 껐습니다 — 받아 둔 결과는 남아 다시 켜도 사용량이 들지 않습니다.", "ok");
      } else if (op === "on") {
        toast("받아 둔 후보정 결과를 다시 켰습니다 (사용량 없음).", "ok");
      } else if (op === "undo") {
        toast(res && res.post ? "후보정을 이전 단계로 되돌렸습니다." : "후보정을 원본 상태로 되돌렸습니다.", "ok");
      } else if (op === "reset") {
        toast("후보정 기록을 지웠습니다 (받아 둔 결과는 남아 같은 요청은 다시 과금되지 않습니다).", "ok");
      }
      await refreshAll(true);
      await loadPostprocess(true);
      // BL-34 ③: 후보정 눈 전환·되돌리기·초기화 후 열린 브러시 세션의 patch 3층 픽셀을 즉시 동기화한다(미저장 획 보존)
      if (state.root === reqRoot && state.mask && state.mask.key === candKey) {
        const cid = (state.mask.info && state.mask.info.crop_id) || (curRow && curRow.crop_id) || "";
        await loadMaskStack(cid, candKey, true, { forceReloadLayers: true }).catch(() => {});
      }
      return res;
    } catch (err) {
      const status = err && err.status;
      const reason = err && err.data && err.data.reason;
      if (status === 409 && reason === "changed") {
        toast("다른 창에서 후보정 상태가 변경되어 최신 값으로 갱신했습니다.", "err");
      } else if (status === 409 && reason === "not_picked") {
        toast("★ 채택된 후보에서만 후보정 상태를 변경할 수 있습니다.", "err");
      } else {
        toast(`후보정 상태 변경 실패: ${(err && err.message) || "요청 실패"}`, "err");
      }
      if (state.root === reqRoot) {
        await loadPostprocess(true).catch(() => {});
        await refreshAll(true).catch(() => {});
      }
      return null;
    } finally {
      pp.busy = false;
      emit("postprocess");
    }
  }

  async function runPostprocess({ tool, keys, model, scale, opts } = {}) {
    if (!state.root) return { ok: false, reason: "no_project" };
    if (!Api.can("v2_postprocess")) {
      toast("후보정 기능이 아직 켜져 있지 않습니다.", "err");
      return { ok: false, reason: "disabled" };
    }
    if (state.S && state.S.running) {
      toast("생성이 실행 중입니다 — 끝난 뒤 다시 시도해 주세요.", "err");
      return { ok: false, reason: "running" };
    }
    if (state.runFlowBusy || state.assistBusy || state.freeApplyBusy || state.cropGenBusy || state.pipelineSettingsBusy) {
      toast(
        state.runFlowBusy ? "생성 또는 재시도 제출을 처리하는 중입니다 — 끝난 뒤 다시 눌러 주세요."
        : state.assistBusy ? "AI 프롬프트 작성이 끝난 뒤 다시 눌러 주세요."
        : state.freeApplyBusy ? "합성 적용이 끝난 뒤 다시 눌러 주세요."
        : "모델 설정 저장이 끝난 뒤 다시 눌러 주세요."
      );
      return { ok: false, reason: "busy" };
    }
    const pp = state.postprocess;
    if (pp.submitting || pp.busy || pp.running) {
      toast("이미 후보정 작업이 진행 중입니다 — 끝난 뒤 다시 눌러 주세요.");
      return { ok: false, reason: "busy" };
    }
    const cleanKeys = [...new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === "string" && k.trim()))];
    if (!cleanKeys.length) {
      toast("후보정할 ★ 채택 후보를 선택하세요.", "err");
      return { ok: false, reason: "no_selection" };
    }
    // #C24-10: 숫자는 반드시 유한 숫자로 넘긴다(문자열 금지 → DPSubmit plan_error 방지)
    const payload = { root: state.root, tool, keys: cleanKeys };
    if (tool === "upscale") {
      if (typeof model === "string" && model.trim()) payload.model = model.trim();
      if (scale !== undefined && scale !== null) {
        const numScale = Number(scale);
        if (!Number.isFinite(numScale)) {
          toast("업스케일 배율 값이 올바르지 않습니다.", "err");
          return { ok: false, reason: "plan_error" };
        }
        payload.scale = numScale;
      }
    } else if (tool === "bg_removal" && opts && typeof opts === "object") {
      const cleanOpts = {};
      if (opts.mask_offset !== undefined && opts.mask_offset !== null) {
        const n = Math.round(Number(opts.mask_offset));
        if (!Number.isFinite(n)) {
          toast("엣지 침식/팽창 값이 올바르지 않습니다.", "err");
          return { ok: false, reason: "plan_error" };
        }
        cleanOpts.mask_offset = n;
      }
      if (opts.mask_blur !== undefined && opts.mask_blur !== null) {
        const n = Math.round(Number(opts.mask_blur));
        if (!Number.isFinite(n)) {
          toast("엣지 흐림 값이 올바르지 않습니다.", "err");
          return { ok: false, reason: "plan_error" };
        }
        cleanOpts.mask_blur = n;
      }
      payload.opts = cleanOpts;
    }

    pp.submitting = true;
    // 새로 시도하는 키들의 이전 피드백은 비워 최신 결과를 명확히 보인다
    for (const k of cleanKeys) pp.feedbackByKey.delete(k);
    emit("postprocess");
    try {
      const res = await Api.submitStage("postprocess", payload);
      if (!res || !res.ok) {
        const reason = res && res.reason;
        if (reason === "cancelled") {
          toast("후보정 승인을 취소했습니다.");
        } else if (reason === "blocked") {
          const bl = Array.isArray(res.blocked) ? res.blocked : [];
          for (const item of bl) {
            if (item && item.key && item.why) {
              recordPostFeedback(item.key, { blocked: item.why });
            }
          }
          toast(res.error || (bl[0] && bl[0].why) || "선택한 후보에 후보정을 적용할 수 없습니다.", "err");
        } else {
          toast((res && (res.error || res.message || res.reason)) || "후보정 요청을 시작하지 못했습니다.", "err");
          if (["stale", "not_picked", "running", "busy"].includes(reason)) {
            await loadPostprocess(true).catch(() => {});
          }
        }
        return res || { ok: false, reason: "unknown" };
      }

      const summary = res.summary || {};
      const blockedList = Array.isArray(summary.blocked) ? summary.blocked : [];
      for (const item of blockedList) {
        if (item && item.key && item.why) {
          recordPostFeedback(item.key, { blocked: item.why });
        }
      }
      if (summary.new === 0 && ((summary.reuse || 0) > 0 || (summary.recover || 0) > 0)) {
        const parts = [];
        if (summary.reuse) parts.push(`재사용 ${summary.reuse}건`);
        if (summary.recover) parts.push(`복구 ${summary.recover}건`);
        toast(`이미 받아 둔 후보정 결과를 적용합니다 (${parts.join(" · ")} · 추가 요청 없음)…`, "ok");
      } else {
        const toolName = tool === "upscale" ? "업스케일" : "배경 제거";
        toast(`Forge ${toolName} 후보정을 시작했습니다 (${summary.new || cleanKeys.length}건)…`, "ok");
      }

      if (res.prompt_id) {
        const activeCount = (summary.new || 0) + (summary.reuse || 0) + (summary.recover || 0);
        const runMeta = { prompt_id: res.prompt_id, tool, total: activeCount || cleanKeys.length };
        // 제출 단계가 끝나고 서버 실행 단계로 전환됐으므로 running 을 먼저 세팅한 뒤 submitting 을 해제해
        // 대기 중 이력 조회 일시 실패 후 loadPostprocess 가 재연결을 놓치지 않게 한다
        pp.running = runMeta;
        pp.submitting = false;
        emit("postprocess");
        await waitPostprocessJob(state.root, res.prompt_id, runMeta);
      }
      return res;
    } catch (err) {
      toast(`후보정 요청 실패: ${(err && err.message) || "알 수 없는 오류"}`, "err");
      return { ok: false, reason: "unknown", error: err && err.message };
    } finally {
      pp.submitting = false;
      // 이력 조회 일시 실패 뒤 서버에 아직 작업이 남아 있으면 완료 대기자를 하나만 보장 연결한다(영구 잠금 방지)
      if (state.root && pp.running && pp.running.prompt_id && pp.waitingPromptId !== pp.running.prompt_id) {
        waitPostprocessJob(state.root, pp.running.prompt_id, pp.running).catch(() => {});
      }
      emit("postprocess");
    }
  }

  // #C21-6: 채택(POST /pick) 요청이 도는 동안 같은 후보의 중복 클릭을 잠근다
  function pickBusyKey(cropId, tid, key) {
    return `${cropId || ""}|${tid || ""}|${key || ""}`;
  }

  function isPickBusy(cropId, tid, key) {
    return state.pickBusyKeys.has(pickBusyKey(cropId, tid, key));
  }

  async function pickCandidateGuarded({ crop_id, tid, key, mode, selectTargetKey = null, successToast = "" }) {
    if (!state.root || !crop_id || !tid || !key) return { ok: false, reason: "invalid" };
    const bk = pickBusyKey(crop_id, tid, key);
    if (state.pickBusyKeys.has(bk)) return { ok: false, busy: true };
    const reqRoot = state.root;
    // 미저장 브러시 획이 있는 후보의 ★를 해제/교체하기 전에 저장·버리기·취소를 먼저 처리한다
    // (서버에 remove 를 먼저 보내면 이후 [저장하기]가 409 not_picked 로 반드시 실패하므로 선행 처리 필수)
    const pendingMask = (state.mask && state.mask.dirty) ? state.mask : null;
    const willUnpickMask = !!(pendingMask && (
      (mode === "remove" && pendingMask.key === key)
      || (mode === "set" && pendingMask.key !== key && pendingMask.info && pendingMask.info.crop_id === crop_id)
    ));
    if (willUnpickMask) {
      if (maskSwitchAsking) return { ok: false, busy: true };
      maskSwitchAsking = true;
      let proceed = false;
      try {
        const choice = await askUnsavedMaskChoice();
        if (state.root !== reqRoot) return { ok: false, cancelled: true, reason: "root_changed" };
        if (choice === "save") {
          const saved = await saveMaskSession(pendingMask);
          if (!saved || !saved.ok || saved.conflict || pendingMask.dirty) {
            if (state.mask === pendingMask && pendingMask.dirty) restoreSelectionToMask(pendingMask);
            return { ok: false, cancelled: true, reason: "save_failed" };
          }
          if (state.mask === pendingMask) closeMaskSession();
          proceed = true;
        } else if (choice === "discard") {
          if (state.mask === pendingMask) closeMaskSession();
          proceed = true;
        } else {
          if (state.mask === pendingMask) restoreSelectionToMask(pendingMask);
          toast("마스크 편집을 유지합니다 — 저장하거나 [버리기]를 선택해 주세요.");
          return { ok: false, cancelled: true };
        }
      } finally {
        maskSwitchAsking = false;
      }
      if (!proceed || state.root !== reqRoot) return { ok: false, cancelled: true };
    }
    state.pickBusyKeys.add(bk);
    emit("selection");
    try {
      const res = await Api.pickCandidate(reqRoot, { crop_id, tid, key, mode });
      if (state.root !== reqRoot) return { ok: false, reason: "root_changed" };
      if (selectTargetKey) selectCandidate(selectTargetKey, key);
      if (successToast) toast(successToast, "ok");
      await refreshAll(true);
      syncMaskWithActiveCandidate({ fromPoll: true });
      return { ok: true, res };
    } catch (err) {
      toast(`채택 실패: ${(err && err.message) || "요청 실패"}`, "err");
      return { ok: false, error: err && err.message };
    } finally {
      state.pickBusyKeys.delete(bk);
      emit("selection");
    }
  }

  return {
    state, subscribe, emit, toast,
    loadPrefs, savePrefs, applyPrefsToDom, activeTheme, activeAccentHex, initForgeThemeListener,
    getHomePrefs, saveHomePrefs, saveHistoryPanelPrefs, togglePinnedProject,
    ensurePatchMeta, getCandidateFilters, snapshotAdjustBase, markTransformDraftTouched, syncCandidateFiltersFromAdjust, syncCandidateFiltersFromStack, isCandidatePicked, getMaskStackState, applyMaskAdjustResult, loadMaskStack, updateMaskStack,
    getPostprocessCand, loadPostprocess, setPostprocessState, runPostprocess, setPostBgPreviewMode, clearPostprocessFeedback,
    markFieldDirty, captureFieldFocusSeen, releaseFieldFocusSeen, getSpecAssistErrorSig, setPatchAssistError, clearPatchAssistError, loadSpec, savePatchSpec, applyQuickSpecChange, awaitPendingQuickSpecs, applySpecResponse, invalidateAllSpecs, projectPrepareRaw, projectPrepare, buildPreparePayload,
    isPatchCheckedForRun, setPatchCheckedForRun, setAllCheckedForRun,
    getCropFailures, getPatches, getPatch, primaryPatch, selectedPatches, clearSelection,
    currentCandidate, selectCandidate, selectTargetForCrop, moveCropZ, isPickBusy, pickCandidateGuarded,
    selectPatch, selectAllPatches, getCommonOrMixed,
    pushHistory, undoHistory, redoHistory, jumpHistory,
    loadLayout, loadRefs, setVaultRoleFilter, getPatchRefSummary, notifyRoleDropped, trackRefWrite, captureActiveRefWrites, refreshAfterRefWrite, beginSelfSpecShift, setSelfShiftExpectedRefsRev, syncSelfShiftedSpecs, clearSelfSpecShift, getRefsWriteEpoch, hasActiveRefWrite, ensureFreshRefsAfterWrite, loadPlanOnly, loadPipelineAndPlan, loadSeams, refreshAll,
    getRefGroups, getAllRefFiles, findGroupsContainingFile, buildGroupsDropWarning, notifyGroupsDropped, findGroupsForPatch, clearLastGroupApplyUndo, createRefGroup, updateRefGroup, deleteRefGroup, applyRefGroup, undoLastGroupApply, holdPoolRefFile, deletePoolRefFile,
    loadStyle, pickStyleView, isSameStyleView, applyStyleResponse, saveProjectStyle, describeProjectStyle, setPatchesUseProjectStyle, getStyleImpactSummary, isProjectStyleBusy,
    applyCropGenResponse, invalidateCropGen, isCropGenUnavailable, loadCropGen, saveProjectPrepare, getDerivedExportIncludeBase, getLastExportIncludeBase, setLastExportIncludeBase, saveExportSettings, buildCropGenModelPatch, genEntryToPatch, buildGroupedChanges, updateCropGen, countCropGenOverrides, countCustomModelOverrides,
    startPolling, stopPolling,
    addCrop, addFullCrop, updateCrop, updateCropFresh, deleteCrop,
    hasPendingLayoutWrite, captureActiveLayoutWrites, awaitLayoutWrites,
    openMaskSession, closeMaskSession, saveMaskSession, reloadMaskFinal,
    reloadMaskLayersToSession, undoMaskStroke, redoMaskStroke,
    isMaskSwitchAsking: () => maskSwitchAsking,
    getMaskOpenErrorKey: () => maskOpenErrorKey,
  };
})();
