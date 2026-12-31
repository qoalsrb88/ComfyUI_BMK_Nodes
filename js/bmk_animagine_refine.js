// js/bmk_animagine_refine.js
// BMK Animagine Refine — 위젯이 많은 노드를 평소에는 짧게 보여 준다.
//
// 캔버스(LiteGraph) 렌더러는 입력 옵션 advanced 를 숨기지 않아 35개 위젯이 전부 펼쳐진다.
//   1) advanced 위젯을 접고, 맨 아래 "고급 설정" 버튼으로 펼친다(상태는 노드 property 에 저장).
//   2) preset 이 "직접 설정" 이면 강도 위젯 7개는 접힌 상태에서도 보인다. 그때만 값이 쓰이기 때문이다.
//   3) 다른 노드와 연결된 위젯은 접지 않는다.
// 숨김은 화면 표시만 바꾼다. 값·직렬화 순서·실행에는 영향이 없다.
// Nodes 2.0(Vue) 은 advanced 접기를 자체 지원하므로 그때는 아무것도 숨기지 않는다.

import { app } from "../../scripts/app.js";

const NODE_CLASS = "BMKAnimagineRefine";
const PROP = "bmk_show_advanced";
const CUSTOM = "직접 설정";
const STRENGTHS = new Set([
    "body_denoise", "body_tile_cn", "body_line_cn", "cn_end", "face_denoise", "face_tile_cn", "face_line_cn",
]);

function isLinked(node, name) {
    const i = node.inputs?.findIndex((input) => input.widget?.name === name) ?? -1;
    return i >= 0 && node.isInputConnected(i);
}

function apply(node, resize) {
    const vue = !!globalThis.LiteGraph?.vueNodesMode;
    const open = !!node.properties[PROP];
    const custom = node.widgets.find((w) => w.name === "preset")?.value === CUSTOM;
    const before = node.computeSize()[1];
    for (const w of node.widgets) {
        if (w === node.bmkAdvancedButton) w.hidden = vue;
        else if (w.options?.advanced) {
            w.hidden = !(vue || open || (custom && STRENGTHS.has(w.name)) || isLinked(node, w.name));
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

app.registerExtension({
    name: "BMK.AnimagineRefine",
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

        chain(node.widgets.find((w) => w.name === "preset"), "callback", () => apply(node, true));
        chain(node, "onConfigure", () => apply(node, false)); // 저장된 크기를 그대로 둔다
        chain(node, "onConnectionsChange", () => {
            if (!app.configuringGraph) apply(node, false);
        });
        apply(node, true);
    },
});
