import type { Budget, RecurringExpense, YearMonth } from "@domo/core";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api.ts";

export const useBudgets = (month: YearMonth) => useQuery({ queryKey: ["budgets", month], queryFn: () => api<Budget[]>(`/api/budgets?month=${month}`) });
export const useRecurring = () => useQuery({ queryKey: ["recurring"], queryFn: () => api<RecurringExpense[]>("/api/recurring") });
