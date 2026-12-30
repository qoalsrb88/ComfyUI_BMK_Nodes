"""BMK Tag Organizer Core — 분류 팩으로 프롬프트를 정렬·구조화·필터한다.

ComfyUI 노드, BMK AI Studio, CLI가 함께 쓰는 단일 파일 코어다. 표준 라이브러리만
쓰고 ComfyUI를 import하지 않으므로 다른 저장소에 이 파일을 그대로 복사(vendor)해
쓸 수 있다. 데이터는 빌드 도구가 만든 태그 팩(tagpack.json.gz)에서 읽는다.

처리 순서:
    comment  // 주석을 떼어 낸다(comments: 뺌 / 구간 맨 위에 한 줄씩 남김)
    dialect  (input_dialect=auto) 표기로 입력 문법을 알아낸다(detect_dialect, dialect_priority)
    parse    입력 문법(comfyui / nai / anima)에 맞춰 토큰으로 나눈다. 문장 끝 마침표도 나누고 문장은 자연어 토큰으로
    resolve  소문자·밑줄 정규화 후 이름 → 별칭 순으로 찾는다
    guess    (guess 옵션) 팩에 없는 토큰의 분류를 패턴·끝말로 추정한다
    override (framing·view·gaze·pose 옵션) 프롬프트의 크롭·시점·시선·포즈 태그를 고른 태그로 바꾼다
    dedupe   같은 태그가 다시 나오면 첫 번째만 남긴다
    filter   카테고리 제외(프리셋 + exclude) → 등급(max_rating)
    rules    구도 규칙(크롭·시점·명시 규칙)
    place    배열 세팅(arrangement)의 청크, 또는 레이아웃 프리셋의 섹션에 배치(숨긴 청크는 뺀다)
    format   출력 문법으로 직렬화

원칙:
- 입력 문자열은 고치지 않고 새 문자열을 만든다.
- DB에 없는 토큰(unknown)과 아직 분류하지 않은 태그(etc)는 조용히 버리지 않는다.
- BREAK 로 나뉜 구간은 각각 따로 정리하고 BREAK 를 그대로 둔다.

배열 세팅(arrangement)은 여러 편집기에서 읽을 수 있는 공용 JSON 형식이다.
형식은 docs/arrangement.md, 편집기가 쓰는 카테고리·색·퀵 목록은 palette(), 레이아웃에서 시작할 때는
arrangement_from_layout(). 결과의 report["arranged"] 는 줄 → 청크 → 토큰(뺀 것 포함) 구조라
미리보기 화면이 뺀 태그를 제자리에 흐리게 그릴 수 있다.

버전 이력:
- v1: M0 — 최초 구현.
- v1.1: 명시 규칙에 multi_subject_exempt(여러 명이면 적용 안 함) 추가.
- v1.2: 배열 세팅(arrangement)·크롭/시점 덮어쓰기(framing·view)·팩에 없는 토큰 추정(guess),
        report 에 arranged(줄·청크 구조)와 토큰별 out(출력 문법 글자)·guess 추가.
- v1.3: 팩의 확장 DB(extra: DB ID → 키) — TagInfo.db, report 토큰의 db. 팩 스키마는 그대로라
        옛 코어는 이 칸을 무시하고, 새 코어는 이 칸이 없는 옛 팩을 전부 원본 태그로 읽는다.
- v1.4: 팩의 두 번째 원본(site: 원본 ID(e621) → 키) — TagInfo.site, report 토큰의 site. v1.3 과 같은 방식으로
        옛 코어는 무시하고, 이 칸이 없는 팩은 전부 Danbooru·확장 DB 태그로 읽는다.
- v1.5: 프롬프트 문법 — NAI 숫자 강조는 `1.1::x ::` 로 닫고 숫자 바로 뒤의 닫기를 바로 읽음(토큰 warning,
        report warnings, warning_text), `//` 주석(kind=comment, comments), `__와일드카드__` 가 든 조각은 문법 토큰
        (guess 면 남은 말로 자리 추정), 동적 프롬프트 `{a|b} x` 의 후보가 모두 같은 분류면 그 분류(guess=choice:…),
        문장 끝 마침표(sentences, kind=natural·시스템 카테고리 natural), 입력 문법 자동 인식(input_dialect=auto,
        detect_dialect, dialect_priority, report dialect.auto·evidence·conflict). 팩 스키마는 그대로 — 옛 팩에서는
        자연어 문장이 rest 로 가고, 옛 코어는 새 팩의 natural 섹션을 빈 섹션으로 둔다.
- v1.6: 시선 덮어쓰기(gaze: 여러 태그), 크롭·시점이 막는 태그(rules 의 framing·view.blocks), report 의 gaze_blocked,
        칩 토글(gaze_toggle), palette 의 gaze_conflicts. 팩 스키마는 그대로 — 옛 팩에는 시선 퀵 목록과 blocks 가
        없어 덮어쓰기만 동작한다.
- v1.7: 시점 덮어쓰기도 여러 태그(view), 칩 토글(view_toggle), palette 의 view_conflicts·view_lift, report 의
        view_lifted. 부위 어휘에 front_hips·back_hips·back_legs, 규칙 게이트의 unless_any, 배열 청크의 gap_after(빈 줄).
        팩 스키마는 그대로 — 옛 팩에서는 이전과 같이 동작한다.
- v1.8: 시선 규칙(rules 의 gaze 그룹): facing 이면 눈이 떠 있어야 성립하는 태그를 뺀다. 게이트의 keep·unless_prefix.
        팩 스키마는 그대로 — 옛 팩에는 gaze 그룹이 없어 이전과 같이 동작한다.
- v1.9: 포즈 덮어쓰기(pose: 여러 태그), rules.quick 의 pose_scope 안의 태그만 바꾼다. report 의 pose_blocked, 칩 토글(pose_toggle),
        palette 의 pose_conflicts. 팩 스키마는 그대로 — 옛 팩에는 포즈 퀵 목록과 범위가 없어 고른 태그를 더하기만 한다.
- v1.10: palette 의 gaze_grid(시선 칩 격자: 방향 × looking·facing)·pose_groups(포즈 칩 묶음). 정렬 동작은 그대로이고,
        옛 팩에서는 두 목록이 비어 칩을 예전처럼 한 줄로 늘어놓는다.
- v1.11: palette 의 framing_frame(크롭 태그별 틀의 위·아래)·view_dial(방향·높이 다이얼의 각도 구간). 정렬 동작은 그대로이고,
        옛 팩에서는 비어 있어 그림 조작이 맡는 태그가 없다.
"""

from __future__ import annotations

import gzip
import json
import logging
import os
import re
import threading
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple

logger = logging.getLogger(__name__)
_TAG = "[TagOrganizer]"

PACK_FORMAT = "tagorg-pack"
PACK_SCHEMA = 1
COLUMNS = ("key", "type", "count", "primary", "rating", "secondary", "regions", "identity", "status", "display")
_DEFAULTS = (None, 0, 0, "etc", "", (), (), 0, "", None)

RATINGS = ("g", "s", "q", "e")
DIALECTS = ("comfyui", "nai", "anima")
AUTO_DIALECT = "auto"                          # 입력 문법을 프롬프트에서 알아낸다(detect_dialect)
INPUT_DIALECTS = (AUTO_DIALECT,) + DIALECTS
DIALECT_PRIORITY = ("nai", "comfyui", "anima")  # 자동 인식: 신호가 섞였을 때·없을 때 앞의 것
COMMENT_MODES = ("remove", "keep")
RULE_GROUPS = ("framing", "view", "gaze", "explicit")
RULE_MODES = ("off", "report", "remove")
ORDERS = ("input", "popular", "alpha")
SYSTEM_CATEGORIES = ("etc", "unknown", "special", "natural")

TYPE_CUSTOM = -1  # 팩의 확장 DB 태그(danbooru.csv에 없는 모델 전용·폐기·내 태그 — 어느 DB인지는 TagInfo.db)
TYPE_GUESS = -2   # 추정한 토큰에 붙이는 임시 정보(팩에는 없음)
GUESS_BLOCK = "!" # 추정 규칙의 primary 가 이 값이면 매칭 토큰의 자동 추정을 차단한다

ARRANGEMENT_FORMAT = "tagorg-arrangement"
ARRANGEMENT_VERSION = 1
PALETTE_FORMAT = "tagorg-palette"
OVERRIDE_TARGETS = {"framing": "composition/framing", "view": "composition/angle", "gaze": "action/gaze",
                    "pose": "action/posture"}
REST_CHUNK = "rest"
DEFAULT_GUESS_HEADS = ("composition", "action", "clothes", "body", "object", "effect", "background")


# ─── 정규화 ──────────────────────────────────────────────────────

_WS = re.compile(r"\s+")
_ALNUM_RUN = re.compile(r"[a-z0-9]{2,}")


def is_kaomoji_name(name: str) -> bool:
    """밑줄을 공백으로 바꾸면 안 되는 이모티콘형 이름인지 판단한다(^_^, >_<, o_o).

    빌드 도구가 general 태그에만 적용한다. 영숫자 2글자 이상이 이어지지 않고
    괄호 한정자도 없는 이름이 대상이다.
    """
    return "_" in name and "(" not in name and not _ALNUM_RUN.search(name)


def normalize_key(text: str, kaomoji: Iterable[str] = ()) -> str:
    """조회용 키: 소문자, 밑줄→공백(이모티콘 제외), 공백 정리."""
    t = text.strip().lower()
    if t in kaomoji:
        return t
    return _WS.sub(" ", t.replace("_", " ")).strip()


# ─── 태그 팩 ─────────────────────────────────────────────────────

@dataclass(frozen=True)
class TagInfo:
    key: str
    type: int
    count: int
    primary: str
    rating: str
    secondary: Tuple[str, ...]
    regions: Tuple[str, ...]
    identity: bool
    status: str
    display: str
    db: str = ""        # 확장 DB ID(model·deprecated·user 등). 원본(Danbooru) 태그는 빈 값
    site: str = ""      # 두 번째 원본 ID(e621) — 그 원본에만 있는 태그. Danbooru 와 같은 이름은 빈 값

    @property
    def main(self) -> str:
        return self.primary.partition("/")[0]


class TagPack:
    """빌드된 태그 팩. load_pack()으로 읽으면 경로별로 캐시된다."""

    def __init__(self, data: Mapping[str, Any], path: str = "") -> None:
        if data.get("format") != PACK_FORMAT:
            raise ValueError("태그 팩 형식이 아닙니다 (format != tagorg-pack).")
        if data.get("schema") != PACK_SCHEMA:
            raise ValueError(f"지원하지 않는 태그 팩 스키마입니다: {data.get('schema')} (지원: {PACK_SCHEMA})")
        if tuple(data.get("columns", ())) != COLUMNS:
            raise ValueError("태그 팩의 columns 정의가 코어와 맞지 않습니다. 팩을 다시 빌드하세요.")
        self.path = path
        self.version: str = data.get("version", "")
        self.source: Dict[str, Any] = dict(data.get("source", {}))
        self.taxonomy: Dict[str, Any] = data["taxonomy"]
        self.rules: Dict[str, Any] = data.get("rules", {})
        self.layouts: Dict[str, Any] = data["layouts"]
        self.presets: Dict[str, Any] = data["presets"]
        self.guess: Dict[str, Any] = dict(data.get("guess") or {})
        self.kaomoji = frozenset(data.get("kaomoji", ()))
        self._guess_rules: Optional[List["GuessRule"]] = None
        self._rows: Dict[str, Sequence[Any]] = {row[0]: row for row in data["tags"]}
        self._aliases: Dict[str, str] = dict(data.get("aliases", {}))
        self._overlay_infos: Dict[str, TagInfo] = {}
        self._overlay_aliases: Dict[str, str] = {}
        self._suggest_index: Optional[Tuple[Dict[str, List[str]], Dict[str, List[str]]]] = None
        self._suggest_cache: Dict[Tuple[str, int], List[Dict[str, Any]]] = {}
        # 확장 DB {DB ID: [키]} — 옛 팩에는 없다(전부 원본 태그로 본다)
        self.extra_dbs: Tuple[str, ...] = tuple(data.get("extra") or {})
        self._db: Dict[str, str] = {key: db for db, keys in (data.get("extra") or {}).items() for key in keys}
        # 두 번째 원본 {원본 ID: [키]} — 옛 팩에는 없다
        self.sites: Tuple[str, ...] = tuple(data.get("site") or {})
        self._site: Dict[str, str] = {key: s for s, keys in (data.get("site") or {}).items() for key in keys}
        self._infos: Dict[str, TagInfo] = {}
        self.categories: Dict[str, Set[str]] = {
            c["id"]: {s["id"] for s in c.get("subs", ())} for c in self.taxonomy["categories"]
        }
        for sys_cat in SYSTEM_CATEGORIES:
            self.categories.setdefault(sys_cat, set())

    def __len__(self) -> int:
        if not self._overlay_infos:
            return len(self._rows)
        return len(self._rows) + sum(1 for k in self._overlay_infos if k not in self._rows)

    def get(self, key: str) -> Optional[TagInfo]:
        ov = self._overlay_infos.get(key)
        if ov is not None:
            return ov
        info = self._infos.get(key)
        if info is not None:
            return info
        row = self._rows.get(key)
        if row is None:
            return None
        vals = list(row) + list(_DEFAULTS[len(row):])
        info = TagInfo(
            key=vals[0],
            type=int(vals[1]),
            count=int(vals[2]),
            primary=vals[3] or "etc",
            rating=vals[4] or "",
            secondary=tuple(vals[5] or ()),
            regions=tuple(vals[6] or ()),
            identity=bool(vals[7]),
            status=vals[8] or "",
            display=vals[9] or vals[0],
            db=self._db.get(key, ""),
            site=self._site.get(key, ""),
        )
        self._infos[key] = info
        return info

    def resolve(self, key: str) -> Tuple[Optional[TagInfo], bool]:
        """(태그 정보, 별칭으로 찾았는지). 이름이 우선이고 없으면 별칭을 본다."""
        info = self.get(key)
        if info is not None:
            return info, False
        target = self._overlay_aliases.get(key) or self._aliases.get(key)
        if target is not None:
            return self.get(target), True
        return None, False

    def is_known(self, key: str) -> bool:
        return key in self._overlay_infos or key in self._rows or key in self._overlay_aliases or key in self._aliases

    def with_overlay(self, custom_tags: Iterable[Mapping[str, Any]] = (),
                     extra_guess: Iterable[Mapping[str, Any]] = (),
                     extra_no_head: Iterable[str] = ()) -> "TagPack":
        """원본 팩을 바꾸지 않고 런타임 커스텀 태그·추가 추정 규칙을 앞쪽 우선순위로 얹은 얇은 복제본을 돌려준다."""
        clone = object.__new__(TagPack)
        clone.path = self.path
        clone.version = self.version
        clone.source = self.source
        clone.taxonomy = self.taxonomy
        clone.rules = self.rules
        clone.layouts = self.layouts
        clone.presets = self.presets
        clone.kaomoji = self.kaomoji
        clone._rows = self._rows
        clone._aliases = self._aliases
        clone.extra_dbs = self.extra_dbs
        clone._db = self._db
        clone.sites = self.sites
        clone._site = self._site
        clone._infos = self._infos
        clone.categories = self.categories
        clone._overlay_infos = dict(self._overlay_infos)
        clone._overlay_aliases = dict(self._overlay_aliases)
        clone._suggest_index = self._suggest_index
        clone._suggest_cache = {}
        for item in custom_tags:
            raw_name = str(item.get("name", "")).strip()
            if not raw_name:
                continue
            key = raw_name.lower() if is_kaomoji_name(raw_name.lower()) else normalize_key(raw_name, self.kaomoji)
            if not key:
                continue
            primary = str(item.get("primary", "") or "etc").strip().lower()
            secondary = tuple(_str_list(item.get("secondary")))
            regions = tuple(_str_list(item.get("regions")))
            rating = str(item.get("rating", "") or "").strip().lower()
            identity = bool(item.get("identity"))
            clone._overlay_infos[key] = TagInfo(
                key=key, type=TYPE_CUSTOM, count=0, primary=primary, rating=rating,
                secondary=secondary, regions=regions, identity=identity,
                status="local", display=raw_name, db="local",
            )
            for alias in _str_list(item.get("aliases")):
                ak = alias.lower() if is_kaomoji_name(alias.lower()) else normalize_key(alias, self.kaomoji)
                if ak and ak != key:
                    clone._overlay_aliases[ak] = key
        extra_g = list(extra_guess)
        extra_nh = [str(x).strip() for x in extra_no_head if str(x).strip()]
        if extra_g or extra_nh:
            merged_guess = dict(self.guess)
            if extra_g:
                base_rules = list(self.guess.get("rules") or self.guess.get("patterns") or ())
                combined = extra_g + base_rules
                merged_guess["patterns"] = [r for r in combined if str(r.get("primary", "")).strip() != GUESS_BLOCK]
                if any(str(r.get("primary", "")).strip() == GUESS_BLOCK for r in combined):
                    merged_guess["rules"] = combined
                else:
                    merged_guess.pop("rules", None)
            if extra_nh:
                merged_guess["no_head"] = list(dict.fromkeys([*extra_nh, *(self.guess.get("no_head") or ())]))
            clone.guess = merged_guess
            clone._guess_rules = None
        else:
            clone.guess = self.guess
            clone._guess_rules = self._guess_rules
        return clone


_CACHE: Dict[str, Tuple[Tuple[int, int], TagPack]] = {}
_CACHE_LOCK = threading.Lock()


def default_pack_path() -> str:
    """TAGORG_PACK 환경 변수 → 이 파일 옆 data/ → build/ 순으로 찾는다."""
    env = os.environ.get("TAGORG_PACK")
    if env:
        return env
    here = os.path.dirname(os.path.abspath(__file__))
    for rel in ("data/tagpack.json.gz", "build/tagpack.json.gz", "tagpack.json.gz"):
        candidate = os.path.join(here, rel)
        if os.path.isfile(candidate):
            return candidate
    raise FileNotFoundError(
        "태그 팩(tagpack.json.gz)을 찾을 수 없습니다. 빌드 도구로 만들거나 TAGORG_PACK 환경 변수로 경로를 지정하세요."
    )


def read_pack_data(path: str) -> Dict[str, Any]:
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8") as f:
        return json.load(f)


def load_pack(path: Optional[str] = None) -> TagPack:
    """팩을 읽어 캐시한다. 파일이 바뀌면(mtime·크기) 다시 읽는다."""
    path = os.path.abspath(path or default_pack_path())
    st = os.stat(path)
    sig = (st.st_mtime_ns, st.st_size)
    with _CACHE_LOCK:
        hit = _CACHE.get(path)
        if hit is not None and hit[0] == sig:
            return hit[1]
    pack = TagPack(read_pack_data(path), path)
    with _CACHE_LOCK:
        _CACHE[path] = (sig, pack)
    logger.debug("%s loaded pack %s (%d tags) from %s", _TAG, pack.version, len(pack), path)
    return pack


# ─── 선택자 ──────────────────────────────────────────────────────

@dataclass(frozen=True)
class Selector:
    """main, main/sub, 뒤에 @identity, 또는 * (전부)."""

    text: str
    main: str
    sub: str
    identity: bool

    @classmethod
    def parse(cls, text: str) -> "Selector":
        raw = text.strip().lower()
        sel = raw
        identity = False
        if sel.endswith("@identity"):
            identity = True
            sel = sel[: -len("@identity")]
        main, _, sub = sel.partition("/")
        return cls(raw, main.strip(), sub.strip(), identity)

    def matches(self, category: str, identity: bool = False) -> bool:
        if self.main == "*":
            return not self.identity or identity
        main, _, sub = category.partition("/")
        if main != self.main:
            return False
        if self.sub and sub != self.sub:
            return False
        return not self.identity or identity

    def validate(self, categories: Mapping[str, Set[str]]) -> Optional[str]:
        if self.main == "*":
            return None
        if self.main not in categories:
            return f"알 수 없는 카테고리: {self.text}"
        if self.sub and self.sub not in categories[self.main]:
            return f"알 수 없는 서브 카테고리: {self.text}"
        return None


def parse_selectors(value: Any) -> List[Selector]:
    if not value:
        return []
    items = re.split(r"[,\n]", value) if isinstance(value, str) else list(value)
    return [Selector.parse(s) for s in items if str(s).strip()]


# ─── 옵션과 결과 ──────────────────────────────────────────────────

@dataclass
class Options:
    preset: str = "sort_only"
    exclude: Any = ()                   # "a, b" 문자열 또는 선택자 목록
    max_rating: str = "e"               # 이 등급을 넘는 태그를 뺀다
    rules: Any = "remove"               # 모든 그룹에 같은 모드, 또는 {그룹: 모드}
    rule_overrides: Dict[str, str] = field(default_factory=dict)  # 명시 규칙 id → 모드
    layout: str = "default"
    input_dialect: str = "comfyui"      # comfyui / nai / anima / auto(프롬프트에서 알아냄)
    output_dialect: str = ""            # 비우면 입력과 같음(auto 면 알아낸 문법)
    dialect_priority: Any = ""          # auto 의 우선순위("nai, comfyui, anima" 또는 목록). 빠진 것은 기본 순서로 뒤에
    comments: str = "remove"            # // 주석: remove(뺌) / keep(구간 맨 위에 한 줄씩)
    sentences: bool = True              # 문장 끝 마침표(". ")를 쉼표처럼 나누고, 문장은 자연어 토큰(natural)으로
    line_per_section: bool = True
    trailing_comma: bool = True
    dedupe: bool = True
    resolve_aliases: bool = True        # 별칭을 대표 이름으로 바꿔 출력
    match_secondary: bool = False       # 제외 판정에 보조 카테고리도 쓴다
    order: str = "input"                # 섹션 안 순서: input / popular / alpha
    arrangement: Any = None             # 배열 세팅(dict 또는 JSON 글). 주면 layout 대신 쓴다
    framing: str = ""                   # 크롭 덮어쓰기: composition/framing 태그(쉼표로 여럿). 비우면 프롬프트 그대로
    view: str = ""                      # 시점 덮어쓰기: composition/angle 태그
    gaze: str = ""                      # 시선 덮어쓰기: action/gaze 태그(쉼표로 여럿). 크롭·시점이 막는 태그는 넣지 않는다
    pose: str = ""                      # 포즈 덮어쓰기: action/posture 태그(쉼표로 여럿). 크롭이 막는 태그는 넣지 않는다
    guess: bool = False                 # 팩에 없는 토큰의 분류를 패턴·끝말로 추정한다(임시 편입)

    @classmethod
    def coerce(cls, value: Any) -> "Options":
        if value is None:
            return cls()
        if isinstance(value, Options):
            return value
        if isinstance(value, Mapping):
            known = {k: v for k, v in value.items() if k in cls.__dataclass_fields__}
            unknown = set(value) - set(known)
            if unknown:
                raise ValueError("알 수 없는 옵션: " + ", ".join(sorted(unknown)))
            return cls(**known)
        raise TypeError("options 는 Options 또는 dict 여야 합니다.")

    def priority(self) -> Tuple[str, ...]:
        """자동 인식 우선순위. 적은 것을 앞에, 빠진 문법은 기본 순서(DIALECT_PRIORITY)로 뒤에 붙인다."""
        raw = self.dialect_priority
        if isinstance(raw, str):
            items = [s.strip().lower() for s in raw.replace(">", ",").split(",")]
        elif isinstance(raw, (list, tuple)):
            items = [str(s).strip().lower() for s in raw]
        else:
            raise ValueError("dialect_priority 는 \"nai, comfyui, anima\" 같은 글이나 목록이어야 합니다.")
        items = [s for s in items if s]
        if any(s not in DIALECTS for s in items) or len(set(items)) != len(items):
            raise ValueError(f"dialect_priority 는 {', '.join(DIALECTS)} 를 겹치지 않게 적습니다: {raw}")
        return tuple(items) + tuple(d for d in DIALECT_PRIORITY if d not in items)

    def rule_modes(self) -> Dict[str, str]:
        if isinstance(self.rules, str):
            return {g: self.rules for g in RULE_GROUPS}
        modes = {g: "remove" for g in RULE_GROUPS}
        modes.update(dict(self.rules or {}))
        return modes

    def validate(self, pack: TagPack) -> List[Selector]:
        """옵션을 검사하고 제외 선택자 목록(프리셋 + exclude)을 돌려준다."""
        if self.preset not in pack.presets:
            raise ValueError(f"알 수 없는 프리셋: {self.preset} (가능: {', '.join(pack.presets)})")
        if self.layout not in pack.layouts:
            raise ValueError(f"알 수 없는 레이아웃: {self.layout} (가능: {', '.join(pack.layouts)})")
        if self.max_rating not in RATINGS:
            raise ValueError(f"max_rating 은 {'/'.join(RATINGS)} 중 하나여야 합니다.")
        if self.input_dialect not in INPUT_DIALECTS:
            raise ValueError(f"알 수 없는 문법: {self.input_dialect} (가능: {', '.join(INPUT_DIALECTS)})")
        if self.output_dialect and self.output_dialect not in DIALECTS:
            raise ValueError(f"알 수 없는 출력 문법: {self.output_dialect} (가능: {', '.join(DIALECTS)})")
        self.priority()
        if self.comments not in COMMENT_MODES:
            raise ValueError(f"comments 는 {'/'.join(COMMENT_MODES)} 중 하나여야 합니다.")
        if self.order not in ORDERS:
            raise ValueError(f"order 는 {'/'.join(ORDERS)} 중 하나여야 합니다.")
        for group, mode in self.rule_modes().items():
            if group not in RULE_GROUPS or mode not in RULE_MODES:
                raise ValueError(f"규칙 설정이 잘못됐습니다: {group}={mode}")
        for rid, mode in self.rule_overrides.items():
            if mode not in RULE_MODES:
                raise ValueError(f"규칙 설정이 잘못됐습니다: {rid}={mode}")
        sels = parse_selectors(pack.presets[self.preset].get("exclude", ())) + parse_selectors(self.exclude)
        errors = [e for e in (s.validate(pack.categories) for s in sels) if e]
        if errors:
            raise ValueError("; ".join(errors))
        return sels


@dataclass
class Token:
    text: str                      # 가중치를 뗀 본문(이스케이프 해제)
    weight: float = 1.0
    verbatim: Optional[str] = None  # 입력에 적힌 그대로(혼자인 세그먼트일 때만)
    kind: str = "tag"              # tag / unknown / special / comment(// 주석) / natural(마침표로 끝나는 문장)
    opaque: bool = False           # 해석하지 않고 통째로 보존(문장 중간 강조 등)
    prefix: str = ""               # artist / source# / target# / mutual#
    core: str = ""                 # 접두를 뗀 본문
    key: str = ""
    info: Optional[TagInfo] = None
    alias_of: str = ""             # 별칭으로 찾았을 때 입력 키
    primary: str = ""
    removed: str = ""
    flagged: str = ""
    section: str = ""              # 배치된 청크(배열) 또는 섹션(레이아웃) id. 뺀 토큰도 갈 자리를 적는다
    chunk: int = 0                 # BREAK 구간 번호
    order: int = 0
    guess: str = ""                # 추정 근거: pattern:<패턴> / head:<끝말 태그>
    injected: str = ""             # 덮어쓰기로 넣은 태그: framing / view
    warning: str = ""              # 입력 문법 경고: nai_number:<숫자>(NAI 가 가중치로 읽는 숫자 닫기)
    slot: int = -1                 # 배치된 청크의 순번(줄 순서대로 펼친 번호)
    member: int = 0                # 청크 안 멤버 순번(서브 순서)
    index: int = 0                 # report["tokens"] 의 위치

    @property
    def identity(self) -> bool:
        return bool(self.info and self.info.identity)


@dataclass
class Result:
    text: str
    removed_text: str
    report: Dict[str, Any]
    tokens: List[Token]


# ─── 파싱 ────────────────────────────────────────────────────────

_ESC_OPEN = "\x01"
_ESC_CLOSE = "\x02"
_BREAK = re.compile(r"\bBREAK\b")
_EXTRA_NET = re.compile(r"<\w+:[^<>]+>")          # <lora:name:0.8> 같은 확장 토큰
_WILDCARD = re.compile(r"__[\w./*\-]+__")
_NAI_NUM = re.compile(r"(-?\d+(?:\.\d+)?)::")
_ACTION_PREFIX = re.compile(r"^(source|target|mutual)#", re.IGNORECASE)


def _protect(s: str) -> str:
    return s.replace("\\(", _ESC_OPEN).replace("\\)", _ESC_CLOSE)


def _restore(s: str) -> str:
    return s.replace(_ESC_OPEN, "\\(").replace(_ESC_CLOSE, "\\)")


def _unescape(s: str) -> str:
    return s.replace(_ESC_OPEN, "(").replace(_ESC_CLOSE, ")").replace("\\(", "(").replace("\\)", ")")


def _escape_parens(s: str) -> str:
    return s.replace("(", "\\(").replace(")", "\\)")


def _nai_number_closes(text: str, end: int) -> bool:
    """`N::` 뒤에 강조할 내용이 없으면(끝·쉼표·줄바꿈·닫는 괄호) 새 강조가 아니라 글자 N 과 닫는 `::` 다.

    `1.1::year 2024::` 처럼 숫자로 끝나는 태그를 닫은 경우다(NAI 는 2024 를 가중치로 읽고 경고한다).
    """
    rest = text[end:].lstrip(" \t")
    return not rest or rest[0] in ",\n}]"


Known = Optional[Callable[[str], bool]]   # 글 → 팩에 있는 이름·별칭인지(정규화는 이 함수가)

# 마침표 앞에 와도 문장 끝이 아닌 약어(st. louis, dr. stone, super smash bros. melee)
_ABBREVIATIONS = frozenset(("mr", "mrs", "ms", "dr", "st", "jr", "sr", "inc", "ltd", "bros", "vs", "ver", "vol",
                            "mt", "ft", "prof"))
_SPAN_WORDS = 10    # 마침표를 사이에 둔 팩 이름을 찾을 때 양쪽으로 보는 단어 수
_NUM_OPENERS = re.compile(r"-?\d+(?:\.\d+)?::")
_COMFY_WEIGHT = r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"   # float() 가 읽는 가중치(.8, +1.2, 1e-1)
_COMFY_WEIGHT_TAIL = re.compile(r":\s*" + _COMFY_WEIGHT + r"\s*$")


def _name_forms(text: str) -> List[str]:
    """팩 이름인지 볼 글의 모양들: 그대로, 이스케이프를 푼 것, 바깥 가중치를 한 겹씩 벗긴 것
    ((x:1.2) → x, 1.2::x:: → x, {x}·[x] → x). 이름에 든 괄호(st. louis (azur lane))는 짝이 맞는 바깥 한 겹만 벗긴다."""
    s = text.strip().replace("\\(", "(").replace("\\)", ")")
    forms = [text.strip(), s]
    for _ in range(4):
        m = re.match(r"^-?\d+(?:\.\d+)?::(.*?)(?:\s*::)?$", s, re.DOTALL)
        if m:
            s = m.group(1).strip()
        elif len(s) > 1 and s[0] == "(" and s[-1] == ")":
            s = _COMFY_WEIGHT_TAIL.sub("", s[1:-1]).strip()
        elif len(s) > 1 and (s[0], s[-1]) in (("{", "}"), ("[", "]")):
            s = s[1:-1].strip()
        else:
            break
        forms.append(s)
    return forms


def _sentence_end(text: str, i: int, left: str, known: Known) -> bool:
    """text[i] 의 '.' 이 문장 끝(쉼표처럼 나눔)인지.

    뒤가 빈칸·줄끝이고(1.5, a.i., ._. 는 아님) 앞이 글자일 때. 마침표를 사이에 둔 팩 이름(monkey d. luffy,
    st. louis (azur lane) 등)이 있으면 나누지 않고, 마침표로 끝나는 팩 이름(super smash bros.)이면 그 뒤에서 나눈다.
    팩 이름이 아니면 앞 단어가 이니셜·점 든 약어(u.a.)·_ABBREVIATIONS 일 때 나누지 않는다.
    다른 문법의 가중치 표기(ComfyUI 입력의 `0.8::kaiboukan no. 30 (kancolle)::`, `{st. louis …}`)는 벗기고 본다.
    """
    nxt = text[i + 1] if i + 1 < len(text) else ""
    if nxt and not nxt.isspace():
        return False
    prev = text[i - 1] if i else ""
    if not (prev.isalnum() or prev in ")]}'\"" + _ESC_CLOSE):
        return False
    words = [w.lstrip("{[") for w in _NUM_OPENERS.sub(" ", _unescape(left)).split()]
    words = [w for w in words if w]
    if not words:
        return False
    if known is not None:
        end = min([p for p in (text.find(",", i), text.find("\n", i)) if p >= 0] or [len(text)])
        right = re.sub(r"::|[{}\[\]]", " ", _unescape(text[i + 1:end])).split()[:_SPAN_WORDS]
        lw = words[-_SPAN_WORDS:]
        heads = [" ".join(lw[-a:]) + "." for a in range(1, len(lw) + 1)]
        if any(known(h + " " + " ".join(right[:b])) for h in heads for b in range(1, len(right) + 1)):
            return False
        if any(known(h) for h in heads):
            return True
    word = words[-1].lower().lstrip("([{\"'")
    return not ((len(word) == 1 and word.isalpha()) or "." in word or word in _ABBREVIATIONS)


def _split_segments(text: str, dialect: str, known: Known = None, sentences: bool = False) -> List[str]:
    """괄호 밖의 쉼표·줄바꿈으로 나눈다. 괄호가 안 맞으면 단순 분할로 물러난다.

    sentences 면 괄호 밖의 문장 끝 마침표(_sentence_end)에서도 나눈다. 마침표는 앞 조각 끝에 남는다.
    """
    out: List[str] = []
    buf: List[str] = []
    depth = 0
    num_open = 0
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if sentences and ch == "." and depth == 0 and num_open == 0 and _sentence_end(text, i, "".join(buf), known):
            buf.append(ch)
            out.append("".join(buf))
            buf = []
            i += 1
            continue
        if dialect == "nai":
            if num_open and text.startswith("::", i):
                num_open -= 1
                buf.append("::")
                i += 2
                continue
            m = _NAI_NUM.match(text, i)
            if m and (i == 0 or text[i - 1] in " ,\n{["):
                if _nai_number_closes(text, m.end()):
                    num_open = max(0, num_open - 1)
                else:
                    num_open += 1
                buf.append(m.group(0))
                i = m.end()
                continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}" and depth > 0:
            depth -= 1
        if ch in ",\n" and depth == 0 and num_open == 0:
            out.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
        i += 1
    out.append("".join(buf))
    if depth or num_open:
        out = re.split(r"[,\n]", text)
    return [s.strip() for s in out if s.strip()]


def _comfy_groups(s: str) -> List[str]:
    """ComfyUI parse_parentheses 와 같은 방식으로 최상위 괄호 묶음을 나눈다."""
    result: List[str] = []
    current = ""
    nesting = 0
    for ch in s:
        if ch == "(":
            if nesting == 0:
                if current:
                    result.append(current)
                current = "("
            else:
                current += ch
            nesting += 1
        elif ch == ")":
            nesting -= 1
            if nesting == 0:
                result.append(current + ")")
                current = ""
            else:
                current += ch
        else:
            current += ch
    if current:
        result.append(current)
    return result


def _comfy_weights(s: str, weight: float = 1.0, grouped: bool = False) -> List[Tuple[str, float, bool]]:
    """ComfyUI token_weights 와 같은 규칙: 맨괄호 ×1.1, (x:w)는 w로 바꾼다."""
    out: List[Tuple[str, float, bool]] = []
    for x in _comfy_groups(s):
        if len(x) >= 2 and x[0] == "(" and x[-1] == ")":
            inner = x[1:-1]
            w = weight * 1.1
            colon = inner.rfind(":")
            if colon > 0:
                try:
                    w = float(inner[colon + 1:])
                    inner = inner[:colon]
                except ValueError:
                    pass
            out += _comfy_weights(inner, w, True)
        else:
            out.append((x, weight, grouped))
    return out


def _nai_weights(s: str, notes: Optional[Dict[int, str]] = None) -> List[Tuple[str, float, bool]]:
    """NovelAI: {x} ×1.05, [x] ÷1.05, 1.2::x:: 숫자 강조. 괄호 ()는 글자 그대로.

    숫자로 끝나는 태그를 빈칸 없이 닫으면(`as109::`, `year 2024::`) 닫기로 읽고, NAI 는 그 숫자를 가중치로 읽는다는
    것을 notes[조각 번호] = "nai_number:<숫자>" 로 남긴다(출력은 `1.1::as109 ::` 처럼 띄운다).
    """
    out: List[Tuple[str, float, bool]] = []
    stack: List[Tuple[str, float]] = []
    buf: List[str] = []

    def flush() -> None:
        if buf:
            w = 1.0
            for _, m in stack:
                w *= m
            out.append(("".join(buf), w, bool(stack)))
            buf.clear()

    def note(number: str) -> None:
        if notes is not None and out:
            notes[len(out) - 1] = "nai_number:" + number

    i, n = 0, len(s)
    while i < n:
        if stack and stack[-1][0] == "num" and s.startswith("::", i):
            tail = re.search(r"-?\d+(?:\.\d+)?$", "".join(buf))
            flush()
            if tail:
                note(tail.group(0))
            stack.pop()
            i += 2
            continue
        m = _NAI_NUM.match(s, i)
        if m and (i == 0 or s[i - 1] in " ,{["):
            if _nai_number_closes(s, m.end()):
                if stack and stack[-1][0] == "num":       # "1.1::year 2024::" — 2024 는 글자, :: 는 닫기
                    buf.append(m.group(1))
                    flush()
                    note(m.group(1))
                    stack.pop()
                else:                                     # 닫을 강조가 없으면 글자 그대로
                    buf.append(m.group(0))
                i = m.end()
                continue
            flush()
            stack.append(("num", float(m.group(1))))
            i = m.end()
            continue
        ch = s[i]
        if ch == "{":
            flush()
            stack.append(("{", 1.05))
        elif ch == "[":
            flush()
            stack.append(("[", 1 / 1.05))
        elif ch == "}" and stack and stack[-1][0] == "{":
            flush()
            stack.pop()
        elif ch == "]" and stack and stack[-1][0] == "[":
            flush()
            stack.pop()
        else:
            buf.append(ch)
        i += 1
    flush()
    return out


_COMMENT_START = re.compile(r"(?:^|(?<=[\s,]))//")
_COMMENT_MARK = "\x03"      # 주석을 뗀 자리(BREAK 로 나눈 뒤 어느 구간의 주석인지 세는 데 쓰고 지운다)


def _strip_comments(text: str, known: Known = None) -> Tuple[str, List[str]]:
    """줄마다 `//` 부터 줄 끝까지를 주석으로 떼어 낸다 → (주석 자리에 _COMMENT_MARK 를 둔 글, 주석들).

    `//` 가 줄 처음이거나 앞이 빈칸·쉼표일 때만(`.hack//`, `sp//dr`, `https://` 는 아님). 그 `//` 가 든 쉼표 사이
    조각(또는 그 안의 문장 끝 ". " 뒤)이 팩 이름이면(`z.a.t.o. // i love the world and everything in it`) 주석이 아니다.
    """
    lines: List[str] = []
    comments: List[str] = []
    for line in text.split("\n"):
        pos = -1
        for m in _COMMENT_START.finditer(line):
            start = line.rfind(",", 0, m.start()) + 1
            end = line.find(",", m.end())
            seg = line[start:end if end >= 0 else len(line)]
            heads = [seg] + [seg[k + 2:] for k in range(m.start() - start) if seg.startswith(". ", k)]
            if known is not None and any(known(f) for h in heads for f in _name_forms(h)):   # (이름:1.2) 도
                continue
            pos = m.start()
            break
        if pos < 0:
            lines.append(line)
            continue
        comments.append(line[pos:].strip())
        lines.append(line[:pos] + _COMMENT_MARK)
    return "\n".join(lines), comments


def _is_special(seg: str, dialect: str) -> bool:
    s = seg.strip()
    low = s.lower()
    if _EXTRA_NET.fullmatch(s) or _WILDCARD.search(s) or low.startswith("embedding:"):   # __와일드카드__ 가 든 조각
        return True
    if dialect != "nai" and "{" in s and "|" in s:   # 동적 프롬프트 {a|b}
        return True
    if dialect == "nai" and low.startswith("text:"):  # NAI 글자 렌더링
        return True
    return False


def _split_prefix(text: str, dialect: str, kaomoji: Iterable[str] = ()) -> Tuple[str, str]:
    t = text.strip()
    if t.lower().startswith("artist:"):
        return "artist", t[len("artist:"):].strip()
    if dialect == "anima" and t.startswith("@") and len(t) > 1 and t.lower() not in kaomoji:
        return "artist", t[1:].strip()
    m = _ACTION_PREFIX.match(t)
    if m:
        return m.group(1).lower() + "#", t[m.end():].strip()
    return "", t


def _known_fn(pack: Optional[TagPack]) -> Known:
    if pack is None:
        return None
    return lambda s: pack.is_known(normalize_key(s, pack.kaomoji))


def _sentence(seg: str, known: Known) -> Optional[str]:
    """마침표로 끝나는 조각 → 자연어 문장이면 None 이 아닌 글(입력 그대로).

    팩 이름(super smash bros.)이면 태그, 마침표를 떼면 팩 이름이거나 한 단어면(smile.) 마침표만 떼고 태그로 —
    그럴 때는 마침표를 뗀 조각을 돌려주지 않고 빈 글("")을 돌려준다. 두 단어 이상이고 팩에 없으면 문장.
    """
    s = seg.rstrip()
    if len(s) < 2 or not s.endswith(".") or s.endswith("..") or not (s[-2].isalnum() or s[-2] in ")]}'\"" + _ESC_CLOSE):
        return None
    literal = _unescape(s)
    if known is not None and known(literal):
        return None
    body = literal[:-1].strip()
    if (known is not None and known(body)) or " " not in body:
        return ""
    return s


def parse_prompt(text: str, dialect: str = "comfyui", pack: Optional[TagPack] = None,
                 sentences: bool = False) -> List[Token]:
    """한 구간(BREAK 없음)을 토큰으로 나눈다. pack 이 있으면 괄호가 이름의 일부인 태그를 알아본다.

    sentences 면 문장 끝 마침표에서도 나누고, 마침표로 끝나는 두 단어 이상의 조각(팩 이름 제외)은 자연어 토큰
    (kind=natural, 입력 그대로 출력)으로 둔다. 한 단어·팩 이름 + 마침표(smile.)는 마침표만 떼고 태그로 읽는다.
    """
    kaomoji = pack.kaomoji if pack is not None else frozenset()
    known = _known_fn(pack)
    text = _EXTRA_NET.sub(lambda m: "," + m.group(0) + ",", text)
    text = _protect(text)
    tokens: List[Token] = []
    for seg in _split_segments(text, dialect, known, sentences):
        raw = _restore(seg)
        if _is_special(raw, dialect):
            tokens.append(Token(text=raw, verbatim=raw, kind="special"))
            continue
        if sentences:
            natural = _sentence(seg, known)
            if natural:
                literal = _unescape(natural).strip()
                tokens.append(Token(text=literal, verbatim=_restore(natural).strip(), kind="natural", primary="natural"))
                continue
            if natural == "":
                seg = seg.rstrip()[:-1]
                raw = _restore(seg)
        if dialect != "nai" and pack is not None:
            literal = _unescape(seg)
            _, core = _split_prefix(literal, dialect, kaomoji)
            if pack.is_known(normalize_key(core, kaomoji)):
                tokens.append(Token(text=literal, verbatim=raw))
                continue
        notes: Dict[int, str] = {}
        pieces = _nai_weights(seg, notes) if dialect == "nai" else _comfy_weights(seg)
        grouped = any(g for _, _, g in pieces)
        plain = any(p.strip() for p, _, g in pieces if not g)
        if grouped and plain:
            # 문장 중간 강조(예: "a cat (sleeping:1.2)")는 해석하지 않고 그대로 둔다
            tokens.append(Token(text=_unescape(seg), verbatim=raw, kind="unknown", opaque=True))
            continue
        sub: List[Token] = []
        for pi, (ptext, weight, _) in enumerate(pieces):
            before = len(sub)
            for part in ptext.split(","):
                part = _unescape(part).strip()
                if part:
                    sub.append(Token(text=part, weight=weight))
            if pi in notes and len(sub) > before:
                sub[-1].warning = notes[pi]
        if len(sub) == 1 and not grouped:
            sub[0].verbatim = raw
        tokens += sub
    return tokens


def warning_text(reason: str) -> str:
    """토큰 warning(report["warnings"] 의 reason) → 한 줄 설명(관리 툴·CLI·노드가 같이 쓴다)."""
    kind, _, value = reason.partition(":")
    if kind == "nai_number":
        return f"NAI 는 '{value}::' 의 {value} 를 가중치로 읽습니다 — 닫기로 읽고, 출력은 '{value} ::' 로 띄웁니다"
    return reason


# 문법마다 그 문법에서만 뜻이 있는 표기. (이름, 식) — 숫자 없는 괄호 (cosplay) 는 어느 쪽이든 글자일 수 있어 보지 않는다
_DIALECT_SIGNS: Dict[str, Tuple[Tuple[str, Any], ...]] = {
    "nai": (
        ("숫자 강조", re.compile(r"(?<![\w.])-?\d+(?:\.\d+)?::")),
        ("{강조}", re.compile(r"\{[^{}|\n]*[^\W\d_][^{}|\n]*\}")),
        ("[약화]", re.compile(r"\[[^\[\]|:\n]*[^\W\d_][^\[\]|:\n]*\]")),
        ("source#·target#·mutual#", re.compile(r"(?:^|[,\n])\s*(?:source|target|mutual)#", re.IGNORECASE)),
        ("text:", re.compile(r"(?:^|[,\n])\s*text:", re.IGNORECASE)),
    ),
    "comfyui": (
        ("(태그:가중치)", re.compile(r"\([^()\n]*:\s*" + _COMFY_WEIGHT + r"\s*\)")),
        ("\\( 이스케이프", re.compile(r"\\[()]")),
        ("<lora:…>", _EXTRA_NET),
        ("embedding:", re.compile(r"\bembedding:", re.IGNORECASE)),
        ("{a|b} 동적 프롬프트", re.compile(r"\{[^{}\n]*\|[^{}\n]*\}")),
    ),
}
_ANIMA_ARTIST = re.compile(r"(?:^|[,\n])[\s(]*(@[^\s,()@][^,\n()]*)")
_EVIDENCE_CHARS = 40        # 근거로 남기는 글자 수(한 표기당)


def detect_dialect(text: str, priority: Sequence[str] = DIALECT_PRIORITY, kaomoji: Iterable[str] = (),
                   known: Known = None) -> Dict[str, Any]:
    """프롬프트의 문법을 알아낸다 → {"dialect", "evidence": {문법: [보기 글자…]}, "counts", "conflict"}.

    Anima 는 가중치·이스케이프가 ComfyUI 와 같고 `@작가` 만 다르므로(상위 호환) `@작가` 가 있으면 ComfyUI 표기가
    함께 있어도 anima 다. priority 는 NAI 표기와 ComfyUI·Anima 표기가 함께 있을 때(conflict), 그리고 아무 표기도
    없을 때(첫 문법) 쓴다. BREAK 는 쉼표처럼 조각 경계로 본다. known 을 주면 `@` 로 시작하는 팩 이름(Danbooru
    작가 `@ichigo`, `@ symbol` 등)은 Anima 표기로 세지 않는다.
    """
    kao = frozenset(kaomoji)
    text = _BREAK.sub(",", text)
    evidence: Dict[str, List[str]] = {}
    for dialect, signs in _DIALECT_SIGNS.items():
        for _, rx in signs:
            for m in rx.finditer(text):
                evidence.setdefault(dialect, []).append(m.group(0).strip(" ,\n")[:_EVIDENCE_CHARS])
    for m in _ANIMA_ARTIST.finditer(text):
        name = m.group(1).strip()
        if name.lower() in kao or normalize_key(name, kao) in kao or (known is not None and known(name)):
            continue
        evidence.setdefault("anima", []).append(name[:_EVIDENCE_CHARS])
    order = list(priority) + [d for d in DIALECT_PRIORITY if d not in priority]
    comfy = "anima" if "anima" in evidence else "comfyui"
    has_nai, has_comfy = "nai" in evidence, bool({"comfyui", "anima"} & set(evidence))
    if has_nai and has_comfy:
        dialect = min(("nai", comfy), key=order.index)
    elif has_nai:
        dialect = "nai"
    elif has_comfy:
        dialect = comfy
    else:
        dialect = order[0]
    return {"dialect": dialect, "evidence": {d: v[:5] for d, v in evidence.items()},
            "counts": {d: len(v) for d, v in evidence.items()}, "conflict": has_nai and has_comfy}


# ─── 분류·필터·규칙 ───────────────────────────────────────────────

_CHOICE = re.compile(r"\{([^{}]*)\}")
_CHOICE_LIMIT = 64          # 동적 프롬프트를 펼쳐 볼 최대 경우 수


def _choice_info(text: str, pack: TagPack) -> Optional[Tuple[TagInfo, str]]:
    """동적 프롬프트 `{red|blue} eyes` 를 펼친 후보가 모두 팩 태그이고 분류·고유 외형·부위가 같으면 그 분류.

    등급은 후보 중 가장 높은 것. `{2$$a|b}`·가중치·와일드카드가 섞였거나 후보가 너무 많으면 None(문법 토큰 그대로).
    """
    if "$$" in text or "::" in text or _WILDCARD.search(text):
        return None
    groups = _CHOICE.findall(text)
    if not groups or any("|" not in g for g in groups):
        return None
    options = [g.split("|") for g in groups]
    combos = 1
    for o in options:
        combos *= len(o)
    if combos > _CHOICE_LIMIT:
        return None
    pieces = _CHOICE.split(text)        # 글, 묶음, 글, 묶음, … 글
    names: List[str] = [""]
    for k, piece in enumerate(pieces):
        alts = options[k // 2] if k % 2 else [piece]
        names = [n + a for n in names for a in alts]
    infos: List[TagInfo] = []
    for name in names:
        info, _ = pack.resolve(normalize_key(_unescape(name), pack.kaomoji))
        if info is None or info.main in SYSTEM_CATEGORIES:
            return None
        infos.append(info)
    if len({(i.primary, i.identity, tuple(sorted(i.regions))) for i in infos}) != 1:
        return None
    rated = [i.rating for i in infos if i.rating in RATINGS]
    rating = max(rated, key=RATINGS.index) if rated else ""
    first = infos[0]
    merged = TagInfo(key=normalize_key(text, pack.kaomoji), type=TYPE_GUESS, count=0, primary=first.primary,
                     rating=rating, secondary=(), regions=first.regions, identity=first.identity, status="guess",
                     display=text)
    return merged, "choice:" + "|".join(i.key for i in infos)


def _classify(tokens: List[Token], pack: TagPack, opts: Options) -> None:
    for t in tokens:
        if t.kind in ("natural", "comment"):
            continue
        if t.kind == "special":
            t.primary = "special"
            hit = _choice_info(t.text, pack) if opts.input_dialect != "nai" else None
            if hit is not None:
                t.info, t.guess = hit
                t.primary = t.info.primary
            continue
        if t.opaque:
            t.primary = "unknown"
            continue
        t.prefix, t.core = _split_prefix(t.text, opts.input_dialect, pack.kaomoji)
        key = normalize_key(t.core, pack.kaomoji)
        info, via_alias = pack.resolve(key)
        t.info = info
        t.key = info.key if info is not None else key
        if via_alias:
            t.alias_of = key
        if info is not None:
            t.kind = "tag"
            t.primary = info.primary
        if t.prefix == "artist" and (info is None or info.main == "etc"):
            t.kind = "tag"
            t.primary = "style/artist"
        elif info is None:
            t.kind = "unknown"
            t.primary = "unknown"


def _dedupe(tokens: List[Token]) -> None:
    seen: Set[Tuple[str, str]] = set()
    for t in tokens:
        if t.kind in ("special", "comment"):
            continue
        ident = (t.prefix, t.key) if t.kind == "tag" else ("?", t.text.strip().lower())
        if ident in seen:
            t.removed = "duplicate"
        else:
            seen.add(ident)


# ─── 추정(guess) ─────────────────────────────────────────────────

_PHRASE_MIN_WORDS = 5   # 이 길이 이상 + 절 구분자가 있는 영문 구문은 앞쪽 핵심 명사구(NP Head)를 먼저 본다
_ARTICLES = frozenset(("a", "an", "the"))
_CLAUSE_SPLIT = frozenset((
    "with", "without", "in", "on", "at", "near", "above", "below", "under", "over",
    "beside", "behind", "around", "along", "across", "through", "into", "onto",
    "from", "to", "for", "by", "of", "that", "which", "who", "where", "while",
    "and", "or", "paired", "laced", "tied", "wrapped", "trimmed", "lined", "edged",
    "decorated", "adorned", "patterned", "covered", "covers", "covering",
    "divides", "divide", "divided", "hanging", "dangling", "falling", "flowing",
    "extending", "reaching", "featuring", "showing", "revealing",
))


@dataclass(frozen=True)
class GuessRule:
    """팩에 없는 토큰을 이 분류로 임시 편입하는 패턴. * 는 한 글자 이상(단어 여럿), re: 는 정규식.

    primary 가 '!'(GUESS_BLOCK)이면 매칭 토큰의 자동 추정을 차단해 unknown 으로 남긴다.
    """

    text: str
    regex: Any
    primary: str
    regions: Tuple[str, ...] = ()
    rating: str = ""
    identity: bool = False
    suffix: str = ""        # `* hair` 처럼 앞이 * 하나인 패턴의 끝말(hair). 더 긴 끝말 태그(armpit hair)가 이 패턴을 이긴다
    block: bool = False     # True 면 매칭 시 끝말·구문·종족 추정을 건너뛰고 unknown 유지


def _pattern_suffix(pattern: str) -> str:
    p = str(pattern).strip()
    if p.lower().startswith("re:") or not p.startswith("*") or "*" in p[1:]:
        return ""
    return normalize_key(p[1:])


def compile_pattern(pattern: str) -> Any:
    """와일드카드(holding *, * eyes) 또는 re:정규식을 정규화한 이름(소문자·공백)에 전체 일치하는 식으로."""
    p = str(pattern).strip()
    if p.lower().startswith("re:"):
        return re.compile(p[3:].strip(), re.IGNORECASE)
    key = normalize_key(p)
    if not key.replace("*", "").strip():
        raise ValueError(f"패턴에 글자가 없습니다: {pattern}")
    return re.compile(".+".join(re.escape(part) for part in key.split("*")))


def _category_error(primary: str, categories: Mapping[str, Set[str]]) -> Optional[str]:
    main, _, sub = primary.partition("/")
    if main not in categories or main in SYSTEM_CATEGORIES:
        return f"알 수 없는 카테고리: {primary}"
    if sub and sub not in categories[main]:
        return f"알 수 없는 서브 카테고리: {primary}"
    return None


def compile_guess_rules(items: Iterable[Any], pack: "TagPack", where: str = "guess") -> List[GuessRule]:
    """{"pattern", "primary", "regions"?, "rating"?, "identity"?} 목록. 잘못된 것이 있으면 ValueError."""
    if not isinstance(items, (list, tuple)):
        raise ValueError(f"{where} 는 규칙 목록이어야 합니다")
    rules: List[GuessRule] = []
    errors: List[str] = []
    vocab = set((pack.rules or {}).get("regions", ()))
    for i, item in enumerate(items):
        if not isinstance(item, Mapping):
            errors.append(f"{where}[{i}] 는 {{pattern, primary}} 여야 합니다")
            continue
        text = str(item.get("pattern", "")).strip()
        primary = str(item.get("primary", "")).strip().lower()
        is_block = primary == GUESS_BLOCK
        if not is_block:
            err = _category_error(primary, pack.categories) if primary else "primary 가 없습니다"
            if err:
                errors.append(f"{where}[{i}] {err}")
                continue
        try:
            regex = compile_pattern(text)
        except (re.error, ValueError) as e:
            errors.append(f"{where}[{i}] 패턴이 잘못됐습니다: {text} ({e})")
            continue
        if is_block:
            rules.append(GuessRule(text, regex, GUESS_BLOCK, (), "", False, "", True))
            continue
        regions = tuple(_str_list(item.get("regions")))
        bad = [r for r in regions if vocab and r not in vocab]
        if bad:
            errors.append(f"{where}[{i}] 없는 부위입니다: {', '.join(bad)}")
        rating = str(item.get("rating", "") or "")
        if rating and rating not in RATINGS:
            errors.append(f"{where}[{i}] rating 은 g/s/q/e 중 하나여야 합니다: {rating}")
        rules.append(GuessRule(text, regex, primary, regions, rating, bool(item.get("identity")), _pattern_suffix(text)))
    if errors:
        raise ValueError("; ".join(errors))
    return rules


def _pack_guess_rules(pack: "TagPack") -> List[GuessRule]:
    if pack._guess_rules is None:
        raw = pack.guess.get("rules") or pack.guess.get("patterns") or ()
        pack._guess_rules = compile_guess_rules(raw, pack, "pack.guess")
    return pack._guess_rules


_Hit = Tuple[str, Tuple[str, ...], str, bool, str]   # (primary, regions, rating, identity, 근거)


def _singular_plural_forms(phrase: str) -> List[str]:
    """양방향 단순 단복수 후보(정식 대표 태그 조회용, 별칭은 타지 않는다)."""
    cands: List[str] = []
    if phrase.endswith("ies") and len(phrase) > 4:
        cands.append(phrase[:-3] + "y")
    if phrase.endswith(("shes", "ches", "xes", "zes", "ses", "oes")) and len(phrase) > 4:
        cands.append(phrase[:-2])
    if phrase.endswith("s") and not phrase.endswith("ss") and len(phrase) > 3:
        cands.append(phrase[:-1])
    if not phrase.endswith("s"):
        cands.append(phrase + "s")
        if phrase.endswith(("sh", "ch", "x", "z", "o")):
            cands.append(phrase + "es")
    return cands


def _resolve_head(phrase: str, pack: TagPack, heads: Set[str], no_head: Set[str]) -> Optional[TagInfo]:
    """끝말 후보를 정식 대표 태그(별칭 제외)에서 찾고, 없으면 양방향 단복수 폴백으로 정식 대표 태그를 찾는다."""
    if not phrase or phrase in no_head:
        return None
    info = pack.get(phrase)
    if info is not None and info.type in (0, TYPE_CUSTOM) and info.main in heads and info.key not in no_head:
        return info
    for cand in _singular_plural_forms(phrase):
        if cand in no_head:
            continue
        alt = pack.get(cand)
        if alt is not None and alt.type in (0, TYPE_CUSTOM) and alt.main in heads and alt.key not in no_head:
            return alt
    return None


def _head_hit(words: Sequence[str], pack: TagPack, heads: Set[str],
              no_head: Set[str] = frozenset(), allow_whole: bool = False) -> Optional[Tuple[TagInfo, _Hit]]:
    """끝말: 뒤쪽 단어들(가장 긴 것부터)이 head_categories 의 general·커스텀 정식 태그(또는 단복수)면 그 분류."""
    start = 0 if allow_whole else 1
    for i in range(start, len(words)):
        info = _resolve_head(" ".join(words[i:]), pack, heads, no_head)
        if info is not None:
            return info, (info.primary, info.regions, info.rating, info.identity, "head:" + info.key)
    return None


def _clause_head_hit(words: Sequence[str], pack: TagPack, heads: Set[str],
                     no_head: Set[str]) -> Optional[Tuple[TagInfo, _Hit]]:
    """전치사·관계절이 포함된 긴 영문 자연어 구문(5단어 이상)은 앞쪽 핵심 명사구(NP)의 끝말을 우선 추출한다.

    예: `Split cutout sleeves that divide into multiple sections` → `sleeves` (`clothes/top`)
        `flared black jacket panels with orange piping ...` → `jacket` (`clothes/outer`)
        `side band of the shorts covers the outer thighs` → `shorts` (`clothes/bottom`)
    """
    if len(words) < _PHRASE_MIN_WORDS or not any(w in _CLAUSE_SPLIT for w in words[1:-1]):
        return None
    clauses: List[List[str]] = []
    cur: List[str] = []
    for w in words:
        if w in _CLAUSE_SPLIT:
            if cur:
                clauses.append(cur)
                cur = []
        else:
            cur.append(w)
    if cur:
        clauses.append(cur)
    for clause in clauses:
        trimmed = list(clause)
        while trimmed and trimmed[0] in _ARTICLES:
            trimmed.pop(0)
        if not trimmed:
            continue
        hit = _head_hit(trimmed, pack, heads, no_head, allow_whole=True)
        if hit is not None:
            info, (p, r, rt, idn, _) = hit
            return info, (p, r, rt, idn, "phrase:" + info.key)
        if len(trimmed) >= 2:
            # 마지막 단어가 팩에 없는 부분·장식 명사(`panels`, `fasteners` 등)일 때 한 칸 앞 명사까지 본다
            hit2 = _head_hit(trimmed[:-1], pack, heads, no_head, allow_whole=True)
            if hit2 is not None:
                info, (p, r, rt, idn, _) = hit2
                return info, (p, r, rt, idn, "phrase:" + info.key)
    return None


def _species_hit(words: Sequence[str], pack: TagPack) -> Optional[_Hit]:
    """종족 추정(data/guess.json 의 species): `[묘사] X girl|boy` 의 끝말 `X girl` 이 종족 태그면 그 분류
    (russian blue cat girl → cat girl), 아니면 `<동물> girl|boy`(merino sheep girl → sheep 이 동물)면 종족.

    종족 분류 전체를 끝말 대상으로 열지 않는 이유: 종족에 bat·seal·ghost 같은 한 단어 태그가 있어 baseball bat 이
    종족이 된다(팩 기준 정답 26%). girl·boy 로 끝나는 경우만은 기존 태그로 잰 정답이 7/7·199/199 다.
    """
    cfg = pack.guess.get("species") or {}
    primary = cfg.get("primary", "")
    if not primary or len(words) < 2 or words[-1] not in cfg.get("suffixes", ()):
        return None
    for i in range(1, len(words) - 1):
        info, _ = pack.resolve(" ".join(words[i:]))
        if info is not None and info.type in (0, TYPE_CUSTOM) and info.primary == primary:
            return info.primary, info.regions, info.rating, info.identity, "species:" + info.key
    animals = set(cfg.get("animals", ()))
    for i in range(len(words) - 1):
        info, _ = pack.resolve(" ".join(words[i:-1]))
        if info is not None and info.type in (0, TYPE_CUSTOM) and info.primary in animals:
            return primary, (), "", True, "animal:" + info.key
    return None


def _guess(tokens: List[Token], pack: TagPack, rules: Sequence[GuessRule], heads: Set[str]) -> None:
    """팩에 없는 토큰을 패턴(위에서부터) → 장문 NP 구문 → 끝말(정식 태그·단복수) → 종족 순으로 추정한다.

    `패턴 => !` 규칙에 맞으면 추정을 차단해 unknown 으로 남긴다.
    `* hair` 처럼 끝말이 정해진 패턴보다 그 끝말로 끝나는 더 긴 태그가 맞으면 그 태그를 쓴다(thick armpit hair →
    armpit hair, 패턴의 머리카락 아님). `holding *` 처럼 앞이 정해진 패턴은 끝말에 지지 않는다(holding chainsword).

    추정한 토큰은 kind=unknown 그대로(출력은 입력 글자 그대로)지만 분류·부위·등급을 얻어 제외·구도 규칙·배치에
    쓰인다. 구도 규칙의 기준(gate) 태그로는 쓰지 않는다. 와일드카드가 든 문법 토큰(`__haircolor__ hair`)도
    와일드카드를 아무 말(`* hair`)로 보고 추정해 자리를 정한다(kind=special 그대로, 출력도 그대로).
    """
    no_head = {normalize_key(str(x), pack.kaomoji) for x in pack.guess.get("no_head", ()) if str(x).strip()}
    for t in tokens:
        key = t.key
        if t.kind == "special":
            if t.guess or not _WILDCARD.search(t.text):
                continue
            key = normalize_key(_WILDCARD.sub(" * ", t.text))
            if not key.replace("*", "").strip():
                continue
        elif t.kind != "unknown" or t.opaque or not t.key:
            continue
        words = key.split(" ")
        head = _head_hit(words, pack, heads, no_head)
        hit: Optional[_Hit] = None
        blocked = False
        for rule in rules:
            if rule.regex.fullmatch(key):
                if rule.block:
                    blocked = True
                    break
                hit = (rule.primary, rule.regions, rule.rating, rule.identity, "pattern:" + rule.text)
                if rule.suffix and head is not None and head[0].key.endswith(" " + rule.suffix):
                    hit = head[1]
                break
        if blocked:
            continue
        if hit is None:
            clause_hit = _clause_head_hit(words, pack, heads, no_head)
            if clause_hit is not None:
                hit = clause_hit[1]
        if hit is None and head is not None:
            hit = head[1]
        if hit is None:
            hit = _species_hit(words, pack)
        if hit is None:
            continue
        primary, regions, rating, identity, why = hit
        t.primary, t.guess = primary, why
        t.info = TagInfo(key=key, type=TYPE_GUESS, count=0, primary=primary, rating=rating, secondary=(),
                         regions=tuple(regions), identity=identity, status="guess", display=t.core or t.text)


def _edit_distance(a: str, b: str, max_dist: int) -> int:
    """Damerau-Levenshtein 거리(인접 문자 뒤바뀜 포함). max_dist 를 넘으면 max_dist + 1 을 반환한다."""
    la, lb = len(a), len(b)
    if abs(la - lb) > max_dist:
        return max_dist + 1
    if a == b:
        return 0
    prev2 = None
    prev = list(range(lb + 1))
    for i in range(1, la + 1):
        curr = [i] + [0] * lb
        row_min = i
        ca = a[i - 1]
        for j in range(1, lb + 1):
            cost = 0 if ca == b[j - 1] else 1
            v = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            if prev2 is not None and i > 1 and j > 1 and ca == b[j - 2] and a[i - 2] == b[j - 1]:
                v = min(v, prev2[j - 2] + 1)
            curr[j] = v
            if v < row_min:
                row_min = v
        if row_min > max_dist:
            return max_dist + 1
        prev2, prev = prev, curr
    return prev[lb]


def _suggest_buckets(pack: TagPack) -> Tuple[Dict[str, List[str]], Dict[str, List[str]]]:
    """분류된 일반·커스텀 태그만 첫 글자·끝 글자 버킷으로 1회 지연 색인한다(대용량 팩 반복 스캔 방지)."""
    if pack._suggest_index is None:
        by_first: Dict[str, List[str]] = {}
        by_last: Dict[str, List[str]] = {}
        for k, row in pack._rows.items():
            if not k or len(k) < 2 or len(k) > 42:
                continue
            rtype = int(row[1])
            if rtype not in (0, TYPE_CUSTOM):
                continue
            primary = row[3] if len(row) > 3 else ""
            if not primary or primary == "etc":
                continue
            by_first.setdefault(k[0], []).append(k)
            by_last.setdefault(k[-1], []).append(k)
        pack._suggest_index = (by_first, by_last)
    return pack._suggest_index


def suggest_similar(text: str, pack: TagPack, limit: int = 3) -> List[Dict[str, Any]]:
    """팩에 없는 토큰에 대해 편집거리 1~2(또는 단복수) 이내의 유사 정식·커스텀 태그 후보를 돌려준다(자동 치환 없음)."""
    key = normalize_key(text, pack.kaomoji)
    if not key or pack.is_known(key) or len(key) < 3 or len(key) > 40:
        return []
    cache_key = (key, limit)
    cached = pack._suggest_cache.get(cache_key)
    if cached is not None:
        return [dict(x) for x in cached]
    max_dist = 1 if len(key) <= 5 else 2
    first, last = key[0], key[-1]
    klen = len(key)
    hits: List[Tuple[int, int, str, TagInfo]] = []
    seen: Set[str] = set()

    def consider(k: str) -> None:
        if k in seen or abs(len(k) - klen) > max_dist:
            return
        if not k or (k[0] != first and k[-1] != last):
            return
        d = _edit_distance(key, k, max_dist)
        if d > max_dist:
            return
        info = pack.get(k)
        if info is None or info.type not in (0, TYPE_CUSTOM) or info.primary == "etc":
            return
        seen.add(k)
        hits.append((d, -info.count, k, info))

    for k in pack._overlay_infos:
        consider(k)
    by_first, by_last = _suggest_buckets(pack)
    for k in by_first.get(first, ()):
        consider(k)
    for k in by_last.get(last, ()):
        consider(k)
    hits.sort(key=lambda x: (x[0], x[1], x[2]))
    out = [{"key": info.key, "display": info.display, "primary": info.primary, "distance": d, "count": info.count}
           for d, _, _, info in hits[:limit]]
    if len(pack._suggest_cache) >= 512:
        pack._suggest_cache.clear()
    pack._suggest_cache[cache_key] = out
    return [dict(x) for x in out]


def evaluate_guess_pattern(pattern: str, primary: str, pack: TagPack, sample_limit: int = 10) -> Dict[str, Any]:
    """추정 패턴 하나를 현재 팩의 분류된 일반·커스텀 태그에 시험 매칭해 정밀도·충돌 샘플을 계산한다."""
    compiled = compile_guess_rules([{"pattern": pattern, "primary": primary}], pack, "test")[0]
    target_main = compiled.primary.partition("/")[0]
    hits = exact = main_ok = 0
    conflicts: List[Dict[str, str]] = []
    seen: Set[str] = set()

    def scan(k: str) -> None:
        nonlocal hits, exact, main_ok
        if k in seen or not compiled.regex.fullmatch(k):
            return
        info = pack.get(k)
        if info is None or info.type not in (0, TYPE_CUSTOM) or not info.primary or info.primary == "etc":
            return
        seen.add(k)
        hits += 1
        if compiled.block:
            if len(conflicts) < sample_limit:
                conflicts.append({"key": info.key, "primary": info.primary})
            return
        if info.primary == compiled.primary:
            exact += 1
            main_ok += 1
        elif info.main == target_main:
            main_ok += 1
            if len(conflicts) < sample_limit:
                conflicts.append({"key": info.key, "primary": info.primary})
        elif len(conflicts) < sample_limit:
            conflicts.append({"key": info.key, "primary": info.primary})

    for k in pack._overlay_infos:
        scan(k)
    for k in pack._rows:
        scan(k)
    return {"pattern": compiled.text, "primary": compiled.primary, "block": compiled.block,
            "hits": hits, "exact": exact, "main": main_ok, "conflicts": conflicts}


# ─── 크롭·시점·시선·포즈 덮어쓰기 ─────────────────────────────────

def _override_lifts(pack: Any, group: str) -> Set[str]:
    """덮어쓰기에 함께 고를 수 있는, 대상 서브 카테고리 밖의 태그(시점의 multiple views)."""
    return set(((pack.rules or {}).get("quick") or {}).get(f"{group}_lift", ()))


def _overrides(pack: TagPack, opts: Options) -> List[Tuple[str, str, List[TagInfo]]]:
    """(그룹, 대상 서브 카테고리, 넣을 태그들). 대상 서브 카테고리의 태그와 그 그룹의 lift 태그만 받는다."""
    out = []
    for group, target in OVERRIDE_TARGETS.items():
        infos: List[TagInfo] = []
        lifts = _override_lifts(pack, group)
        for name in re.split(r"[,\n]", getattr(opts, group) or ""):
            if not name.strip():
                continue
            info, _ = pack.resolve(normalize_key(name, pack.kaomoji))
            if info is None or (info.primary != target and info.key not in lifts):
                raise ValueError(f"{group} 덮어쓰기는 {target} 태그여야 합니다: {name.strip()}")
            if info.key not in {i.key for i in infos}:
                infos.append(info)
        if infos:
            out.append((group, target, infos))
    return out


def _override_covers(t: Token, group: str, target: str, pack: TagPack) -> bool:
    """이 토큰이 덮어쓰기의 대상인가. 포즈는 action/posture 의 장소·구속 태그를 남기려고 정해 둔 범위만 본다."""
    if t.primary != target:
        return False
    if group != "pose":
        return True
    quick = pack.rules.get("quick") or {}
    scope = quick.get("pose_scope") or {}
    return t.key in quick.get("pose", ()) or t.key in scope.get("tags", ()) or t.key.startswith(tuple(scope.get("prefix", ())))


def _apply_overrides(tokens: List[Token], overrides, inject: bool, pack: TagPack, opts: Options) -> List[Token]:
    """대상 태그를 빼고(override:<그룹>) 고른 태그를 그 자리에 넣는다. 고른 태그가 이미 있으면 둔다.

    BREAK 첫 구간(inject)에는 늘 넣고, 다른 구간에는 그 구간에 대상 태그가 있었을 때만 바꾼다.
    시선·포즈는 크롭·시점 다음에 정한다: 그 구간의 크롭·시점이 막는 태그는 고르지 않은 것으로 본다.
    lift 태그(multiple views)만 골랐으면 고른 시점이 없는 것이므로 프롬프트의 시점을 그대로 두고 더하기만 한다.
    """
    for group, target, infos in overrides:
        if group in ("gaze", "pose"):
            blocked = _blocked_tags(_alive_keys(tokens), pack, opts)
            infos = [i for i in infos if i.key not in blocked or blocked[i.key][1] != "remove"]
            if not infos:
                continue
        keys = {i.key for i in infos}
        replacing = any(i.primary == target for i in infos)
        pos: Optional[int] = None
        for idx, t in enumerate(tokens):
            if t.removed or t.kind == "special" or not _override_covers(t, group, target, pack):
                continue
            pos = idx
            if replacing and not (t.kind == "tag" and t.key in keys):
                t.removed = f"override:{group}"
        if pos is None and not inject:
            continue
        have = {t.key for t in tokens if t.kind == "tag" and not t.removed}
        new = [Token(text=i.display, kind="tag", core=i.display, key=i.key, info=i, primary=i.primary, injected=group)
               for i in infos if i.key not in have]
        at = len(tokens) if pos is None else pos + 1
        tokens = tokens[:at] + new + tokens[at:]
    return tokens


def _apply_filters(tokens: List[Token], sels: List[Selector], opts: Options) -> None:
    limit = RATINGS.index(opts.max_rating)
    for t in tokens:
        if t.removed:
            continue
        cats = [t.primary]
        if opts.match_secondary and t.info is not None:
            cats += list(t.info.secondary)
        for sel in sels:
            if any(sel.matches(c, t.identity) for c in cats):
                t.removed = f"exclude:{sel.text}"
                break
        if t.removed:
            continue
        rating = t.info.rating if t.info is not None else ""
        if rating in RATINGS and RATINGS.index(rating) > limit:
            t.removed = f"rating:{rating}>{opts.max_rating}"


def _act(t: Token, mode: str, reason: str) -> None:
    if mode == "remove":
        t.removed = reason
    elif mode == "report" and not t.flagged:
        t.flagged = reason


def _is_multi_subject(present: Set[str], rules: Mapping[str, Any]) -> bool:
    cfg = rules.get("multi_subject") or {}
    if present & set(cfg.get("any", ())):
        return True
    return len(present & set(cfg.get("count_single", ()))) >= 2


def _alive_keys(tokens: List[Token]) -> Set[str]:
    return {t.key for t in tokens if t.kind == "tag" and not t.removed}


def _rule_groups(present: Set[str], pack: TagPack, opts: Options) -> List[Tuple[str, str, Mapping[str, Any]]]:
    """지금 프롬프트에 적용할 크롭·시점·시선 규칙: (그룹, 모드, 설정). 끄거나 면제된 그룹은 없다."""
    modes = opts.rule_modes()
    multi = _is_multi_subject(present, pack.rules)
    out = []
    for group in ("framing", "view", "gaze"):
        mode = modes[group]
        cfg = pack.rules.get(group) or {}
        if mode == "off" or present & set(cfg.get("exempt", ())):
            continue
        if multi and cfg.get("multi_subject_exempt", group == "view"):
            continue
        out.append((group, mode, cfg))
    return out


def _gate_active(gate: Mapping[str, Any], present: Set[str]) -> bool:
    if not present & set(gate["tags"]) or present & set(gate.get("unless_any", ())):
        return False
    return not any(key.startswith(prefix) for prefix in gate.get("unless_prefix", ()) for key in present)


def _blocked_tags(present: Set[str], pack: TagPack, opts: Options) -> Dict[str, Tuple[str, str, str]]:
    """규칙 그룹이 막는 태그 → (그룹, 모드, 기준 태그). 한 그룹의 기준 태그가 여럿이면 모두가 막는 것만 막는다.

    한 사람의 시선·시점을 맞추는 규칙이라 여러 명이면 쓰지 않는다(한 명은 고개가 잘리고 다른 한 명은 볼 수 있다).
    """
    out: Dict[str, Tuple[str, str, str]] = {}
    if _is_multi_subject(present, pack.rules):
        return out
    for group, mode, cfg in _rule_groups(present, pack, opts):
        active = [b for b in cfg.get("blocks", ()) if present & set(b["tags"])]
        if not active:
            continue
        blocks = set.intersection(*(set(b["block"]) for b in active))
        gates = ", ".join(sorted(present & {tag for b in active for tag in b["tags"]}))
        for tag in blocks:
            out.setdefault(tag, (group, mode, gates))
    return out


def _apply_rules(tokens: List[Token], pack: TagPack, opts: Options) -> None:
    rules = pack.rules
    modes = opts.rule_modes()
    alive = [t for t in tokens if not t.removed]
    present = {t.key for t in alive if t.kind == "tag"}
    multi = _is_multi_subject(present, rules)

    # 곧 빠질 시선은 기준으로 삼지 않는다(straight-on 이 뺄 facing away 때문에 눈 태그까지 빠지지 않게)
    blocked = _blocked_tags(present, pack, opts)
    gating = present - {tag for tag, (_, mode, _) in blocked.items() if mode == "remove"}

    # 부위 기반 규칙: 가려진 부위 → (그룹, 모드, 기준 태그)
    hidden: Dict[str, Tuple[str, str, str]] = {}
    spared: Dict[str, Set[str]] = {}        # 그룹 → 그 그룹이 가려도 남기는 태그
    for group, mode, cfg in _rule_groups(present, pack, opts):
        active = [g for g in cfg.get("gates", ()) if _gate_active(g, gating)]
        if not active:
            continue
        spared[group] = {tag for g in active for tag in g.get("keep", ())}
        # 기준 태그가 여럿이면(예: upper body + full body) 모두가 가리는 부위만 가린다
        regions = set.intersection(*(set(g.get("hide", ())) for g in active))
        for g in active:
            for tag, revealed in (g.get("reveal") or {}).items():
                if tag in present:
                    regions -= set(revealed)
        gates = ", ".join(sorted(gating & {tag for g in active for tag in g["tags"]}))
        for region in regions:
            hidden.setdefault(region, (group, mode, gates))

    if hidden:
        for t in alive:
            if t.info is None or not t.info.regions:
                continue
            regs = sorted(set(t.info.regions))
            if not all(r in hidden and t.key not in spared[hidden[r][0]] for r in regs):
                continue
            entries = sorted({hidden[r] for r in regs})
            mode = "remove" if all(e[1] == "remove" for e in entries) else "report"
            _act(t, mode, "rule:" + "; ".join(f"{g}({gates})" for g, _, gates in entries))

    # 크롭·시점과 함께 그릴 수 없는 태그
    for t in alive:
        if t.kind == "tag" and t.key in blocked:
            group, mode, gates = blocked[t.key]
            _act(t, mode, f"rule:{group}({gates})")

    # 명시 규칙
    for rule in rules.get("explicit", ()):
        rid = rule.get("id", "")
        mode = opts.rule_overrides.get(rid) or (modes["explicit"] if rule.get("default", "on") != "off" else "off")
        if mode == "off":
            continue
        if not present & set(rule.get("when_any", ())) or present & set(rule.get("unless_any", ())):
            continue
        if multi and rule.get("multi_subject_exempt"):   # 여러 명이면 누구에게 해당하는지 알 수 없다
            continue
        targets = set(rule.get("remove", ()))
        sels = parse_selectors(rule.get("remove_selectors", ()))
        for t in alive:
            if t.removed or (t.kind != "tag" and not t.guess):
                continue
            if t.key in targets or any(s.matches(t.primary, t.identity) for s in sels):
                _act(t, mode, f"rule:{rid}")


# ─── 배치·출력 ────────────────────────────────────────────────────

def _fmt_weight(w: float) -> str:
    return f"{w:.3f}".rstrip("0").rstrip(".")


def _nai_emphasis(body: str, w: float) -> str:
    """1.05 거듭제곱이면 {…}/[…] 로, 아니면 숫자 강조(1.2::… ::)로 쓴다.

    닫는 `::` 앞은 늘 띄운다 — 붙이면 NAI 가 `as109::`·`year 2024::` 의 숫자를 가중치로 읽는다.
    """
    for k in range(1, 6):
        if abs(w - 1.05 ** k) < 1e-6:
            return "{" * k + body + "}" * k
        if abs(w - 1.05 ** -k) < 1e-6:
            return "[" * k + body + "]" * k
    return f"{_fmt_weight(w)}::{body} ::"


_VERBATIM_KINDS = ("special", "comment", "natural")     # 해석하지 않고 입력 글자 그대로 내보내는 토큰


def _display(t: Token, opts: Options) -> str:
    if t.kind in _VERBATIM_KINDS or t.opaque:
        return t.verbatim or t.text
    if t.info is not None:
        if t.alias_of and not opts.resolve_aliases:
            return t.alias_of
        return t.info.display
    if t.kind == "tag":           # DB에 없는 작가(artist: 접두)
        return normalize_key(t.core)
    return t.core or t.text


def _format_token(t: Token, opts: Options, out_dialect: str) -> str:
    if t.kind in _VERBATIM_KINDS or t.opaque:
        return t.verbatim or t.text
    if t.kind == "unknown" and t.verbatim is not None and out_dialect == opts.input_dialect:
        return t.verbatim
    body = _display(t, opts)
    if t.prefix == "artist":
        body = ("@" if out_dialect == "anima" else "artist:") + body
    elif t.prefix:
        body = t.prefix + body
    if out_dialect != "nai":
        body = _escape_parens(body)
    if abs(t.weight - 1.0) > 1e-9:
        if out_dialect == "nai":
            return _nai_emphasis(body, t.weight)
        return f"({body}:{_fmt_weight(t.weight)})"
    return body


# ─── 배열 세팅·배치 ───────────────────────────────────────────────

_COLOR = re.compile(r"#[0-9a-fA-F]{6}")
_CHUNK_ID = re.compile(r"[\w.\-]+")


@dataclass
class Chunk:
    """출력 한 줄 안의 묶음. 배열 세팅의 청크, 또는 레이아웃의 섹션(except 가 있는 옛 방식)."""

    id: str
    label: str
    color: str
    members: List[Selector] = field(default_factory=list)   # 서브 순서대로
    tags: Set[str] = field(default_factory=set)             # 커스텀: 정규화한 태그 이름
    patterns: List[Any] = field(default_factory=list)        # 커스텀: 와일드카드·정규식
    hidden: bool = False                                     # 이 청크의 태그를 뺀다(hidden:<id>)
    excepts: List[Selector] = field(default_factory=list)    # 레이아웃 섹션의 except
    gap_after: bool = False                                  # 뒤 묶음 앞에 빈 줄


@dataclass
class Plan:
    """배치 계획: 줄 목록(줄마다 청크 목록)과 맞추는 방식. 어디에도 맞지 않는 토큰은 맨 끝 rest 로."""

    rows: List[List[Chunk]]
    rest: Chunk
    label: str = ""
    first_match: bool = False   # 레이아웃: 처음 맞는 섹션 / 배열: 가장 구체적인 멤버
    sub_order: bool = False     # 청크 안을 멤버(서브) 순서로 정렬
    guess: List[GuessRule] = field(default_factory=list)


def _str_list(value: Any) -> List[str]:
    """"a, b" 글·목록 → 글자 항목. 다른 값 하나는 그 값의 글자(다른 툴이 숫자 등을 넣어도 검사 오류로 끝나게)."""
    if isinstance(value, str):
        items: List[Any] = re.split(r"[,\n]", value)
    elif isinstance(value, (list, tuple, set)):
        items = list(value)
    else:
        items = [] if value is None else [value]
    return [str(v).strip() for v in items if str(v).strip()]


def _category_meta(taxonomy: Mapping[str, Any]) -> Dict[str, Dict[str, Any]]:
    meta: Dict[str, Dict[str, Any]] = {}
    for c in taxonomy.get("categories", ()):
        meta[c["id"]] = {"label": c.get("label", c["id"]), "color": c.get("color", ""),
                         "subs": {s["id"]: s.get("label", s["id"]) for s in c.get("subs", ())}}
    for s in taxonomy.get("system", ()):
        meta.setdefault(s["id"], {"label": s.get("label", s["id"]), "color": s.get("color", ""), "subs": {}})
    return meta


def selector_label(sel: str, taxonomy: Mapping[str, Any]) -> str:
    """선택자의 표시 이름: main/sub → 서브 이름, main → 메인 이름, * → 전부."""
    s = Selector.parse(sel)
    meta = _category_meta(taxonomy).get(s.main)
    if s.main == "*":
        label = "전부"
    elif meta is None:
        label = s.text
    elif s.sub:
        label = meta["subs"].get(s.sub, s.sub)
    else:
        label = meta["label"]
    return label + (" (고유 외형)" if s.identity else "")


def _default_label(members: Sequence[Selector], taxonomy: Mapping[str, Any]) -> str:
    if not members:
        return ""
    if len(members) == 1:
        return selector_label(members[0].text, taxonomy)
    meta = _category_meta(taxonomy)
    mains = list(dict.fromkeys(m.main for m in members))
    return "·".join("전부" if m == "*" else meta.get(m, {}).get("label", m) for m in mains[:2])


def _default_color(members: Sequence[Selector], taxonomy: Mapping[str, Any]) -> str:
    meta = _category_meta(taxonomy)
    for m in members:
        if meta.get(m.main, {}).get("color"):
            return meta[m.main]["color"]
    return meta.get("etc", {}).get("color", "")


def chunk_label(spec: Mapping[str, Any], taxonomy: Mapping[str, Any]) -> str:
    """청크의 표시 이름: label, 없으면 멤버에서(하나면 그 서브·메인 이름, 여럿이면 메인 이름 둘까지 ·로)."""
    return str(spec.get("label", "") or "") or _default_label(parse_selectors(spec.get("members", ())), taxonomy)


def chunk_color(spec: Mapping[str, Any], taxonomy: Mapping[str, Any]) -> str:
    """청크의 색: color(#rrggbb), 없으면 첫 멤버 메인 카테고리의 색, 그것도 없으면 미분류(etc) 색."""
    color = str(spec.get("color", "") or "")
    return color if _COLOR.fullmatch(color) else _default_color(parse_selectors(spec.get("members", ())), taxonomy)


def _rest_chunk(taxonomy: Mapping[str, Any], cid: str = REST_CHUNK) -> Chunk:
    return Chunk(cid, "나머지", _category_meta(taxonomy).get("etc", {}).get("color", ""))


def _has_arrangement(value: Any) -> bool:
    return bool(value.strip()) if isinstance(value, str) else bool(value)


def load_arrangement(data: Any, pack: TagPack) -> Plan:
    """배열 세팅 JSON(dict 또는 글)을 검사해 배치 계획으로 바꾼다. 잘못됐으면 ValueError(문제를 한꺼번에)."""
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except ValueError as e:
            raise ValueError(f"배열 세팅 JSON 을 읽지 못했습니다: {e}") from None
    if not isinstance(data, Mapping):
        raise ValueError("배열 세팅은 JSON 객체여야 합니다.")
    if data.get("format", ARRANGEMENT_FORMAT) != ARRANGEMENT_FORMAT:
        raise ValueError(f"배열 세팅 형식이 아닙니다 (format != {ARRANGEMENT_FORMAT}).")
    if data.get("version", ARRANGEMENT_VERSION) != ARRANGEMENT_VERSION:
        raise ValueError(f"지원하지 않는 배열 세팅 버전입니다: {data.get('version')} (지원: {ARRANGEMENT_VERSION})")
    specs = data.get("chunks") or {}
    if not isinstance(specs, Mapping):
        raise ValueError("배열 세팅의 chunks 는 {id: 청크} 객체여야 합니다.")
    rows_data = data.get("rows") or []
    if not isinstance(rows_data, (list, tuple)):
        raise ValueError("배열 세팅의 rows 는 줄 목록이어야 합니다.")
    errors: List[str] = []
    rows: List[List[Chunk]] = []
    placed: Set[str] = set()
    for ri, row in enumerate(rows_data):
        if not isinstance(row, (str, list, tuple)):
            errors.append(f"rows[{ri}] 는 청크 id 목록이어야 합니다")
            continue
        out: List[Chunk] = []
        for cid in ([row] if isinstance(row, str) else list(row)):
            cid = str(cid)
            if cid not in specs:
                errors.append(f"rows[{ri}] 에 정의하지 않은 청크가 있습니다: {cid}")
            elif cid in placed:
                errors.append(f"청크를 두 번 배치했습니다: {cid}")
            else:
                placed.add(cid)
                out.append(_load_chunk(cid, specs[cid], pack, errors))
        rows.append(out)
    guess: List[GuessRule] = []
    try:
        guess = compile_guess_rules(data.get("guess") or [], pack, "guess")
    except ValueError as e:
        errors.append(str(e))
    if errors:
        raise ValueError("배열 세팅이 잘못됐습니다: " + "; ".join(errors))
    rest = _rest_chunk(pack.taxonomy, REST_CHUNK if REST_CHUNK not in placed else "_" + REST_CHUNK)
    return Plan(rows, rest, str(data.get("label", "") or ""), first_match=False,
                sub_order=bool(data.get("sub_order", True)), guess=guess)


def _load_chunk(cid: str, spec: Any, pack: TagPack, errors: List[str]) -> Chunk:
    where = f"chunks[{cid}]"
    if not _CHUNK_ID.fullmatch(cid):
        errors.append(f"{where} id 는 글자·숫자·_ . - 만 씁니다")
    if not isinstance(spec, Mapping):
        errors.append(f"{where} 는 객체여야 합니다")
        return Chunk(cid, cid, "")
    members = parse_selectors(_str_list(spec.get("members")))
    for sel in members:
        err = sel.validate(pack.categories)
        if err:
            errors.append(f"{where} {err}")
    tags = {normalize_key(t, pack.kaomoji) for t in _str_list(spec.get("tags"))}
    patterns = []
    for p in _str_list(spec.get("patterns")):
        try:
            patterns.append(compile_pattern(p))
        except (re.error, ValueError) as e:
            errors.append(f"{where} 패턴이 잘못됐습니다: {p} ({e})")
    color = str(spec.get("color", "") or "")
    if color and not _COLOR.fullmatch(color):
        errors.append(f"{where} color 는 #rrggbb 여야 합니다: {color}")
    label = str(spec.get("label", "") or "") or _default_label(members, pack.taxonomy) or cid
    return Chunk(cid, label, color or _default_color(members, pack.taxonomy), members, tags, patterns,
                 bool(spec.get("hidden")), gap_after=bool(spec.get("gap_after")))


def _layout_plan(pack: TagPack, name: str) -> Plan:
    rows = []
    for sec in pack.layouts[name]["sections"]:
        inc, exc = parse_selectors(sec.get("include", ())), parse_selectors(sec.get("except", ()))
        rows.append([Chunk(sec["id"], sec.get("label", sec["id"]), _default_color(inc, pack.taxonomy), inc,
                           excepts=exc)])
    return Plan(rows, _rest_chunk(pack.taxonomy), pack.layouts[name].get("label", name), first_match=True)


def _specificity(sel: Selector) -> float:
    return (0 if sel.main == "*" else 2 if sel.sub else 1) + (0.5 if sel.identity else 0)


def _place(tokens: List[Token], plan: Plan, pack: TagPack) -> None:
    """토큰마다 청크를 정한다(뺀 토큰도 갈 자리를 적는다). 숨긴 청크의 태그는 hidden:<id> 로 뺀다.

    배열: 커스텀 청크의 태그 이름 → 커스텀 패턴 → 가장 구체적인 멤버(main/sub@identity > main/sub >
    main@identity > main > *) 순이고, 같으면 앞 줄·앞 청크·앞 멤버. 레이아웃: include 가 맞고 except 가 안 맞는
    첫 섹션. 어디에도 맞지 않으면 맨 끝 rest.
    """
    flat = [c for row in plan.rows for c in row]
    custom = [(i, c) for i, c in enumerate(flat) if c.tags or c.patterns]
    for t in tokens:
        slot, member = -1, 0
        names = {n for n in (t.key, t.alias_of, normalize_key(t.core or t.text, pack.kaomoji)) if n}
        for i, c in custom:                                  # 이름으로 적은 태그가 어느 청크의 패턴보다 먼저
            if names & c.tags:
                slot = i
                break
        if slot < 0:
            for i, c in custom:
                if any(p.fullmatch(n) for p in c.patterns for n in names):
                    slot = i
                    break
        if slot < 0 and plan.first_match:
            for i, c in enumerate(flat):
                if any(s.matches(t.primary, t.identity) for s in c.members) and not any(
                        s.matches(t.primary, t.identity) for s in c.excepts):
                    slot = i
                    break
        elif slot < 0:
            best: Optional[Tuple[Tuple[float, int, int], int, int]] = None
            for i, c in enumerate(flat):
                for m, s in enumerate(c.members):
                    if s.matches(t.primary, t.identity):
                        score = (_specificity(s), -i, -m)
                        if best is None or score > best[0]:
                            best = (score, i, m)
            if best is not None:
                slot, member = best[1], best[2]
        t.slot, t.member = slot, member
        chunk = flat[slot] if slot >= 0 else plan.rest
        t.section = chunk.id
        if chunk.hidden and not t.removed:
            t.removed = f"hidden:{chunk.id}"


def _sorted_chunk(items: List[Token], plan: Plan, opts: Options) -> List[Token]:
    """청크 안 순서. 자연어 문장은 뜻이 이어지므로 정렬하지 않고 입력 순서 그대로 청크 끝에 둔다."""
    if opts.order != "input":
        sentences = [x for x in items if x.kind == "natural"]
        items = [x for x in items if x.kind != "natural"]
        if opts.order == "popular":
            items = sorted(items, key=lambda x: -(x.info.count if x.info else -1))
        elif opts.order == "alpha":
            items = sorted(items, key=lambda x: _display(x, opts))
        items += sentences
    if plan.sub_order:
        items = sorted(items, key=lambda x: x.member)      # 안정 정렬: 같은 서브 안은 위 순서 그대로
    return items


def _join(parts: Sequence[Tuple[str, bool]], sep: str, after_sentence: str = " ") -> str:
    """(글, 자연어 문장으로 끝나는지) 를 sep 로 잇는다. 문장 뒤에는 쉼표 대신 after_sentence(`rain., she` 가 되지 않게)."""
    out = ""
    for k, (text, _) in enumerate(parts):
        if k:
            out += after_sentence if parts[k - 1][1] else sep
        out += text
    return out


def _render(tokens: List[Token], plan: Plan, opts: Options, out_dialect: str
            ) -> Tuple[List[Tuple[str, bool]], List[List[Dict[str, Any]]]]:
    """((출력 줄, 문장으로 끝나는지), 줄 → 청크 구조). 줄 안의 청크는 ', ' 로 잇고(문장 뒤는 빈칸) 빈 청크·빈 줄은
    건너뛴다. 구조에는 뺀 토큰도 넣는다. 빈 줄 표시는 다음 내용이 있을 때만 넣는다."""
    by_slot: Dict[int, List[Token]] = {}
    for t in tokens:
        by_slot.setdefault(t.slot, []).append(t)
    rows: List[List[Tuple[int, Chunk]]] = []
    start = 0
    for row in plan.rows:
        rows.append([(start + k, c) for k, c in enumerate(row)])
        start += len(row)
    rows.append([(-1, plan.rest)])
    lines: List[Tuple[str, bool]] = []
    arranged: List[List[Dict[str, Any]]] = []
    parts: List[Tuple[str, bool]] = []
    chunks: List[Dict[str, Any]] = []
    text_gap = structure_gap = False

    def flush() -> None:
        nonlocal text_gap, structure_gap
        if parts:
            if text_gap and lines:
                lines.append(("", True))   # 빈 줄 뒤에는 쉼표 없이 줄바꿈만 잇는다
            lines.append((_join(parts, ", "), parts[-1][1]))
            parts.clear()
            text_gap = False
        if chunks:
            if structure_gap and arranged:
                arranged.append([])
            arranged.append(list(chunks))
            chunks.clear()
            structure_gap = False

    for row in rows:
        for slot, c in row:
            items = by_slot.get(slot)
            if items:
                items = _sorted_chunk(items, plan, opts)
                kept = [t for t in items if not t.removed]
                if kept:
                    text = _join([(_format_token(t, opts, out_dialect), t.kind == "natural") for t in kept], ", ")
                    parts.append((text, kept[-1].kind == "natural"))
                chunks.append({"id": c.id, "label": c.label, "color": c.color, "hidden": c.hidden,
                               "custom": bool(c.tags or c.patterns), "tokens": [t.index for t in items]})
            if c.gap_after and opts.line_per_section:
                flush()
                text_gap = structure_gap = True
        flush()
    return lines, arranged


def organize(text: str, pack: Optional[TagPack] = None, options: Any = None) -> Result:
    """프롬프트를 정리한다. options 는 Options 또는 같은 키의 dict."""
    pack = pack if pack is not None else load_pack()
    opts = Options.coerce(options)
    sels = opts.validate(pack)
    if _has_arrangement(opts.arrangement):
        plan = load_arrangement(opts.arrangement, pack)
    else:
        plan = _layout_plan(pack, opts.layout)
    overrides = _overrides(pack, opts)
    guess_rules = plan.guess + _pack_guess_rules(pack) if opts.guess else []
    heads = set(pack.guess.get("head_categories", DEFAULT_GUESS_HEADS))
    body, comments = _strip_comments(text.replace("\r\n", "\n"), _known_fn(pack))
    detected: Optional[Dict[str, Any]] = None
    if opts.input_dialect == AUTO_DIALECT:
        detected = detect_dialect(body.replace(_COMMENT_MARK, ""), opts.priority(), pack.kaomoji, _known_fn(pack))
        opts = replace(opts, input_dialect=detected["dialect"])
    out_dialect = opts.output_dialect or opts.input_dialect

    all_tokens: List[Token] = []
    chunk_texts: List[str] = []
    arranged: List[Dict[str, Any]] = []
    first_present: Set[str] = set()
    first_typed: Set[str] = set()
    taken = 0
    for ci, chunk in enumerate(_BREAK.split(body)):
        count = chunk.count(_COMMENT_MARK)
        notes = [Token(text=c, verbatim=c, kind="comment", primary="comment", section="comment",
                       removed="" if opts.comments == "keep" else "comment") for c in comments[taken:taken + count]]
        taken += count
        tokens = parse_prompt(chunk.replace(_COMMENT_MARK, ""), opts.input_dialect, pack, opts.sentences)
        _classify(tokens, pack, opts)
        if opts.guess:
            _guess(tokens, pack, guess_rules, heads)
        if overrides:
            tokens = _apply_overrides(tokens, overrides, ci == 0, pack, opts)
        for i, t in enumerate(notes + tokens):
            t.chunk, t.order, t.index = ci, len(all_tokens) + i, len(all_tokens) + i
        if opts.dedupe:
            _dedupe(tokens)
        _apply_filters(tokens, sels, opts)
        if ci == 0:
            first_present = _alive_keys(tokens)
            first_typed = {t.key for t in tokens if t.kind == "tag" and not t.removed and not t.injected}
        _apply_rules(tokens, pack, opts)
        _place(tokens, plan, pack)
        lines, rows = _render(tokens, plan, opts, out_dialect)
        if opts.line_per_section:
            out = _join(lines, ",\n" if opts.trailing_comma else "\n", "\n")
        else:
            out = _join(lines, ", ")
        # 남긴 주석은 구간 맨 위에 한 줄씩 — 같은 줄에 두면 뒤 태그(한 줄로·BREAK 포함)까지 주석이 된다
        kept = [t.text for t in notes if not t.removed]
        if kept:
            out = "\n".join(kept) + "\n" + out if out else "\n".join(kept) + ("" if opts.line_per_section else "\n")
        if out:
            chunk_texts.append(out)
        if notes:
            rows = [[{"id": "comment", "label": "주석", "color": "", "hidden": False, "custom": False,
                      "tokens": [t.index for t in notes]}]] + rows
        arranged.append({"rows": rows})
        all_tokens += notes + tokens

    joiner = "\nBREAK\n" if opts.line_per_section else " BREAK "
    removed = [t for t in all_tokens if t.removed]
    removed_text = "\n".join(f"{_display(t, opts)}  # {t.removed}" for t in removed)
    report = _report(all_tokens, pack, opts, out_dialect, detected)
    report["arrangement"] = plan.label if _has_arrangement(opts.arrangement) else ""
    report["arranged"] = arranged
    # 시선·포즈 칩에서 지금 고를 수 없는 태그: 칩이 늘 넣는 첫 구간의 크롭·시점으로 판단한다
    blocked = _blocked_tags(first_present, pack, opts)
    report["gaze_blocked"] = [tag for tag in (pack.rules.get("quick") or {}).get("gaze", ()) if tag in blocked]
    report["pose_blocked"] = [tag for tag in (pack.rules.get("quick") or {}).get("pose", ()) if tag in blocked]
    # 프롬프트에 시점 규칙을 끄는 형식(multiple views, mirror 등)이 있으면 시점 칩이 서로 막지 않는다.
    # 칩이 넣은 lift 태그는 세지 않는다: 칩을 끄는 순간 다시 막아야 한다.
    report["view_lifted"] = bool(first_typed & set((pack.rules.get("view") or {}).get("exempt", ())))
    return Result(joiner.join(chunk_texts), removed_text, report, all_tokens)


def _report(tokens: List[Token], pack: TagPack, opts: Options, out_dialect: str,
            detected: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    rows = []
    for t in tokens:
        row: Dict[str, Any] = {
            "text": _display(t, opts),
            "kind": t.kind,
            "primary": t.primary,
            "section": t.section,
            "out": _format_token(t, opts, out_dialect),
        }
        if t.info is not None and not t.guess:
            row.update(key=t.key, rating=t.info.rating, status=t.info.status, count=t.info.count)
            if t.info.db:
                row["db"] = t.info.db
            if t.info.site:
                row["site"] = t.info.site
        if abs(t.weight - 1.0) > 1e-9:
            row["weight"] = round(t.weight, 4)
        for name in ("prefix", "alias_of", "removed", "flagged", "guess", "injected", "warning"):
            if getattr(t, name):
                row[name] = getattr(t, name)
        rows.append(row)
    unknown = [r["text"] for r in rows if r["kind"] == "unknown"]
    unclassified = [r["text"] for r in rows if r["primary"] == "etc"]
    return {
        "pack_version": pack.version,
        "preset": opts.preset,
        "layout": opts.layout,
        "dialect": dict({"input": opts.input_dialect, "output": out_dialect, "auto": detected is not None},
                        **({k: detected[k] for k in ("evidence", "counts", "conflict")} if detected else {})),
        "counts": {
            "total": len(rows),
            "kept": sum(1 for t in tokens if not t.removed),
            "removed": sum(1 for t in tokens if t.removed),
            "flagged": sum(1 for t in tokens if t.flagged),
            "unknown": len(unknown),
            "unclassified": len(unclassified),
            "guessed": sum(1 for t in tokens if t.guess),
            "warnings": sum(1 for t in tokens if t.warning),
            "comments": sum(1 for t in tokens if t.kind == "comment"),
            "sentences": sum(1 for t in tokens if t.kind == "natural"),
        },
        "unknown": unknown,
        "unclassified": unclassified,
        "guessed": [{"tag": r["text"], "primary": r["primary"], "why": r["guess"]} for r in rows if "guess" in r],
        "removed": [{"tag": r["text"], "reason": r["removed"]} for r in rows if "removed" in r],
        "flagged": [{"tag": r["text"], "reason": r["flagged"]} for r in rows if "flagged" in r],
        "warnings": [{"tag": r["text"], "reason": r["warning"]} for r in rows if "warning" in r],
        "tokens": rows,
    }


# ─── 편집기용 ─────────────────────────────────────────────────────

def palette(pack: Any) -> Dict[str, Any]:
    """편집기(관리 툴·ComfyUI JS 등)가 쓰는 카테고리·서브·색, 크롭/시점/시선/포즈 퀵 목록, 레이아웃 이름(JSON 그대로).

    pack 은 TagPack 이나 taxonomy·rules·layouts 속성을 가진 객체.
    """
    tax = pack.taxonomy
    cats = [{"id": c["id"], "label": c.get("label", c["id"]), "color": c.get("color", ""),
             "subs": [{"id": s["id"], "label": s.get("label", s["id"])} for s in c.get("subs", ())]}
            for c in tax.get("categories", ())]
    cats += [{"id": s["id"], "label": s.get("label", s["id"]), "color": s.get("color", ""), "subs": [],
              "system": True} for s in tax.get("system", ())]
    quick = (pack.rules or {}).get("quick") or {}
    return {"format": PALETTE_FORMAT, "categories": cats,
            "quick": {group: list(quick.get(group, ())) for group in OVERRIDE_TARGETS},
            "gaze_conflicts": {tag: list(others) for tag, others in (quick.get("gaze_conflicts") or {}).items()},
            "pose_conflicts": {tag: list(others) for tag, others in (quick.get("pose_conflicts") or {}).items()},
            "view_conflicts": {tag: list(others) for tag, others in (quick.get("view_conflicts") or {}).items()},
            "view_lift": list(quick.get("view_lift", ())),
            "gaze_grid": [{key: col[key] for key in ("label", "looking", "facing") if col.get(key)}
                          for col in quick.get("gaze_grid", ())],
            "pose_groups": [{"label": group.get("label", ""), "tags": list(group.get("tags", ()))}
                            for group in quick.get("pose_groups", ())],
            "framing_frame": {tag: list(span) for tag, span in (quick.get("framing_frame") or {}).items()},
            "view_dial": {axis: [dict(zone) for zone in (quick.get("view_dial") or {}).get(axis, ())]
                          for axis in ("direction", "height")},
            "layouts": {lid: lay.get("label", lid) for lid, lay in pack.layouts.items()}}


def _conflict_toggle(palette_data: Mapping[str, Any], group: str, selected: Sequence[str], tag: str) -> List[str]:
    on = set(selected)
    if tag in on:
        on.discard(tag)
    else:
        conflicts = palette_data.get(f"{group}_conflicts") or {}
        on -= set(conflicts.get(tag, ()))
        on -= {other for other, tags in conflicts.items() if tag in tags}
        on.add(tag)
    order = list(palette_data["quick"][group])
    return sorted(on, key=lambda t: order.index(t) if t in order else len(order))


def gaze_toggle(palette_data: Mapping[str, Any], selected: Sequence[str], tag: str) -> List[str]:
    """시선 칩을 눌렀을 때의 새 선택(퀵 목록 순서). 켜면 함께 쓸 수 없는 태그(gaze_conflicts, 양방향)를 끈다."""
    return _conflict_toggle(palette_data, "gaze", selected, tag)


def pose_toggle(palette_data: Mapping[str, Any], selected: Sequence[str], tag: str) -> List[str]:
    """포즈 칩을 눌렀을 때의 새 선택(퀵 목록 순서). 켜면 함께 쓸 수 없는 태그(pose_conflicts, 양방향)를 끈다."""
    return _conflict_toggle(palette_data, "pose", selected, tag)


def view_toggle(palette_data: Mapping[str, Any], selected: Sequence[str], tag: str, lifted: bool = False) -> List[str]:
    """시점 칩을 눌렀을 때의 새 선택(퀵 목록 순서). 켠 태그와 부딪치는 태그(view_conflicts, 양방향)를 끈다.

    view_lift 태그가 켜져 있거나 lifted(report 의 view_lifted)면 부딪치지 않는다. lift 를 끄면 부딪치는 태그 중
    목록의 앞쪽만 남긴다.
    """
    conflicts = palette_data.get("view_conflicts") or {}
    order = list(palette_data["quick"]["view"])

    def rank(t: str) -> int:
        return order.index(t) if t in order else len(order)

    def clash(a: str, b: str) -> bool:
        return b in conflicts.get(a, ()) or a in conflicts.get(b, ())

    adding = tag not in selected
    on = sorted({*selected, tag} if adding else set(selected) - {tag}, key=rank)
    if lifted or set(on) & set(palette_data.get("view_lift") or ()):
        return on
    if adding:
        on = [t for t in on if t == tag or not clash(t, tag)]
    kept: List[str] = []
    for t in on:
        if not any(clash(t, k) for k in kept):
            kept.append(t)
    return kept


def category_slots(taxonomy: Mapping[str, Any]) -> List[str]:
    """배치할 수 있는 칸 전부: 메인/서브마다 하나, 서브 없이 메인만 붙은 태그용 메인 하나, 시스템 카테고리."""
    out: List[str] = []
    for c in taxonomy.get("categories", ()):
        out += [f"{c['id']}/{s['id']}" for s in c.get("subs", ())]
        out.append(c["id"])
    return out + list(SYSTEM_CATEGORIES)


def arrangement_from_layout(pack: Any, layout: str = "default", sub_order: bool = False) -> Dict[str, Any]:
    """레이아웃 프리셋을 같은 결과를 내는 배열 세팅으로 바꾼다(편집을 시작할 때).

    섹션마다 한 줄이고, 섹션의 선택자를 칸(category_slots) 단위로 펼친다(앞 섹션이 가져간 칸과 except 는 뺀다).
    칸마다 고유 외형(identity) 태그와 나머지를 따로 센다: 섹션이 고유 외형만 가져가면 `칸@identity` 멤버가 되고,
    더 구체적이라 뒤 청크의 `칸` 보다 먼저 받는다. sub_order=False 면 출력이 레이아웃과 같다(다른 섹션이 받지 않는
    고유 외형을 except 로만 뺀 경우는 그 태그가 rest 대신 그 섹션으로 간다).
    """
    spec = pack.layouts[layout]
    slots = category_slots(pack.taxonomy)
    claimed: Set[Tuple[str, bool]] = set()
    rows: List[List[str]] = []
    chunks: Dict[str, Any] = {}
    for sec in spec["sections"]:
        exc = parse_selectors(sec.get("except", ()))
        got: Dict[str, Set[bool]] = {}                       # 이 섹션이 가져간 칸 → (나머지 False, 고유 외형 True)
        for sel in parse_selectors(sec.get("include", ())):
            for slot in slots:
                for ident in (False, True):
                    if (slot, ident) in claimed or not sel.matches(slot, ident) or any(
                            e.matches(slot, ident) for e in exc):
                        continue
                    claimed.add((slot, ident))
                    got.setdefault(slot, set()).add(ident)
        members = [slot if False in idents else f"{slot}@identity" for slot, idents in got.items()]
        if members:
            chunks[sec["id"]] = {"label": sec.get("label", sec["id"]), "members": members}
            rows.append([sec["id"]])
    return {"format": ARRANGEMENT_FORMAT, "version": ARRANGEMENT_VERSION, "label": spec.get("label", layout),
            "sub_order": sub_order, "rows": rows, "chunks": chunks}


def uncovered_slots(arrangement: Mapping[str, Any], taxonomy: Mapping[str, Any]) -> List[str]:
    """배치한 청크의 멤버가 하나도 맞지 않는 칸(그 태그는 맨 끝 rest 로 간다). 편집기 점검용."""
    specs = arrangement.get("chunks") or {}
    placed = [c for row in arrangement.get("rows") or () for c in ([row] if isinstance(row, str) else row)]
    sels = [s for cid in placed for s in parse_selectors((specs.get(cid) or {}).get("members", ()))
            if not s.identity]
    return [slot for slot in category_slots(taxonomy) if not any(s.matches(slot) for s in sels)]
