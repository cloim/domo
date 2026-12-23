import type { Budget, RecurringExpense, Transaction, YearMonth } from "@domo/core";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";

export const useBudgets = (month: YearMonth) => useQuery({ queryKey: ["budgets", month], queryFn: () => api<Budget[]>(`/api/budgets?month=${month}`) });
export const useRecurring = () => useQuery({ queryKey: ["recurring"], queryFn: () => api<RecurringExpense[]>("/api/recurring") });
export interface FamilyData {
  records: (Transaction & { createdAt: string })[];
  comments: { id: string; transactionId: string; memberId: string; body: string; createdAt: string }[];
  reactions: { transactionId: string; memberId: string; reaction: "like" | "thanks" }[];
  alerts: { id: string; month: string; categoryId: string; amount: number; spent: number; createdAt: string }[];
}
export const useFamily = (month: YearMonth, refetchInterval: number) => useQuery({ queryKey: ["family", month], queryFn: () => api<FamilyData>(`/api/family?month=${month}`), refetchInterval });

/** 예산 80% 도달을 확인하고, 새 알림이 생겼을 때만 가족 소식을 다시 받는다. */
export async function checkBudgets(qc: QueryClient) {
  const { created } = await api<{ created?: number }>("/api/budgets/check", { method: "POST" });
  if (created !== 0) await qc.invalidateQueries({ queryKey: ["family"] });
}
