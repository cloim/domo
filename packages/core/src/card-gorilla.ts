import { z } from "zod";

const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", middot: "·", bull: "•", times: "×", divide: "÷", plusmn: "±", rarr: "→", ndash: "–", mdash: "—",
  lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', sup1: "1", sup2: "2", sup3: "3", hellip: "…", sim: "~",
};

/** 안내문 HTML 을 글로 바꾼다. 전월 실적 구간이 표로 적힌 카드가 많아 표의 줄과 칸을 남긴다. */
function noticeText(html: string): string {
  const cell = (_: string, attrs: string, body: string) => {
    const span = ([["rowspan", "줄"], ["colspan", "칸"]] as const).flatMap(([name, unit]) => {
      const n = Number(new RegExp(`${name}\\s*=\\s*["']?(\\d+)`, "i").exec(attrs)?.[1] ?? 1);
      return n > 1 ? [`${n}${unit} 공통`] : [];
    });
    return ` ${span.length ? `(${span.join(", ")}) ` : ""}${body.replace(/<[^>]*>|\s+/g, " ")} |`;
  };
  return html
    .replace(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/gi, cell)
    .replace(/<(?:br|tr|\/p|\/li|\/tr|\/div|\/h\d)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (all, dec?: string, hex?: string, name?: string) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? all;
      const code = dec ? Number(dec) : parseInt(hex!, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n[ \n]*/g, "\n")
    .trim();
}

/** 카드고릴라의 카드 상세 주소에서 카드 번호를 찾는다. 앱에서 공유한 문구처럼 주소 앞뒤에 글이 있어도 된다. */
export const cardGorillaId = (text: string): string | null => /card-gorilla\.com\/card\/detail\/(\d{1,9})(?!\d)/i.exec(text)?.[1] ?? null;

const cardSchema = z.object({
  name: z.string().min(1),
  corp: z.object({ name: z.string() }).nullish(),
  key_benefit: z.array(z.object({ title: z.string().nullish(), comment: z.string().nullish(), info: z.string().nullish() })).min(1),
});

/** 카드고릴라의 카드 상세 데이터를 AI에 넘길 안내문으로 바꾼다. 형식이 다르면 null. */
export function cardGorillaNotice(raw: unknown): { name: string; text: string } | null {
  const parsed = cardSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { name, corp, key_benefit } = parsed.data;
  const sections = key_benefit.map((b) => `[${[b.title, b.comment].filter(Boolean).join(": ")}]\n${noticeText(b.info ?? "")}`);
  return { name: corp ? `${name} (${corp.name})` : name, text: sections.join("\n\n").slice(0, 30_000) };
}
