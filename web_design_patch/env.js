// BMK Design Patch Studio — 실행 환경(DPEnv). 로컬판(ComfyUI 커스텀 노드)과 서버 모드(Forge iframe — 독립 서버)를 한 코드로 가른다.
// 계약: _proto/STUDIO_FORGE_F1_SPEC.md §3.4 · 응답 모양 tools/fixtures/server_api.json.
// 이 파일은 다른 스크립트보다 먼저 실행된다(board.html 의 첫 defer). 모든 문자열은 textContent 로만 넣는다.
"use strict";

window.DPEnv = (() => {
  // 로컬판의 기능 표(bmk_design_patch_board.LOCAL_CAPS 와 같음 — GET ../env 가 404 인 옛 로컬 서버도 이 표). 서버 전용 둘은 false
  const LOCAL_CAPS = { jobs: false, export_download: false, sam3: true, local_qwen: true, external: true, open_folder: true,
    path_input: true, ps_mask: true, agent_approve: true, ui_default: "v1",
    // UX v2 기능 플래그(로컬판은 모두 false — 서버 모드의 GET ../env 가 열린 것만 true 로 준다)
    ui_v2: false, v2_spec_edit: false, v2_forge_prompt: false, v2_auto_prepare: false, v2_crop_model: false, v2_postprocess: false,
    v2_psd_reimport: false, v2_mask_stack: false, v2_project_home: false, v2_smart_refs: false,
    v2_full_edit: false, v2_3d_bridge: false };
  // 옛 서버는 기본 화면과 v2 플래그를 주지 않는다. 필수 기능만 검사하고 나머지는 로컬 기본값으로 채운다.
  const v2Flags = Object.keys(LOCAL_CAPS).filter((key) => key === "ui_v2" || key.startsWith("v2_"));
  const REQUIRED_CAPS = Object.keys(LOCAL_CAPS).filter((key) => key !== "ui_default" && !v2Flags.includes(key));
  const withV2 = (caps) => {
    const out = Object.assign({}, caps);
    out.ui_default = caps.ui_default === "v2" ? "v2" : "v1";
    for (const key of v2Flags) if (typeof out[key] !== "boolean") out[key] = false;
    return out;
  };
  // 해시를 다른 모듈·요청이 보기 전에 지운다. 토큰은 세션 교환 뒤 버린다.
  const hash = new URLSearchParams(location.hash.slice(1));
  let token = hash.get("token"), organization = hash.get("organization_id") || "";
  if (hash.has("token")) history.replaceState(null, "", location.pathname + location.search);
  hash.delete("token");
  const API = new URL("../", location.href);
  const memory = new Map();
  let local;
  try { local = window.localStorage; } catch (e) { /* 막힌 브라우저 저장소는 메모리로 */ }
  if (!local) local = {
    getItem: (key) => memory.has(String(key)) ? memory.get(String(key)) : null,
    setItem: (key, value) => memory.set(String(key), String(value)),
    removeItem: (key) => memory.delete(String(key)),
  };

  const env = {
    serverMode: null, // 판정 실패를 로컬로 취급하지 않는다. ready 전에는 보드를 시작하지 않음
    caps: {},
    account: null, // 서버 모드 {name, tag}
    backend: null, // 서버 모드 생성 백엔드 이름("mock"·"forge")
    forge: false,
    token_url: null,
    token_refresh: false,
    parent_origins: [],
    messages: {},
    requestToken: () => requestParent(false),
    refreshModels,
    store: local, // 화면 설정 저장소(로컬 = localStorage, 서버 모드 = 계정별 서버 저장)
    ready: null,
    can(name) {
      // 그 기능을 쓸 수 있나 — caps[name] 이 true 일 때만
      return env.caps[name] === true;
    },
  };

  const AGAIN = "Forge에서 디자인 패치 스튜디오를 다시 열어 주세요.";
  const CHANGED = "다른 계정으로 바뀌었습니다 — " + AGAIN;
  let sessionUrl = null, lastToken = null, refreshChain = Promise.resolve();
  let modelsEnabled = null, modelsPending = null;
  const pendingTokens = new Set();
  let tokenWait = null, recovery = null, lastRequest = -Infinity, requests = 0;
  let blocker = null, retryButton = null, changed = false, retryingSession = false;
  const blockedInert = new Map();
  function blockKeys(e) {
    if (!blocker) return;
    e.stopImmediatePropagation();
    if (e.ctrlKey || e.metaKey || e.altKey || /^F(?:[1-9]|1[0-2])$/.test(e.key)) return;
    if (e.key === "Tab") {
      e.preventDefault();
      if (retryButton) retryButton.focus();
      return;
    }
    if (["Enter", " ", "Spacebar"].includes(e.key) && retryButton && document.activeElement === retryButton) return;
    e.preventDefault();
  }
  function clearBlock() {
    for (const type of ["keydown", "keypress"]) window.removeEventListener(type, blockKeys, true);
    if (blocker) blocker.remove();
    blocker = null;
    retryButton = null;
    for (const [child, inert] of blockedInert) child.inert = inert;
    blockedInert.clear();
  }
  function block(message, error, retry = false) {
    if (changed && message !== "다른 계정으로 바뀌었습니다 — " + AGAIN) return;
    if (message.startsWith("다른 계정")) changed = true;
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", () => block(message, error, retry), { once: true });
      return;
    }
    if (window.DPDialog) window.DPDialog.cancel();
    if (blocker) blocker.remove();
    else for (const type of ["keydown", "keypress"]) window.addEventListener(type, blockKeys, true);
    retryButton = null;
    blocker = document.createElement("div");
    blocker.className = "overlay dp-env-block";
    blocker.setAttribute("role", "alertdialog");
    blocker.setAttribute("aria-modal", "true");
    const sheet = document.createElement("div"), p = document.createElement("p");
    sheet.className = "sheet"; p.textContent = message; sheet.appendChild(p);
    if (error && String(error) !== message) {
      const small = document.createElement("p");
      small.className = "muted"; small.textContent = String(error); sheet.appendChild(small);
    }
    if (retry) {
      const button = document.createElement("button");
      retryButton = button;
      button.textContent = "다시 시도";
      button.onclick = () => {
        if (prepared && env.account) return retrySession();
        clearBlock(); initialize();
      };
      sheet.appendChild(button);
    }
    blocker.appendChild(sheet);
    for (const child of document.body.children) if (child !== blocker) {
      if (!blockedInert.has(child)) blockedInert.set(child, child.inert);
      child.inert = true;
    }
    document.body.appendChild(blocker);
  }

  // 다른 모듈이 fetch 를 잡기 전에 설치. 로컬 요청은 인자·반환 약속도 그대로 둔다.
  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    if (!env.serverMode) return originalFetch.apply(this, args);
    const [input, init] = args, options = init || {};
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, location.href);
    if (url.origin !== location.origin) return originalFetch.apply(this, args);
    const headers = new Headers(input && input.headers);
    new Headers(options.headers).forEach((value, key) => headers.set(key, value));
    if (env.account) headers.set("X-DesignPatch-Account", env.account.tag);
    const method = String(options.method || (input && input.method) || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") headers.set("X-DesignPatch-Request", "1");
    // Request 본문은 첫 fetch 가 소비하므로 재전송용은 보내기 전에 복제한다.
    const retryInput = env.forge && input instanceof Request ? input.clone() : input;
    const send = (request) => originalFetch.call(this, request, Object.assign({}, options, { headers }));
    const inspect = async (response, retried = false) => {
      if (response.status === 401 || response.status === 409 || (env.forge && response.status === 403)) {
        try {
          const data = await response.clone().json();
          if (response.status === 401 && data.reason === "no_session") {
            if (!retried && env.forge && await recoverSession()) {
              if (method === "GET") return inspect(await send(retryInput), true);
              reconnected();
            } else if (!blocker) block(AGAIN, data.error);
          }
          if (!retried && response.status === 401 && data.reason === "forge_auth" && env.forge) {
            const refreshed = await requestParent(false, true);
            if (refreshed === "token") return inspect(await send(retryInput), true);
            if (refreshed === "session") reconnected();
          }
          if (response.status === 409 && data.reason === "session_changed") block(CHANGED, data.error);
          if (env.forge && response.status === 403 && data.reason === "no_access") block(data.error);
        } catch (e) { /* 본문을 읽지 못해도 원 응답은 호출부로 */ }
      }
      return response;
    };
    return send(input).then((response) => inspect(response));
  };

  async function read(url, init, timeout = 8000, direct = false) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const options = Object.assign({ cache: "no-store" }, init, { signal: controller.signal });
          const response = await (direct ? originalFetch.call(window, url, options) : window.fetch(url, options));
          const data = response.status === 404 ? null : await response.json();
          return { response, data };
        })(),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, timeout);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }
  const object = (value) => value && typeof value === "object" && !Array.isArray(value);
  function endpoint(value) {
    if (typeof value !== "string" || !value) throw new Error("url");
    const url = new URL(value, location.href);
    if (url.origin !== location.origin) throw new Error("origin");
    return url.href;
  }

  function refreshModels() {
    if (!env.serverMode || !modelsEnabled || !env.account || changed) return Promise.resolve(false);
    if (!modelsPending) modelsPending = (async () => {
      try {
        const tag = env.account.tag;
        const fresh = await read(new URL("env", API), { headers: { "X-DesignPatch-Account": tag } }, 8000, true);
        const data = fresh.data, caps = data && data.caps;
        if (changed || env.account.tag !== tag || fresh.response.status !== 200 || !object(data) || data.server_mode !== true
            || data.session !== true || !object(data.account) || data.account.tag !== tag
            || !object(caps) || !REQUIRED_CAPS.every((key) => typeof caps[key] === "boolean")
            || !Array.isArray(caps.models) || (caps.models_error != null && typeof caps.models_error !== "string")) return false;
        const error = caps.models_error ?? null;
        const different = JSON.stringify([env.caps.models, env.caps.models_error ?? null]) !== JSON.stringify([caps.models, error]);
        env.caps = { ...env.caps, models: caps.models, models_error: error };
        return different;
      } catch (e) { return false; } // 재조회 실패는 현재 목록·안내를 유지한다.
    })().finally(() => { modelsPending = null; });
    return modelsPending;
  }

  function parentTarget() {
    if (!env.forge || changed || (blocker && !retryingSession) || !window.parent || window.parent === window || !env.messages.request) return null;
    const origin = new URLSearchParams(location.search).get("parent_origin");
    return origin && env.parent_origins.includes(origin) ? origin : null;
  }
  function finishToken(wait, ok, exchange = false) {
    if (!wait || tokenWait !== wait) return;
    clearTimeout(wait.timer);
    tokenWait = null;
    wait.resolve(ok ? (exchange ? "session" : "token") : false);
  }
  function requestParent(exchange, detailed = false) {
    const target = parentTarget();
    if (!target || !env.account || !sessionUrl || (!exchange && !env.token_url)) return Promise.resolve(false);
    let wait = tokenWait;
    if (wait) {
      if (!exchange || wait.exchange) return detailed ? wait.result : wait.promise;
      wait.exchange = true;
      wait.received = false;
      clearTimeout(wait.timer);
    } else {
      if (!exchange && (requests >= 3 || Date.now() - lastRequest < 15000)) return Promise.resolve(false);
      wait = { exchange, tag: env.account.tag, received: false, exchanging: false };
      wait.result = new Promise((resolve) => { wait.resolve = resolve; });
      wait.promise = wait.result.then((result) => !!result);
      tokenWait = wait;
    }
    wait.expired = false;
    wait.timer = setTimeout(() => {
      wait.expired = true;
      if (wait.exchanging) return; // 세션 POST 는 자체 15초 상한의 응답까지 기다린다.
      if (!wait.exchange && !wait.received) requests++;
      finishToken(wait, false);
    }, 15000);
    if (exchange) lastToken = null; // 세션만 사라졌다면 아직 유효한 같은 토큰도 다시 교환한다.
    if (!exchange) lastRequest = Date.now();
    try { window.parent.postMessage({ type: env.messages.request }, target); }
    catch (e) { finishToken(wait, false); }
    return detailed ? wait.result : wait.promise;
  }
  function recoverSession() {
    if (!recovery) recovery = requestParent(true).finally(() => { recovery = null; });
    return recovery;
  }
  async function retrySession() {
    if (retryingSession || changed) return;
    retryingSession = true;
    if (retryButton) retryButton.disabled = true;
    try {
      if (await recoverSession()) clearBlock();
    } finally {
      retryingSession = false;
      if (retryButton) retryButton.disabled = false;
    }
  }
  function reconnected() {
    const notice = document.createElement("div");
    notice.className = "dp-env-notice";
    notice.setAttribute("role", "status");
    notice.textContent = "세션을 다시 연결했습니다 — 다시 시도해 주세요";
    document.body.appendChild(notice);
    setTimeout(() => notice.remove(), 5000);
  }
  function sessionRequest(url, body, wait = null) {
    const headers = { "Content-Type": "application/json", "X-DesignPatch-Request": "1" };
    if (env.account) headers["X-DesignPatch-Account"] = env.account.tag;
    if (wait && wait === tokenWait) { wait.exchange = true; wait.exchanging = true; }
    // 이 두 인증 라우트는 fetch 복구를 다시 부르지 않는다.
    return read(url, { method: "POST", headers, body: JSON.stringify(body) }, 15000, true);
  }
  window.addEventListener("message", (event) => {
    if (!env.forge || !env.account || changed || (blocker && !retryingSession) || event.source !== window.parent
        || !env.parent_origins.includes(event.origin) || !env.messages.session || !object(event.data)
        || event.data.type !== env.messages.session || typeof event.data.token !== "string"
        || typeof event.data.organization_id !== "string") return;
    if (tokenWait) tokenWait.received = true;
    requests = 0; // 부모가 응답했으므로 연속 무응답은 끊긴다. 서버의 일시 실패와 구분한다.
    if (event.data.token === lastToken || pendingTokens.has(event.data.token)) return;
    const body = { token: event.data.token, organization_id: event.data.organization_id };
    pendingTokens.add(body.token);
    refreshChain = refreshChain.then(async () => {
      let wait = tokenWait;
      try {
        if (changed || (blocker && !retryingSession)) return;
        const tag = wait ? wait.tag : env.account.tag;
        let exchange = !!(wait && wait.exchange);
        if (!exchange && !env.token_url) return;
        let result = await sessionRequest(exchange ? sessionUrl : env.token_url, body, exchange ? wait : null);
        if (!wait) wait = tokenWait;
        if (!exchange && ((result.response.status === 401 && result.data && result.data.reason === "no_session")
            || (wait && wait === tokenWait && wait.exchange))) {
          exchange = true;
          result = await sessionRequest(sessionUrl, body, wait);
        }
        const { response, data } = result;
        if (response.status === 409 || (response.status === 401 && data && data.reason === "bad_token")) lastToken = body.token;
        if (exchange && response.status === 503 && data && data.reason === "forge_unreachable") {
          if (!prepared) { token = body.token; organization = body.organization_id; }
          block(data.error, null, true); finishToken(wait, false); return;
        }
        if (response.status === 409 && data && data.reason === "session_changed") {
          block(CHANGED, data.error); finishToken(wait, false); return;
        }
        if (response.status === 403 && data && data.reason === "no_access") {
          block(data.error); finishToken(wait, false); return;
        }
        if (!response.ok || !data || data.ok !== true) return; // 일시 실패는 같은 토큰도 다시 받을 수 있다.
        if (exchange) {
          const account = data.account;
          if (!object(account) || typeof account.name !== "string" || !account.tag) return;
          if (account.tag !== tag) { block(CHANGED); finishToken(wait, false); return; }
          if (wait && wait !== tokenWait) return;
          env.account = account;
        }
        env.token_refresh = true;
        lastToken = body.token;
        requests = 0;
        finishToken(wait, true, exchange);
      } catch (e) { /* 토큰과 전송 오류는 화면·로그·저장소에 남기지 않는다. */ }
      finally {
        if (wait) {
          wait.exchanging = false;
          if (wait.expired) finishToken(wait, false);
        }
        pendingTokens.delete(body.token);
      }
    });
  });

  function serverStore(url, values) {
    const mem = new Map(Object.entries(values)), dirty = new Map();
    let timer = null, saving = false, again = false;
    const later = () => { clearTimeout(timer); timer = setTimeout(() => flush(false), 300); };
    async function flush(keepalive) {
      clearTimeout(timer); timer = null;
      if (!dirty.size) return;
      if (saving && !keepalive) { again = true; return; }
      const batch = new Map(dirty), set = Object.create(null), remove = [];
      for (const [key, change] of batch) {
        if (change.value === null) remove.push(key); else set[key] = change.value;
      }
      if (!keepalive) saving = true;
      try {
        const response = await window.fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ set, remove }), keepalive });
        if (response.ok) for (const [key, change] of batch) if (dirty.get(key) === change) dirty.delete(key);
      } catch (e) { /* 다음 변경 때 남은 키도 함께 보낸다 */ }
      finally {
        if (!keepalive) { saving = false; if (again) { again = false; later(); } }
      }
    }
    window.addEventListener("pagehide", () => flush(true));
    return {
      getItem(key) { key = String(key); return mem.has(key) ? mem.get(key) : null; },
      setItem(key, value) {
        key = String(key); value = String(value); mem.set(key, value); dirty.set(key, { value }); later();
      },
      removeItem(key) { key = String(key); mem.delete(key); dirty.set(key, { value: null }); later(); },
    };
  }

  let resolveReady, initializing = false, prepared = false;
  env.ready = new Promise((resolve) => { resolveReady = resolve; });
  window.addEventListener("pagehide", () => { token = null; organization = ""; lastToken = null; finishToken(tokenWait, false); });
  async function initialize() {
    if (initializing || changed) return;
    initializing = true;
    let data;
    try {
      const result = await read(new URL("env", API));
      if (result.response.status === 404) {
        env.serverMode = false; env.caps = Object.assign({}, LOCAL_CAPS); token = null; organization = ""; resolveReady(); return;
      }
      data = result.data;
      if (result.response.status !== 200 || !object(data) || typeof data.server_mode !== "boolean"
          || !object(data.caps) || !REQUIRED_CAPS.every((key) => typeof data.caps[key] === "boolean")) throw new Error("env");
      data.caps = withV2(data.caps);
      sessionUrl = data.server_mode ? endpoint(data.session_url) : null;
      const prefsUrl = data.server_mode ? endpoint(data.prefs_url) : null;
      env.serverMode = data.server_mode;
      env.caps = data.caps;
      if (modelsEnabled === null) modelsEnabled = env.serverMode && Array.isArray(data.caps.models);
      if (!env.serverMode) { token = null; organization = ""; resolveReady(); return; }
      env.backend = typeof data.backend === "string" ? data.backend : null;
      env.forge = env.backend === "forge";
      env.token_url = data.token_url ? endpoint(data.token_url) : null;
      env.token_refresh = data.token_refresh === true;
      env.parent_origins = Array.isArray(data.parent_origins) ? data.parent_origins.filter((origin) => {
        try { return typeof origin === "string" && /^https?:/.test(origin) && new URL(origin).origin === origin; }
        catch (e) { return false; }
      }) : [];
      env.messages = Object.fromEntries(["session", "request"].filter((key) => object(data.messages) && typeof data.messages[key] === "string")
        .map((key) => [key, data.messages[key]]));
      let session;
      try {
        session = token ? await sessionRequest(sessionUrl, { token, organization_id: organization })
          : await read(sessionUrl, undefined, 15000, true);
      } catch (e) {
        token = null; organization = ""; block(AGAIN); return;
      }
      if (session.response.status === 503 && session.data && session.data.reason === "forge_unreachable") {
        block(session.data.error, null, true); return; // 다시 시도할 때만 메모리의 최초 교환 토큰을 쓴다.
      }
      lastToken = env.forge ? token : null;
      token = null; organization = "";
      if (session.response.status === 403 && session.data && session.data.reason === "no_access") {
        block(session.data.error); return;
      }
      const account = session.data && session.data.account;
      if (session.response.status !== 200 || !object(session.data) || session.data.ok !== true || !object(account)
          || typeof account.name !== "string" || typeof account.tag !== "string" || !account.tag) {
        block(AGAIN, session.data && session.data.error); return;
      }
      if (env.account && account.tag !== env.account.tag) { block(CHANGED); return; }
      env.account = account;
      // 모델 목록(caps.models)은 세션이 있어야 서버의 목록과 대조된다 — 목록을 주는 서버에서만 세션 뒤에 한 번 다시 읽는다.
      await refreshModels();
      const prefs = await read(prefsUrl);
      if (!prefs.response.ok || !object(prefs.data) || !object(prefs.data.values)
          || !Object.values(prefs.data.values).every((value) => typeof value === "string")) throw new Error("prefs");
      const store = serverStore(prefsUrl, prefs.data.values);
      try {
        Object.defineProperty(window, "localStorage", { configurable: true, value: store });
        if (window.localStorage !== store) throw new Error("storage");
        env.store = store;
      } catch (e) {
        console.warn("화면 설정을 브라우저에만 저장합니다 — 서버 저장소를 연결하지 못했습니다.");
        env.store = local;
      }
      prepared = true;
      resolveReady();
    } catch (e) {
      block("서버에 연결하지 못했습니다", null, true);
    } finally { initializing = false; }
  }
  initialize();
  return env;
})();
