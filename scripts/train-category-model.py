# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["numpy>=2.0", "scipy>=1.14", "scikit-learn>=1.5", "psycopg[binary]>=3.2"]
# ///
"""가계별 분류 추천 모델(LinearSVC)을 학습해 gzip JSON 파일로 만든다.

실행에는 uv 와 Node 22.18 이상이 필요하다. uv 가 위에 적은 Python 3.12 와 패키지를 알아서 준비한다.

    # 1) 합성 데이터로 학습부터 TypeScript 추론 일치까지 확인
    uv run scripts/train-category-model.py --self-test

    # 2) JSON 내보내기로 학습. {"transactions": [...], "categories": [...]} 이며 각 항목은
    #    GET /api/transactions/all 과 GET /api/household 의 categories 와 같은 모양이다.
    uv run scripts/train-category-model.py --input <내보낸 파일.json>

    # 3) 로컬 DB에서 학습하고 같은 DB에 바로 적재 (DATABASE_URL 사용, 가계가 여럿이면 --household-id 지정)
    uv run scripts/train-category-model.py --from-db --load-db

    # 4) 서버에서 기록을 받아 학습하고 올리기 (대표자의 로그인 토큰을 DOMO_TOKEN 환경 변수로 준다)
    uv run scripts/train-category-model.py --server https://<도모 주소> --upload

모델의 어휘에는 실제 상호와 메모 조각이 들어 있다. 저장소와 도커 이미지에 넣지 않도록 결과는 기본으로
~/.domo/category-models 에 두며, 저장소 안의 폴더는 거절한다. 서버는 이 파일을 category_models 테이블에서만 읽는다.

특징 추출 규칙은 packages/core/src/category-linear.ts 와 같아야 한다. 한쪽을 고치면 다른 쪽도 고치고
--self-test 와 --write-fixture 를 다시 실행한다.
"""

import argparse
import base64
import gzip
import json
import math
import os
import random
import re
import subprocess
import sys
import unicodedata
import urllib.request
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
from scipy.sparse import csr_matrix, hstack
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.svm import LinearSVC

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "packages/core/fixtures/category-model.json"
FORMAT = 1
MODES = ("no_memo", "with_memo")
MIN_ROWS = 200
YEARS = 4
SVC_C = 0.3

# ───── 특징 추출: category-linear.ts 와 같은 규칙 ─────

CORP = re.compile(r"\(주\)|\(유\)|\(사\)|\(재\)|㈜|주식회사|유한회사")
GATEWAY = re.compile(
    r"^(네이버파이낸셜|네이버페이|카카오페이|토스페이먼츠|토스페이|페이코|kg이니시스|이니시스|나이스페이먼츠|나이스페이|nhn\s?kcp|kcp|다날|스마일페이|스마트로|kicc|ksnet)[\s_\-:*/·]+",
    re.I,
)
BRANCH = re.compile(r"(본점|지점|직영점|매장|센터|\d+호점|점)$")
MEMO_STOP = "태그"
WORD_SCALE = 0.6
CONTEXT_SCALE = 0.5
# 금액 구간, 지출수단, 요일, 시간대, 정확한 금액, 상호, 상호와 금액 구간
CATEGORICAL_SCALE = (0.5, 0.5, 0.3, 0.3, 0.7, 1.0, 0.7)


def model_text(value):
    s = unicodedata.normalize("NFKC", value or "").lower()
    s = GATEWAY.sub("", CORP.sub(" ", s).strip())
    return re.sub(r"[^0-9a-z가-힣]+", " ", s).strip()


def memo_text(value):
    return " ".join(w for w in model_text(value).split(" ") if w != MEMO_STOP)


def merchant_core(normal):
    head, *rest = normal.split(" ")
    joined = "".join([head, *(w for w in rest if not BRANCH.search(w))])
    return re.sub(r"[0-9]+$", "", joined) or joined


def hour_of(row):
    """00:00 은 시각을 모르는 기록으로 본다."""
    time = row["occurredAt"][11:16]
    return None if time in ("", "00:00") else int(time[:2])


def categorical_keys(row):
    amount = max(0, int(row["amount"]))
    hour = hour_of(row)
    bucket = str(int(math.log2(max(amount, 1)) * 2))
    core = merchant_core(model_text(row["counterparty"]))
    weekday = datetime.fromisoformat(row["occurredAt"][:10]).weekday()
    return [bucket, row.get("paymentMethodId") or "-", str(weekday), "-" if hour is None else str(hour // 4), str(amount), core, f"{core}|{bucket}"]


def context_values(row):
    amount = max(0, int(row["amount"]))
    hour = hour_of(row)
    weekday = datetime.fromisoformat(row["occurredAt"][:10]).weekday()
    turn = 2 * math.pi
    return [
        math.log1p(amount) / 12, amount % 1000 == 0, amount % 100 != 0,
        math.sin(turn * weekday / 7), math.cos(turn * weekday / 7), weekday >= 5,
        hour is not None, 0 if hour is None else math.sin(turn * hour / 24), 0 if hour is None else math.cos(turn * hour / 24),
    ]


class Features:
    """학습 구간에서 두 번 이상 나온 어휘와 값만 쓴다. 나머지 값은 범주마다 하나인 '모름' 자리로 모은다."""

    def __init__(self, rows, with_memo):
        def tfidf(texts, **kwargs):
            return TfidfVectorizer(sublinear_tf=True, min_df=2, **kwargs).fit(texts)

        merchants = [model_text(r["counterparty"]) for r in rows]
        self.chars = tfidf(merchants, analyzer="char_wb", ngram_range=(1, 4))
        self.words = tfidf(merchants, token_pattern=r"\S+")
        self.memo = tfidf([memo_text(r["memo"]) for r in rows], analyzer="char_wb", ngram_range=(1, 3)) if with_memo else None
        self.maps = []
        for values in zip(*(categorical_keys(r) for r in rows)):
            counts = Counter(values)
            self.maps.append({v: i for i, v in enumerate(sorted(v for v, n in counts.items() if n >= 2))})

    def matrix(self, rows):
        merchants = [model_text(r["counterparty"]) for r in rows]
        parts = [self.chars.transform(merchants), WORD_SCALE * self.words.transform(merchants)]
        if self.memo:
            parts.append(self.memo.transform([memo_text(r["memo"]) for r in rows]))
        keys = [categorical_keys(r) for r in rows]
        for j, (mapping, scale) in enumerate(zip(self.maps, CATEGORICAL_SCALE)):
            columns = [mapping.get(k[j], len(mapping)) for k in keys]
            parts.append(csr_matrix((np.full(len(rows), scale), (np.arange(len(rows)), columns)), shape=(len(rows), len(mapping) + 1)))
        parts.append(csr_matrix(np.array([context_values(r) for r in rows], float) * CONTEXT_SCALE))
        return hstack(parts, format="csr")

    def describe(self):
        off = 0
        out = {}
        for name, vectorizer, scale in (("chars", self.chars, 1.0), ("words", self.words, WORD_SCALE), ("memo", self.memo, 1.0)):
            if vectorizer is None:
                out[name] = None
                continue
            vocab = [t for t, _ in sorted(vectorizer.vocabulary_.items(), key=lambda x: x[1])]
            out[name] = dict(off=off, scale=scale, vocab=vocab, idf=[round(float(x), 6) for x in vectorizer.idf_])
            off += len(vocab)
        out["categorical"] = []
        for mapping, scale in zip(self.maps, CATEGORICAL_SCALE):
            out["categorical"].append(dict(off=off, scale=scale, map=mapping, unknown=len(mapping)))
            off += len(mapping) + 1
        return out | dict(contextOff=off, nfeat=off + 9)


# ───── 학습과 내보내기 ─────


def fit(rows, mode):
    """최근 4년 기록으로 학습한다. 오래된 기록은 1년마다 절반으로 덜 반영한다."""
    end = datetime.fromisoformat(rows[-1]["occurredAt"])
    age = [(end - datetime.fromisoformat(r["occurredAt"])).days for r in rows]
    used = [(r, max(0.2, 0.5 ** (a / 365))) for r, a in zip(rows, age) if a < 365 * YEARS and not r["auto"]]
    train, weights = [r for r, _ in used], [w for _, w in used]
    if len({r["categoryId"] for r in train}) < 2:
        raise ValueError("학습 구간에 분류가 두 개 이상 필요합니다.")
    features = Features(train, mode == "with_memo")
    svc = LinearSVC(C=SVC_C, tol=1e-4, max_iter=5000, random_state=0).fit(features.matrix(train), [r["categoryId"] for r in train], sample_weight=weights)
    coef, intercept = svc.coef_, svc.intercept_
    if len(svc.classes_) == 2:  # 두 분류면 한 줄만 나온다. 추론은 분류마다 한 줄씩 쓴다.
        coef, intercept = np.vstack([-coef, coef]), np.concatenate([-intercept, intercept])
    return features, list(svc.classes_), coef, intercept, len(train)


def to_artifact(fitted, mode, version, trained_at, blend=None, metrics=None):
    features, classes, coef, intercept, count = fitted
    scale = np.abs(coef).max(0) / 127
    scale[scale == 0] = 1
    row_scale = [float(f"{x:.6g}") for x in scale]
    quantized = np.clip(np.round(coef / np.array(row_scale)), -127, 127).astype(np.int8).T
    artifact = dict(format=FORMAT, mode=mode, version=version, trainedAt=trained_at, metrics=dict(trainedRows=count, **(metrics or {})), classes=classes, intercept=[round(float(x), 6) for x in intercept])
    artifact |= features.describe() | dict(rowScale=row_scale, coef=base64.b64encode(quantized.tobytes()).decode())
    assert artifact["nfeat"] == coef.shape[1]
    return artifact | (dict(blend=blend) if blend else {})


def quantized_scores(fitted, artifact, rows):
    """내보낸 int8 가중치로 계산한 점수. TypeScript 추론과 견줄 기준값이다."""
    coef = np.frombuffer(base64.b64decode(artifact["coef"]), np.int8).reshape(artifact["nfeat"], -1) * np.array(artifact["rowScale"])[:, None]
    return fitted[0].matrix(rows) @ coef + np.array(artifact["intercept"])


def node(command, job):
    run = subprocess.run(["node", str(ROOT / "scripts/category-model-eval.mjs"), command], input=json.dumps(job), capture_output=True, text=True, encoding="utf-8")
    if run.returncode:
        raise RuntimeError(f"Node 검사기를 실행하지 못했습니다.\n{run.stderr[-2000:]}")
    return json.loads(run.stdout)


def train_mode(rows, categories, mode, version, trained_at):
    """앞 80%로 학습하고 다음 10%로 결합 비중을, 마지막 10%로 지표를 낸 뒤 전체 기록으로 다시 학습한다."""
    calibrate_from, test_from = int(len(rows) * 0.8), int(len(rows) * 0.9)
    draft = to_artifact(fit(rows[:calibrate_from], mode), mode, version, trained_at)
    tuned = node("calibrate", dict(artifact=draft, rows=rows, categories=categories, calibrateFrom=calibrate_from, testFrom=test_from, withMemo=mode == "with_memo"))
    fitted = fit(rows, mode)
    return fitted, to_artifact(fitted, mode, version, trained_at, tuned["blend"], tuned["metrics"])


def samples_for(fitted, artifact, rows):
    scores = quantized_scores(fitted, artifact, rows)
    keys = ("counterparty", "memo", "amount", "paymentMethodId", "occurredAt")
    return [dict(input={k: r[k] for k in keys}, scores=[round(float(x), 6) for x in s]) for r, s in zip(rows, scores)]


def pack(artifact):
    return gzip.compress(json.dumps(artifact, ensure_ascii=False, separators=(",", ":")).encode(), 9, mtime=0)


# ───── 입력 ─────


def prepare(transactions, categories):
    """지출만 시간순으로 정리한다. 고정지출과 카드 정산이 만든 기록은 사용자가 고른 분류가 아니라서 학습하지 않는다."""
    rows = [
        dict(
            kind="expense", counterparty=t["counterparty"], memo=t.get("memo"), amount=int(t["amount"]), categoryId=t["categoryId"],
            paymentMethodId=t.get("paymentMethodId"), occurredAt=t["occurredAt"][:16].replace(" ", "T"), auto=bool(t.get("recurringId") or t.get("settlementMethodId")),
        )
        for t in transactions
        if t["kind"] == "expense"
    ]
    rows.sort(key=lambda r: r["occurredAt"])
    # 분류 목록이 없으면 이름을 몰라 키워드 근거 없이 비중을 맞춘다.
    known = [dict(id=c["id"], parentId=c["parentId"], name=c["name"], kind=c["kind"], archived=bool(c.get("archived"))) for c in categories or []]
    known = known or [dict(id=i, parentId="-", name="", kind="expense", archived=False) for i in sorted({r["categoryId"] for r in rows})]
    return rows, known


def connect(url):
    import psycopg

    return psycopg.connect(url)


def read_db(url, household_id):
    with connect(url) as conn:
        conn.read_only = True
        if not household_id:
            found = [str(r[0]) for r in conn.execute("SELECT id FROM households ORDER BY created_at").fetchall()]
            if len(found) != 1:
                raise SystemExit(f"가계가 {len(found)}개입니다. --household-id 를 지정해 주세요.")
            household_id = found[0]
        sql = """
            SELECT kind, counterparty, memo, amount, category_id::TEXT, payment_method_id::TEXT,
                TO_CHAR(occurred_at, 'YYYY-MM-DD"T"HH24:MI'), recurring_id::TEXT, settlement_method_id::TEXT
            FROM transactions
            WHERE household_id = %s
        """
        keys = ("kind", "counterparty", "memo", "amount", "categoryId", "paymentMethodId", "occurredAt", "recurringId", "settlementMethodId")
        transactions = [dict(zip(keys, r)) for r in conn.execute(sql, (household_id,)).fetchall()]
        sql = "SELECT id::TEXT, parent_id::TEXT, name, kind, archived_at IS NOT NULL FROM categories WHERE household_id = %s"
        categories = [dict(zip(("id", "parentId", "name", "kind", "archived"), r)) for r in conn.execute(sql, (household_id,)).fetchall()]
    return transactions, categories, household_id


def load_db(url, household_id, artifact, payload):
    """서버는 추천할 때 updated_at 을 보고 새 모델을 읽으므로 다시 시작하지 않아도 된다."""
    with connect(url) as conn:
        known = {str(r[0]) for r in conn.execute("SELECT id FROM categories WHERE household_id = %s", (household_id,)).fetchall()}
        if not set(artifact["classes"]) <= known:
            raise SystemExit("이 가계의 분류로 학습한 모델이 아닙니다.")
        sql = """
            INSERT INTO category_models (household_id, mode, version, trained_at, metrics, payload)
            VALUES (%s, %s, %s, %s, %s::JSONB, %s)
            ON CONFLICT (household_id, mode) DO UPDATE SET
                version = EXCLUDED.version, trained_at = EXCLUDED.trained_at, metrics = EXCLUDED.metrics,
                payload = EXCLUDED.payload, updated_at = NOW()
        """
        conn.execute(sql, (household_id, artifact["mode"], artifact["version"], artifact["trainedAt"], json.dumps(artifact["metrics"]), payload))


def request(server, path, method="GET", body=None):
    parts = urlsplit(server)
    if parts.scheme != "https" and parts.hostname not in ("localhost", "127.0.0.1"):
        raise SystemExit("로그인 토큰을 보호하기 위해 https 주소만 사용합니다.")
    token = os.environ.get("DOMO_TOKEN")
    if not token:
        raise SystemExit("DOMO_TOKEN 환경 변수에 로그인 토큰을 넣어 주세요.")
    headers = {"authorization": f"Bearer {token}"} | ({"content-type": "application/gzip"} if body else {})
    with urllib.request.urlopen(urllib.request.Request(server.rstrip("/") + path, data=body, method=method, headers=headers), timeout=120) as res:
        return json.load(res)


# ───── 합성 데이터 ─────


def synthetic(count, seed=7):
    """모두 지어낸 상호와 내용이다. 상호 정규화의 갈래(법인 표기, 결제대행사, 지점, 전각, 영문, 끝 번호)를 고루 넣는다."""
    rng = random.Random(seed)
    uid = lambda n: f"00000000-0000-4000-8000-{n:012d}"
    groups = [
        ("식비", "외식", ["노을국수 강변지점", "(주)달빛식당", "MOONRIVER GRILL 2호점", "네이버페이 별빛분식"], ["점심", "저녁 모임", "태그: 가족 식사"], (8000, 60000), range(11, 22)),
        ("식비", "카페/간식", ["초록고래커피", "STARRY  COFFEE 12", "ＡＢＣ디저트", "구름빵집 역앞점"], ["커피", "간식", None], (3000, 15000), range(8, 20)),
        ("생활용품", "생활잡화", ["㈜온누리잡화", "카카오페이_한들마켓", "나래살림 직영점"], ["세제, 휴지", "태그: 생활용품", None], (2000, 80000), range(10, 21)),
        ("교통/차량", "주유", ["햇살주유소", "푸른솔에너지 3호점"], ["주유", None], (30000, 90000), range(7, 23)),
        ("문화/여가", "구독/스트리밍", ["PLAYCLOUD*MUSIC", "토스페이먼츠 모아영상"], ["월 구독", None], (4900, 17000), [None]),
    ]
    categories, leaves = [], []
    for i, (parent, child, *_rest) in enumerate(groups):
        if not any(c["name"] == parent for c in categories):
            categories.append(dict(id=uid(100 + i), parentId=None, name=parent, kind="expense", archived=False))
        leaves.append(uid(200 + i))
        categories.append(dict(id=leaves[-1], parentId=next(c["id"] for c in categories if c["name"] == parent), name=child, kind="expense", archived=False))
    transactions, when = [], datetime(2025, 1, 2, 9, 0)
    for n in range(count):
        when += timedelta(minutes=rng.randrange(60, 1300))
        i = rng.choices(range(len(groups)), [5, 5, 3, 2, 2])[0]
        _, _, merchants, memos, (low, high), hours = groups[i]
        hour = rng.choice(list(hours))
        # 가끔 다른 분류로 적어 완전히 갈라지지 않게 한다.
        label = leaves[i] if rng.random() < 0.96 else rng.choice(leaves)
        amount = rng.choice([rng.randrange(low, high), rng.randrange(low, high) // 100 * 100, rng.randrange(low, high) // 1000 * 1000 or low])
        clock = "00:00" if hour is None else f"{hour:02d}:{rng.randrange(60):02d}"
        name = rng.choice(merchants) if rng.random() < 0.95 else f"처음 보는 가게 {n}"
        transactions.append(dict(kind="expense", counterparty=name, memo=rng.choice(memos), amount=amount, categoryId=label, paymentMethodId=rng.choice([uid(1), uid(2)]), occurredAt=f"{when:%Y-%m-%d}T{clock}"))
    return transactions, categories


def self_test():
    rows, categories = prepare(*synthetic(700))
    unseen, _ = prepare(synthetic(120, seed=11)[0], categories)
    for mode in MODES:
        fitted, artifact = train_mode(rows, categories, mode, "self-test", "2026-01-01T00:00:00Z")
        payload = pack(artifact)
        assert json.loads(gzip.decompress(payload)) == artifact
        samples = samples_for(fitted, artifact, unseen)
        result = node("check", dict(artifact=artifact, samples=samples))
        full = fitted[0].matrix(unseen) @ fitted[2].T + fitted[3]
        same = float(np.mean(full.argmax(1) == np.array([s["scores"] for s in samples]).argmax(1)))
        print(f"[{mode}] 표본 {result['samples']}건, 최대 점수 차이 {result['maxDiff']:.2e}, 1순위 일치 {result['top1']}건, 양자화 전 1순위 일치율 {same:.3f}, {len(payload) / 1024:.0f}KB")
        print(f"  지표 {json.dumps(artifact['metrics'], ensure_ascii=False)}\n  결합 {json.dumps(artifact['blend'])}")
        assert result["maxDiff"] < 1e-4 and result["top1"] == len(samples) and same >= 0.98, "Python 과 TypeScript 의 결과가 다릅니다."
    print("자체 검사를 통과했습니다.")


def write_fixture():
    """pnpm test 가 Python 없이도 추론 규칙을 확인하도록 작은 합성 모델과 기준 점수를 남긴다."""
    rows, categories = prepare(*synthetic(260))
    unseen, _ = prepare(synthetic(16, seed=11)[0], categories)
    out = dict(comment="합성 데이터로 만든 모델과 Python 기준 점수. uv run scripts/train-category-model.py --write-fixture 로 다시 만든다.", categories=categories, models=[])
    for mode in MODES:
        fitted, artifact = train_mode(rows, categories, mode, f"fixture-{mode}", "2026-01-01T00:00:00Z")
        out["models"].append(dict(artifact=artifact, samples=samples_for(fitted, artifact, unseen)))
    FIXTURE.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8", newline="\n")
    print(f"{FIXTURE.relative_to(ROOT)} ({FIXTURE.stat().st_size / 1024:.0f}KB)")


def main():
    parser = argparse.ArgumentParser(description="가계별 분류 추천 모델 학습", epilog="자세한 사용법은 파일 첫머리에 있습니다.")
    parser.add_argument("--input", type=Path, help="JSON 내보내기 파일")
    parser.add_argument("--from-db", action="store_true", help="DATABASE_URL 의 DB에서 기록을 읽는다")
    parser.add_argument("--server", help="기록을 받거나 모델을 올릴 도모 주소")
    parser.add_argument("--household-id")
    parser.add_argument("--mode", choices=MODES, action="append", help="기본은 두 종류 모두")
    parser.add_argument("--out-dir", type=Path, default=Path.home() / ".domo/category-models")
    parser.add_argument("--upload", action="store_true", help="--server 에 모델을 올린다")
    parser.add_argument("--load-db", action="store_true", help="DATABASE_URL 의 DB에 모델을 적재한다")
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--write-fixture", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    if args.write_fixture:
        return write_fixture()

    out_dir = args.out_dir.expanduser().resolve()
    if out_dir.is_relative_to(ROOT):
        raise SystemExit("모델에는 실제 상호 조각이 들어 있어 저장소 안에는 저장하지 않습니다. 다른 폴더를 지정해 주세요.")
    if args.upload and not args.server:
        raise SystemExit("--upload 에는 --server 가 필요합니다.")
    database_url = os.environ.get("DATABASE_URL")
    if (args.from_db or args.load_db) and not database_url:
        raise SystemExit("DATABASE_URL 환경 변수가 필요합니다.")

    household_id = args.household_id
    if args.input:
        data = json.loads(args.input.read_text(encoding="utf-8"))
        transactions, categories = (data, None) if isinstance(data, list) else (data["transactions"], data.get("categories"))
    elif args.from_db:
        transactions, categories, household_id = read_db(database_url, household_id)
    elif args.server:
        transactions, categories = request(args.server, "/api/transactions/all"), request(args.server, "/api/household")["categories"]
    else:
        parser.error("--input, --from-db, --server 가운데 하나로 기록을 지정해 주세요.")
    if args.load_db and not household_id:
        raise SystemExit("--load-db 에는 --household-id 가 필요합니다.")

    rows, categories = prepare(transactions, categories)
    if len(rows) < MIN_ROWS:
        raise SystemExit(f"지출 기록이 {len(rows)}건입니다. {MIN_ROWS}건 이상 모인 뒤 학습해 주세요.")
    now = datetime.now(timezone.utc)
    out_dir.mkdir(parents=True, exist_ok=True)
    for mode in args.mode or MODES:
        if mode == "with_memo" and sum(bool(memo_text(r["memo"])) for r in rows) < MIN_ROWS:
            print("[with_memo] 내용을 적은 기록이 적어 건너뜁니다.")
            continue
        _, artifact = train_mode(rows, categories, mode, f"hybrid-{now:%Y%m%d%H%M}", f"{now:%Y-%m-%dT%H:%M:%SZ}")
        payload = pack(artifact)
        path = out_dir / f"{mode}.json.gz"
        path.write_bytes(payload)
        print(f"[{mode}] {path} ({len(payload) / 1024:.0f}KB) {json.dumps(artifact['metrics'], ensure_ascii=False)}")
        if args.load_db:
            load_db(database_url, household_id, artifact, payload)
            print(f"[{mode}] DB에 적재했습니다.")
        if args.upload:
            print(f"[{mode}] 올렸습니다. {json.dumps(request(args.server, f'/api/category-models/{mode}', 'PUT', payload), ensure_ascii=False)}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
