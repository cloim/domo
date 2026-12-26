import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { categoryModelModes, categoryModelSchema, prepareCategoryModel, type CategoryModel, type CategoryModelArtifact, type CategoryModelMode } from "@domo/core";
import { and, eq } from "drizzle-orm";
import type { Db } from "./db/client.ts";
import { categoryModels } from "./db/schema.ts";

/** 올릴 수 있는 gzip 파일과, 풀었을 때의 크기 상한 */
export const MAX_MODEL_BYTES = 8 * 1024 * 1024;
const MAX_MODEL_JSON_BYTES = 48 * 1024 * 1024;
/** 서버 메모리에 함께 올려 둘 모델 수. 가계마다 최대 2개다. */
const MAX_CACHED = 8;

const unzip = promisify(gunzip);

/** gzip JSON 을 풀어 검증한다. 형식이 틀리면 오류를 낸다. */
export async function readModelPayload(payload: Buffer): Promise<CategoryModelArtifact> {
  const json = await unzip(payload, { maxOutputLength: MAX_MODEL_JSON_BYTES });
  return categoryModelSchema.parse(JSON.parse(json.toString("utf8")));
}

/**
 * 추천에 쓸 가계 모델을 DB에서 읽어 메모리에 둔다.
 * 요청마다 버전 표시만 확인하므로 학습 스크립트가 DB에 바로 넣은 모델도 다시 시작하지 않고 반영된다.
 */
export function createCategoryModelStore(db: Db, onError: (error: unknown) => void = () => {}) {
  const cache = new Map<string, { stamp: string; model: Promise<CategoryModel | null> }>();

  async function load(householdId: string, mode: CategoryModelMode) {
    try {
      const [row] = await db.select({ payload: categoryModels.payload }).from(categoryModels).where(and(eq(categoryModels.householdId, householdId), eq(categoryModels.mode, mode)));
      return row ? prepareCategoryModel(await readModelPayload(row.payload)) : null;
    } catch (error) {
      // 모델이 망가져도 추천은 이력과 키워드로 계속한다.
      onError(error);
      return null;
    }
  }

  return {
    /** 내용을 적었으면 내용까지 보는 모델을, 아니면 거래처만 보는 모델을 먼저 고른다. 없으면 null */
    async get(householdId: string, hasMemo: boolean): Promise<CategoryModel | null> {
      const rows = await db.select({ mode: categoryModels.mode, version: categoryModels.version, updatedAt: categoryModels.updatedAt }).from(categoryModels).where(eq(categoryModels.householdId, householdId));
      const wanted = hasMemo ? [...categoryModelModes].reverse() : categoryModelModes;
      const row = wanted.map((mode) => rows.find((r) => r.mode === mode)).find((r) => r !== undefined);
      if (!row) return null;
      const key = `${householdId}:${row.mode}`;
      const stamp = `${row.version}:${row.updatedAt.getTime()}`;
      let hit = cache.get(key);
      if (hit?.stamp !== stamp) hit = { stamp, model: load(householdId, row.mode) };
      // 다시 넣어 최근에 쓴 순서를 지키고 오래된 것부터 내린다.
      cache.delete(key);
      cache.set(key, hit);
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
      return hit.model;
    },
    invalidate(householdId: string, mode: CategoryModelMode) {
      cache.delete(`${householdId}:${mode}`);
    },
  };
}
export type CategoryModelStore = ReturnType<typeof createCategoryModelStore>;
