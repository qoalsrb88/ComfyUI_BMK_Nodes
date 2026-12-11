// BMK Design Patch Studio v2 — 백엔드 API 클라이언트(상대 경로 전용 · D4/D5 준수 · 유료 제출은 공용 모듈 위임).
"use strict";

window.DPV2Api = (() => {
  const API_BASE = new URL("../", location.href);
  const ASSIST_TIMEOUT_MS = 90000; // 계약 §7.3 C2: 90초 제한, 자동 재시도 없음
  const REF_WRITE_TIMEOUT_MS = 20000; // Wave 1-A (D746 · BL-09/BL-17): 레퍼런스 쓰기 요청 타임아웃
  const STYLE_WRITE_TIMEOUT_MS = 20000; // Wave 1-B (D746 · #C99): 프로젝트 화풍 저장 타임아웃
  const STYLE_DESCRIBE_TIMEOUT_MS = 95000; // Wave 1-B (#C99 §13.2): 서버 90초 마감 + 네트워크 여유 5초
  const GROUPS_WRITE_TIMEOUT_MS = 20000; // Wave 1-C (D746 · #C100): 레퍼런스 그룹 쓰기 타임아웃

  function apiUrl(rel) {
    if (!rel) return null;
    const u = new URL(rel, API_BASE);
    return u.origin === location.origin ? u.href : null;
  }

  function qs(params) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
    }
    return p.toString();
  }

  async function readJson(res) {
    try { return await res.json(); }
    catch (_) { return { error: `응답을 읽을 수 없습니다 (HTTP ${res.status})`, unreadable: true }; }
  }

  async function getJson(rel, signal) {
    const url = apiUrl(rel);
    if (!url) throw new Error("허용되지 않은 주소입니다");
    const res = await fetch(url, { cache: "no-store", signal });
    const data = await readJson(res);
    if (!res.ok || data.unreadable) {
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
    }
    return data;
  }

  async function postJson(rel, body, signal) {
    const url = apiUrl(rel);
    if (!url) throw new Error("허용되지 않은 주소입니다");
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      signal,
    });
    const data = await readJson(res);
    if (!res.ok || data.unreadable) {
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
    }
    return data;
  }

  async function postJsonTimed(rel, body, timeoutMs = REF_WRITE_TIMEOUT_MS, timeoutMsg = "요청 시간이 초과되었습니다 — 잠시 후 다시 시도해 주세요.") {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      return await postJson(rel, body, ctrl ? ctrl.signal : undefined);
    } catch (err) {
      // Codex #7: 응답 헤더 수신 뒤 본문 읽기 중 타임아웃(readJson 이 AbortError 를 감싼 경우)도 signal.aborted 로 구분
      if ((err && err.name === "AbortError") || (ctrl && ctrl.signal && ctrl.signal.aborted)) {
        throw Object.assign(new Error(timeoutMsg), { isTimeout: true });
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function can(cap) {
    return !!(window.DPEnv && window.DPEnv.can && window.DPEnv.can(cap));
  }

  // ── 1. 프로젝트 목록 · 생성 · 열기 · 메타 관리(#C31 · caps.v2_project_home 게이트) ──
  const listProjects = () => getJson("projects");
  const openProject = (key) => postJson("projects/open", { key });

  async function listArchivedProjects() {
    if (!can("v2_project_home")) {
      return { projects: [], archived_count: 0 };
    }
    // #C31-8 · #C31-15: 보관함 열기 시 1회 조회(경로 글자 그대로)
    return getJson("projects?archived=1");
  }

  async function updateProjectMeta({ key, seen, op, title } = {}) {
    if (!can("v2_project_home")) {
      return { ok: false, unsupported: true, error: "프로젝트 홈 관리 기능이 아직 켜져 있지 않습니다." };
    }
    const seenInt = Number(seen);
    const body = {
      key: String(key || ""),
      seen: Number.isInteger(seenInt) && seenInt >= 0 ? seenInt : 0,
      op,
    };
    // #C31-9: rename 에서만 title 문자열을 전송(archive·restore 는 title 미포함)
    if (op === "rename") {
      body.title = String(title ?? "");
    }
    return postJson("projects/meta", body);
  }

  async function createProjectFile(name, file) {
    const url = apiUrl("projects/new?" + qs({ name, filename: file.name }));
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    const data = await readJson(res);
    if (!res.ok || !/^[0-9a-f]{12}$/.test(data.key || "")) {
      throw Object.assign(new Error(data.error || `프로젝트 생성 실패 (HTTP ${res.status})`), { status: res.status, data });
    }
    return data;
  }

  // ── 2. 상태 · 레이아웃 · Z-Order ──
  const getState = (root, sinceRev) => getJson("state?" + qs({ root, since_rev: sinceRev }));
  const getLayout = (root) => getJson("layout?" + qs({ root }));
  const startLayout = (root) => postJson("layout/start", { root });
  const mutateCrop = (root, rev, body) => postJson("layout/crop", Object.assign({ root, rev }, body));
  const reorderZ = (root, body) => postJson("zorder", Object.assign({ root }, body));

  // ── 3. 레퍼런스 · 시트 오려내기 ──
  const getRefs = (root, since) => getJson("refs?" + qs({ root, since }));
  const listSheets = (root) => getJson("refs/sheets?" + qs({ root }));

  function sheetUrl(root, sh, kind = "preview", rect = null, max = null) {
    const q = { root, sheet: sh.path, kind };
    if (rect) { q.rect = rect.join(","); q.max = max || 2048; }
    if (sh.v) q.v = sh.v;
    return apiUrl("refs/sheet?" + qs(q));
  }

  async function uploadSheet(root, file, rev) {
    if (file.size > 2 * 1024 ** 3) throw new Error("파일은 2GB 까지 올릴 수 있습니다");
    const url = apiUrl("refs/pool?" + qs({ root, op: "sheet_add", filename: file.name, rev: rev ?? "null" }));
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    const data = await readJson(res);
    if (!res.ok || data.unreadable) {
      throw Object.assign(new Error(data.error || `시트 올리기 실패 (HTTP ${res.status})`), { status: res.status, data });
    }
    return data;
  }

  const cutRef = (root, body) => postJsonTimed(
    "refs/cut",
    Object.assign({ root }, body),
    30000,
    "시트 오리기 요청 시간이 초과되었습니다 — 잠시 후 다시 시도해 주세요."
  );
  const saveRef = (root, rev, body) => postJsonTimed(
    "refs/save",
    Object.assign({ root, rev }, body),
    30000,
    "레퍼런스 저장 시간이 초과되었습니다 — 잠시 후 상태를 다시 확인해 주세요."
  );
  const linkRef = (root, rev, body) => postJsonTimed(
    "refs/link",
    Object.assign({ root, rev }, body),
    REF_WRITE_TIMEOUT_MS,
    "레퍼런스 연결 요청 시간이 초과되었습니다 — 잠시 후 다시 확인해 주세요."
  );

  // ── 3.5 Wave 1-A 스마트 레퍼런스 (STUDIO_UX_V2_SMART_REFS_SPEC §12.2 · #C94 · caps.v2_smart_refs 게이트) ──
  async function setRefRole(root, rev, name, refRole) {
    if (!can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    return postJsonTimed(
      "refs/pool",
      { root, rev: rev ?? null, op: "set_role", name: String(name || ""), ref_role: String(refRole || "design") },
      REF_WRITE_TIMEOUT_MS,
      "레퍼런스 역할 변경 요청 시간이 초과되었습니다 — 잠시 후 다시 확인해 주세요."
    );
  }

  async function setSendAll(root, rev, cropId, sendAll) {
    if (!can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    return postJsonTimed(
      "refs/link",
      { root, rev: rev ?? null, op: "set_send_all", crop_id: String(cropId || ""), send_all: !!sendAll },
      REF_WRITE_TIMEOUT_MS,
      "다중 참조 전송 설정 시간이 초과되었습니다 — 잠시 후 다시 확인해 주세요."
    );
  }

  async function setMainRef(root, rev, cropId, name) {
    return linkRef(root, rev ?? null, { op: "main", crop_id: String(cropId || ""), name: String(name || "") });
  }

  // 보관함 파일 보류·삭제 (POST /refs/pool hold·delete — D738 groups_dropped 응답 지원)
  async function holdPoolRef(root, rev, name) {
    return postJsonTimed(
      "refs/pool",
      { root: String(root || ""), rev: rev ?? null, op: "hold", name: String(name || "") },
      REF_WRITE_TIMEOUT_MS,
      "레퍼런스 보류 요청 시간이 초과되었습니다 — 잠시 후 다시 확인해 주세요."
    );
  }

  async function deletePoolRefs(root, rev, items) {
    return postJsonTimed(
      "refs/pool",
      { root: String(root || ""), rev: rev ?? null, op: "delete", items: Array.isArray(items) ? items : [] },
      REF_WRITE_TIMEOUT_MS,
      "레퍼런스 삭제 요청 시간이 초과되었습니다 — 잠시 후 다시 확인해 주세요."
    );
  }

  // ── 3.6 Wave 1-B 프로젝트 화풍 증류 (STUDIO_UX_V2_SMART_REFS_SPEC §13.2 · #C99 · caps.v2_smart_refs 게이트) ──
  async function getStyle(root) {
    if (!can("v2_smart_refs")) return null;
    return getJson("style?" + qs({ root }));
  }

  async function saveStyle(root, body) {
    if (!can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "프로젝트 화풍 기능이 아직 켜져 있지 않습니다." };
    }
    const payload = {
      root: String(root || ""),
      seen: (body && typeof body.seen === "string" && body.seen) ? body.seen : "null",
    };
    if (body && typeof body.active === "boolean") payload.active = body.active;
    if (body && typeof body.style_note_en === "string") payload.style_note_en = body.style_note_en;
    if (body && typeof body.summary_ko === "string") payload.summary_ko = body.summary_ko;
    return postJsonTimed(
      "style",
      payload,
      STYLE_WRITE_TIMEOUT_MS,
      "프로젝트 화풍 저장 시간이 초과되었습니다 — 잠시 후 다시 확인해 주세요."
    );
  }

  async function describeStyle(root, body) {
    if (!can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "프로젝트 화풍 기능이 아직 켜져 있지 않습니다." };
    }
    const payload = {
      root: String(root || ""),
      seen: (body && typeof body.seen === "string" && body.seen) ? body.seen : "null",
      ref_file: String((body && body.ref_file) || ""),
    };
    if (body && typeof body.force === "boolean") payload.force = body.force;
    return postJsonTimed(
      "style/describe",
      payload,
      STYLE_DESCRIBE_TIMEOUT_MS,
      "화풍 추출 요청 시간이 초과되었습니다 — 잠시 후 다시 시도해 주세요."
    );
  }

  // ── 3.7 Wave 1-C 캐릭터 프리셋 그룹 (STUDIO_UX_V2_SMART_REFS_SPEC §14.2 · #C100 · caps.v2_smart_refs 게이트) ──
  async function mutateRefGroups(root, rev, op, body = {}) {
    if (!can("v2_smart_refs")) {
      return { ok: false, unsupported: true, error: "스마트 레퍼런스 기능이 아직 켜져 있지 않습니다." };
    }
    const opName = String(op || "");
    const payload = {
      root: String(root || ""),
      rev: rev ?? null,
      op: opName,
    };
    if (opName === "create") {
      payload.name = String((body && body.name) ?? "");
      if (body && "subject_ko" in body && body.subject_ko !== undefined) payload.subject_ko = body.subject_ko;
      if (body && "subject_en" in body && body.subject_en !== undefined) payload.subject_en = body.subject_en;
      if (body && Array.isArray(body.files)) payload.files = body.files.slice();
      if (body && "main" in body && body.main !== undefined) payload.main = body.main;
      if (body && "color" in body && body.color !== undefined) payload.color = body.color;
    } else if (opName === "update") {
      payload.id = String((body && body.id) || "");
      if (body && "name" in body && body.name !== undefined) payload.name = String(body.name);
      if (body && "subject_ko" in body && body.subject_ko !== undefined) payload.subject_ko = body.subject_ko;
      if (body && "subject_en" in body && body.subject_en !== undefined) payload.subject_en = body.subject_en;
      if (body && Array.isArray(body.files)) payload.files = body.files.slice();
      if (body && "main" in body && body.main !== undefined) payload.main = body.main;
      if (body && "color" in body && body.color !== undefined) payload.color = body.color;
    } else if (opName === "delete") {
      payload.id = String((body && body.id) || "");
    } else if (opName === "apply") {
      payload.id = String((body && body.id) || "");
      payload.crop_ids = Array.isArray(body && body.crop_ids) ? body.crop_ids.slice() : [];
      if (body && typeof body.mode === "string" && body.mode) payload.mode = body.mode;
      if (body && typeof body.send_all === "boolean") payload.send_all = body.send_all;
    } else if (opName === "undo") {
      // 계약 §14.2 5번: apply 응답의 undo 객체를 변형하지 않고 links 로 그대로 전송
      payload.links = (body && body.links && typeof body.links === "object") ? body.links : {};
    }
    return postJsonTimed(
      "refs/groups",
      payload,
      GROUPS_WRITE_TIMEOUT_MS,
      "레퍼런스 그룹 요청 시간이 초과되었습니다 — 잠시 후 다시 확인해 주세요."
    );
  }

  const createRefGroup = (root, rev, body) => mutateRefGroups(root, rev, "create", body);
  const updateRefGroup = (root, rev, body) => mutateRefGroups(root, rev, "update", body);
  const deleteRefGroup = (root, rev, id) => mutateRefGroups(root, rev, "delete", { id });
  const applyRefGroup = (root, rev, body) => mutateRefGroups(root, rev, "apply", body);
  const undoRefGroup = (root, rev, links) => mutateRefGroups(root, rev, "undo", { links });

  // ── 4. 파이프라인 · 계획 · 진행 · 후보 채택 · 중단 · 내보내기 ──
  const getPipeline = (root) => getJson("pipeline?" + qs({ root }));
  const savePipelineSettings = (root, rev, section, values) => postJson("pipeline/settings", { root, rev, section, values });
  const getPlan = (root, only, style, retry) => {
    const q = only ? { root, only, style: style ? "1" : "0" } : { root };
    if (retry) q.retry = retry;
    return getJson("pipeline/plan?" + qs(q));
  };
  const getProgress = (root) => getJson("pipeline/progress?" + qs({ root }));
  const pickCandidate = (root, body) => postJson("pick", Object.assign({ root }, body));
  const rejectCandidate = (root, key, value) => postJson("reject", { root, key, value });
  const drainRun = (root) => postJson("drain", { root });
  const getSeams = (root, sig) => getJson("seams?" + qs({ root, sig }));
  const saveToForge = (root) => postJson("forge/save", { root });
  const exportDownloadUrl = (root) => apiUrl("export/file?" + qs({ root }));

  // ── 5. 마스크 · 후보정 변형 · 비파괴 마스크 필터 스택 (L 8-bit PNG 인코더 내장) ──
  const getMask = (root, key) => getJson("mask?" + qs({ root, key }));
  const adjustMask = (root, body) => postJson("mask/adjust", Object.assign({ root }, body));

  // #C24-1 · #C24-3: V2-C 비파괴 마스크 필터 스택 (caps.v2_mask_stack 게이트 · 경로 글자 그대로 "mask/stack")
  async function postMaskStack(root, body) {
    if (!can("v2_mask_stack")) {
      return { ok: false, unsupported: true, error: "마스크 필터 스택 기능이 아직 켜져 있지 않습니다." };
    }
    const op = body && body.op;
    const payload = {
      root: String(root || ""),
      key: String((body && body.key) || ""),
      seen: typeof (body && body.seen) === "string" ? body.seen : "",
      op,
    };
    if (op === "set") {
      if (Array.isArray(body.off)) payload.off = body.off.slice();
      if (body.edge && typeof body.edge === "object") payload.edge = body.edge;
      if (body.opacity !== undefined) payload.opacity = Math.round(Number(body.opacity));
    }
    return postJson("mask/stack", payload);
  }

  async function fetchImageRgba(rel, opts = null) {
    const url = apiUrl(rel);
    if (!url) throw new Error("이미지 주소가 잘못되었습니다");
    // BL-24: 버전 해시(v=)가 포함된 불변 마스크·3층 이미지는 브라우저 HTTP 캐시를 활용해 중복 재다운로드를 완화한다
    const hasVer = /[?&]v=[^&]+/.test(String(rel || ""));
    const fetchOpts = (opts && opts.noStore) || !hasVer ? { cache: "no-store" } : {};
    const res = await fetch(url, fetchOpts);
    if (res.status === 409) {
      let data = null;
      try { data = await res.json(); } catch (_) {}
      // #C61 (BL-22): 응답 본문의 reason 이 "stale" 일 때만 stale 로 판정(본문을 읽지 못하면 기존과 같이 stale 폴백)
      const isStale = data === null || (!!data && typeof data === "object" && data.reason === "stale");
      const msg = (data && typeof data.error === "string" && data.error)
        ? data.error
        : (isStale ? "마스크 이미지가 변경되었습니다" : "마스크 이미지 요청이 충돌했습니다 (HTTP 409)");
      throw Object.assign(new Error(msg), { status: 409, stale: isStale, reason: data && data.reason, data });
    }
    if (!res.ok) throw new Error(`이미지 불러오기 실패 (HTTP ${res.status})`);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
    const cv = document.createElement("canvas");
    cv.width = bmp.width;
    cv.height = bmp.height;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    return { w: cv.width, h: cv.height, data: ctx.getImageData(0, 0, cv.width, cv.height).data };
  }

  const CRC_TABLE = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    return c >>> 0;
  });

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function pngChunk(type, data) {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  }

  async function encodePngL(px, w, h) {
    const raw = new Uint8Array((w + 1) * h);
    for (let y = 0; y < h; y++) {
      const o = y * (w + 1);
      raw[o] = 2; // Up 필터
      for (let x = 0; x < w; x++) raw[o + 1 + x] = (px[y * w + x] - (y ? px[(y - 1) * w + x] : 0)) & 255;
    }
    const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
    const head = new Uint8Array(13);
    const dv = new DataView(head.buffer);
    dv.setUint32(0, w);
    dv.setUint32(4, h);
    head[8] = 8; // 8-bit grayscale(L)
    return new Blob([
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk("IHDR", head),
      pngChunk("IDAT", z),
      pngChunk("IEND", new Uint8Array(0)),
    ], { type: "image/png" });
  }

  async function saveMaskPng(root, params, px, w, h) {
    const sp = new URLSearchParams();
    sp.set("root", String(root || ""));
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) sp.set(k, String(v));
    }
    const url = apiUrl("mask/save?" + sp.toString());
    const blob = await encodePngL(px, w, h);
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "image/png" }, body: blob });
    const data = await readJson(res);
    if (res.status === 409 && data) return Object.assign({ conflict: true }, data);
    if (!res.ok || data.unreadable) {
      throw Object.assign(new Error(data.error || `마스크 저장 실패 (HTTP ${res.status})`), {
        status: res.status,
        reason: data && data.reason,
        data,
      });
    }
    return data;
  }

  // ── 6. V2 계약 확장 라우트 (STUDIO_UX_V2A_SPEC §3.2–§3.4 · caps 게이트 · §7.3 C1/C2) ──
  async function getSpec(root, cropId) {
    if (!can("v2_spec_edit")) return null;
    return getJson("spec?" + qs({ root, crop_id: cropId }));
  }

  async function saveSpec(root, body) {
    if (!can("v2_spec_edit")) {
      // 계약 §7.2 B2 · Sync #C01: v1 /draft/adopt 폴백 금지(v1 대상 문구·생성 조건 키 보호)
      return {
        ok: false,
        unsupported: true,
        reason: "지시문 저장은 아직 연결되지 않았습니다.",
      };
    }
    // §3.3: 허용 키 외의 키는 400 이므로 계약 키만 정확히 전송
    const payload = {
      root,
      crop_id: body.crop_id,
      seen: body.seen ?? "null",
      crop_sig: body.crop_sig ?? "",
    };
    if ("purpose" in body && body.purpose !== undefined) payload.purpose = body.purpose;
    if ("user_instruction_ko" in body && body.user_instruction_ko !== undefined) payload.user_instruction_ko = body.user_instruction_ko;
    if ("ai_auto" in body && body.ai_auto !== undefined) payload.ai_auto = !!body.ai_auto;
    if ("use_project_style" in body && typeof body.use_project_style === "boolean") payload.use_project_style = body.use_project_style;
    if ("raw_prompt_override" in body && body.raw_prompt_override !== undefined) payload.raw_prompt_override = body.raw_prompt_override;
    return postJsonTimed(
      "spec",
      payload,
      REF_WRITE_TIMEOUT_MS,
      "지시문 저장 시간이 초과되었습니다 — 잠시 후 상태를 다시 확인해 주세요."
    );
  }

  async function assistPrompt(root, body) {
    if (!can("v2_forge_prompt")) {
      return {
        ok: false,
        status: "unsupported",
        reason: "Phase V2-A 백엔드 브릿지(prompt/assist) 연결 대기 중입니다.",
        skill_ids: [],
        summary_ko: "",
        body_en: "",
        prompt_en: "",
      };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ASSIST_TIMEOUT_MS);
    try {
      // §3.4: 서버가 저장된 스펙의 목적·지시문·모델을 직접 읽음 — UI는 식별자·seen·crop_sig·force 만 전송
      const payload = {
        root,
        crop_id: body.crop_id,
        seen: body.seen ?? "null",
        crop_sig: body.crop_sig ?? "",
      };
      if (body.force) payload.force = true;
      return await postJson("prompt/assist", payload, ctrl.signal);
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw Object.assign(new Error("AI 프롬프트 작성이 90초 제한을 초과했습니다 — 잠시 후 다시 시도해 주세요."), { isTimeout: true });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // ── 6.5 V2-B 패치별 생성 설정 (STUDIO_UX_V2B_SPEC §10.3 · #C19 · caps.v2_crop_model 게이트) ──
  async function getCropGen(root) {
    if (!can("v2_crop_model")) return null;
    return getJson("crop_gen?" + qs({ root }));
  }

  async function postCropGen(root, seen, changes) {
    if (!can("v2_crop_model")) {
      return { ok: false, unsupported: true, error: "패치별 모델 선택 기능이 아직 켜져 있지 않습니다." };
    }
    return postJson("crop_gen", { root, seen, changes });
  }

  // ── 6.6 V2-C Forge 후보정 읽기·눈/되돌리기 (STUDIO_UX_V2C_SPEC §10.9 · #C24 8~17 · caps.v2_postprocess 게이트) ──
  // 유료 실행은 오직 submitStage("postprocess", ...) → DPSubmit.submitPaid("postprocess", ...) 경로만 사용한다.
  async function getPostprocess(root) {
    if (!can("v2_postprocess")) return null;
    return getJson("postprocess?" + qs({ root }));
  }

  async function setPostprocess(root, body) {
    if (!can("v2_postprocess")) {
      return { ok: false, unsupported: true, error: "후보정 기능이 아직 켜져 있지 않습니다." };
    }
    const payload = {
      root: String(root || ""),
      key: String((body && body.key) || ""),
      seen: typeof (body && body.seen) === "string" ? body.seen : "",
      op: String((body && body.op) || ""),
    };
    return postJson("postprocess/set", payload);
  }

  // ── 7. 유료·무료 실행 제출 어댑터 (STUDIO_UX_V2A_SPEC §3.6 · 계약 §7.4 D4·D5: 공용 모듈 DPSubmit 만 호출) ──
  function submitAdapter() {
    return window.DPSubmit || null;
  }

  async function submitStage(stage, options = {}) {
    const mod = submitAdapter();
    if (!mod) {
      return {
        ok: false,
        pendingIntegration: true,
        message: "실행 제출 공용 모듈(Phase V2-A submit.js · DPSubmit)이 연결되면 v2에서 바로 실행됩니다. 지금은 우측 상단 [기존 화면(v1)]에서 동일 프로젝트로 실행할 수 있습니다.",
      };
    }
    if (stage === "apply" || stage === "export") {
      if (typeof mod.submitFree === "function") return mod.submitFree(stage, { root: options.root });
    }
    if (stage === "run") {
      // §3.6 · BL-46 (#C89): submitPaid("run", { root, only[, retry] }) — 화면의 plan 은 넘기지 않음(모듈이 최신 계획을 직접 조회)
      const paidOpts = { root: options.root };
      if (options.only) paidOpts.only = options.only;
      if (options.retry !== undefined) paidOpts.retry = options.retry;
      if (typeof mod.submitPaid === "function") return mod.submitPaid(stage, paidOpts);
    }
    if (stage === "draft" || stage === "reroll" || stage === "postprocess") {
      if (typeof mod.submitPaid === "function") return mod.submitPaid(stage, options);
    }
    return { ok: false, reason: "unsupported", message: "이 단계에서 지원되지 않는 제출 유형입니다." };
  }

  async function applyChecked(root) {
    const mod = submitAdapter();
    if (!mod) {
      return {
        ok: false,
        pendingIntegration: true,
        message: "실행 제출 공용 모듈(Phase V2-A submit.js · DPSubmit)이 연결되면 v2에서 바로 실행됩니다. 지금은 우측 상단 [기존 화면(v1)]에서 동일 프로젝트로 실행할 수 있습니다.",
      };
    }
    if (typeof mod.applyChecked === "function") {
      return mod.applyChecked({ root });
    }
    return { ok: false, reason: "unsupported", error: "확인하는 무료 반영(DPSubmit.applyChecked)을 사용할 수 없습니다." };
  }

  async function waitJob(root, promptId, opts) {
    const mod = submitAdapter();
    if (mod && typeof mod.wait === "function" && promptId) {
      return mod.wait(root, promptId, opts);
    }
    return null;
  }

  function getJobQueue(root) {
    return getJson("jobs/queue?" + qs({ root }));
  }

  return {
    apiUrl, can,
    listProjects, listArchivedProjects, openProject, createProjectFile, updateProjectMeta,
    getState, getLayout, startLayout, mutateCrop, reorderZ,
    getRefs, listSheets, sheetUrl, uploadSheet, cutRef, saveRef, linkRef, setRefRole, setSendAll, setMainRef, holdPoolRef, deletePoolRefs,
    getStyle, saveStyle, describeStyle,
    mutateRefGroups, createRefGroup, updateRefGroup, deleteRefGroup, applyRefGroup, undoRefGroup,
    getPipeline, savePipelineSettings, getPlan, getProgress,
    pickCandidate, rejectCandidate, drainRun,
    getSeams, saveToForge, exportDownloadUrl,
    getMask, adjustMask, postMaskStack, fetchImageRgba, encodePngL, saveMaskPng,
    getSpec, saveSpec, assistPrompt, getCropGen, postCropGen, getPostprocess, setPostprocess, submitAdapter, submitStage, applyChecked, waitJob, getJobQueue,
  };
})();
