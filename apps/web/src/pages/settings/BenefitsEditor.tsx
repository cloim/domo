import { emptyCardBenefits, categoryPath, generateId, pickPackage, type BenefitRule, type CardBenefits, type Category } from "@domo/core";
import { ChevronRight, Loader2, Plus, Sparkles, Trash2, X } from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router";
import { useDialog } from "../../components/Dialogs.tsx";
import SelectControl from "../../components/SelectControl/index.ts";
import { useAiSettings } from "../../lib/ai.ts";
import { extractCardBenefits, ruleSummary } from "../../lib/benefits.ts";
import { formatWon } from "../../lib/format.ts";
import { useNumericInputMode } from "../../lib/useMedia.ts";
import "../benefits/benefits.css";

interface Props {
  value: CardBenefits | null;
  cardName: string;
  categories: Category[];
  error?: string;
  onChange: (next: CardBenefits | null) => void;
}

const newRule = (): BenefitRule => ({
  id: generateId(), name: "", kind: "discount", unit: "percent", all: false, categoryIds: [], keywords: [], excludeKeywords: [], days: "all",
  minAmount: null, maxPerUse: null, dailyCount: null, monthlyCount: null, tiers: [{ minSpend: 0, value: 0, monthlyCap: null }], note: null,
});

/** 지출수단의 혜택 탭. 저장은 지출수단의 저장 버튼이 함께 한다. */
export function BenefitsEditor({ value, cardName, categories, error, onChange }: Props) {
  const dialog = useDialog();
  /** 새로 만든 혜택은 펼쳐서 바로 입력하게 한다. */
  const [opened, setOpened] = useState<string | null>(null);
  // AI 결과로 통째로 바꾸면 입력 중이던 글자 상태도 새로 만든다.
  const [version, setVersion] = useState(0);
  const expense = categories.filter((c) => c.kind === "expense");

  const patch = (next: Partial<CardBenefits>) => onChange({ ...(value ?? emptyCardBenefits()), ...next });
  const patchRule = (id: string, next: Partial<BenefitRule>) => patch({ rules: value!.rules.map((r) => (r.id === id ? { ...r, ...next } : r)) });
  function addRule() {
    const rule = newRule();
    setOpened(rule.id);
    patch({ rules: [...(value?.rules ?? []), rule] });
  }

  return (
    <div className="benefit-editor">
      {error && <span className="field-error" role="alert">{error}</span>}
      <AiImport cardName={cardName} hasRules={!!value?.rules.length} onResult={(benefits) => { setVersion((v) => v + 1); setOpened(null); onChange(benefits); }} />

      {value?.rules.map((rule) => (
        <details key={rule.id} className="benefit-box" open={opened === rule.id || undefined}>
          <summary>
            <ChevronRight size={16} aria-hidden="true" />
            <span>{rule.name || "새 혜택"}</span>
            {rule.tiers.some((t) => t.value > 0) && <small className="num">{ruleSummary(rule)}</small>}
          </summary>
          <RuleFields rule={rule} categories={expense} onChange={(next) => patchRule(rule.id, next)} onRemove={() => patch({ rules: value.rules.filter((r) => r.id !== rule.id) })} />
        </details>
      ))}

      <div className="benefit-actions">
        <button type="button" className="btn btn-ghost" onClick={addRule}><Plus size={17} aria-hidden="true" /> 혜택 추가</button>
        {!value && <button type="button" className="btn btn-ghost" onClick={() => onChange(emptyCardBenefits())}>혜택 없는 카드로 등록</button>}
      </div>
      <p className="hint">
        {!value ? "혜택을 등록하지 않은 카드는 추천과 놓친 혜택 비교에서 빠져요"
          : value.rules.length ? "여러 혜택에 맞는 결제는 가장 큰 혜택 하나만 계산해요. 기본 혜택에 더해 주는 카드는 합친 비율로 입력해 주세요"
          : "혜택이 없는 카드로 비교해요"}
      </p>

      {value && (
        <details key={version} className="benefit-box">
          <summary><ChevronRight size={16} aria-hidden="true" /><span>통합 한도와 실적 제외</span></summary>
          <div className="benefit-box-body">
            <div className="field">
              <span className="field-label">통합 월 한도 <span className="field-optional">(여러 혜택이 함께 쓰는 한도)</span></span>
              {value.totalCaps.map((cap, i) => {
                const set = (next: Partial<typeof cap>) => patch({ totalCaps: value.totalCaps.map((c, j) => (j === i ? { ...c, ...next } : c)) });
                return (
                  <div key={i} className="benefit-tier is-cap">
                    <MoneyField label="전월 실적 (원)" value={cap.minSpend} onChange={(v) => set({ minSpend: v ?? 0 })} />
                    <MoneyField label="월 한도 (원)" value={cap.monthlyCap || null} onChange={(v) => set({ monthlyCap: v ?? 0 })} />
                    <button type="button" className="icon-btn" aria-label={`통합 한도 ${i + 1} 삭제`} onClick={() => patch({ totalCaps: value.totalCaps.filter((_, j) => j !== i) })}><Trash2 size={17} aria-hidden="true" /></button>
                  </div>
                );
              })}
              <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => patch({ totalCaps: [...value.totalCaps, { minSpend: 0, monthlyCap: 0 }] })}><Plus size={15} aria-hidden="true" /> 한도 추가</button>
            </div>
            <CategoryPicker label="실적 제외 분류" ids={value.excludedCategoryIds} categories={expense} onChange={(excludedCategoryIds) => patch({ excludedCategoryIds })} />
            <WordsField label="실적 제외 거래처" value={value.excludedKeywords} onChange={(excludedKeywords) => patch({ excludedKeywords })} />
            <p className="hint">월 목표의 집계 제외 지출처도 실적에서 함께 빠져요. 실적 제외 항목은 모든 가맹점 혜택도 받지 않는 것으로 계산해요</p>
            <label className="benefit-check">
              <input type="checkbox" checked={value.excludeBenefited} onChange={(e) => patch({ excludeBenefited: e.target.checked })} /> 혜택받은 결제는 실적에서 제외 (모든 가맹점 기본 혜택은 실적에 포함)
            </label>
          </div>
        </details>
      )}
      {value && (
        <button type="button" className="btn btn-text-danger btn-sm" style={{ alignSelf: "flex-start" }} onClick={async () => {
          if (await dialog.confirm({ title: "혜택 등록 지우기", message: "이 카드에 등록한 혜택을 모두 지울까요?\n저장을 누르면 적용됩니다.", confirmLabel: "지우기", danger: true })) onChange(null);
        }}>혜택 등록 지우기</button>
      )}
    </div>
  );
}

type Draft = Awaited<ReturnType<typeof extractCardBenefits>>;

function AiImport({ cardName, hasRules, onResult }: { cardName: string; hasRules: boolean; onResult: (benefits: CardBenefits) => void }) {
  const dialog = useDialog();
  const ai = useAiSettings();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(!hasRules);
  /** 묶음을 골라야 하는 카드면 고를 때까지 결과를 들고 있는다. */
  const [draft, setDraft] = useState<Draft | null>(null);

  async function run() {
    if (hasRules && !(await dialog.confirm({ title: "혜택 다시 채우기", message: "지금 입력된 혜택을 AI가 정리한 내용으로 바꿀까요?", confirmLabel: "바꾸기" }))) return;
    setBusy(true);
    try {
      const result = await extractCardBenefits(cardName, text.trim());
      if (result.packages.length) setDraft(result);
      else await apply(result, result.benefits);
    } catch (err) {
      await dialog.alert("혜택을 정리하지 못했습니다", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function apply({ source, skipped }: Draft, benefits: CardBenefits) {
    onResult(benefits);
    setDraft(null);
    setText("");
    setOpen(false);
    await dialog.alert("혜택을 채웠습니다", `${source ? `카드고릴라의 ${source} 안내에서 ` : ""}혜택 ${benefits.rules.length}개를 정리했어요. 안내문과 비교해 확인한 뒤 저장해 주세요.${skipped.length ? `\n\n직접 추가해야 하는 혜택: ${skipped.join(", ")}` : ""}`);
  }

  return (
    <details className="benefit-box" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary><ChevronRight size={16} aria-hidden="true" /><span>카드고릴라 주소로 자동 입력</span></summary>
      <div className="benefit-box-body">
        {ai.isSuccess && !ai.data?.hasKey ? (
          <p className="hint" style={{ margin: 0 }}>AI 서비스를 먼저 연결해 주세요. <Link to="/settings/ai">AI 설정 열기</Link></p>
        ) : draft ? (
          <div className="field" role="group" aria-label="혜택 묶음 선택">
            <span className="field-label">어떤 혜택 묶음을 쓰고 있나요?</span>
            <div className="benefit-actions">
              {draft.packages.map((p) => <button key={p.name} type="button" className="btn btn-ghost" onClick={() => void apply(draft, pickPackage(draft, p.name))}>{p.name}</button>)}
            </div>
            <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => setDraft(null)}>취소</button>
          </div>
        ) : (
          <>
            <div className="field">
              <label className="field-label" htmlFor="bf-ai-text">카드고릴라 주소 또는 혜택 안내문</label>
              <textarea id="bf-ai-text" className="input" rows={3} maxLength={20_000} disabled={busy} value={text} placeholder="https://www.card-gorilla.com/card/detail/458" onChange={(e) => setText(e.target.value)} />
              <p className="hint"><a href="https://www.card-gorilla.com" target="_blank" rel="noreferrer">카드고릴라</a>에서 내 카드를 찾아 주소를 붙여 넣으세요. 없는 카드는 카드사 홈페이지의 혜택 안내를 복사해 넣어도 돼요</p>
            </div>
            <button type="button" className="btn btn-accent" style={{ alignSelf: "flex-start" }} disabled={busy || text.trim().length < 20} aria-busy={busy} onClick={() => void run()}>
              {busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Sparkles size={16} aria-hidden="true" />} {busy ? "정리 중" : "AI로 채우기"}
            </button>
          </>
        )}
      </div>
    </details>
  );
}

function RuleFields({ rule, categories, onChange, onRemove }: { rule: BenefitRule; categories: Category[]; onChange: (next: Partial<BenefitRule>) => void; onRemove: () => void }) {
  const id = useId();
  const setTier = (i: number, next: Partial<BenefitRule["tiers"][number]>) => onChange({ tiers: rule.tiers.map((t, j) => (j === i ? { ...t, ...next } : t)) });
  return (
    <div className="benefit-box-body">
      <div className="field">
        <label className="field-label" htmlFor={`${id}-name`}>혜택 이름</label>
        <input id={`${id}-name`} className="input" maxLength={60} placeholder="예: 외식 10% 할인" value={rule.name} onChange={(e) => onChange({ name: e.target.value })} />
      </div>
      <div className="form-row">
        <div className="field">
          <label className="field-label" htmlFor={`${id}-kind`}>방식</label>
          <SelectControl id={`${id}-kind`} value={rule.kind} onChange={(e) => onChange({ kind: e.target.value as BenefitRule["kind"] })}>
            <option value="discount">할인, 캐시백</option>
            <option value="point">포인트 적립</option>
          </SelectControl>
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${id}-unit`}>계산</label>
          <SelectControl id={`${id}-unit`} value={rule.unit} onChange={(e) => onChange({ unit: e.target.value as BenefitRule["unit"] })}>
            <option value="percent">비율 (%)</option>
            <option value="won">건당 정액 (원)</option>
          </SelectControl>
        </div>
      </div>
      <div className="field">
        <span className="field-label">전월 실적별 혜택</span>
        {rule.tiers.map((tier, i) => (
          <div key={i} className="benefit-tier">
            <MoneyField label="실적 (원 이상)" value={tier.minSpend} onChange={(v) => setTier(i, { minSpend: v ?? 0 })} />
            {rule.unit === "percent" ? <PercentField label="비율 (%)" value={tier.value} onChange={(v) => setTier(i, { value: v })} /> : <MoneyField label="혜택 (원)" value={tier.value || null} onChange={(v) => setTier(i, { value: v ?? 0 })} />}
            <MoneyField label="월 한도 (원)" placeholder="없음" value={tier.monthlyCap} onChange={(v) => setTier(i, { monthlyCap: v || null })} />
            <button type="button" className="icon-btn" aria-label={`구간 ${i + 1} 삭제`} disabled={rule.tiers.length === 1} onClick={() => onChange({ tiers: rule.tiers.filter((_, j) => j !== i) })}><Trash2 size={17} aria-hidden="true" /></button>
          </div>
        ))}
        <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => onChange({ tiers: [...rule.tiers, { ...rule.tiers.at(-1)!, minSpend: rule.tiers.at(-1)!.minSpend + 300_000 }] })}><Plus size={15} aria-hidden="true" /> 구간 추가</button>
      </div>
      <label className="benefit-check">
        <input type="checkbox" checked={rule.all} onChange={(e) => onChange({ all: e.target.checked })} /> 모든 가맹점
      </label>
      {!rule.all && (
        <>
          <CategoryPicker label="대상 분류" ids={rule.categoryIds} categories={categories} onChange={(categoryIds) => onChange({ categoryIds })} />
          <WordsField label="대상 가맹점" value={rule.keywords} onChange={(keywords) => onChange({ keywords })} />
        </>
      )}
      <WordsField label="제외 가맹점" optional value={rule.excludeKeywords} onChange={(excludeKeywords) => onChange({ excludeKeywords })} />
      <div className="form-row">
        <MoneyField label="건당 최소 결제 (원)" placeholder="없음" value={rule.minAmount} onChange={(v) => onChange({ minAmount: v || null })} />
        <MoneyField label="건당 최대 혜택 (원)" placeholder="없음" value={rule.maxPerUse} onChange={(v) => onChange({ maxPerUse: v || null })} />
      </div>
      <div className="form-row">
        <MoneyField label="월 횟수" placeholder="없음" value={rule.monthlyCount} onChange={(v) => onChange({ monthlyCount: v || null })} />
        <MoneyField label="하루 횟수" placeholder="없음" value={rule.dailyCount} onChange={(v) => onChange({ dailyCount: v || null })} />
        <div className="field">
          <label className="field-label" htmlFor={`${id}-days`}>요일</label>
          <SelectControl id={`${id}-days`} value={rule.days} onChange={(e) => onChange({ days: e.target.value as BenefitRule["days"] })}>
            <option value="all">매일</option>
            <option value="weekday">평일</option>
            <option value="weekend">주말</option>
          </SelectControl>
        </div>
      </div>
      <div className="field">
        <label className="field-label" htmlFor={`${id}-note`}><span>그 밖의 조건 <span className="field-optional">(멤버십 적립 대상 상품만 해당하면 카드 비교에서 제외해요)</span></span></label>
        <input id={`${id}-note`} className="input" maxLength={300} placeholder="예: 온라인 결제만" value={rule.note ?? ""} onChange={(e) => onChange({ note: e.target.value || null })} />
      </div>
      <button type="button" className="btn btn-danger-soft btn-sm" style={{ alignSelf: "flex-start" }} onClick={onRemove}><Trash2 size={16} aria-hidden="true" /> 이 혜택 삭제</button>
    </div>
  );
}

function MoneyField({ label, value, placeholder = "0", onChange }: { label: string; value: number | null; placeholder?: string; onChange: (v: number | null) => void }) {
  const id = useId();
  const mode = useNumericInputMode();
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>{label}</label>
      <input id={id} className="input num" inputMode={mode} autoComplete="off" placeholder={placeholder} value={value === null ? "" : formatWon(value)} onChange={(e) => {
        const digits = e.target.value.replace(/\D/g, "").slice(0, 10);
        onChange(digits ? Number(digits) : null);
      }} />
    </div>
  );
}

/** "1." 처럼 소수를 입력하는 중간 글자를 지키려고 글자를 따로 들고 있는다. */
function PercentField({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  const id = useId();
  const [text, setText] = useState(value ? String(value) : "");
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>{label}</label>
      <input id={id} className="input num" inputMode={useNumericInputMode() && "decimal"} autoComplete="off" placeholder="0" value={text} onChange={(e) => {
        const next = /^\d{0,3}(\.\d{0,3})?/.exec(e.target.value.replace(/[^\d.]/g, ""))![0];
        setText(next);
        onChange(Number(next) || 0);
      }} />
    </div>
  );
}

function WordsField({ label, optional, value, onChange }: { label: string; optional?: boolean; value: string[]; onChange: (v: string[]) => void }) {
  const id = useId();
  const [text, setText] = useState(value.join(", "));
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}><span>{label} {optional && <span className="field-optional">(선택)</span>}</span></label>
      <textarea id={id} className="input" rows={2} placeholder="쉼표로 구분 (예: 스타벅스, 이디야)" value={text} onChange={(e) => {
        setText(e.target.value);
        onChange([...new Set(e.target.value.split(/[,\n]/).map((w) => w.trim()).filter(Boolean))]);
      }} />
    </div>
  );
}

function CategoryPicker({ label, ids, categories, onChange }: { label: string; ids: string[]; categories: Category[]; onChange: (ids: string[]) => void }) {
  const id = useId();
  const parents = categories.filter((c) => !c.parentId && !c.archived);
  const selected = ids.flatMap((x) => categories.find((c) => c.id === x) ?? []);
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>{label}</label>
      {selected.length > 0 && (
        <div className="benefit-chips">
          {selected.map((c) => (
            <button key={c.id} type="button" aria-label={`${categoryPath(c, categories)} 빼기`} onClick={() => onChange(ids.filter((x) => x !== c.id))}>
              {c.parentId ? categoryPath(c, categories) : `${c.name} 전체`} <X size={14} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
      <SelectControl id={id} className="is-placeholder" value="" onChange={(e) => onChange([...ids, e.target.value])}>
        <option value="" disabled>분류 추가</option>
        {parents.map((p) => (
          <optgroup key={p.id} label={p.name}>
            <option value={p.id} disabled={ids.includes(p.id)}>{p.name} 전체</option>
            {categories.filter((c) => c.parentId === p.id && !c.archived).map((c) => <option key={c.id} value={c.id} disabled={ids.includes(c.id) || ids.includes(p.id)}>{c.name}</option>)}
          </optgroup>
        ))}
      </SelectControl>
    </div>
  );
}
