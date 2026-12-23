import { z } from "zod";

// 보안 정책이 막는 코드 생성(new Function)을 zod 가 시도하지 않게 한다. 스키마를 만들기 전에 정해야 하므로 main.tsx 가 가장 먼저 불러온다.
z.config({ jitless: true });
