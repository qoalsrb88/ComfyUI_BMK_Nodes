// BMK Design Patch Studio v2 — Wave 2 묶음 2-B(웹 PSD 재반입 · 다음 라운드 분기 · 라운드 계보 표시).
// 정본: STUDIO_UX_V2_HYBRID_ROUND_SPEC.md §13.2 (#C106) · D766–D785.
// 플래그 caps.v2_psd_reimport === true 일 때만 2-B UI·라우트 노출/호출(OFF 시 0요청·DOM 미노출).
// 단, round_info(R 배지 · parent_changed 비차단 안내 · parent_missing 비활성)는 플래그 무관 표시.
"use strict";

window.DPV2Reimport = (() => {
  const Data = () => window.DPV2Data;
  const Api = () => window.DPV2Api;
  const Store = () => window.DPV2Store;
  const Overlays = () => window.DPV2Overlays;

  const $ = (id) => document.getElementById(id);

  const PSD_EXT_RE = /\.psd$/i;
  const ROUND_UPLOAD_EXT_RE = /\.(psd|psb|png|jpe?g|webp)$/i;
  const ROUND_UPLOAD_ACCEPT = ".psd,.psb,.png,.jpg,.jpeg,.webp";

  // 배너를 사용자가 닫았을 때 같은 부모 상태(parent_key + parent_rev)에서만 접어두고, 부모가 다시 바뀌면 재노출한다.
  let dismissedParentBannerSig = "";
  let parentOpenBusy = false;

  // 테스트에서 페이지 이동을 안전하게 가로챌 수 있도록 훅을 제공한다.
  let customNavigator = null;

  function canReimport() {
    const api = Api();
    return !!(api && typeof api.can === "function" && api.can("v2_psd_reimport"));
  }

  function canFullEdit() {
    const api = Api();
    return !!(api && typeof api.can === "function" && api.can("v2_full_edit"));
  }

  function qs(params) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
    }
    return p.toString();
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 ** 3)).toFixed(2)} GB`;
  }

  function formatInt(n) {
    const num = Number(n);
    return Number.isFinite(num) ? Math.round(num).toLocaleString("ko-KR") : "0";
  }

  function suggestNextRoundName(projectName, roundInfo) {
    const data = Data();
    const raw = String(projectName || "").trim();
    const curRound = roundInfo && Number.isInteger(Number(roundInfo.round)) ? Number(roundInfo.round) : 1;
    let candidate = "";
    const m = raw.match(/^(.*)_r(\d+)$/i);
    if (m && m[1]) {
      const nextNum = Math.max(curRound + 1, Number(m[2]) + 1);
      candidate = `${m[1]}_r${nextNum}`;
    } else if (raw) {
      candidate = `${raw}_r${Math.max(2, curRound + 1)}`;
    } else {
      candidate = "project_r2";
    }
    if (data && typeof data.validateProjectName === "function" && data.validateProjectName(candidate)) {
      const cleanBase = typeof data.suggestProjectName === "function"
        ? data.suggestProjectName(raw || "project")
        : "project";
      candidate = `${cleanBase}_r${Math.max(2, curRound + 1)}`;
    }
    if (candidate.length > 64) {
      const suffix = `_r${Math.max(2, curRound + 1)}`;
      candidate = candidate.slice(0, Math.max(1, 64 - suffix.length)).replace(/[_.-]+$/g, "") + suffix;
    }
    if (data && typeof data.validateProjectName === "function" && data.validateProjectName(candidate)) {
      return `project_r${Math.max(2, curRound + 1)}`;
    }
    return candidate;
  }

  function persistRoundNotes(key, notes) {
    if (!key) return [];
    const clean = Array.isArray(notes) ? notes.filter((x) => typeof x === "string" && x.trim()) : [];
    if (!clean.length) return clean;
    try {
      window.sessionStorage.setItem("bmk-dp-new:" + key, JSON.stringify(clean));
    } catch (_) { /* 저장소 차단 시 무시 */ }
    return clean;
  }

  function navigateToProject(key, notes = []) {
    if (!key) return;
    const cleanNotes = persistRoundNotes(key, notes);
    const u = new URL(location.href);
    u.searchParams.set("root", String(key));
    u.searchParams.set("ui", "v2");
    if (cleanNotes.length) u.searchParams.set("new", "1");
    else u.searchParams.delete("new");
    const targetUrl = u.pathname + u.search;
    if (typeof customNavigator === "function") {
      customNavigator(targetUrl, { key: String(key), notes: cleanNotes });
      return;
    }
    location.href = targetUrl;
  }

  // ── 1. XHR 업로드 세션 복구(D785 · env.js 무변경) & 2-B API 클라이언트 ──
  // env.js 의 401/409/403 복구·차단 로직은 window.fetch 래퍼에 설치돼 있다.
  // XHR 대용량 업로드가 세션 오류를 받으면 무부작용 GET probe 를 window.fetch 로 1회 호출해
  // env.js 의 recoverSession() · block() 경로를 그대로 구동하고, 변경 요청은 자동 재전송하지 않는다.
  async function handleXhrAuthFailure(status, data, root) {
    const reason = (data && typeof data.reason === "string") ? data.reason : "";
    const env = window.DPEnv;
    const api = Api();
    const out = {
      status,
      reason,
      handled: false,
      recovered: false,
      sessionChanged: status === 409 && reason === "session_changed",
      noAccess: status === 403 && reason === "no_access",
      message: (data && typeof data.error === "string" && data.error) || `인증 오류가 발생했습니다 (HTTP ${status})`,
    };

    if (!(status === 401 && (reason === "no_session" || reason === "forge_auth"))
        && !(status === 409 && reason === "session_changed")
        && !(status === 403 && reason === "no_access")) {
      return out;
    }
    out.handled = true;

    // 401 forge_auth 는 부모 토큰 갱신 요청(DPEnv.requestToken)이 직접 대응한다.
    if (status === 401 && reason === "forge_auth") {
      if (env && typeof env.requestToken === "function") {
        try {
          const ok = await env.requestToken();
          if (ok) {
            out.recovered = true;
            out.message = "세션 인증을 다시 확인했습니다 — 파일 재선택 없이 [업로드 다시 시도]를 눌러 주세요.";
            return out;
          }
        } catch (_) { /* 아래 폴백 안내 유지 */ }
      }
      out.message = (data && data.error) || "인증이 만료되었습니다 — 잠시 뒤 [업로드 다시 시도]를 눌러 주세요.";
      return out;
    }

    // 401 no_session / 409 session_changed / 403 no_access:
    // 무부작용 GET 요청을 window.fetch 로 보내 env.js 의 recoverSession() / block() 을 구동한다.
    if (env && env.serverMode && api && typeof api.apiUrl === "function" && typeof window.fetch === "function") {
      const probePath = root ? ("psd/reimport/exports?" + qs({ root })) : "projects";
      const probeUrl = api.apiUrl(probePath);
      if (probeUrl) {
        try {
          const res = await window.fetch(probeUrl, { cache: "no-store" });
          if (status === 401 && reason === "no_session" && res && res.ok) {
            out.recovered = true;
            out.message = "세션을 다시 연결했습니다 — 파일 재선택 없이 [업로드 다시 시도]를 눌러 주세요.";
            return out;
          }
        } catch (_) { /* 차단막 또는 네트워크 오류 — 모달에도 안내 유지 */ }
      }
    }

    if (status === 401 && reason === "no_session" && !out.recovered && env && env.forge && typeof env.requestToken === "function") {
      try {
        const ok = await env.requestToken();
        if (ok) {
          out.recovered = true;
          out.message = "세션을 다시 연결했습니다 — 파일 재선택 없이 [업로드 다시 시도]를 눌러 주세요.";
          return out;
        }
      } catch (_) {}
    }

    if (out.sessionChanged) {
      out.message = (data && data.error) || "다른 계정으로 바뀌었습니다 — Forge에서 디자인 패치 스튜디오를 다시 열어 주세요.";
    } else if (out.noAccess) {
      out.message = (data && data.error) || "이 서비스에 접근할 권한이 없습니다.";
    }
    return out;
  }

  function xhrUploadOctetStream(relPath, file, { onProgress = null, root = "" } = {}) {
    const api = Api();
    const url = api && typeof api.apiUrl === "function" ? api.apiUrl(relPath) : null;
    if (!url) {
      return {
        abort: () => {},
        promise: Promise.reject(Object.assign(new Error("허용되지 않은 주소입니다"), { status: 0, reason: "bad_url" })),
      };
    }
    if (typeof window.XMLHttpRequest !== "function") {
      return {
        abort: () => {},
        promise: Promise.reject(Object.assign(new Error("이 환경에서는 XHR 업로드를 사용할 수 없습니다."), { status: 0, reason: "no_xhr" })),
      };
    }

    const xhr = new window.XMLHttpRequest();
    let aborted = false;
    let settled = false;

    const promise = new Promise((resolve, reject) => {
      const doneResolve = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const doneReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      xhr.open("POST", url, true);
      try { xhr.withCredentials = true; } catch (_) {}
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-DesignPatch-Request", "1");
      const env = window.DPEnv;
      if (env && env.account && env.account.tag) {
        xhr.setRequestHeader("X-DesignPatch-Account", String(env.account.tag));
      }

      if (xhr.upload) {
        xhr.upload.onprogress = (ev) => {
          if (aborted || typeof onProgress !== "function") return;
          const total = (ev && ev.lengthComputable && ev.total > 0)
            ? ev.total
            : (file && typeof file.size === "number" ? file.size : 0);
          const loaded = ev && typeof ev.loaded === "number" ? ev.loaded : 0;
          const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          onProgress({ loaded, total, pct, phase: "uploading" });
        };
        xhr.upload.onload = () => {
          if (aborted || typeof onProgress !== "function") return;
          const total = file && typeof file.size === "number" ? file.size : 0;
          onProgress({ loaded: total, total, pct: 100, phase: "processing" });
        };
      }

      xhr.onabort = () => {
        aborted = true;
        doneReject(Object.assign(new Error("업로드를 취소했습니다."), { aborted: true, status: 0, reason: "aborted" }));
      };

      xhr.onerror = () => {
        if (aborted) {
          doneReject(Object.assign(new Error("업로드를 취소했습니다."), { aborted: true, status: 0, reason: "aborted" }));
          return;
        }
        doneReject(Object.assign(new Error("네트워크 오류로 업로드를 완료하지 못했습니다 — 잠시 후 다시 시도해 주세요."), {
          status: 0,
          reason: "network",
        }));
      };

      xhr.onload = async () => {
        const status = Number(xhr.status) || 0;
        let data = null;
        try {
          data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch (_) {
          data = { error: `응답을 읽을 수 없습니다 (HTTP ${status})`, unreadable: true };
        }
        if (status >= 200 && status < 300 && data && !data.unreadable) {
          doneResolve(data);
          return;
        }

        const reason = (data && typeof data.reason === "string") ? data.reason : "";
        const isAuthErr = (status === 401 && (reason === "no_session" || reason === "forge_auth"))
          || (status === 409 && reason === "session_changed")
          || (status === 403 && reason === "no_access");

        if (isAuthErr) {
          const authInfo = await handleXhrAuthFailure(status, data, root);
          doneReject(Object.assign(new Error(authInfo.message || (data && data.error) || `HTTP ${status}`), {
            status,
            reason,
            data,
            authError: true,
            authInfo,
          }));
          return;
        }

        const msg = (data && typeof data.error === "string" && data.error) || `요청 실패 (HTTP ${status})`;
        doneReject(Object.assign(new Error(msg), { status, reason, data }));
      };

      try {
        xhr.send(file);
      } catch (err) {
        doneReject(Object.assign(new Error((err && err.message) || "파일 전송을 시작하지 못했습니다."), {
          status: 0,
          reason: "send_failed",
        }));
      }
    });

    return {
      promise,
      abort: () => {
        if (aborted || settled) return;
        aborted = true;
        try { xhr.abort(); } catch (_) {}
      },
    };
  }

  async function fetchJsonPost(relPath, body) {
    const api = Api();
    const url = api && typeof api.apiUrl === "function" ? api.apiUrl(relPath) : null;
    if (!url) throw new Error("허용되지 않은 주소입니다");
    const res = await window.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    let data;
    try { data = await res.json(); }
    catch (_) { data = { error: `응답을 읽을 수 없습니다 (HTTP ${res.status})`, unreadable: true }; }
    if (!res.ok || data.unreadable) {
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), {
        status: res.status,
        reason: (data && typeof data.reason === "string") ? data.reason : "",
        data,
      });
    }
    return data;
  }

  async function fetchJsonGet(relPath) {
    const api = Api();
    const url = api && typeof api.apiUrl === "function" ? api.apiUrl(relPath) : null;
    if (!url) throw new Error("허용되지 않은 주소입니다");
    const res = await window.fetch(url, { cache: "no-store" });
    let data;
    try { data = await res.json(); }
    catch (_) { data = { error: `응답을 읽을 수 없습니다 (HTTP ${res.status})`, unreadable: true }; }
    if (!res.ok || data.unreadable) {
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), {
        status: res.status,
        reason: (data && typeof data.reason === "string") ? data.reason : "",
        data,
      });
    }
    return data;
  }

  async function reimportExports(root) {
    if (!canReimport()) {
      return { ok: false, unsupported: true, exports: [] };
    }
    return fetchJsonGet("psd/reimport/exports?" + qs({ root }));
  }

  function reimportPreviewXhr(root, file, { exportHash = "", onProgress = null } = {}) {
    if (!canReimport()) {
      return {
        abort: () => {},
        promise: Promise.resolve({ ok: false, unsupported: true, error: "웹 PSD 재반입 기능이 꺼져 있습니다." }),
      };
    }
    const query = { root, filename: file && file.name ? file.name : "upload.psd" };
    if (exportHash) query.export_hash = exportHash;
    return xhrUploadOctetStream("psd/reimport/preview?" + qs(query), file, { onProgress, root });
  }

  async function reimportApply(root, token, seen) {
    if (!canReimport()) {
      return { ok: false, unsupported: true, error: "웹 PSD 재반입 기능이 꺼져 있습니다." };
    }
    return fetchJsonPost("psd/reimport/apply", { root, token, seen });
  }

  async function reimportCancel(root, token) {
    if (!canReimport() || !root || !token) return { ok: true };
    return fetchJsonPost("psd/reimport/cancel", { root, token });
  }

  async function createRoundComposite(root, opts = {}) {
    if (!canReimport()) {
      return { ok: false, unsupported: true, error: "다음 라운드 분기 기능이 꺼져 있습니다." };
    }
    const payload = {
      root: String(root || ""),
      name: String(opts.name || "").trim(),
      source_type: "composite",
      inherit_refs: opts.inherit_refs !== false,
      inherit_sheets: opts.inherit_sheets !== false,
      inherit_style: opts.inherit_style !== false,
      inherit_settings: opts.inherit_settings !== false,
      auto_full: canFullEdit() ? !!opts.auto_full : false,
    };
    if (opts.ack_pending === true) payload.ack_pending = true;
    return fetchJsonPost("projects/round", payload);
  }

  function createRoundUploadXhr(root, file, opts = {}, onProgress = null) {
    if (!canReimport()) {
      return {
        abort: () => {},
        promise: Promise.resolve({ ok: false, unsupported: true, error: "다음 라운드 분기 기능이 꺼져 있습니다." }),
      };
    }
    const query = {
      root: String(root || ""),
      name: String(opts.name || "").trim(),
      filename: file && file.name ? file.name : "round_upload.psd",
      source_type: "upload",
      inherit_refs: opts.inherit_refs !== false ? "1" : "0",
      inherit_sheets: opts.inherit_sheets !== false ? "1" : "0",
      inherit_style: opts.inherit_style !== false ? "1" : "0",
      inherit_settings: opts.inherit_settings !== false ? "1" : "0",
      auto_full: (canFullEdit() && !!opts.auto_full) ? "1" : "0",
    };
    return xhrUploadOctetStream("projects/round?" + qs(query), file, { onProgress, root });
  }

  // ── 2. 분기·이동 전 현재 프로젝트 미저장 편집 보호 가드 (D782 · §13.2 6번 · Codex #A16-1/#2/#4) ──
  function inspectParentUnsavedEdits() {
    const store = Store();
    const insp = window.DPV2Inspector;
    if (!store || !store.state) {
      return {
        any: false,
        maskDirty: false,
        maskSaving: false,
        dirtySpecPatches: [],
        styleDirty: false,
        styleBusy: false,
        layoutPending: false,
        refPending: false,
      };
    }
    const ms = store.state.mask;
    const maskDirty = !!(ms && ms.dirty);
    const maskSaving = !!(ms && ms.saving);
    const patches = typeof store.getPatches === "function" ? store.getPatches() : [];
    const dirtySpecPatches = patches.filter((p) => p && p.meta && (p.meta.dirtySpec || p.meta.rawDirty));
    const styleDirty = !!(insp && typeof insp.hasUnsavedProjectStyleDraft === "function" && insp.hasUnsavedProjectStyleDraft());
    const styleBusy = !!(typeof store.isProjectStyleBusy === "function" && store.isProjectStyleBusy());
    const layoutPending = typeof store.hasPendingLayoutWrite === "function" ? !!store.hasPendingLayoutWrite() : false;
    const refPending = typeof store.hasActiveRefWrite === "function" ? !!store.hasActiveRefWrite() : false;
    return {
      any: maskDirty || maskSaving || dirtySpecPatches.length > 0 || styleDirty || styleBusy || layoutPending || refPending,
      maskDirty,
      maskSaving,
      dirtySpecPatches,
      styleDirty,
      styleBusy,
      layoutPending,
      refPending,
    };
  }

  async function guardParentUnsavedEdits(opts = {}) {
    const store = Store();
    const data = Data();
    const insp = window.DPV2Inspector;
    const isNav = opts && opts.mode === "navigate";
    const actionWord = isNav ? "이동" : "분기";
    const stayMsg = isNav ? "현재 라운드에 머무릅니다" : "부모 프로젝트에 머무릅니다";
    // Codex #A16-4: 확인창을 열기 전에 현재 진행 중인 레이아웃·레퍼런스 쓰기 메타를 캡처해 대기 중 실패까지 놓치지 않는다
    const preLayoutWrites = (store && typeof store.captureActiveLayoutWrites === "function")
      ? store.captureActiveLayoutWrites()
      : [];
    const preRefWrites = (store && typeof store.captureActiveRefWrites === "function")
      ? store.captureActiveRefWrites()
      : [];
    const st = inspectParentUnsavedEdits();
    if (!st.any) return { proceed: true, saved: false };

    const lines = ["현재 프로젝트에 아직 서버에 반영되지 않은 편집이 있습니다:"];
    if (st.maskDirty || st.maskSaving) lines.push("• 미저장 마스크 브러시 획");
    if (st.dirtySpecPatches.length > 0) lines.push(`• 미저장 지시문 / 원문 프롬프트 (${st.dirtySpecPatches.length}개 영역)`);
    if (st.styleDirty || st.styleBusy) lines.push("• 미저장 프로젝트 화풍 편집");
    if (st.layoutPending) lines.push("• 서버에 저장 중인 영역(레이아웃) 변경");
    if (st.refPending) lines.push("• 서버에 저장 중인 레퍼런스 변경");
    lines.push("");
    lines.push(isNav
      ? "그대로 이전 라운드로 이동하면 미저장 편집이 유실될 수 있습니다."
      : "그대로 분기하면 미저장 편집이 합성본에 반영되지 않거나 화면 이동 시 유실될 수 있습니다.");

    const choice = (data && typeof data.askDialogChoice === "function")
      ? await data.askDialogChoice(lines, [
        { id: "save", label: `저장 후 ${actionWord}`, primary: true },
        { id: "discard", label: `저장하지 않고 ${actionWord}`, danger: true },
        { id: "cancel", label: "취소" },
      ], { title: "미저장 편집 확인", cancelId: "cancel", focusId: "save" })
      : "cancel";

    if (choice === "cancel") return { proceed: false, cancelled: true };
    if (choice === "discard") return { proceed: true, discarded: true };

    // "save" 선택: 레이아웃·레퍼런스 쓰기 성공 확인 → 미저장 화풍 저장 → 미저장 마스크 저장 → 미저장 스펙 저장
    // 하나라도 실패·409·충돌이면 즉시 중단하고 현재 프로젝트에 머무른다(D782 · Codex #A16-2/#4).
    if (store && typeof store.awaitLayoutWrites === "function") {
      const layRes = await store.awaitLayoutWrites({ preCaptured: preLayoutWrites, returnDetail: true });
      if (layRes && layRes.failed) {
        if (typeof store.toast === "function") {
          store.toast(`영역(레이아웃) 변경을 저장하지 못해 ${stayMsg}: ${layRes.error || "저장 실패"}`, "err");
        }
        return { proceed: false, saveFailed: true };
      }
    }
    const needRefCheck = preRefWrites.length > 0
      || (store && typeof store.hasActiveRefWrite === "function" && store.hasActiveRefWrite());
    if (needRefCheck && store && typeof store.ensureFreshRefsAfterWrite === "function") {
      const refRes = await store.ensureFreshRefsAfterWrite({ preCapturedWrites: preRefWrites, returnDetail: true });
      const refOk = (typeof refRes === "object" && refRes !== null) ? !!refRes.ok : !!refRes;
      if (!refOk) {
        if (typeof store.toast === "function") {
          store.toast(
            refRes && refRes.writeFailed
              ? `레퍼런스 변경을 서버에 반영하지 못해 ${stayMsg} — 확인 후 다시 시도해 주세요.`
              : `최신 레퍼런스 상태를 확인하지 못해 ${stayMsg} — 잠시 후 다시 시도해 주세요.`,
            "err"
          );
        }
        return { proceed: false, saveFailed: true };
      }
    }

    if (store && typeof store.isProjectStyleBusy === "function" && store.isProjectStyleBusy()) {
      if (typeof store.toast === "function") {
        store.toast(`프로젝트 화풍 작업이 진행 중이어서 ${stayMsg} — 끝난 뒤 다시 시도해 주세요.`, "err");
      }
      return { proceed: false, saveFailed: true };
    }
    if (insp && typeof insp.hasUnsavedProjectStyleDraft === "function" && insp.hasUnsavedProjectStyleDraft()) {
      if (typeof insp.saveStyleFromEditor !== "function") {
        if (typeof store.toast === "function") {
          store.toast(`미저장 프로젝트 화풍을 저장할 수 없어 ${stayMsg}.`, "err");
        }
        return { proceed: false, saveFailed: true };
      }
      const styleRes = await insp.saveStyleFromEditor();
      if (!styleRes || !styleRes.ok || insp.hasUnsavedProjectStyleDraft()) {
        if (typeof store.toast === "function") {
          store.toast(`미저장 프로젝트 화풍을 저장하지 못해 ${stayMsg} — 확인 후 다시 시도해 주세요.`, "err");
        }
        return { proceed: false, saveFailed: true };
      }
    }

    const curMask = store && store.state ? store.state.mask : null;
    if (curMask && (curMask.dirty || curMask.saving)) {
      if (curMask.saving) {
        if (store && typeof store.toast === "function") {
          store.toast("마스크를 저장하는 중입니다 — 저장이 끝난 뒤 다시 시도해 주세요.", "err");
        }
        return { proceed: false, saveFailed: true };
      }
      const maskRes = await store.saveMaskSession(curMask);
      if (!maskRes || maskRes.conflict || maskRes.tooLarge || maskRes.ok === false || curMask.dirty) {
        if (store && typeof store.toast === "function") {
          store.toast(`미저장 마스크를 저장하지 못해 ${stayMsg} — 확인 후 다시 시도해 주세요.`, "err");
        }
        return { proceed: false, saveFailed: true };
      }
    }

    const latestPatches = (store && typeof store.getPatches === "function" ? store.getPatches() : [])
      .filter((p) => p && p.meta && (p.meta.dirtySpec || p.meta.rawDirty));
    for (const patch of latestPatches) {
      try {
        const res = await store.savePatchSpec(patch, { includeRaw: !!patch.meta.rawDirty });
        if (!res || res.ok === false || res.conflict || res.stale || res.unsupported) {
          const msg = (res && (res.error || res.reason)) || `'${patch.name}' 지시문 저장 실패`;
          if (store && typeof store.toast === "function") {
            store.toast(`미저장 지시문 저장 실패(${msg}) — ${stayMsg}.`, "err");
          }
          return { proceed: false, saveFailed: true };
        }
      } catch (err) {
        const msg = (err && (err.userMessage || err.message)) || "저장 실패";
        if (store && typeof store.toast === "function") {
          store.toast(`미저장 지시문 저장 실패(${msg}) — ${stayMsg}.`, "err");
        }
        return { proceed: false, saveFailed: true };
      }
    }

    return { proceed: true, saved: true };
  }

  // ── 3. 라운드 계보 표시(작업 화면 톱바 배지 · 비차단 배너 · 프로젝트 홈 태그 — 플래그 무관) ──
  async function openParentRound(roundInfo) {
    if (!roundInfo || roundInfo.parent_missing || !roundInfo.parent_key || parentOpenBusy) return;
    const api = Api();
    const store = Store();
    const startRoot = store && store.state ? store.state.root : "";
    parentOpenBusy = true;
    syncRoundChrome();
    try {
      // Codex #A16-1: 이전 라운드로 이동하기 전 현재 라운드의 미저장 편집(마스크·지시문·화풍·레이아웃·레퍼런스)을 확인·보호한다
      const guardRes = await guardParentUnsavedEdits({ mode: "navigate" });
      if (!guardRes || !guardRes.proceed) return;
      if (store && store.state && store.state.root !== startRoot) return;
      const r = await api.openProject(roundInfo.parent_key);
      const key = (r && r.key) || roundInfo.parent_key;
      navigateToProject(key, []);
    } catch (err) {
      const msg = (err && err.message) || "이전 라운드를 열 수 없습니다.";
      if (store && typeof store.toast === "function") {
        store.toast(`이전 라운드를 열 수 없습니다: ${msg}`, "err");
      }
    } finally {
      parentOpenBusy = false;
      syncRoundChrome();
    }
  }

  function buildRoundTooltip(ri) {
    if (!ri || typeof ri !== "object") return "";
    const parts = [`R${ri.round || 2}`];
    if (ri.parent_name) parts.push(`이전 라운드: ${ri.parent_name}`);
    parts.push(ri.source_type === "upload" ? "그림 업로드 분기" : "합성본 분기");
    if (ri.created_at) parts.push(String(ri.created_at));
    if (ri.parent_missing) parts.push("이전 라운드 폴더 없음");
    else if (ri.parent_changed) parts.push("이전 라운드가 분기 뒤 변경됨");
    return parts.join(" · ");
  }

  function buildHomeRoundBadge(roundInfo) {
    if (!roundInfo || typeof roundInfo !== "object" || !roundInfo.round) return null;
    const data = Data();
    if (!data || typeof data.el !== "function") return null;
    const label = roundInfo.parent_name
      ? `R${roundInfo.round} · ${roundInfo.parent_name}`
      : `R${roundInfo.round}`;
    const cls = [
      "proj-round-badge",
      roundInfo.parent_changed ? "is-changed" : "",
      roundInfo.parent_missing ? "is-missing" : "",
    ].filter(Boolean).join(" ");
    return data.el("span", {
      className: cls,
      text: label,
      title: buildRoundTooltip(roundInfo),
    });
  }

  function syncTopbarReimportButton() {
    const data = Data();
    const exportBtn = $("btn-export-psd");
    let btn = $("btn-psd-reimport");
    if (!canReimport()) {
      if (btn) btn.remove();
      return;
    }
    if (!btn && exportBtn && exportBtn.parentNode && data && typeof data.el === "function") {
      btn = data.el("button", {
        type: "button",
        id: "btn-psd-reimport",
        className: "btn-secondary-sm reimport-topbar-btn",
        text: "재반입 · 다음 라운드",
        title: "포토샵 마스크 재반입 및 다음 라운드 분기 (무료)",
        onClick: () => openReimportModal({ initialTab: "sync_masks" }),
      });
      exportBtn.parentNode.insertBefore(btn, exportBtn);
    }
    if (btn) {
      const store = Store();
      const hasRoot = !!(store && store.state && store.state.root);
      btn.disabled = !hasRoot;
    }
  }

  function syncRoundChrome() {
    syncTopbarReimportButton();

    const data = Data();
    const store = Store();
    const S = store && store.state ? store.state.S : null;
    const ri = (S && S.round_info && typeof S.round_info === "object" && S.round_info.round) ? S.round_info : null;

    // 1) 프로젝트 제목 옆 R{round} 배지 + [이전 라운드 열기] 버튼 (플래그 무관)
    const nameEl = $("project-name-label");
    let badge = $("round-badge");
    let parentBtn = $("btn-open-parent-round");

    if (!ri) {
      if (badge) badge.remove();
      if (parentBtn) parentBtn.remove();
    } else if (nameEl && nameEl.parentNode && data && typeof data.el === "function") {
      if (!badge) {
        badge = data.el("span", { id: "round-badge", className: "round-lineage-badge" });
        nameEl.parentNode.insertBefore(badge, nameEl.nextSibling);
      }
      badge.textContent = `R${ri.round}`;
      badge.title = buildRoundTooltip(ri);
      badge.classList.toggle("is-changed", !!ri.parent_changed);
      badge.classList.toggle("is-missing", !!ri.parent_missing);

      if (!parentBtn) {
        parentBtn = data.el("button", {
          type: "button",
          id: "btn-open-parent-round",
          className: "mini-btn round-parent-btn",
          text: "이전 라운드 열기",
          onClick: () => {
            const latestS = Store() && Store().state ? Store().state.S : null;
            if (latestS && latestS.round_info) openParentRound(latestS.round_info);
          },
        });
        nameEl.parentNode.insertBefore(parentBtn, badge.nextSibling);
      }
      const missing = !!(ri.parent_missing || !ri.parent_key);
      parentBtn.disabled = missing || parentOpenBusy;
      parentBtn.textContent = parentOpenBusy ? "여는 중…" : "이전 라운드 열기";
      parentBtn.title = missing
        ? "이전 라운드 프로젝트 폴더를 찾을 수 없습니다"
        : `이전 라운드 '${ri.parent_name || ri.parent_key}' 열기`;
    }

    // 2) parent_changed 상단 비차단 안내 배너 (플래그 무관 · unchanged 폴링 라이브 갱신 대응)
    const bannerSig = ri && ri.parent_changed
      ? `${ri.parent_key || ""}:${ri.parent_rev ?? ""}:${ri.parent_changed}:${ri.parent_missing}`
      : "";
    let banner = $("round-parent-banner");
    const showBanner = !!(ri && ri.parent_changed && dismissedParentBannerSig !== bannerSig);

    if (!showBanner) {
      if (banner) banner.remove();
      return;
    }

    const notesBanner = $("studio-notes-banner");
    const host = notesBanner ? notesBanner.parentNode : $("studio-view");
    if (!banner && host && data && typeof data.el === "function") {
      banner = data.el("div", {
        id: "round-parent-banner",
        className: "round-parent-banner",
        role: "status",
        "aria-live": "polite",
      });
      if (notesBanner && notesBanner.nextSibling) {
        host.insertBefore(banner, notesBanner.nextSibling);
      } else {
        const ws = $("workspace");
        if (ws && ws.parentNode === host) host.insertBefore(banner, ws);
        else host.append(banner);
      }
    }
    if (!banner || !data || typeof data.el !== "function") return;

    const parentLabel = ri.parent_name || "이전 라운드";
    const msg = ri.source_type === "upload"
      ? `이전 라운드 '${parentLabel}'이(가) 분기 뒤 수정되었습니다 — 이 라운드의 작업은 바뀌지 않습니다.`
      : `이전 라운드 '${parentLabel}'의 합성본이 분기 뒤 바뀌었습니다 — 이 라운드의 작업은 바뀌지 않습니다.`;
    const missing = !!(ri.parent_missing || !ri.parent_key);

    banner.innerHTML = "";
    banner.append(
      data.el("div", { className: "round-parent-banner-copy" },
        data.el("span", { className: "round-banner-pill", text: `R${ri.round}` }),
        data.el("span", { id: "round-parent-banner-text", text: msg }),
      ),
      data.el("div", { className: "round-parent-banner-actions" },
        data.el("button", {
          type: "button",
          id: "btn-banner-open-parent",
          className: "mini-btn warn-outline",
          text: parentOpenBusy ? "여는 중…" : "이전 라운드 열기",
          disabled: missing || parentOpenBusy,
          title: missing ? "이전 라운드 프로젝트 폴더를 찾을 수 없습니다" : `이전 라운드 '${parentLabel}' 열기`,
          onClick: () => openParentRound(ri),
        }),
        data.el("button", {
          type: "button",
          id: "btn-round-banner-close",
          className: "icon-btn studio-notes-close",
          title: "안내 닫기",
          text: "×",
          onClick: () => {
            dismissedParentBannerSig = bannerSig;
            syncRoundChrome();
          },
        }),
      ),
    );
  }

  // ── 4. [+ 전체 편집] 2선택 모달 (v2_psd_reimport && v2_full_edit 동시 ON · 로컬 ★ ≥ 1) ──
  function openFullEditChoiceModal({ localPickedCount = 0, onAddCurrent = null } = {}) {
    if (!canFullEdit() || !canReimport()) return false;
    const data = Data();
    const store = Store();
    const overlays = Overlays();
    if (!data || !overlays || typeof overlays.openModal !== "function") return false;

    const S = store && store.state ? store.state.S : null;
    const projName = (S && (S.title || S.project)) || "현재 프로젝트";
    const nextName = suggestNextRoundName(S && S.project ? S.project : projName, S && S.round_info);

    const tip = data.el("div", {
      className: "reimport-tip-banner",
      text: `현재 프로젝트 '${projName}'에 채택된 로컬 ★ 패치가 ${localPickedCount}개 있습니다. 전체 편집은 순환 참조를 막기 위해 항상 불변 원본(Base)을 입력으로 씁니다.`,
    });

    const cardNextRound = data.el("button", {
      type: "button",
      id: "btn-full-choice-next-round",
      className: "full-choice-card recommended",
      onClick: () => {
        overlays.closeModal(true);
        openReimportModal({ initialTab: "new_round", autoFull: true, sourceType: "composite" });
      },
    },
      data.el("div", { className: "full-choice-head" },
        data.el("strong", { text: "다음 라운드로 열고 전체 편집 추가" }),
        data.el("span", { className: "full-choice-pill recommended", text: "★ 권장 · 합성본 0MB" }),
      ),
      data.el("p", {
        className: "full-choice-desc",
        text: `현재 ★ 합성본을 새 라운드('${nextName}')의 불변 베이스로 굽고, 000_전체화면 크롭(auto_full)과 레퍼런스·그룹·화풍을 자동 승계해 시작합니다.`,
      }),
    );

    const cardCurrent = data.el("button", {
      type: "button",
      id: "btn-full-choice-current",
      className: "full-choice-card",
      onClick: () => {
        overlays.closeModal(true);
        if (typeof onAddCurrent === "function") onAddCurrent();
      },
    },
      data.el("div", { className: "full-choice-head" },
        data.el("strong", { text: "이 프로젝트에 추가" }),
        data.el("span", { className: "full-choice-pill", text: "현재 원본 Base 기준" }),
      ),
      data.el("p", {
        className: "full-choice-desc",
        text: "현재 프로젝트에 000_전체화면 크롭을 바로 추가합니다. 입력은 원본 Base로 고정되며 기존 로컬 ★ 패치는 포함되지 않습니다.",
      }),
    );

    return overlays.openModal({
      title: "전체 화면 편집 시작 방식 선택",
      bodyNodes: [data.el("div", { className: "full-choice-wrap" }, tip, cardNextRound, cardCurrent)],
      actions: [
        { id: "btn-full-choice-cancel", label: "취소", cls: "btn-secondary", onClick: () => overlays.closeModal() },
      ],
    });
  }

  // ── 5. PSD 재반입 · 다음 라운드 분기 통합 2탭 모달 (caps.v2_psd_reimport === true) ──
  function openReimportModal({ initialTab = "sync_masks", autoFull = false, sourceType = "composite" } = {}) {
    if (!canReimport()) return false;
    const data = Data();
    const store = Store();
    const overlays = Overlays();
    if (!data || !store || !overlays || typeof overlays.openModal !== "function") return false;
    const reqRoot = store.state.root;
    if (!reqRoot) {
      store.toast("먼저 프로젝트를 열어 주세요.", "err");
      return false;
    }

    const S = store.state.S || {};
    const patches = typeof store.getPatches === "function" ? store.getPatches() : [];
    const totalPickedCount = patches.filter((p) => p && p.anyPicked).length;

    let activeTab = initialTab === "new_round" ? "new_round" : "sync_masks";
    let modalClosed = false;
    let confirmingDialog = false;

    // 탭 1 (PS 마스크 재반입) 상태
    const syncState = {
      exportsLoading: false,
      exportsLoaded: false,
      exportsError: "",
      exports: [],
      selectedExportHash: "", // "" = 자동 매칭, 그 외 = export_hash
      ambiguousMode: false,
      file: null, // 선택한 File 객체 메모리 유지(401 복구 · 409 ambiguous_export 후 재선택 없이 재시도)
      uploading: false,
      uploadPhase: "", // "uploading" | "processing"
      uploadPct: 0,
      uploadLoaded: 0,
      uploadTotal: 0,
      activeXhr: null,
      applying: false,
      preview: null, // { token, expires_in, export, changed, skipped, warnings, seen }
      skippedOpen: false,
      errorMsg: "",
      errorReason: "",
      authRecovered: false,
      partialApply: null, // 409 changed 에 imported/failed 동반 시 표시
    };

    // 탭 2 (다음 라운드 분기) 상태
    const roundState = {
      sourceType: sourceType === "upload" ? "upload" : "composite",
      name: suggestNextRoundName(S.project || S.title || "", S.round_info),
      file: null, // upload 모드 선택 File 메모리 유지
      inherit_refs: true,
      inherit_sheets: true,
      inherit_style: true,
      inherit_settings: true,
      auto_full: canFullEdit() ? !!autoFull : false,
      submitting: false,
      uploadPhase: "",
      uploadPct: 0,
      uploadLoaded: 0,
      uploadTotal: 0,
      activeXhr: null,
      nameError: "",
      errorMsg: "",
      errorReason: "",
      authRecovered: false,
    };

    const staleServerTokens = new Set();

    function isBusy() {
      return !!(syncState.uploading || syncState.applying || roundState.submitting || confirmingDialog);
    }

    // Codex #A16-3: 미리보기 결과(token/seen)가 현재 선택한 PSD 파일·Export와 일치할 때만 적용을 허용한다
    function isPreviewMatchingSelection() {
      const pv = syncState.preview;
      if (!pv || !pv.token || !pv.seen || typeof pv.seen !== "object") return false;
      return pv.forFile === syncState.file && pv.forExportHash === syncState.selectedExportHash;
    }

    function cancelStagedTokenIfAny() {
      const tok = syncState.preview && syncState.preview.token;
      if (tok) {
        syncState.preview.token = null;
        syncState.preview.seen = null;
        reimportCancel(reqRoot, tok).catch(() => {});
      }
      if (staleServerTokens.size > 0) {
        const list = [...staleServerTokens];
        staleServerTokens.clear();
        for (const st of list) {
          if (st && st !== tok) reimportCancel(reqRoot, st).catch(() => {});
        }
      }
    }

    const rootWrap = data.el("div", { className: "reimport-modal-wrap", id: "reimport-modal-wrap" });
    const tabBar = data.el("div", { className: "reimport-tab-bar", role: "tablist", "aria-label": "PSD 재반입 및 다음 라운드" });
    const panelHost = data.el("div", { className: "reimport-panel-host", id: "reimport-panel-host" });
    rootWrap.append(tabBar, panelHost);

    // 파일 선택용 숨김 input (form 태그 없음)
    const syncFileInput = data.el("input", {
      type: "file",
      id: "reimport-psd-file-input",
      accept: ".psd",
      className: "hidden",
    });
    const roundFileInput = data.el("input", {
      type: "file",
      id: "round-upload-file-input",
      accept: ROUND_UPLOAD_ACCEPT,
      className: "hidden",
    });
    rootWrap.append(syncFileInput, roundFileInput);

    function syncModalCloseButton() {
      const mClose = $("modal-close");
      if (mClose) mClose.disabled = isBusy();
    }

    function renderFooter() {
      const foot = $("modal-foot");
      if (!foot || modalClosed) return;
      foot.innerHTML = "";
      const addBtn = (opts) => {
        foot.append(data.el("button", {
          type: "button",
          id: opts.id,
          className: opts.cls || "btn-secondary",
          text: opts.label,
          disabled: !!opts.disabled,
          title: opts.title || "",
          onClick: opts.onClick,
        }));
      };

      if (activeTab === "sync_masks") {
        addBtn({
          id: "btn-reimport-close",
          label: "닫기",
          cls: "btn-secondary",
          disabled: isBusy(),
          onClick: () => overlays.closeModal(),
        });
        const pv = syncState.preview;
        const matched = isPreviewMatchingSelection();
        const changedLen = matched && pv && Array.isArray(pv.changed) ? pv.changed.length : 0;
        const canApply = !!(matched && changedLen > 0 && !isBusy());
        addBtn({
          id: "btn-reimport-apply",
          label: syncState.applying
            ? "적용 중…"
            : (changedLen > 0 ? `가져오기 적용 (무료 · ${changedLen}건)` : "가져오기 적용 (무료)"),
          cls: "btn-primary",
          disabled: !canApply,
          title: canApply
            ? "미리 보기에서 확인한 그룹 마스크를 프로젝트에 반영합니다"
            : "변경된 마스크가 있는 미리 보기 후 적용할 수 있습니다",
          onClick: () => runApplySyncMasks(),
        });
      } else {
        addBtn({
          id: "btn-round-close",
          label: "취소",
          cls: "btn-secondary",
          disabled: isBusy(),
          onClick: () => overlays.closeModal(),
        });
        addBtn({
          id: "btn-round-submit",
          label: roundState.submitting ? "다음 라운드 생성 중…" : "다음 라운드 만들기 (무료)",
          cls: "btn-primary",
          disabled: isBusy(),
          onClick: () => runCreateNextRound(false),
        });
      }
      syncModalCloseButton();
    }

    function renderTabs() {
      tabBar.innerHTML = "";
      const tabs = [
        { id: "sync_masks", label: "포토샵 마스크 가져오기" },
        { id: "new_round", label: "다음 라운드 분기" },
      ];
      for (const t of tabs) {
        const on = activeTab === t.id;
        tabBar.append(data.el("button", {
          type: "button",
          id: `reimport-tab-${t.id}`,
          className: "reimport-tab-btn" + (on ? " on" : ""),
          role: "tab",
          "aria-selected": on ? "true" : "false",
          disabled: isBusy(),
          text: t.label,
          onClick: () => {
            if (isBusy() || activeTab === t.id) return;
            activeTab = t.id;
            renderAll();
            if (activeTab === "sync_masks" && !syncState.exportsLoaded && !syncState.exportsLoading) {
              loadExportsList();
            }
          },
        }));
      }
    }

    async function loadExportsList() {
      if (modalClosed || syncState.exportsLoading) return;
      syncState.exportsLoading = true;
      syncState.exportsError = "";
      renderAll();
      try {
        const res = await reimportExports(reqRoot);
        if (modalClosed || store.state.root !== reqRoot) return;
        syncState.exports = Array.isArray(res && res.exports) ? res.exports : [];
        syncState.exportsLoaded = true;
        if (!syncState.ambiguousMode) {
          // 기본 선택 = 최신 Export(있을 때), 기존 선택이 목록에 있으면 유지
          const stillExists = syncState.selectedExportHash
            && syncState.exports.some((e) => e.hash === syncState.selectedExportHash);
          if (!stillExists) {
            syncState.selectedExportHash = syncState.exports.length ? syncState.exports[0].hash : "";
          }
        }
      } catch (err) {
        if (modalClosed) return;
        syncState.exportsError = (err && err.message) || "Export 목록을 불러오지 못했습니다.";
      } finally {
        syncState.exportsLoading = false;
        if (!modalClosed) renderAll();
      }
    }

    function handlePickSyncFile(file) {
      if (!file || isBusy()) return;
      const fname = String(file.name || "");
      if (!PSD_EXT_RE.test(fname)) {
        syncState.errorMsg = "PSD 파일(.psd)만 올릴 수 있습니다 (PSB·일반 그림 파일은 '다음 라운드 분기' 탭을 이용해 주세요).";
        syncState.errorReason = "bad_psd";
        renderAll();
        return;
      }
      // Codex #A16-7: 서버 psd_reimport_max_bytes(최대 2 GiB) 설정을 존중해 클라이언트 1 GiB 고정 차단을 제거하고 서버 413 응답을 따른다.
      // Codex #A16-3: 새 파일을 고르면 이전 PSD 의 미리보기·토큰이 실패 후 잘못 재적용되지 않도록 즉시 분리하고 서버 토큰은 닫기 시 정리한다.
      if (syncState.preview && syncState.preview.token) {
        staleServerTokens.add(syncState.preview.token);
      }
      syncState.preview = null;
      syncState.file = file;
      syncState.errorMsg = "";
      syncState.errorReason = "";
      syncState.authRecovered = false;
      syncState.partialApply = null;
      runPreviewUpload();
    }

    async function runPreviewUpload() {
      if (modalClosed || isBusy() || !syncState.file) return;
      const fileRef = syncState.file;
      const exportHashUsed = syncState.selectedExportHash;
      // 이전 미적용 토큰이 있으면 분리해 보관한다(새 미리 보기가 성공하면 서버가 자동 교체, 실패하면 적용 불가 — Codex #A16-3)
      if (syncState.preview && syncState.preview.token) {
        staleServerTokens.add(syncState.preview.token);
      }
      syncState.preview = null;
      syncState.uploading = true;
      syncState.uploadPhase = "uploading";
      syncState.uploadPct = 0;
      syncState.uploadLoaded = 0;
      syncState.uploadTotal = fileRef.size || 0;
      syncState.errorMsg = "";
      syncState.errorReason = "";
      syncState.authRecovered = false;
      syncState.partialApply = null;
      renderAll();

      const handle = reimportPreviewXhr(reqRoot, fileRef, {
        exportHash: exportHashUsed,
        onProgress: (prog) => {
          if (modalClosed) return;
          syncState.uploadPhase = prog.phase || "uploading";
          syncState.uploadPct = prog.pct || 0;
          syncState.uploadLoaded = prog.loaded || 0;
          syncState.uploadTotal = prog.total || (fileRef ? fileRef.size : 0);
          updateProgressBarDom("sync");
        },
      });
      syncState.activeXhr = handle;
      // Codex #A16-6: XHR 핸들 등록 직후 진행 화면을 다시 그려 업로드 취소 버튼이 즉시 활성화되도록 보장한다
      renderAll();

      try {
        const res = await handle.promise;
        if (modalClosed || store.state.root !== reqRoot) {
          if (res && res.token) reimportCancel(reqRoot, res.token).catch(() => {});
          return;
        }
        staleServerTokens.clear();
        syncState.preview = {
          token: res.token || null,
          expires_in: Number(res.expires_in) || 0,
          export: res.export || null,
          changed: Array.isArray(res.changed) ? res.changed : [],
          skipped: Array.isArray(res.skipped) ? res.skipped : [],
          warnings: Array.isArray(res.warnings) ? res.warnings : [],
          seen: (res.seen && typeof res.seen === "object") ? res.seen : null,
          forFile: fileRef,
          forExportHash: exportHashUsed,
        };
        syncState.ambiguousMode = false;
        syncState.skippedOpen = syncState.preview.changed.length === 0 && syncState.preview.skipped.length > 0;
        if (syncState.preview.changed.length === 0) {
          store.toast("변경된 그룹 마스크가 없습니다 — 건너뛴 항목을 확인해 주세요.");
        }
      } catch (err) {
        if (modalClosed) return;
        if (err && err.aborted) {
          syncState.errorMsg = "업로드를 취소했습니다.";
          syncState.errorReason = "aborted";
        } else if (err && err.authError) {
          syncState.errorMsg = (err.authInfo && err.authInfo.message) || err.message || "세션 인증 오류가 발생했습니다.";
          syncState.errorReason = err.reason || "auth";
          syncState.authRecovered = !!(err.authInfo && err.authInfo.recovered);
        } else if (err && err.status === 409 && err.reason === "ambiguous_export") {
          const candidates = err.data && Array.isArray(err.data.exports) ? err.data.exports : [];
          if (candidates.length) {
            syncState.exports = candidates;
            syncState.exportsLoaded = true;
            syncState.selectedExportHash = candidates[0].hash;
          }
          syncState.ambiguousMode = true;
          syncState.errorMsg = err.message || "어느 Export 의 PSD 인지 자동으로 정할 수 없습니다 — 위 목록에서 Export 를 고른 뒤 다시 올려 주세요.";
          syncState.errorReason = "ambiguous_export";
        } else {
          syncState.errorMsg = (err && err.message) || "PSD 미리 보기에 실패했습니다.";
          syncState.errorReason = (err && err.reason) || "";
        }
      } finally {
        syncState.uploading = false;
        syncState.activeXhr = null;
        if (!modalClosed) renderAll();
      }
    }

    async function runApplySyncMasks() {
      const pv = syncState.preview;
      if (modalClosed || isBusy() || !isPreviewMatchingSelection()) return;
      syncState.applying = true;
      syncState.errorMsg = "";
      syncState.errorReason = "";
      syncState.partialApply = null;
      renderAll();

      try {
        const res = await reimportApply(reqRoot, pv.token, pv.seen);
        if (modalClosed || store.state.root !== reqRoot) return;
        // 적용 완료 — 토큰은 서버가 소비했으므로 닫기 시 cancel 을 부르지 않는다.
        pv.token = null;
        pv.seen = null;
        const imported = Array.isArray(res && res.imported) ? res.imported : [];
        const failed = Array.isArray(res && res.failed) ? res.failed : [];
        const importedKeys = new Set(imported.map((x) => x && x.key).filter(Boolean));

        overlays.closeModal(true);
        await store.refreshAll(true);

        // 열려 있던 마스크 세션이 방금 재반입된 후보이고 미수정 상태면 최신 마스크로 재오픈
        const curMask = store.state.mask;
        if (curMask && importedKeys.has(curMask.key) && !curMask.dirty && typeof store.openMaskSession === "function") {
          store.openMaskSession(curMask.key, { forceReopen: true, onlyIfClean: true }).catch(() => {});
        }

        if (failed.length > 0) {
          store.toast(`PS 마스크 ${imported.length}건 적용 · ${failed.length}건 실패`, "err");
        } else {
          store.toast(`PS 마스크 ${imported.length}건을 적용했습니다 (되돌리기 기록 보존).`, "ok");
        }
      } catch (err) {
        if (modalClosed) return;
        const reason = (err && err.reason) || (err && err.data && err.data.reason) || "";
        if ((err && err.status === 409 && reason === "changed") || (err && err.status === 404 && reason === "token_expired")) {
          // 토큰은 서버에서 만료·삭제됨 — 새로 preview 필요
          pv.token = null;
          pv.seen = null;
          if (err.data && (Array.isArray(err.data.imported) || Array.isArray(err.data.failed))) {
            syncState.partialApply = {
              imported: Array.isArray(err.data.imported) ? err.data.imported : [],
              failed: Array.isArray(err.data.failed) ? err.data.failed : [],
            };
            store.refreshAll(true).catch(() => {});
          }
        }
        syncState.errorMsg = (err && err.message) || "PS 마스크 적용에 실패했습니다.";
        syncState.errorReason = reason;
      } finally {
        syncState.applying = false;
        if (!modalClosed) renderAll();
      }
    }

    function handlePickRoundFile(file) {
      if (!file || isBusy()) return;
      const fname = String(file.name || "");
      if (!ROUND_UPLOAD_EXT_RE.test(fname)) {
        roundState.errorMsg = "PSD·PSB·PNG·JPG·WEBP 파일만 올릴 수 있습니다.";
        roundState.errorReason = "bad_request";
        renderAll();
        return;
      }
      // Codex #A16-7: 서버 업로드 상한(기본 1 GiB · 최대 2 GiB)을 존중해 클라이언트 고정 차단을 두지 않고 서버 413 응답을 사용한다
      roundState.file = file;
      roundState.errorMsg = "";
      roundState.errorReason = "";
      roundState.authRecovered = false;
      renderAll();
    }

    async function runCreateNextRound(ackPending = false) {
      if (modalClosed || isBusy()) return;
      const cleanName = String(roundState.name || "").trim();
      const nameErr = typeof data.validateProjectName === "function" ? data.validateProjectName(cleanName) : "";
      if (nameErr) {
        roundState.nameError = nameErr;
        roundState.errorMsg = "";
        renderAll();
        const inp = $("round-name-input");
        if (inp && typeof inp.focus === "function") inp.focus();
        return;
      }
      if (roundState.sourceType === "upload" && !roundState.file) {
        roundState.errorMsg = "다음 라운드 베이스로 사용할 PSD 또는 이미지 파일을 먼저 선택해 주세요.";
        roundState.errorReason = "bad_request";
        renderAll();
        return;
      }

      roundState.nameError = "";
      roundState.errorMsg = "";
      roundState.errorReason = "";
      roundState.authRecovered = false;

      // 최초 제출 시 부모 미저장 편집 확인 (ackPending 재호출 때는 이미 확인 완료)
      if (!ackPending) {
        confirmingDialog = true;
        renderAll();
        let guardRes;
        try {
          guardRes = await guardParentUnsavedEdits();
        } finally {
          confirmingDialog = false;
        }
        if (modalClosed || store.state.root !== reqRoot) return;
        if (!guardRes || !guardRes.proceed) {
          renderAll();
          return;
        }
      }

      roundState.submitting = true;
      roundState.uploadPhase = roundState.sourceType === "upload" ? "uploading" : "processing";
      roundState.uploadPct = 0;
      roundState.uploadLoaded = 0;
      roundState.uploadTotal = roundState.file ? (roundState.file.size || 0) : 0;
      renderAll();

      const opts = {
        name: cleanName,
        inherit_refs: roundState.inherit_refs,
        inherit_sheets: roundState.inherit_sheets,
        inherit_style: roundState.inherit_style,
        inherit_settings: roundState.inherit_settings,
        auto_full: canFullEdit() ? roundState.auto_full : false,
        ack_pending: !!ackPending,
      };

      try {
        let res;
        if (roundState.sourceType === "composite") {
          res = await createRoundComposite(reqRoot, opts);
        } else {
          const handle = createRoundUploadXhr(reqRoot, roundState.file, opts, (prog) => {
            if (modalClosed) return;
            roundState.uploadPhase = prog.phase || "uploading";
            roundState.uploadPct = prog.pct || 0;
            roundState.uploadLoaded = prog.loaded || 0;
            roundState.uploadTotal = prog.total || (roundState.file ? roundState.file.size : 0);
            updateProgressBarDom("round");
          });
          roundState.activeXhr = handle;
          // Codex #A16-6: XHR 핸들 대입 직후 진행 화면을 다시 그려 [업로드 취소] 버튼을 즉시 노출한다
          renderAll();
          res = await handle.promise;
        }

        if (modalClosed || store.state.root !== reqRoot) return;
        if (!res || !res.key) {
          throw new Error((res && res.error) || "새 라운드 프로젝트 키를 받지 못했습니다.");
        }

        const notes = Array.isArray(res.notes) ? res.notes : [];
        cancelStagedTokenIfAny();
        roundState.submitting = false;
        roundState.activeXhr = null;
        overlays.closeModal(true);
        navigateToProject(res.key, notes);
      } catch (err) {
        roundState.submitting = false;
        roundState.activeXhr = null;
        if (modalClosed) return;

        const reason = (err && err.reason) || (err && err.data && err.data.reason) || "";
        if (err && err.aborted) {
          roundState.errorMsg = "업로드를 취소했습니다.";
          roundState.errorReason = "aborted";
          renderAll();
          return;
        }
        if (err && err.authError) {
          roundState.errorMsg = (err.authInfo && err.authInfo.message) || err.message || "세션 인증 오류가 발생했습니다.";
          roundState.errorReason = reason || "auth";
          roundState.authRecovered = !!(err.authInfo && err.authInfo.recovered);
          renderAll();
          return;
        }
        if (err && err.status === 409 && reason === "pending_confirm") {
          const pending = (err.data && err.data.pending) || {};
          const pLines = [err.message || "이전 라운드에 아직 합성본에 반영되지 않은 변경이 있습니다."];
          if (pending.layout) pLines.push("• 마지막 반영 이후 수정된 레이아웃이 아직 합성본에 반영되지 않았습니다.");
          if (Number(pending.unanalyzed) > 0) pLines.push(`• 아직 분석되지 않은 ★ 후보가 ${pending.unanalyzed}건 있습니다.`);
          pLines.push("", "그래도 현재 합성본으로 다음 라운드를 만들까요?");
          confirmingDialog = true;
          renderAll();
          let okPending = false;
          try {
            okPending = await data.askDialogConfirm(pLines, { ok: "이대로 다음 라운드 만들기", cancel: "취소" });
          } finally {
            confirmingDialog = false;
          }
          if (modalClosed || store.state.root !== reqRoot) return;
          if (okPending) {
            await runCreateNextRound(true);
            return;
          }
          renderAll();
          return;
        }
        if ((err && err.status === 409 && (reason === "name_exists" || reason === "archived_name"))
            || (err && err.status === 400 && reason === "bad_name")) {
          roundState.nameError = err.message || "사용할 수 없는 프로젝트 이름입니다.";
          roundState.errorReason = reason;
          renderAll();
          const inp = $("round-name-input");
          if (inp && typeof inp.focus === "function") inp.focus();
          return;
        }
        roundState.errorMsg = (err && err.message) || "다음 라운드 생성에 실패했습니다.";
        roundState.errorReason = reason;
        renderAll();
      }
    }

    function updateProgressBarDom(kind) {
      const fill = $(kind === "sync" ? "reimport-progress-fill" : "round-progress-fill");
      const txt = $(kind === "sync" ? "reimport-progress-text" : "round-progress-text");
      const st = kind === "sync" ? syncState : roundState;
      if (fill) fill.style.width = `${Math.max(0, Math.min(100, st.uploadPct))}%`;
      if (txt) {
        if (st.uploadPhase === "processing") {
          txt.textContent = kind === "sync"
            ? "업로드 완료 · 서버에서 PSD 마스크를 읽는 중…"
            : "업로드 완료 · 새 라운드 베이스를 생성하는 중…";
        } else {
          txt.textContent = `업로드 중 ${st.uploadPct}% (${formatBytes(st.uploadLoaded)} / ${formatBytes(st.uploadTotal)})`;
        }
      }
    }

    function buildExportOptionLabel(ex, idx) {
      const prefix = idx === 0 ? "★ 최신 · " : "";
      const kind = ex.include_base === false ? "패치만" : "전체";
      const revTxt = ex.rev !== undefined && ex.rev !== null ? `r${ex.rev}` : "";
      const fxTxt = ex.has_mask_fx ? " · 마스크 필터 포함" : "";
      const layersTxt = ex.layers !== undefined && ex.layers !== null ? ` · 레이어 ${ex.layers}` : "";
      return `${prefix}${revTxt ? revTxt + " · " : ""}${ex.filename || ex.hash} [${kind}${layersTxt}${fxTxt}]`;
    }

    function renderSyncMasksPanel() {
      const nodes = [];

      // 1) 기준 Export 선택 드롭다운
      const expSelect = data.el("select", {
        id: "reimport-export-select",
        className: "select-input reimport-export-select" + (syncState.ambiguousMode ? " is-highlight" : ""),
        disabled: isBusy() || syncState.exportsLoading,
        "aria-label": "기준 Export 선택",
      });
      if (syncState.exports.length > 0) {
        syncState.exports.forEach((ex, idx) => {
          const opt = data.el("option", { value: ex.hash, text: buildExportOptionLabel(ex, idx) });
          if (syncState.selectedExportHash === ex.hash) opt.selected = true;
          expSelect.append(opt);
        });
      }
      const autoOpt = data.el("option", {
        value: "",
        text: syncState.exports.length > 0
          ? "자동 매칭 (SO key 대조)"
          : (syncState.exportsLoading ? "Export 목록 불러오는 중…" : "자동 매칭 (사용 가능한 Export 없음)"),
      });
      if (!syncState.selectedExportHash) autoOpt.selected = true;
      expSelect.append(autoOpt);
      expSelect.addEventListener("change", () => {
        syncState.selectedExportHash = expSelect.value || "";
        if (syncState.preview) {
          cancelStagedTokenIfAny();
          syncState.preview = null;
        }
        renderAll();
      });

      const expRefreshBtn = data.el("button", {
        type: "button",
        id: "btn-reimport-refresh-exports",
        className: "mini-btn",
        text: syncState.exportsLoading ? "조회 중…" : "새로고침",
        disabled: isBusy() || syncState.exportsLoading,
        onClick: () => loadExportsList(),
      });

      nodes.push(data.el("div", { className: "reimport-field" },
        data.el("div", { className: "reimport-field-head" },
          data.el("label", { for: "reimport-export-select", text: "기준 Export (사이드카 매칭)" }),
          expRefreshBtn,
        ),
        expSelect,
      ));

      const selectedExp = syncState.exports.find((e) => e.hash === syncState.selectedExportHash) || null;
      if (selectedExp && selectedExp.has_mask_fx) {
        nodes.push(data.el("div", {
          className: "reimport-warn-banner",
          role: "status",
          text: "선택한 Export에는 마스크 필터(경계/불투명도)가 구워져 있습니다. 필터가 적용된 레이어는 이중 굽기 방지를 위해 건너뜁니다.",
        }));
      }
      if (syncState.exportsError) {
        nodes.push(data.el("div", { className: "reimport-err-banner", role: "alert", text: syncState.exportsError }));
      }
      if (syncState.exportsLoaded && syncState.exports.length === 0) {
        nodes.push(data.el("div", {
          className: "reimport-tip-banner",
          text: "사이드카가 남아 있는 Export 기록이 없습니다. 먼저 [PSD 내보내기]를 실행한 뒤 포토샵에서 수정한 PSD를 올려 주세요.",
        }));
      } else {
        nodes.push(data.el("div", {
          className: "reimport-tip-banner",
          text: "패치만 내보내기(…_patch.psd)로 작업하면 업로드가 훨씬 빠릅니다 · 기본 1 GiB (서버 설정에 따라 최대 2 GiB) · 8비트 RGB PSD · 올린 PSD는 파싱 직후 즉시 삭제됩니다.",
        }));
      }

      // 2) PSD 파일 드롭존 + 파일 선택
      const dropZone = data.el("div", {
        id: "reimport-dropzone",
        className: "reimport-dropzone" + (syncState.uploading ? " is-busy" : ""),
        role: "region",
        "aria-label": "포토샵 수정 PSD 파일 선택",
      },
        data.el("strong", {
          id: "reimport-file-label",
          text: syncState.file
            ? `${syncState.file.name} (${formatBytes(syncState.file.size)})`
            : "포토샵에서 그룹 마스크를 수정한 .psd 파일을 여기에 끌어 놓거나 선택하세요",
        }),
        data.el("div", { className: "reimport-drop-actions" },
          data.el("button", {
            type: "button",
            id: "btn-reimport-pick-file",
            className: "btn-secondary-sm",
            text: syncState.file ? "다른 PSD 선택" : "PSD 파일 선택",
            disabled: isBusy(),
            onClick: () => { if (!isBusy()) syncFileInput.click(); },
          }),
          syncState.file ? data.el("button", {
            type: "button",
            id: "btn-reimport-retry-upload",
            className: "btn-secondary-sm accent-outline",
            text: syncState.ambiguousMode
              ? "선택한 Export로 다시 올리기"
              : (syncState.authRecovered ? "업로드 다시 시도" : "다시 미리 보기"),
            disabled: isBusy() || (syncState.ambiguousMode && !syncState.selectedExportHash),
            onClick: () => runPreviewUpload(),
          }) : null,
        ),
      );
      dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!isBusy()) dropZone.classList.add("over");
      });
      dropZone.addEventListener("dragleave", (e) => {
        e.stopPropagation();
        dropZone.classList.remove("over");
      });
      dropZone.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove("over");
        if (isBusy()) return;
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) handlePickSyncFile(f);
      });
      nodes.push(dropZone);

      // 3) 업로드 진행률 + [업로드 취소] (XHR abort)
      if (syncState.uploading) {
        nodes.push(data.el("div", { className: "reimport-progress-card", id: "reimport-progress-card" },
          data.el("div", { className: "reimport-progress-head" },
            data.el("span", {
              id: "reimport-progress-text",
              text: syncState.uploadPhase === "processing"
                ? "업로드 완료 · 서버에서 PSD 마스크를 읽는 중…"
                : `업로드 중 ${syncState.uploadPct}% (${formatBytes(syncState.uploadLoaded)} / ${formatBytes(syncState.uploadTotal)})`,
            }),
            data.el("button", {
              type: "button",
              id: "btn-reimport-abort",
              className: "mini-btn danger-outline",
              text: "업로드 취소",
              onClick: () => { if (syncState.activeXhr) syncState.activeXhr.abort(); },
            }),
          ),
          data.el("div", { className: "reimport-progress-track" },
            data.el("div", {
              id: "reimport-progress-fill",
              className: "reimport-progress-fill",
              style: `width:${Math.max(0, Math.min(100, syncState.uploadPct))}%`,
            }),
          ),
        ));
      }

      // 4) 오류 / 경고 메시지
      if (syncState.errorMsg) {
        const cls = syncState.authRecovered ? "reimport-ok-banner"
          : (syncState.ambiguousMode || syncState.errorReason === "aborted" ? "reimport-warn-banner" : "reimport-err-banner");
        nodes.push(data.el("div", { id: "reimport-error-banner", className: cls, role: "alert", text: syncState.errorMsg }));
      }

      // 4.5) apply 409 changed 중 부분 적용 결과 표시
      if (syncState.partialApply) {
        const imp = syncState.partialApply.imported || [];
        const fl = syncState.partialApply.failed || [];
        const box = data.el("div", { className: "reimport-partial-box", id: "reimport-partial-box" },
          data.el("strong", { text: `부분 적용 결과: 성공 ${imp.length}건 · 실패 ${fl.length}건` }),
        );
        for (const f of fl) {
          box.append(data.el("div", { className: "reimport-skip-item", text: `${f.key || "항목"}: ${f.reason || "충돌"}` }));
        }
        nodes.push(box);
      }

      // 5) 미리 보기 결과 (changed / warnings / skipped)
      const pv = syncState.preview;
      if (pv) {
        const expInfo = pv.export
          ? `${pv.export.filename || pv.export.hash}${pv.export.rev !== undefined && pv.export.rev !== null ? ` (r${pv.export.rev})` : ""}`
          : "매칭된 Export";
        if (pv.changed.length > 0 && pv.token) {
          nodes.push(data.el("div", {
            id: "reimport-zero-retention-banner",
            className: "reimport-ok-banner",
            text: `기준 Export: ${expInfo} · 올린 PSD 즉시 삭제(0-잔류) · 변경 마스크 ${pv.changed.length}건 임시 보관(${Math.round((pv.expires_in || 900) / 60)}분)`,
          }));
        } else if (pv.changed.length === 0) {
          nodes.push(data.el("div", {
            id: "reimport-empty-preview-banner",
            className: "reimport-warn-banner",
            text: `기준 Export: ${expInfo} · 가져올 마스크 변경 사항이 없습니다 (적용 대상 0건).`,
          }));
        } else if (!syncState.errorMsg) {
          nodes.push(data.el("div", {
            id: "reimport-expired-preview-banner",
            className: "reimport-warn-banner",
            text: `기준 Export: ${expInfo} · 미리 보기 토큰이 만료·취소되었습니다 — 위에서 다시 미리 보기를 실행해 주세요.`,
          }));
        }

        if (pv.changed.length > 0) {
          const tbody = data.el("tbody");
          for (const row of pv.changed) {
            const labelTxt = row.label && row.label !== row.crop ? `${row.crop} · ${row.label}` : (row.crop || row.label || row.key);
            tbody.append(data.el("tr", null,
              data.el("td", { className: "reimport-td-name", text: labelTxt }),
              data.el("td", { className: "reimport-td-mono", text: String(row.key || "") }),
              data.el("td", { className: "reimport-td-mono", text: `${formatInt(row.diff_px)} px` }),
              data.el("td", null,
                Number(row.outside_px) > 0
                  ? data.el("span", { className: "reimport-tag warn", text: `창 밖 ${formatInt(row.outside_px)}px` })
                  : data.el("span", { className: "reimport-tag ok", text: "정상" }),
              ),
            ));
          }
          nodes.push(data.el("div", { className: "reimport-table-wrap" },
            data.el("table", { className: "reimport-preview-table", id: "reimport-changed-table" },
              data.el("thead", null,
                data.el("tr", null,
                  data.el("th", { text: "변경 영역" }),
                  data.el("th", { text: "후보 키" }),
                  data.el("th", { text: "차이 픽셀" }),
                  data.el("th", { text: "편집 창" }),
                ),
              ),
              tbody,
            ),
          ));
        }

        if (pv.warnings.length > 0) {
          const warnBox = data.el("div", { className: "reimport-warn-banner", id: "reimport-warnings-box" });
          for (const w of pv.warnings) {
            warnBox.append(data.el("div", { text: `• ${w}` }));
          }
          nodes.push(warnBox);
        }

        if (pv.skipped.length > 0) {
          const skipWrap = data.el("div", { className: "reimport-skip-box", id: "reimport-skipped-box" },
            data.el("div", { className: "reimport-skip-head" },
              data.el("strong", { text: `건너뛴 항목 (${pv.skipped.length}건)` }),
              data.el("button", {
                type: "button",
                id: "btn-reimport-toggle-skipped",
                className: "mini-btn",
                text: syncState.skippedOpen ? "접기" : "펼치기",
                onClick: () => {
                  syncState.skippedOpen = !syncState.skippedOpen;
                  renderAll();
                },
              }),
            ),
          );
          if (syncState.skippedOpen) {
            const listEl = data.el("div", { className: "reimport-skip-list" });
            for (const sk of pv.skipped) {
              const title = sk.label || sk.name || sk.key || "항목";
              listEl.append(data.el("div", { className: "reimport-skip-item" },
                data.el("strong", { text: `${title}: ` }),
                data.el("span", { text: String(sk.reason || "건너뜀") }),
              ));
            }
            skipWrap.append(listEl);
          }
          nodes.push(skipWrap);
        }
      }

      panelHost.innerHTML = "";
      for (const n of nodes) if (n) panelHost.append(n);
    }

    function renderNewRoundPanel() {
      const nodes = [];

      // 1) 입력 원천 라디오 2종
      const mkRadio = (val, title, desc) => {
        const checked = roundState.sourceType === val;
        const inp = data.el("input", {
          type: "radio",
          name: "v2_round_source_type",
          id: `round-src-${val}`,
          value: val,
          checked,
          disabled: isBusy(),
        });
        inp.addEventListener("change", () => {
          if (inp.checked && !isBusy()) {
            roundState.sourceType = val;
            roundState.errorMsg = "";
            roundState.errorReason = "";
            renderAll();
          }
        });
        return data.el("label", { className: "reimport-radio-card" + (checked ? " on" : "") },
          inp,
          data.el("div", { className: "reimport-radio-copy" },
            data.el("strong", { text: title }),
            data.el("small", { text: desc }),
          ),
        );
      };

      nodes.push(data.el("div", { className: "reimport-field" },
        data.el("label", { text: "새 라운드 베이스 원천" }),
        mkRadio(
          "composite",
          `현재 ★ 합성본으로 분기 (권장 · 업로드 0 MB · 채택 ★ ${totalPickedCount}개)`,
          "서버가 현재 프로젝트의 최신 ★ 합성본을 풀해상도 단일 베이스 PSD로 만들어 새 라운드를 엽니다.",
        ),
        mkRadio(
          "upload",
          "포토샵 수정·병합 PSD / 그림 올리기 (기본 1 GiB · 서버 설정 최대 2 GiB)",
          "PSD·PSB는 보이는 레이어를 한 장으로 강제 평탄화해 새 라운드 베이스로 만듭니다 (원본은 _source/에 보관).",
        ),
      ));

      if (roundState.sourceType === "composite" && totalPickedCount === 0) {
        nodes.push(data.el("div", {
          id: "round-no-picks-hint",
          className: "reimport-warn-banner",
          text: "현재 채택된 ★ 후보가 0개입니다. 후보를 ★ 채택하거나 위에서 '그림 올리기' 방식을 선택해 주세요.",
        }));
      }

      // 1.5) 그림 업로드 방식일 때 파일 선택·드롭존
      if (roundState.sourceType === "upload") {
        const upZone = data.el("div", {
          id: "round-upload-dropzone",
          className: "reimport-dropzone" + (roundState.submitting ? " is-busy" : ""),
          role: "region",
          "aria-label": "다음 라운드 베이스 파일 선택",
        },
          data.el("strong", {
            id: "round-upload-file-label",
            text: roundState.file
              ? `${roundState.file.name} (${formatBytes(roundState.file.size)})`
              : "병합 PSD·PSB·PNG·JPG·WEBP 파일을 여기에 끌어 놓거나 선택하세요",
          }),
          data.el("div", { className: "reimport-drop-actions" },
            data.el("button", {
              type: "button",
              id: "btn-round-pick-file",
              className: "btn-secondary-sm",
              text: roundState.file ? "다른 파일 선택" : "파일 선택",
              disabled: isBusy(),
              onClick: () => { if (!isBusy()) roundFileInput.click(); },
            }),
            roundState.file && roundState.authRecovered ? data.el("button", {
              type: "button",
              id: "btn-round-retry-upload",
              className: "btn-secondary-sm accent-outline",
              text: "업로드 다시 시도",
              disabled: isBusy(),
              onClick: () => runCreateNextRound(false),
            }) : null,
          ),
        );
        upZone.addEventListener("dragover", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!isBusy()) upZone.classList.add("over");
        });
        upZone.addEventListener("dragleave", (e) => {
          e.stopPropagation();
          upZone.classList.remove("over");
        });
        upZone.addEventListener("drop", (e) => {
          e.preventDefault();
          e.stopPropagation();
          upZone.classList.remove("over");
          if (isBusy()) return;
          const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) handlePickRoundFile(f);
        });
        nodes.push(upZone);
      }

      // 2) 새 프로젝트 이름 입력
      const nameInp = data.el("input", {
        type: "text",
        id: "round-name-input",
        className: "np-text-input" + (roundState.nameError ? " is-error" : ""),
        value: roundState.name,
        placeholder: "예: project_r2",
        disabled: isBusy(),
      });
      nameInp.addEventListener("input", () => {
        roundState.name = nameInp.value;
        if (roundState.nameError) {
          roundState.nameError = "";
          const errEl = $("round-name-error");
          if (errEl) { errEl.textContent = ""; errEl.classList.add("hidden"); }
          nameInp.classList.remove("is-error");
        }
      });
      nodes.push(data.el("div", { className: "reimport-field" },
        data.el("label", { for: "round-name-input", text: "새 라운드 프로젝트 이름" }),
        nameInp,
        data.el("small", {
          id: "round-name-error",
          className: "np-error-text" + (roundState.nameError ? "" : " hidden"),
          text: roundState.nameError || "",
        }),
      ));

      // 3) 승계 옵션 4종
      const mkCheck = (id, key, label, desc, tag) => {
        const chk = data.el("input", { type: "checkbox", id, checked: !!roundState[key], disabled: isBusy() });
        chk.addEventListener("change", () => { roundState[key] = !!chk.checked; });
        return data.el("label", { className: "reimport-check-row" },
          chk,
          data.el("div", { className: "reimport-check-copy" },
            data.el("strong", { text: label }),
            data.el("small", { text: desc }),
          ),
          tag ? data.el("span", { className: "reimport-tag", text: tag }) : null,
        );
      };

      nodes.push(data.el("div", { className: "reimport-field" },
        data.el("label", { text: "이전 라운드 자산 승계 (부모 프로젝트는 수정되지 않음)" }),
        data.el("div", { className: "reimport-check-list" },
          mkCheck("chk-round-inherit-refs", "inherit_refs", "레퍼런스 · 캐릭터 프리셋 그룹", "역할(디자인/화풍/포즈)과 그룹 승계 · 영역 연결은 초기화", "하드링크"),
          mkCheck("chk-round-inherit-sheets", "inherit_sheets", "원화 시트 (sheets/)", "원화 시트 파일과 최근 시트 목록 승계", "하드링크"),
          mkCheck("chk-round-inherit-style", "inherit_style", "프로젝트 화풍 및 용어집", "Wave 1 화풍(_v2_style)과 용어집 승계", "메타"),
          mkCheck("chk-round-inherit-settings", "inherit_settings", "모델 · 내보내기 설정", "기본 모델·품질·장수·내보내기 옵션 승계", "설정"),
        ),
      ));

      // 4) auto_full 옵션 (caps.v2_full_edit === true 일 때만 DOM 노출 — §13.2 (5))
      if (canFullEdit()) {
        nodes.push(data.el("div", { className: "reimport-field", id: "round-autofull-wrap" },
          mkCheck(
            "chk-round-auto-full",
            "auto_full",
            "전체 화면 편집(000_전체화면)으로 바로 시작",
            "새 라운드에 전체 캔버스 크롭을 미리 넣어 첫 열기 자동 반영으로 즉시 진입합니다.",
            "2-A 연동",
          ),
        ));
      }

      // 5) 업로드/생성 진행 표시
      if (roundState.submitting) {
        const isUp = roundState.sourceType === "upload";
        nodes.push(data.el("div", { className: "reimport-progress-card", id: "round-progress-card" },
          data.el("div", { className: "reimport-progress-head" },
            data.el("span", {
              id: "round-progress-text",
              text: isUp
                ? (roundState.uploadPhase === "processing"
                  ? "업로드 완료 · 새 라운드 베이스를 생성하는 중…"
                  : `업로드 중 ${roundState.uploadPct}% (${formatBytes(roundState.uploadLoaded)} / ${formatBytes(roundState.uploadTotal)})`)
                : "현재 ★ 합성본으로 새 라운드 프로젝트를 만드는 중…",
            }),
            isUp && roundState.activeXhr ? data.el("button", {
              type: "button",
              id: "btn-round-abort",
              className: "mini-btn danger-outline",
              text: "업로드 취소",
              onClick: () => { if (roundState.activeXhr) roundState.activeXhr.abort(); },
            }) : null,
          ),
          isUp ? data.el("div", { className: "reimport-progress-track" },
            data.el("div", {
              id: "round-progress-fill",
              className: "reimport-progress-fill",
              style: `width:${Math.max(0, Math.min(100, roundState.uploadPct))}%`,
            }),
          ) : null,
        ));
      }

      if (roundState.errorMsg) {
        const cls = roundState.authRecovered ? "reimport-ok-banner"
          : (roundState.errorReason === "aborted" ? "reimport-warn-banner" : "reimport-err-banner");
        nodes.push(data.el("div", { id: "round-error-banner", className: cls, role: "alert", text: roundState.errorMsg }));
      }

      panelHost.innerHTML = "";
      for (const n of nodes) if (n) panelHost.append(n);
    }

    function renderAll() {
      if (modalClosed) return;
      renderTabs();
      if (activeTab === "sync_masks") renderSyncMasksPanel();
      else renderNewRoundPanel();
      renderFooter();
    }

    syncFileInput.addEventListener("change", () => {
      const f = syncFileInput.files && syncFileInput.files[0];
      syncFileInput.value = "";
      if (f) handlePickSyncFile(f);
    });
    roundFileInput.addEventListener("change", () => {
      const f = roundFileInput.files && roundFileInput.files[0];
      roundFileInput.value = "";
      if (f) handlePickRoundFile(f);
    });

    const opened = overlays.openModal({
      title: "PSD 재반입 · 다음 라운드 분기",
      bodyNodes: [rootWrap],
      actions: [],
      canClose: () => !isBusy(),
      onClose: () => {
        modalClosed = true;
        if (syncState.activeXhr) {
          try { syncState.activeXhr.abort(); } catch (_) {}
          syncState.activeXhr = null;
        }
        if (roundState.activeXhr) {
          try { roundState.activeXhr.abort(); } catch (_) {}
          roundState.activeXhr = null;
        }
        cancelStagedTokenIfAny();
        syncState.file = null;
        roundState.file = null;
      },
    });
    if (!opened) return false;

    renderAll();
    if (activeTab === "sync_masks") {
      loadExportsList();
    }
    return true;
  }

  function bindEvents() {
    const store = Store();
    syncRoundChrome();
    if (store && typeof store.subscribe === "function") {
      store.subscribe((ev) => {
        if (ev === "state" || ev === "selection" || ev === "sync") {
          syncRoundChrome();
        }
      });
    }
  }

  function setNavigatorForTest(fn) {
    customNavigator = typeof fn === "function" ? fn : null;
  }

  return {
    bindEvents,
    syncRoundChrome,
    buildHomeRoundBadge,
    openReimportModal,
    openFullEditChoiceModal,
    openParentRound,
    // API & 단위 검증용 헬퍼
    suggestNextRoundName,
    reimportExports,
    reimportPreviewXhr,
    reimportApply,
    reimportCancel,
    createRoundComposite,
    createRoundUploadXhr,
    handleXhrAuthFailure,
    inspectParentUnsavedEdits,
    guardParentUnsavedEdits,
    navigateToProject,
    setNavigatorForTest,
  };
})();
