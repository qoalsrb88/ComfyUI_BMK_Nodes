// js/bmk_animagine_refine.js
// BMK Animagine Refine — 위젯이 많은 노드를 평소에는 짧게 보여 준다.
//
// 캔버스(LiteGraph) 렌더러는 입력 옵션 advanced 를 숨기지 않아 위젯 수십 개가 전부 펼쳐진다.
//   1) advanced 위젯을 접고, 맨 아래 "고급 설정" 버튼으로 펼친다(상태는 노드 property 에 저장).
//   2) preset 이 "직접 설정" 이면 강도 위젯 7개는 접힌 상태에서도 보인다. 그때만 값이 쓰이기 때문이다.
//   3) eye_redraw 가 꺼져 있으면 눈 시드·부정 프롬프트를 접는다.
//   4) 다른 노드와 연결된 위젯은 접지 않는다.
// 숨김은 화면 표시만 바꾼다. 값·직렬화 순서·실행에는 영향이 없다.
// Nodes 2.0(Vue) 은 advanced 접기를 자체 지원하므로 그때는 아무것도 숨기지 않는다.
// 화면 모드를 켜 둔 채 바꿔도 맞게 보이도록, 모드가 바뀌면 열린 노드에 다시 적용한다.
//
// eye_redraw 가 꺼져 있는 동안에는 eye_seed 의 randomize 도 멈춘다. 결과에 쓰이지 않는 값이 실행할 때마다
// 바뀌면 ComfyUI 가 노드를 다시 돌리고 같은 그림을 또 저장하기 때문이다.

import { app } from "../../scripts/app.js";

const NODE_CLASS = "BMKAnimagineRefine";
const PROP = "bmk_show_advanced";
const CUSTOM = "직접 설정";
const STRENGTHS = new Set([
    "body_denoise", "body_tile_cn", "body_line_cn", "cn_end", "face_denoise", "face_tile_cn", "face_line_cn",
]);

const EYE_WIDGETS = new Set(["eye_seed", "eye_seed_control", "eye_negative"]);

function isLinked(node, name) {
    const i = node.inputs?.findIndex((input) => input.widget?.name === name) ?? -1;
    return i >= 0 && node.isInputConnected(i);
}

function eyesOn(node) {
    return isLinked(node, "eye_redraw") || !!node.widgets.find((w) => w.name === "eye_redraw")?.value;
}

function apply(node, resize) {
    const vue = !!globalThis.LiteGraph?.vueNodesMode;
    const open = !!node.properties[PROP];
    const preset = node.widgets.find((w) => w.name === "preset");
    const custom = preset?.value === CUSTOM;
    const eyes = eyesOn(node);
    const before = node.computeSize()[1];
    for (const w of node.widgets) {
        if (w === node.bmkAdvancedButton) w.hidden = vue;
        else if (w.options?.advanced || EYE_WIDGETS.has(w.name)) {
            const wanted = EYE_WIDGETS.has(w.name) ? eyes : open || (custom && STRENGTHS.has(w.name));
            const show = vue || wanted || isLinked(node, w.name);
            w.hidden = !show;
            // 숨긴 위젯의 y 는 갱신되지 않는다. 그대로 두면 입력 소켓을 그리는 다른 확장이 노드 밖에 점을 찍는다.
            if (!show && preset) w.y = preset.y;
        }
    }
    node.bmkAdvancedButton.label = open ? "▲ 고급 설정 접기" : "▼ 고급 설정 펼치기";
    if (resize && !vue) {
        // 접고 펼친 만큼만 높이를 바꿔, 사용자가 늘려 둔 프롬프트 칸 크기를 지킨다.
        const after = node.computeSize()[1];
        node.setSize([node.size[0], Math.max(after, node.size[1] + after - before)]);
    }
    node.setDirtyCanvas(true, true);
}

function chain(target, key, after) {
    const original = target[key];
    target[key] = function (...args) {
        const result = original?.apply(this, args);
        after.apply(this, args);
        return result;
    };
}

function refineNodes() {
    const root = app.graph?.rootGraph ?? app.graph;
    if (!root) return [];
    return [root, ...(root.subgraphs?.values() ?? [])].flatMap((g) => g._nodes ?? []).filter((n) => n.bmkAdvancedButton);
}

app.registerExtension({
    name: "BMK.AnimagineRefine",
    setup() {
        // 이 이벤트는 vueNodesMode 가 바뀌기 직전에 온다. 다음 차례로 미뤄 새 모드로 읽는다.
        app.ui.settings.addEventListener?.("Comfy.VueNodes.Enabled.change", () => {
            setTimeout(() => refineNodes().forEach((n) => apply(n, false)));
        });
    },
    nodeCreated(node) {
        if (node.comfyClass !== NODE_CLASS) return;
        node.properties ??= {};
        node.properties[PROP] ??= false;

        // 버튼은 맨 뒤에 붙이고 저장하지 않는다. 중간에 끼우면 widgets_values 순서가 밀린다.
        const button = node.addWidget("button", "bmk_advanced", null, () => {
            node.properties[PROP] = !node.properties[PROP];
            apply(node, true);
        });
        button.serialize = false;
        button.options.serialize = false;
        node.bmkAdvancedButton = button;

        for (const name of ["preset", "eye_redraw"]) {
            const w = node.widgets.find((x) => x.name === name);
            if (w) chain(w, "callback", () => apply(node, true));
        }
        const control = node.widgets.find((w) => w.name === "eye_seed_control");
        for (const key of ["beforeQueued", "afterQueued"]) {
            const original = control?.[key];
            if (original) control[key] = (...args) => (eyesOn(node) ? original.apply(control, args) : undefined);
        }
        chain(node, "onConfigure", () => apply(node, false)); // 저장된 크기를 그대로 둔다
        chain(node, "onConnectionsChange", () => {
            if (!app.configuringGraph) apply(node, false);
        });
        apply(node, true);
    },
});
