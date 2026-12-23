import type { Transaction } from "@domo/core";
import { keepPreviousData, useInfiniteQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, api } from "./api.ts";

export interface SearchFilters {
  text: string;
  member: string;
  min: string;
  max: string;
}
interface SearchResult {
  total: number;
  items: Transaction[];
  /** 서버에 닿지 못해 기기에 보관된 달에서만 찾은 결과 */
  local?: boolean;
}
const PAGE = 50;

/** 서버 검색과 같은 규칙으로 이미 불러온 기록에서 찾는다. */
export function searchLocal(client: QueryClient, { text, member, min, max }: SearchFilters, offset = 0): SearchResult {
  const known = new Map(client.getQueriesData<Transaction[]>({ queryKey: ["transactions"] }).flatMap(([, rows]) => rows ?? []).map((t) => [t.id, t]));
  const q = text.trim().toLocaleLowerCase();
  const items = [...known.values()]
    .filter((t) => `${t.counterparty} ${t.memo ?? ""}`.toLocaleLowerCase().includes(q) && (!member || t.memberId === member) && (!min || t.amount >= Number(min)) && (!max || t.amount <= Number(max)))
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.id.localeCompare(a.id));
  return { total: items.length, items: items.slice(offset, offset + PAGE), local: true };
}

export function useSearch(filters: SearchFilters) {
  const qc = useQueryClient();
  return useInfiniteQuery({
    queryKey: ["search", filters],
    networkMode: "always",
    refetchOnReconnect: "always",
    placeholderData: keepPreviousData,
    initialPageParam: 0,
    queryFn: async ({ pageParam }): Promise<SearchResult> => {
      if (navigator.onLine) {
        try {
          const query = new URLSearchParams({ q: filters.text.trim(), member: filters.member, min: filters.min, max: filters.max, limit: String(PAGE), offset: String(pageParam) });
          return await api<SearchResult>(`/api/transactions/search?${query}`);
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 0)) throw err;
        }
      }
      return searchLocal(qc, filters, pageParam);
    },
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0);
      return last.items.length > 0 && loaded < last.total ? loaded : undefined;
    },
  });
}
