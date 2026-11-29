/**
 * Peer 스냅샷 지연 경고 시험 — npm run test:snapshot-lag
 *   1. 판정 함수(assessSnapshotLag) 규칙 시험
 *   2. 실제 도구(peergroup_get_population)를 MCP 메모리 연결로 불러 meta 필드 확인 (data/peer-snapshot 사용, 외부 호출 없음)
 */
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  assessSnapshotLag,
  latestQuarterEndOnOrBefore,
  quarterEndsBetween,
  todayKst,
} from "../src/services/cache/snapshot-lag";
import { getAvailableSnapshotDates } from "../src/services/cache/peer-snapshot";
import { registerPeergroupPopulationTool } from "../src/services/tools/peergroup-population";

let passed = 0;
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve(fn()).then(
    () => {
      passed += 1;
      console.log(`  ✓ ${name}`);
    },
    (e) => {
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
      process.exitCode = 1;
    },
  );
}

async function main() {
  const ALL = ["20250331", "20250630", "20250930", "20251231", "20260331", "20260630", "20260930"];

  console.log("[1] 판정 함수");
  await test("기준일 이하 마지막 분기말", () => {
    assert.equal(latestQuarterEndOnOrBefore("20260930"), "20260930");
    assert.equal(latestQuarterEndOnOrBefore("20261115"), "20260930");
    assert.equal(latestQuarterEndOnOrBefore("20260101"), "20251231");
    assert.equal(latestQuarterEndOnOrBefore("20260331"), "20260331");
    assert.equal(latestQuarterEndOnOrBefore("20260330"), "20251231");
  });
  await test("분기말 사이 목록", () => {
    assert.deepEqual(quarterEndsBetween("20251231", "20260930"), ["20260331", "20260630", "20260930"]);
    assert.deepEqual(quarterEndsBetween("20260930", "20260930"), []);
  });
  await test("스냅샷이 기준일 분기말과 같으면 경고 없음", () => {
    const r = assessSnapshotLag("20260930", "20260930", ALL);
    assert.equal(r.snapshotStale, false);
    assert.equal(r.snapshotLagDays, 0);
    assert.equal(r.warning, undefined);
    assert.deepEqual(r.missingSnapshotDates, []);
  });
  await test("분기 중간 기준일 + 직전 분기말 스냅샷 = 정상(지연 일수만)", () => {
    const r = assessSnapshotLag("20261115", "20260930", ALL);
    assert.equal(r.snapshotStale, false);
    assert.equal(r.snapshotLagDays, 46);
    assert.equal(r.warning, undefined);
  });
  await test("2026-11-29 재현: 20260930 요청에 20251231 응답 = 경고", () => {
    const avail = ["20250331", "20250630", "20250930", "20251231"];
    const r = assessSnapshotLag("20260930", "20251231", avail, "20261129");
    assert.equal(r.snapshotStale, true);
    assert.equal(r.expectedSnapshotDate, "20260930");
    assert.equal(r.snapshotLagDays, 273);
    assert.deepEqual(r.missingSnapshotDates, ["20260331", "20260630", "20260930"]);
    assert.match(r.warning ?? "", /20260930/);
    assert.match(r.warning ?? "", /populationHash/);
    assert.doesNotMatch(r.warning ?? "", /수집 중일 수/); // 분기말 후 60일 - 수집 기간 아님
  });
  await test("분기말 직후(수집 기간)면 안내 문장 추가", () => {
    const r = assessSnapshotLag("20260930", "20260630", ["20260630"], "20261005");
    assert.equal(r.snapshotStale, true);
    assert.match(r.warning ?? "", /수집 중일 수/);
  });
  await test("오늘(KST) 날짜 계산", () => {
    assert.equal(todayKst(new Date("2026-11-29T15:30:00Z")), "20261130");
    assert.equal(todayKst(new Date("2026-11-29T14:59:00Z")), "20261129");
  });

  console.log("[2] 도구 응답 (data/peer-snapshot)");
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerPeergroupPopulationTool(server);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientT);

  async function call(args: Record<string, unknown>) {
    const res = await client.callTool({ name: "peergroup_get_population", arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>).map((c) => c.text).join("");
    return JSON.parse(text);
  }

  const dates = await getAvailableSnapshotDates();
  const latest = dates[dates.length - 1];
  console.log(`  (보유 스냅샷: ${dates.join(", ")})`);

  await test(`보유한 최신 스냅샷(${latest}) 기준일 = 경고 없음`, async () => {
    const r = await call({ valuation_date: latest, industry_code: "30399" });
    assert.equal(r.meta.snapshotDate, latest);
    assert.equal(r.meta.snapshotStale, false);
    assert.equal(r.meta.snapshotLagDays, 0);
    assert.equal(r.meta.warning, undefined);
    assert.equal(r.meta.missingSnapshotDates, undefined);
  });

  // 보유 스냅샷 다음 분기말 이후 기준일 → 반드시 지연 경고
  const next = quarterEndsBetween(latest, `${Number(latest.slice(0, 4)) + 2}1231`)[1];
  await test(`보유 스냅샷 뒤 기준일(${next}) = snapshotStale·warning`, async () => {
    const r = await call({ valuation_date: next, industry_code: "30399" });
    assert.equal(r.meta.snapshotDate, latest);
    assert.equal(r.meta.expectedSnapshotDate, next);
    assert.equal(r.meta.snapshotStale, true);
    assert.ok(r.meta.snapshotLagDays > 91);
    assert.ok(Array.isArray(r.meta.missingSnapshotDates) && r.meta.missingSnapshotDates.length >= 2);
    assert.equal(typeof r.meta.warning, "string");
    assert.ok(Array.isArray(r.companies)); // 경고만 붙이고 응답은 그대로
  });

  await test("include_content=true 페이지 응답에도 경고 유지", async () => {
    const r = await call({ valuation_date: next, industry_code: "30399", include_content: true, page_size: 1 });
    assert.equal(r.meta.snapshotStale, true);
    assert.equal(typeof r.meta.warning, "string");
    assert.equal(r.meta.page, 1);
  });

  await client.close();
  console.log(`\n${passed}개 통과${process.exitCode ? " - 실패 있음" : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
