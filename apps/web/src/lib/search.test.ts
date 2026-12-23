import type { Transaction } from "@domo/core";
import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { searchLocal } from "./search.ts";

const tx = (id: string, over: Partial<Transaction>) => ({ id, memberId: "m1", counterparty: "이마트", memo: null, amount: 1000, occurredAt: "2026-10-01T10:00", ...over }) as Transaction;

it("오프라인 검색은 보관된 여러 달에서 겹치지 않게 찾아 최신순으로 나눈다", () => {
  const client = new QueryClient();
  const shared = tx("a", { memo: "CAFE 간식" });
  client.setQueryData(["transactions", "2026-09-01", "2026-09-30"], [shared, tx("b", { amount: 5000, memberId: "m2" })]);
  client.setQueryData(["transactions", "2026-10-01", "2026-10-31"], [shared, tx("c", { occurredAt: "2026-10-05T10:00" })]);
  client.setQueryData(["recurring"], [{ id: "x" }]);
  const find = (over: object, offset = 0) => searchLocal(client, { text: "", member: "", min: "", max: "", ...over }, offset);

  expect(find({}).items.map((t) => t.id)).toEqual(["c", "b", "a"]);
  expect(find({ text: " cafe " }).items.map((t) => t.id)).toEqual(["a"]);
  expect(find({ member: "m2", min: "5000", max: "5000" }).items.map((t) => t.id)).toEqual(["b"]);
  expect(find({}, 2)).toMatchObject({ total: 3, local: true, items: [{ id: "a" }] });
});
