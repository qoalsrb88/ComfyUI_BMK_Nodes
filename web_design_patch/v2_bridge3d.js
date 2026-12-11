// BMK Design Patch Studio v2 — Track S 3D 번들(.zip) 임포트 v2 홈 UI (완전 자립 모듈 · STUDIO_3D_BRIDGE_SPEC §5.2 · #C112).
// 플래그 caps.v2_3d_bridge === true 일 때만 프로젝트 홈 진입점을 노출하며, OFF 일 때는 숨김 유지 · 요청 0회.
// Forge sandbox 준수: 폼 태그·네이티브 대화상자 0개, 상대 경로 XHR(application/octet-stream) 전용, 유료 호출 0.
"use strict";

window.DPV2Bridge3d = (() => {
  const MAX_BUNDLE_BYTES = 512 * 1024 * 1024; // 512 MiB (D816 · 서버 기본 상한)
  const MAX_FILENAME_LEN = 200;
  const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
  const UPLOAD_RESERVED_RE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;
  const BAD_FILENAME_CHARS_RE = /[<>:"/\\|?*]|\p{Cc}/u;
  const PROJECT_KEY_RE = /^[0-9a-f]{12}$/;

  const $ = (id) => document.getElementById(id);

  let activeModal = null;
  let initialized = false;

  function canBridge3d() {
    const env = window.DPEnv;
    return !!(env && env.caps && env.caps.v2_3d_bridge === true);
  }

  function canFullEdit() {
    const env = window.DPEnv;
    return !!(env && env.caps && env.caps.v2_full_edit === true);
  }

  function canFocusSafely() {
    return !navigator.userActivation || navigator.userActivation.isActive;
  }

  function safeFocus(el) {
    if (!el || typeof el.focus !== "function" || !canFocusSafely()) return;
    try { el.focus(); } catch (_) {}
  }

  function toast(msg, kind = "") {
    if (window.DPV2Store && typeof window.DPV2Store.toast === "function") {
      window.DPV2Store.toast(msg, kind);
    }
  }

  function el(tag, attrs = {}, ...children) {
    if (window.DPV2Data && typeof window.DPV2Data.el === "function") {
      return window.DPV2Data.el(tag, attrs, ...children);
    }
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") node.className = String(v);
      else if (k === "text") node.textContent = String(v);
      else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === "disabled" || k === "checked" || k === "hidden") {
        node[k] = Boolean(v);
      } else if (k === "value") {
        node.value = String(v);
      } else {
        node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const ch of children) {
      if (ch !== null && ch !== undefined && ch !== false) node.append(ch);
    }
    return node;
  }

  function makeIcon(name, size = 16) {
    if (window.DPV2Data && typeof window.DPV2Data.icon === "function") {
      return window.DPV2Data.icon(name, size);
    }
    return null;
  }

  function normalizeStr(s) {
    const raw = String(s ?? "");
    return typeof raw.normalize === "function" ? raw.normalize("NFC") : raw;
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }

  function validateProjectName(raw) {
    if (window.DPV2Data && typeof window.DPV2Data.validateProjectName === "function") {
      const msg = window.DPV2Data.validateProjectName(raw);
      if (msg) return msg;
    }
    const name = normalizeStr(raw).trim();
    if (!name) return "프로젝트 이름을 입력해 주세요.";
    if (!/^[\p{L}\p{N}_.-]+$/u.test(name)) {
      return "프로젝트 이름에는 영문·숫자·한글·_ - . 만 쓸 수 있습니다.";
    }
    if (name.includes("..") || name.endsWith(".")) {
      return "'..' 또는 '.' 로 끝나는 이름은 쓸 수 없습니다.";
    }
    if (WIN_RESERVED_RE.test(name)) {
      return "Windows 예약 이름은 프로젝트 이름으로 쓸 수 없습니다.";
    }
    return "";
  }

  // #C112 ①: 서버 이름 제안 라우트가 없으므로 선택한 ZIP 파일명에서 .zip 제거·금지문자 정리해 화면이 자동 제안
  function suggestBundleProjectName(filename) {
    const raw = normalizeStr(filename).trim();
    const withoutZip = raw.replace(/\.zip$/i, "");
    let base = withoutZip
      .replace(/[^\p{L}\p{N}_.-]+/gu, "_")
      .replace(/\.{2,}/g, "_")
      .replace(/_+/g, "_")
      .replace(/^[_.-]+|[_.-]+$/g, "");
    base = base.slice(0, 64).replace(/^[_.-]+|[_.-]+$/g, "");
    if (!base || validateProjectName(base)) {
      base = base ? `bundle_3d_${base}`.slice(0, 64).replace(/[_.-]+$/g, "") : "bundle_3d";
    }
    if (!base || validateProjectName(base)) return "bundle_3d";
    return base;
  }

  function validateBundleFile(file) {
    if (!file) return "3D 번들(.zip) 파일을 먼저 선택하거나 끌어 놓아 주세요.";
    const fname = normalizeStr(file.name || "").trim();
    if (!fname || [...fname].length > MAX_FILENAME_LEN || fname.includes("/") || fname.includes("\\")) {
      return "파일 이름 형식이 올바르지 않습니다 (200자 이하 · 경로 제외).";
    }
    if (BAD_FILENAME_CHARS_RE.test(fname) || fname.endsWith(".") || fname.endsWith(" ")) {
      return "파일 이름에 쓸 수 없는 문자가 포함되어 있습니다.";
    }
    const stem = fname.split(".")[0].replace(/ +$/, "");
    if (fname.startsWith(".") || UPLOAD_RESERVED_RE.test(stem)) {
      return "그 파일 이름은 쓸 수 없습니다 ('.' 로 시작하거나 Windows 예약 이름).";
    }
    if (!/\.zip$/i.test(fname)) {
      return "3D 번들은 .zip 파일만 올릴 수 있습니다.";
    }
    if (typeof file.size === "number") {
      if (file.size <= 0) return "선택한 ZIP 파일이 비어 있습니다 (0 B).";
      if (file.size > MAX_BUNDLE_BYTES) {
        return `3D 번들 파일은 512 MiB까지 올릴 수 있습니다 (선택한 파일: ${formatBytes(file.size)}).`;
      }
    }
    return "";
  }

  function resolveApiUrl(rel) {
    if (window.DPV2Api && typeof window.DPV2Api.apiUrl === "function") {
      return window.DPV2Api.apiUrl(rel);
    }
    try {
      const base = new URL("../", location.href);
      const u = new URL(rel, base);
      return u.origin === location.origin ? u.href : null;
    } catch (_) {
      return null;
    }
  }

  function buildImportUrl(opts) {
    const params = new URLSearchParams();
    params.set("name", normalizeStr(opts.name || "").trim());
    params.set("filename", normalizeStr(opts.filename || "").trim());
    params.set("canvas_mode", opts.canvas_mode === "render" ? "render" : "4k");
    params.set("crop_pass_guides", opts.crop_pass_guides === false ? "0" : "1");
    // #C112 ②: caps.v2_full_edit === true 이고 체크된 경우에만 include_full=1 전송 (미체크·OFF 면 생략, 서버 기본값 false)
    if (canFullEdit() && opts.include_full === true) {
      params.set("include_full", "1");
    }
    return resolveApiUrl("projects/import_3d_bundle?" + params.toString());
  }

  function normalizeStringList(raw) {
    return Array.isArray(raw) ? raw.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()) : [];
  }

  function persistNewProjectNotes(key, notes) {
    const clean = normalizeStringList(notes);
    if (!key || !clean.length) return;
    try {
      window.sessionStorage.setItem("bmk-dp-new:" + key, JSON.stringify(clean));
    } catch (_) { /* 저장소 차단 무시 */ }
  }

  function buildProjectUrl(key, notes) {
    const cleanNotes = normalizeStringList(notes);
    const u = new URL(location.href);
    u.searchParams.set("root", key);
    if (cleanNotes.length) u.searchParams.set("new", "1");
    else u.searchParams.delete("new");
    u.searchParams.set("ui", "v2");
    return u.pathname + u.search;
  }

  // STUDIO_3D_BRIDGE_SPEC §5.2 오류 표 전체 매핑
  function classifyError(status, data, networkLost = false) {
    if (networkLost) {
      return {
        field: "global",
        tone: "warn",
        title: "서버 응답을 받지 못했습니다",
        message: "서버가 변환을 계속 진행했을 수 있습니다. 다시 올리기 전에 프로젝트 목록을 새로고침해 확인해 주세요.",
        hint: "같은 이름 오류(409)만으로는 생성 여부를 단정할 수 없으니 목록을 직접 확인해 주세요.",
        showRefresh: true,
        clearFullCheck: false,
      };
    }

    const obj = (data && typeof data === "object") ? data : {};
    const reason = typeof obj.reason === "string" ? obj.reason : "";
    const serverMsg = typeof obj.error === "string" ? obj.error.trim() : "";

    if (reason === "bad_name") {
      return {
        field: "name",
        tone: "err",
        title: "프로젝트 이름 오류",
        message: serverMsg || "프로젝트 이름 형식이 올바르지 않습니다.",
        hint: "",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "name_exists") {
      return {
        field: "name",
        tone: "err",
        title: "이미 사용 중인 프로젝트 이름",
        message: serverMsg || "같은 이름의 프로젝트가 이미 있습니다 — 다른 이름을 입력해 주세요.",
        hint: /다른 이름/.test(serverMsg) ? "" : "다른 프로젝트 이름을 입력한 뒤 다시 시도해 주세요.",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "archived_name") {
      return {
        field: "name",
        tone: "err",
        title: "보관함에 같은 이름이 있습니다",
        message: serverMsg || "보관함에 같은 이름의 프로젝트가 있습니다 — 다른 이름을 쓰거나 보관함에서 되돌려 주세요.",
        hint: /다른 이름|보관함/.test(serverMsg) ? "" : "다른 이름을 입력하거나 보관함에서 기존 프로젝트를 복원해 주세요.",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "bad_bundle") {
      return {
        field: "global",
        tone: "err",
        title: "3D 번들 ZIP 오류",
        message: serverMsg || "3D 번들 ZIP을 읽을 수 없습니다 — 내보내기를 다시 해서 올려 주세요.",
        hint: /내보내기를 다시/.test(serverMsg) ? "" : "3D 도구에서 번들 내보내기를 다시 실행한 뒤 올려 주세요.",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "bad_manifest") {
      return {
        field: "global",
        tone: "err",
        title: "번들 구성(manifest.json) 오류",
        message: serverMsg || "3D 번들의 manifest.json 형식이 맞지 않습니다.",
        hint: "지원되는 표준 3D 번들(v1.0 · v1.1)인지 확인하고 다시 내보내 주세요.",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "bad_request") {
      return {
        field: "global",
        tone: "err",
        title: "요청을 처리할 수 없습니다",
        message: serverMsg || "요청 파라미터 또는 파일 형식이 올바르지 않습니다.",
        hint: "",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "full_edit_off") {
      return {
        field: "global",
        tone: "err",
        title: "전체 화면 크롭 옵션을 사용할 수 없습니다",
        message: serverMsg || "전체 화면 크롭 추가는 전체 편집 기능이 켜진 서버에서만 사용할 수 있습니다.",
        hint: "전체 화면 크롭 선택을 해제하고 다시 시도해 주세요.",
        showRefresh: false,
        clearFullCheck: true,
      };
    }

    if (reason === "busy") {
      return {
        field: "global",
        tone: "warn",
        title: "다른 프로젝트를 생성하는 중입니다",
        message: serverMsg || "같은 계정에서 다른 프로젝트를 만드는 중입니다 — 끝난 뒤 다시 시도해 주세요.",
        hint: /다시 시도/.test(serverMsg) ? "" : "잠시 뒤 다시 시도해 주세요.",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "too_large" || status === 413) {
      return {
        field: "global",
        tone: "err",
        title: "번들 크기 한도를 초과했습니다",
        message: serverMsg || "3D 번들 파일 또는 포함된 이미지 크기가 서버 한도를 초과했습니다.",
        hint: "",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "memory" || status === 503) {
      return {
        field: "global",
        tone: "err",
        title: "서버 메모리가 부족합니다",
        message: serverMsg || "이미지가 커서 서버 메모리가 부족합니다 — 잠시 뒤 다시 시도해 주세요.",
        hint: /다시 시도/.test(serverMsg) ? "" : "잠시 뒤 다시 시도하거나 렌더 크기를 줄여 주세요.",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (reason === "disk_low" || status === 507) {
      return {
        field: "global",
        tone: "err",
        title: "서버 저장 공간이 부족합니다",
        message: serverMsg || "서버 디스크 여유 공간이 부족해 프로젝트를 만들 수 없습니다.",
        hint: "",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (status === 404) {
      return {
        field: "global",
        tone: "err",
        title: "3D 번들 가져오기가 비활성화되어 있습니다",
        message: serverMsg || "이 서버에서는 3D 번들 가져오기 기능이 꺼져 있습니다.",
        hint: "",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    if (status === 401 || status === 403 || reason === "no_session" || reason === "forge_auth" || reason === "session_changed" || reason === "no_access") {
      return {
        field: "global",
        tone: "err",
        title: "세션 또는 권한 확인이 필요합니다",
        message: serverMsg || "인증 세션이 만료되었거나 권한이 변경되었습니다. 페이지를 다시 열어 주세요.",
        hint: "",
        showRefresh: false,
        clearFullCheck: false,
      };
    }

    return {
      field: "global",
      tone: "err",
      title: "3D 번들 가져오기에 실패했습니다",
      message: serverMsg || `요청이 실패했습니다 (HTTP ${status || 0}).`,
      hint: "",
      showRefresh: false,
      clearFullCheck: false,
    };
  }

  // XHR POST ../projects/import_3d_bundle — env.js 의 쓰기 헤더 규약(X-DesignPatch-Request · X-DesignPatch-Account) 일치
  function uploadBundle(file, opts, callbacks = {}) {
    if (!canBridge3d()) {
      const classified = classifyError(404, { error: "이 서버에서는 3D 번들 가져오기 기능이 꺼져 있습니다." }, false);
      return Promise.reject(Object.assign(new Error(classified.message), { status: 404, data: null, classified }));
    }
    const url = buildImportUrl({
      name: opts.name,
      filename: (file && file.name) || opts.filename || "",
      canvas_mode: opts.canvas_mode,
      crop_pass_guides: opts.crop_pass_guides,
      include_full: opts.include_full,
    });
    if (!url) {
      return Promise.reject(Object.assign(new Error("허용되지 않은 업로드 주소입니다."), {
        classified: classifyError(0, { error: "허용되지 않은 업로드 주소입니다.", reason: "bad_request" }, false),
      }));
    }

    return new Promise((resolve, reject) => {
      const XhrCtor = window.XMLHttpRequest;
      if (typeof XhrCtor !== "function") {
        reject(Object.assign(new Error("이 환경에서는 파일 업로드를 지원하지 않습니다."), {
          classified: classifyError(0, { error: "이 환경에서는 파일 업로드를 지원하지 않습니다." }, false),
        }));
        return;
      }
      const xhr = new XhrCtor();
      let settled = false;
      let uploadFinished = false;

      const emitConverting = () => {
        if (uploadFinished || settled) return;
        uploadFinished = true;
        if (typeof callbacks.onConverting === "function") callbacks.onConverting();
      };

      xhr.open("POST", url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-DesignPatch-Request", "1");
      if (window.DPEnv && window.DPEnv.account && window.DPEnv.account.tag) {
        xhr.setRequestHeader("X-DesignPatch-Account", String(window.DPEnv.account.tag));
      }

      if (xhr.upload) {
        xhr.upload.onprogress = (ev) => {
          if (settled) return;
          const loaded = Number(ev && ev.loaded) || 0;
          const total = Number(ev && ev.total) || 0;
          const computable = !!(ev && ev.lengthComputable && total > 0);
          const done = computable && loaded >= total;
          const pct = computable
            ? (done ? 100 : Math.max(0, Math.min(99, Math.floor((loaded / total) * 100))))
            : null;
          if (typeof callbacks.onProgress === "function") {
            callbacks.onProgress({ loaded, total, computable, pct });
          }
          if (done) {
            emitConverting();
          }
        };
        xhr.upload.onload = () => {
          emitConverting();
        };
      }

      xhr.onload = () => {
        if (settled) return;
        settled = true;
        const status = Number(xhr.status) || 0;
        let data = null;
        try {
          if (xhr.responseText) data = JSON.parse(xhr.responseText);
        } catch (_) {
          data = null;
        }
        if (status === 200 && data && data.ok === true && PROJECT_KEY_RE.test(String(data.key || ""))) {
          resolve(data);
          return;
        }
        if (status === 0 || (status === 200 && !data)) {
          reject(Object.assign(new Error("서버 응답을 받지 못했습니다."), {
            status,
            data,
            networkLost: true,
            classified: classifyError(status, data, true),
          }));
          return;
        }
        const classified = classifyError(status, data, false);
        reject(Object.assign(new Error(classified.message), {
          status,
          data,
          reason: data && data.reason,
          classified,
        }));
      };

      const onLost = () => {
        if (settled) return;
        settled = true;
        const classified = classifyError(0, null, true);
        reject(Object.assign(new Error(classified.message), {
          status: 0,
          data: null,
          networkLost: true,
          classified,
        }));
      };

      xhr.onerror = onLost;
      xhr.onabort = onLost;
      xhr.ontimeout = onLost;

      try {
        xhr.send(file);
      } catch (err) {
        if (!settled) {
          settled = true;
          const classified = classifyError(0, { error: (err && err.message) || "업로드를 시작하지 못했습니다." }, false);
          reject(Object.assign(new Error(classified.message), { status: 0, data: null, classified }));
        }
      }
    });
  }

  function openImportModal(initialFile = null) {
    if (!canBridge3d()) return false;
    const Overlays = window.DPV2Overlays;
    if (!Overlays || typeof Overlays.openModal !== "function") return false;

    const fullEditOn = canFullEdit();
    let selectedFile = initialFile || null;
    let canvasMode = "4k";
    let busy = false;
    let modalAlive = true;
    let navigating = false;
    let nameManuallyEdited = false;
    let createdResult = null;

    // 1. 번들 ZIP 선택 · 드롭 영역
    const dropLabel = el("strong", {
      id: "b3d-drop-label",
      text: "3D 번들(.zip)을 여기에 끌어 놓거나 파일을 선택하세요",
    });
    const dropHint = el("span", {
      className: "b3d-drop-sub",
      text: "표준 3D 번들 v1.0 · v1.1 지원 · 최대 512 MiB · 유료 호출 없음",
    });
    const btnPickZip = el("button", {
      type: "button",
      id: "btn-b3d-pick-zip",
      className: "btn-secondary-sm",
      text: "ZIP 파일 선택",
      onClick: () => {
        if (busy || createdResult) return;
        const hiddenInp = $("hidden-file-3d-bundle");
        if (hiddenInp) {
          hiddenInp.value = "";
          hiddenInp.click();
        }
      },
    });
    const dropZone = el("div", {
      id: "b3d-drop-zone",
      className: "np-drop b3d-drop",
    }, makeIcon("upload", 20), dropLabel, dropHint, btnPickZip);

    const pickedBox = el("div", { id: "b3d-picked-box", className: "np-picked-box hidden" });

    // 2. 프로젝트 이름 입력칸 (#C112 ① 자동 제안 + bad_name 인라인 오류)
    const nameInput = el("input", {
      id: "b3d-name-input",
      type: "text",
      className: "np-text-input",
      placeholder: "예: keyvisual_scene_01",
      autocomplete: "off",
      value: selectedFile ? suggestBundleProjectName(selectedFile.name) : "",
    });
    const nameHint = el("small", {
      id: "b3d-name-hint",
      className: "b3d-field-hint",
      text: "ZIP 파일을 선택하면 파일명에서 프로젝트 이름을 자동으로 제안합니다.",
    });
    const nameErrEl = el("small", {
      id: "b3d-name-error",
      className: "np-error-text b3d-inline-error hidden",
      role: "alert",
    });
    const nameField = el("div", { className: "np-field b3d-name-field" },
      el("label", { for: "b3d-name-input", text: "프로젝트 이름" }),
      nameInput,
      nameErrEl,
      nameHint,
    );

    // 3. 옵션 카드 (캔버스 모드 · 패스별 크롭 가이드 · 조건부 전체 화면 크롭)
    const btnMode4k = el("button", {
      type: "button",
      id: "b3d-mode-4k",
      className: "b3d-mode-btn on",
      role: "radio",
      "aria-checked": "true",
      dataset: { canvasMode: "4k" },
      onClick: () => {
        if (busy || createdResult) return;
        setCanvasMode("4k");
      },
    },
      el("strong", { text: "4K (기본)" }),
      el("small", { text: "4000×6000 · 번들 target_4k_size 우선" }),
    );
    const btnModeRender = el("button", {
      type: "button",
      id: "b3d-mode-render",
      className: "b3d-mode-btn",
      role: "radio",
      "aria-checked": "false",
      dataset: { canvasMode: "render" },
      onClick: () => {
        if (busy || createdResult) return;
        setCanvasMode("render");
      },
    },
      el("strong", { text: "렌더 원본" }),
      el("small", { text: "번들의 원본 렌더 캔버스 크기 그대로" }),
    );
    const modeGroup = el("div", {
      id: "b3d-canvas-mode",
      className: "b3d-mode-grid",
      role: "radiogroup",
      "aria-label": "캔버스 크기 선택",
    }, btnMode4k, btnModeRender);

    const chkCropGuides = el("input", {
      type: "checkbox",
      id: "b3d-chk-crop-guides",
      checked: true,
    });
    const cropGuidesRow = el("label", { className: "b3d-check-row", for: "b3d-chk-crop-guides" },
      chkCropGuides,
      el("span", { className: "b3d-check-copy" },
        el("strong", { text: "패스별 크롭 가이드 함께 생성" }),
        el("small", { text: "인물별 선화·노멀·포즈 패스를 크롭 영역에 맞춰 레퍼런스로 자동 절단합니다." }),
      ),
    );

    // #C112 ②: caps.v2_full_edit === true 일 때만 전체 화면 크롭 체크박스 노출
    let chkIncludeFull = null;
    let fullRow = null;
    if (fullEditOn) {
      chkIncludeFull = el("input", {
        type: "checkbox",
        id: "b3d-chk-include-full",
        checked: false,
      });
      fullRow = el("label", { id: "b3d-full-row", className: "b3d-check-row", for: "b3d-chk-include-full" },
        chkIncludeFull,
        el("span", { className: "b3d-check-copy" },
          el("strong", { text: "전체 화면 크롭 함께 추가 (000_전체화면)" }),
          el("small", { text: "광원·색감 통합 편집용 전체 화면 크롭(000_전체화면)을 맨 앞에 생성합니다." }),
        ),
      );
    }

    const optionsCard = el("div", { id: "b3d-options-card", className: "b3d-options-card" },
      el("div", { className: "b3d-opt-group" },
        el("span", { className: "b3d-opt-label", text: "캔버스 크기" }),
        modeGroup,
      ),
      el("div", { className: "b3d-opt-checks" }, cropGuidesRow, fullRow),
    );

    // 4. 업로드 · 변환 진행 표시 (#C112 ③)
    const progressText = el("span", { id: "b3d-progress-text", text: "" });
    const progressPct = el("span", { id: "b3d-progress-pct", className: "mono b3d-progress-pct", text: "0%" });
    const progressFill = el("div", { id: "b3d-progress-fill", className: "b3d-progress-fill" });
    const progressTrack = el("div", { className: "b3d-progress-track" }, progressFill);
    const progressBox = el("div", {
      id: "b3d-progress-box",
      className: "b3d-progress-box hidden",
      role: "status",
      "aria-live": "polite",
    },
      el("div", { className: "b3d-progress-head" }, progressText, progressPct),
      progressTrack,
    );

    // 5. 오류 알림 박스 (연결 끊김 시 [목록 새로고침] 액션 포함)
    const errorTitle = el("strong", { id: "b3d-error-title", text: "" });
    const errorMsg = el("p", { id: "b3d-error-msg", className: "b3d-error-msg", text: "" });
    const errorHint = el("small", { id: "b3d-error-hint", className: "b3d-error-hint hidden", text: "" });
    const errorActions = el("div", { id: "b3d-error-actions", className: "b3d-error-actions hidden" });
    const errorBox = el("div", {
      id: "b3d-error-box",
      className: "b3d-error-box hidden",
      role: "alert",
    }, errorTitle, errorMsg, errorHint, errorActions);

    // 6. 변환 완료 + 경고 결과 박스 (warnings >= 1)
    const resultBox = el("div", {
      id: "b3d-result-box",
      className: "b3d-result-box hidden",
      role: "status",
    });

    const inputFormWrap = el("div", { id: "b3d-form-wrap", className: "b3d-form-wrap" },
      dropZone,
      pickedBox,
      nameField,
      optionsCard,
    );

    const rootNode = el("div", { id: "b3d-modal-root", className: "b3d-modal-root" },
      inputFormWrap,
      progressBox,
      errorBox,
      resultBox,
    );

    function setCanvasMode(mode) {
      canvasMode = mode === "render" ? "render" : "4k";
      const is4k = canvasMode === "4k";
      btnMode4k.classList.toggle("on", is4k);
      btnMode4k.setAttribute("aria-checked", is4k ? "true" : "false");
      btnModeRender.classList.toggle("on", !is4k);
      btnModeRender.setAttribute("aria-checked", !is4k ? "true" : "false");
    }

    function setNameError(msg) {
      const text = String(msg || "").trim();
      nameErrEl.textContent = text;
      nameErrEl.classList.toggle("hidden", !text);
      nameInput.classList.toggle("is-invalid", !!text);
    }

    function clearGlobalError() {
      errorBox.classList.add("hidden");
      errorBox.classList.remove("tone-warn");
      errorTitle.textContent = "";
      errorMsg.textContent = "";
      errorHint.textContent = "";
      errorHint.classList.add("hidden");
      errorActions.innerHTML = "";
      errorActions.classList.add("hidden");
    }

    function showGlobalError(info) {
      errorTitle.textContent = info.title || "오류";
      errorMsg.textContent = info.message || "";
      errorBox.classList.toggle("tone-warn", info.tone === "warn");
      if (info.hint) {
        errorHint.textContent = info.hint;
        errorHint.classList.remove("hidden");
      } else {
        errorHint.textContent = "";
        errorHint.classList.add("hidden");
      }
      errorActions.innerHTML = "";
      if (info.showRefresh) {
        errorActions.append(el("button", {
          type: "button",
          id: "btn-b3d-refresh-list",
          className: "btn-secondary-sm accent-outline",
          text: "목록 새로고침",
          onClick: async () => {
            if (busy) return;
            await refreshHomeListAndClose();
          },
        }));
        errorActions.classList.remove("hidden");
      } else {
        errorActions.classList.add("hidden");
      }
      errorBox.classList.remove("hidden");
    }

    async function refreshHomeListAndClose() {
      const refreshBtn = $("btn-b3d-refresh-list");
      if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.textContent = "목록 새로고침 중…";
      }
      try {
        if (Overlays && typeof Overlays.renderProjectsHome === "function") {
          if (typeof Overlays.openActiveTab === "function") Overlays.openActiveTab();
          await Overlays.renderProjectsHome();
          if (modalAlive && typeof Overlays.closeModal === "function") {
            Overlays.closeModal();
          }
          return;
        }
        if (window.DPV2Api && typeof window.DPV2Api.listProjects === "function") {
          await window.DPV2Api.listProjects();
        }
        if (modalAlive && Overlays && typeof Overlays.closeModal === "function") {
          Overlays.closeModal();
        }
      } catch (err) {
        if (refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = "목록 새로고침";
        }
        toast(`목록을 새로고침하지 못했습니다: ${(err && err.message) || "알 수 없는 오류"}`, "err");
      }
    }

    function setProgressState({ visible, text = "", pctText = "", widthPct = 0, indeterminate = false }) {
      progressBox.classList.toggle("hidden", !visible);
      progressText.textContent = text;
      progressPct.textContent = pctText;
      progressFill.classList.toggle("indeterminate", !!indeterminate);
      progressFill.style.width = indeterminate ? "100%" : `${Math.max(0, Math.min(100, widthPct))}%`;
    }

    function renderPickedFile() {
      pickedBox.innerHTML = "";
      if (!selectedFile) {
        pickedBox.classList.add("hidden");
        return;
      }
      pickedBox.classList.remove("hidden");
      const sizeStr = typeof selectedFile.size === "number" ? formatBytes(selectedFile.size) : "";
      const clearBtn = createdResult ? null : el("button", {
        type: "button",
        id: "btn-b3d-clear-file",
        className: "row-icon-btn",
        text: "×",
        title: "선택한 번들 해제",
        disabled: busy,
        onClick: () => {
          if (busy || createdResult) return;
          selectedFile = null;
          clearGlobalError();
          renderPickedFile();
          syncControls();
        },
      });
      pickedBox.append(el("span", { id: "b3d-picked-chip", className: "np-picked-chip b3d-picked-chip" },
        el("span", { className: "b3d-picked-name", text: selectedFile.name || "bundle.zip" }),
        sizeStr ? el("span", { className: "b3d-picked-size mono", text: sizeStr }) : null,
        clearBtn,
      ));
    }

    function renderWarningsResult(res) {
      const warnings = normalizeStringList(res.warnings);
      const notes = normalizeStringList(res.notes);
      const canvasText = Array.isArray(res.canvas) && res.canvas.length === 2
        ? `${res.canvas[0]}×${res.canvas[1]}`
        : "";
      resultBox.innerHTML = "";

      const summaryPills = [
        el("span", { className: "b3d-stat-pill", text: `영역 ${res.crop_count ?? 0}개` }),
        el("span", { className: "b3d-stat-pill", text: `레퍼런스 ${res.ref_count ?? 0}장` }),
        canvasText ? el("span", { className: "b3d-stat-pill mono", text: canvasText }) : null,
        res.bundle_version ? el("span", { className: "b3d-stat-pill mono", text: `v${res.bundle_version}` }) : null,
      ];

      const ul = el("ul", { id: "b3d-warnings-list", className: "b3d-warnings-list" });
      for (const w of warnings) {
        ul.append(el("li", { text: w }));
      }

      const nodes = [
        el("div", { className: "b3d-result-head" },
          el("strong", { text: `"${res.name || nameInput.value.trim()}" 프로젝트 생성 완료` }),
          el("span", { className: "b3d-warn-count-badge", text: `주의 ${warnings.length}건` }),
        ),
        el("div", { className: "b3d-stat-row" }, ...summaryPills),
      ];
      if (notes.length) {
        nodes.push(el("div", { id: "b3d-result-notes", className: "b3d-result-notes", text: notes.join(" · ") }));
      }
      nodes.push(
        el("div", { className: "b3d-warnings-wrap" },
          el("span", { className: "b3d-warnings-title", text: "번들 변환 중 자동 보정·건너뜀 내역" }),
          ul,
        ),
      );
      resultBox.append(...nodes);
      resultBox.classList.remove("hidden");
    }

    function syncControls(busyBtnLabel = "") {
      const locked = busy || !!createdResult;
      btnPickZip.disabled = locked;
      nameInput.disabled = locked;
      btnMode4k.disabled = locked;
      btnModeRender.disabled = locked;
      chkCropGuides.disabled = locked;
      if (chkIncludeFull) chkIncludeFull.disabled = locked;
      dropZone.classList.toggle("is-locked", locked);
      inputFormWrap.classList.toggle("hidden", !!createdResult);

      const mClose = $("modal-close");
      if (mClose) mClose.disabled = busy;

      const cancelBtn = $("btn-b3d-cancel");
      if (cancelBtn) {
        cancelBtn.disabled = busy;
        cancelBtn.textContent = createdResult ? "닫기" : "취소";
      }

      const submitBtn = $("btn-b3d-submit");
      if (submitBtn) {
        submitBtn.classList.toggle("hidden", !!createdResult);
        submitBtn.disabled = busy || !selectedFile;
        submitBtn.textContent = busy ? (busyBtnLabel || "가져오는 중…") : "3D 번들 가져오기";
      }

      const openBtn = $("btn-b3d-open-project");
      if (openBtn) {
        openBtn.classList.toggle("hidden", !createdResult);
        openBtn.disabled = busy;
      }

      const clearBtn = $("btn-b3d-clear-file");
      if (clearBtn) clearBtn.disabled = locked;
    }

    function applyFile(file) {
      if (!file || busy || createdResult) return;
      selectedFile = file;
      setNameError("");
      clearGlobalError();

      if (!nameManuallyEdited || !nameInput.value.trim()) {
        nameInput.value = suggestBundleProjectName(file.name);
        nameManuallyEdited = false;
      }

      const fErr = validateBundleFile(file);
      if (fErr) {
        showGlobalError({
          tone: "err",
          title: "선택한 번들 파일을 확인해 주세요",
          message: fErr,
          hint: "",
          showRefresh: false,
        });
      }
      renderPickedFile();
      syncControls();
    }

    function navigateToProject(key, notes) {
      navigating = true;
      persistNewProjectNotes(key, notes);
      if (Overlays && typeof Overlays.closeModal === "function") {
        Overlays.closeModal(true);
      }
      location.href = buildProjectUrl(key, notes);
    }

    async function submitImport() {
      if (busy || createdResult) return;

      setNameError("");
      clearGlobalError();

      const fErr = validateBundleFile(selectedFile);
      if (fErr) {
        showGlobalError({
          tone: "err",
          title: "번들 파일 확인",
          message: fErr,
          hint: "",
          showRefresh: false,
        });
        return;
      }

      const projectName = normalizeStr(nameInput.value || "").trim();
      const nErr = validateProjectName(projectName);
      if (nErr) {
        setNameError(nErr);
        safeFocus(nameInput);
        return;
      }

      busy = true;
      setProgressState({
        visible: true,
        text: "3D 번들 업로드를 시작하는 중…",
        pctText: "0%",
        widthPct: 0,
        indeterminate: false,
      });
      syncControls("업로드 중…");

      try {
        const res = await uploadBundle(selectedFile, {
          name: projectName,
          filename: selectedFile.name,
          canvas_mode: canvasMode,
          crop_pass_guides: !!chkCropGuides.checked,
          include_full: !!(chkIncludeFull && chkIncludeFull.checked),
        }, {
          onProgress: ({ loaded, total, computable, pct }) => {
            if (!modalAlive) return;
            if (computable && pct !== null && pct < 100) {
              setProgressState({
                visible: true,
                text: `3D 번들 업로드 중… (${formatBytes(loaded)} / ${formatBytes(total)})`,
                pctText: `${pct}%`,
                widthPct: pct,
                indeterminate: false,
              });
              syncControls(`업로드 중 ${pct}%…`);
            } else if (!computable) {
              setProgressState({
                visible: true,
                text: `3D 번들 업로드 중… (${formatBytes(loaded)})`,
                pctText: "전송 중",
                widthPct: 100,
                indeterminate: true,
              });
              syncControls("업로드 중…");
            }
          },
          onConverting: () => {
            if (!modalAlive) return;
            setProgressState({
              visible: true,
              text: "서버에서 3D 번들을 변환하는 중…",
              pctText: "변환 중",
              widthPct: 100,
              indeterminate: true,
            });
            syncControls("변환 중…");
          },
        });

        const warnings = normalizeStringList(res.warnings);
        const notes = normalizeStringList(res.notes);
        persistNewProjectNotes(res.key, notes);

        if (!modalAlive) {
          toast(`"${res.name || projectName}" 3D 번들 프로젝트가 생성되었습니다.`, "ok");
          if (Overlays && typeof Overlays.openActiveTab === "function") Overlays.openActiveTab();
          if (Overlays && typeof Overlays.renderProjectsHome === "function") {
            Overlays.renderProjectsHome();
          }
          return;
        }

        busy = false;
        setProgressState({ visible: false });

        if (!warnings.length) {
          toast(`"${res.name || projectName}" 3D 번들 프로젝트를 생성했습니다 — 여는 중…`, "ok");
          navigateToProject(res.key, notes);
          return;
        }

        createdResult = {
          key: res.key,
          name: res.name || projectName,
          crop_count: res.crop_count,
          ref_count: res.ref_count,
          canvas: res.canvas,
          bundle_version: res.bundle_version,
          warnings,
          notes,
        };
        renderWarningsResult(createdResult);
        syncControls();
        safeFocus($("btn-b3d-open-project"));
      } catch (err) {
        if (!modalAlive) return;
        busy = false;
        setProgressState({ visible: false });
        const info = (err && err.classified) || classifyError(err && err.status, err && err.data, !!(err && err.networkLost));
        if (info.clearFullCheck && chkIncludeFull) {
          chkIncludeFull.checked = false;
          if (fullRow) fullRow.classList.add("hidden");
        }
        if (info.field === "name") {
          const combined = info.hint ? `${info.message} (${info.hint})` : info.message;
          setNameError(combined);
          safeFocus(nameInput);
        } else {
          showGlobalError(info);
        }
        syncControls();
      }
    }

    // 이벤트 바인딩 (드롭존 · 이름 입력 · Enter)
    dropZone.addEventListener("dragenter", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!busy && !createdResult) dropZone.classList.add("over");
    });
    dropZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!busy && !createdResult) dropZone.classList.add("over");
    });
    dropZone.addEventListener("dragleave", (e) => {
      e.stopPropagation();
      dropZone.classList.remove("over");
    });
    dropZone.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove("over");
      if (busy || createdResult) return;
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (files.length) applyFile(files[0]);
    });

    nameInput.addEventListener("input", () => {
      nameManuallyEdited = true;
      setNameError("");
    });
    nameInput.addEventListener("keydown", (e) => {
      // Forge sandbox allow-forms 없음: 폼 제출 없이 Enter 키로 실행(한글 IME 조합 중 무시)
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      submitImport();
    });

    renderPickedFile();
    if (selectedFile) {
      const initErr = validateBundleFile(selectedFile);
      if (initErr) {
        showGlobalError({
          tone: "err",
          title: "선택한 번들 파일을 확인해 주세요",
          message: initErr,
          hint: "",
          showRefresh: false,
        });
      }
    }

    const opened = Overlays.openModal({
      title: "3D 번들(.zip)로 새 프로젝트 시작",
      bodyNodes: [rootNode],
      actions: [
        {
          id: "btn-b3d-cancel",
          label: "취소",
          cls: "btn-secondary",
          onClick: () => {
            if (!busy && Overlays && typeof Overlays.closeModal === "function") {
              Overlays.closeModal();
            }
          },
        },
        {
          id: "btn-b3d-submit",
          label: "3D 번들 가져오기",
          cls: "btn-primary",
          disabled: !selectedFile,
          onClick: submitImport,
        },
        {
          id: "btn-b3d-open-project",
          label: "프로젝트 열기",
          cls: "btn-primary hidden",
          onClick: () => {
            if (!busy && createdResult) {
              navigateToProject(createdResult.key, createdResult.notes);
            }
          },
        },
      ],
      canClose: () => !busy,
      onClose: () => {
        modalAlive = false;
        activeModal = null;
        selectedFile = null;
        const hiddenInp = $("hidden-file-3d-bundle");
        if (hiddenInp) hiddenInp.value = "";
        if (createdResult && !navigating) {
          toast(`"${createdResult.name}" 프로젝트가 생성되었습니다 — 프로젝트 목록에서 열 수 있습니다.`);
          if (Overlays && typeof Overlays.openActiveTab === "function") Overlays.openActiveTab();
          if (Overlays && typeof Overlays.renderProjectsHome === "function") {
            Overlays.renderProjectsHome();
          }
        }
      },
    });

    if (!opened) return false;

    activeModal = {
      isBusy: () => busy,
      setFile: (file) => applyFile(file),
    };
    syncControls();
    return true;
  }

  function syncEntryVisibility() {
    const btn = $("btn-home-3d-bundle");
    const on = canBridge3d();
    if (btn) {
      btn.classList.toggle("hidden", !on);
      btn.hidden = !on;
    }
    return on;
  }

  function bindEntryEvents() {
    const btn = $("btn-home-3d-bundle");
    if (btn && !btn.dataset.boundBridge3d) {
      btn.dataset.boundBridge3d = "1";
      btn.addEventListener("click", () => {
        if (!canBridge3d()) return;
        openImportModal(null);
      });
    }
    const hiddenInp = $("hidden-file-3d-bundle");
    if (hiddenInp && !hiddenInp.dataset.boundBridge3d) {
      hiddenInp.dataset.boundBridge3d = "1";
      hiddenInp.addEventListener("change", () => {
        const files = Array.from(hiddenInp.files || []);
        hiddenInp.value = "";
        if (!canBridge3d() || !files.length) return;
        if (activeModal) {
          if (!activeModal.isBusy()) activeModal.setFile(files[0]);
        } else {
          openImportModal(files[0]);
        }
      });
    }
  }

  async function init() {
    if (initialized) {
      syncEntryVisibility();
      return canBridge3d();
    }
    initialized = true;
    // 초기에는 항상 숨김 보장
    const btn = $("btn-home-3d-bundle");
    if (btn) {
      btn.classList.add("hidden");
      btn.hidden = true;
    }
    try {
      if (window.DPEnv && window.DPEnv.ready) {
        await window.DPEnv.ready;
      }
    } catch (_) {
      return false;
    }
    bindEntryEvents();
    return syncEntryVisibility();
  }

  function bootstrap() {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => { init(); }, { once: true });
    } else {
      init();
    }
  }

  bootstrap();

  return {
    MAX_BUNDLE_BYTES,
    canBridge3d,
    canFullEdit,
    formatBytes,
    suggestBundleProjectName,
    validateProjectName,
    validateBundleFile,
    buildImportUrl,
    buildProjectUrl,
    classifyError,
    uploadBundle,
    openImportModal,
    syncEntryVisibility,
    init,
  };
})();
