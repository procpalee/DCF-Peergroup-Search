/**
 * 재무 시점 규칙 시험 — npm run test:report-period
 *   평가기준일의 보고기간 정기보고서를 고르는지(2026-12-05 변경: 기준일 당시 공시분 → 기준일의 보고기간).
 *   1. 선택 규칙(selectReportForDate) - 분기 말·분기 중간·공시 전·정정·비12월 결산
 *   2. 응답에 싣는 재무 시점 설명(describeBasis)
 *   3. 캐시를 다시 수집할지 판정(needsPeriodRefresh)
 *   4. 실제 도구(valuation_get_data)를 MCP 메모리 연결로 호출 - 임시 data 폴더의 캐시 + 가짜 DART 응답(외부 호출 없음)
 *
 *   npx tsx --env-file=.env.local scripts/test-report-period.ts --live
 *     위 시험 대신 실제 DART 로 공개 상장사(005930·000660)를 조회해 지난 분기 말의 보고서가 그 보고기간인지 본다
 *     (가짜 DART·임시 캐시가 프로세스에 남지 않게 따로 돈다).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import axios, { type AxiosAdapter } from "axios";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  describeBasis,
  hasTargetPeriodReport,
  monthsAfterDate,
  periodEndDate,
  selectReportForDate,
  targetPeriodEnd,
} from "../src/services/opendart/report-asof";
import type { DartListDoc } from "../src/services/opendart/document-parser";
import { FIN_POLICY, needsPeriodRefresh } from "../src/services/cache/valuation-policy";
import { quarterEndsBetween, todayKst } from "../src/services/cache/snapshot-lag";
import { resolveCorpCode } from "../src/services/common/stock-code-resolver";
import { registerValuationDataTool } from "../src/services/tools/valuation-data";

const ROOT = path.resolve(__dirname, "..");
const LIVE = process.argv.includes("--live");

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    process.exitCode = 1;
  }
}

const doc = (rcept_no: string, report_nm: string, rcept_dt: string): DartListDoc => ({ rcept_no, report_nm, rcept_dt });

/** 12월 결산 회사의 2026년 공시 목록(접수번호는 시험용) */
const DEC: DartListDoc[] = [
  doc("20260318000001", "사업보고서 (2025.12)", "20260318"),
  doc("20260515000001", "분기보고서 (2026.03)", "20260515"),
  doc("20260814000001", "반기보고서 (2026.06)", "20260814"),
  doc("20261113000001", "분기보고서 (2026.09)", "20261113"),
  doc("20261125000001", "[기재정정]분기보고서 (2026.09)", "20261125"),
  doc("20260601000001", "주요사항보고서(자기주식취득결정)", "20260601"),
];
/** 3월 결산 회사 */
const MAR: DartListDoc[] = [
  doc("20260629000002", "사업보고서 (2026.03)", "20260629"),
  doc("20260814000002", "분기보고서 (2026.06)", "20260814"),
  doc("20261113000002", "반기보고서 (2026.09)", "20261113"),
];
/** 11월 결산 회사(보고기간이 분기 말과 맞지 않음) */
const NOV: DartListDoc[] = [
  doc("20260714000003", "반기보고서 (2026.05)", "20260714"),
  doc("20261014000003", "분기보고서 (2026.08)", "20261014"),
];

async function main() {
  if (LIVE) return liveCheck();
  console.log("[1] 보고서 선택 규칙");
  await test("분기 말 기준일 = 그 날짜로 끝나는 보고기간의 보고서(공시일이 기준일 뒤여도)", () => {
    const r = selectReportForDate(DEC, "20260930")!;
    assert.equal(r.reportName, "분기보고서 (2026.09)");
    assert.equal(r.period, "202609");
    assert.equal(r.reprtCode, "11014");
    assert.ok(r.rceptDate > "20260930");
    assert.deepEqual(r.yearCandidates, ["2026"]);
  });
  await test("같은 보고기간이면 정정본보다 원본", () => {
    assert.equal(selectReportForDate(DEC, "20260930")!.rceptNo, "20261113000001");
  });
  await test("조회 시점에 대상 보고서가 없으면 그보다 앞선 보고서(옛 규칙과 같은 결과)", () => {
    const r = selectReportForDate(DEC, "20260930", "12", "20261005")!;
    assert.equal(r.reportName, "반기보고서 (2026.06)");
    assert.equal(r.reprtCode, "11012");
  });
  await test("분기 말이 아닌 기준일 = 직전 분기 말 보고서", () => {
    assert.equal(selectReportForDate(DEC, "20261115")!.period, "202609");
    assert.equal(selectReportForDate(DEC, "20261001")!.period, "202609");
    assert.equal(selectReportForDate(DEC, "20260929")!.period, "202606");
    // 분기 중간 기준일도 조회 시점에 없으면 앞선 보고서
    assert.equal(selectReportForDate(DEC, "20261115", "12", "20261112")!.period, "202606");
  });
  await test("기준일 뒤 보고기간의 보고서는 고르지 않는다", () => {
    assert.equal(selectReportForDate(DEC, "20260630")!.reportName, "반기보고서 (2026.06)");
    assert.equal(selectReportForDate(DEC, "20260331")!.reprtCode, "11013");
    assert.equal(selectReportForDate(DEC, "20251231")!.reprtCode, "11011");
  });
  await test("12월 말 기준일인데 사업보고서 공시 전 = 3분기 보고서", () => {
    assert.equal(selectReportForDate(DEC, "20261231")!.reportName, "분기보고서 (2026.09)");
  });
  await test("대상 이하 보고기간의 정기보고서가 없으면 null, 정기보고서가 아닌 공시는 무시", () => {
    assert.equal(selectReportForDate(DEC, "20250930"), null);
    assert.equal(selectReportForDate([DEC[5]], "20260930"), null);
  });
  await test("3월 결산 - 보고서 종류·사업연도 후보", () => {
    const h = selectReportForDate(MAR, "20260930", "03")!;
    assert.equal(h.reportName, "반기보고서 (2026.09)");
    assert.equal(h.reprtCode, "11012");
    assert.deepEqual(h.yearCandidates, ["2026", "2025"]);
    assert.equal(selectReportForDate(MAR, "20260630", "03")!.reprtCode, "11013");
    assert.equal(selectReportForDate(MAR, "20260331", "03")!.reprtCode, "11011");
  });
  await test("11월 결산 - 분기 말 이하 가장 최근 보고기간", () => {
    assert.equal(selectReportForDate(NOV, "20260930", "11")!.period, "202608");
    assert.equal(selectReportForDate(NOV, "20260630", "11")!.period, "202605");
  });
  await test("대상 보고기간 보고서 보유 여부(목록을 다시 받을지)", () => {
    assert.equal(hasTargetPeriodReport(DEC, "20260930"), true);
    assert.equal(hasTargetPeriodReport(DEC, "20261115"), true);
    assert.equal(hasTargetPeriodReport(DEC, "20261231"), false);
    assert.equal(hasTargetPeriodReport(NOV, "20260930", "11"), false);
  });
  await test("날짜 계산", () => {
    assert.equal(targetPeriodEnd("20260930"), "20260930");
    assert.equal(targetPeriodEnd("20261115"), "20260930");
    assert.equal(targetPeriodEnd("20260101"), "20251231");
    assert.equal(periodEndDate("202609"), "20260930");
    assert.equal(periodEndDate("202802"), "20280229");
    assert.equal(monthsAfterDate("20260930", 12), "20270930");
    assert.equal(monthsAfterDate("20261231", 2), "20270228");
  });

  console.log("[2] 재무 시점 설명");
  await test("분기 말 기준일 + 대상 보고서 = 평가기준일과 같음, 설명 없음", () => {
    const b = describeBasis("202609", "20260930");
    assert.deepEqual(b, { periodEnd: "20260930", targetPeriodEnd: "20260930", matchesValuationDate: true, basis: "target" });
  });
  await test("분기 말 기준일 + 앞선 보고서 = prior, 사유에 대상 보고기간과 재조회 안내", () => {
    const b = describeBasis("202606", "20260930");
    assert.equal(b.periodEnd, "20260630");
    assert.equal(b.matchesValuationDate, false);
    assert.equal(b.basis, "prior");
    assert.match(b.note ?? "", /2026\.09/);
    assert.match(b.note ?? "", /다시 조회/);
  });
  await test("분기 중간 기준일 + 직전 분기 말 보고서 = target 이지만 평가기준일과 다름", () => {
    const b = describeBasis("202609", "20261115");
    assert.equal(b.basis, "target");
    assert.equal(b.matchesValuationDate, false);
    assert.equal(b.targetPeriodEnd, "20260930");
    assert.match(b.note ?? "", /분기 말이 아니어서/);
  });
  await test("결산월이 분기와 다른 회사는 사유에 그 점을 적는다", () => {
    const b = describeBasis("202608", "20260930");
    assert.equal(b.periodEnd, "20260831");
    assert.equal(b.basis, "prior");
    assert.match(b.note ?? "", /결산월/);
  });

  console.log("[3] 캐시 재수집 판정");
  await test("앞선 보고서로 채운 종목이 없으면 다시 수집하지 않는다", () => {
    assert.equal(needsPeriodRefresh("20260930", "2026-10-02T18:00:00Z", 0, "20270110"), false);
    assert.equal(needsPeriodRefresh("20260930", "2026-10-02T18:00:00Z", undefined, "20270110"), false);
  });
  await test("분기 말 직후에 만든 캐시 - 47일·97일 확인일이 지나면 한 번씩", () => {
    const made = "2026-10-02T18:00:00Z"; // KST 10-03
    assert.equal(needsPeriodRefresh("20260930", made, 2500, "20261010"), false); // 아직 공시 기한 전
    assert.equal(needsPeriodRefresh("20260930", made, 2500, "20261116"), true); // 9/30 + 47일
    assert.equal(needsPeriodRefresh("20260930", "2026-11-16T18:00:00Z", 40, "20261120"), false); // 47일 확인 뒤 다시 만든 캐시
    assert.equal(needsPeriodRefresh("20260930", "2026-11-16T18:00:00Z", 40, "20270105"), true); // 9/30 + 97일
    assert.equal(needsPeriodRefresh("20260930", "2027-01-05T18:00:00Z", 12, "20270410"), false); // 그 뒤로는 기다리지 않음
  });
  await test("만든 시각을 모르면 다시 수집", () => {
    assert.equal(needsPeriodRefresh("20260930", undefined, 5, "20261010"), true);
  });

  console.log("[4] 도구 응답 (임시 data 폴더 + 가짜 DART)");
  // 임시 data 폴더: 20260630 캐시에 대상 보고기간 레코드(005930)와 앞선 보고기간 레코드(000660 - 공시 전에 만든 캐시)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kvd-report-period-"));
  fs.mkdirSync(path.join(tmp, "data", "valuation-cache"), { recursive: true });
  const rec = (code: string, name: string, reportName: string, period: string, filedDate: string, ibdTotal: number) => ({
    code,
    name,
    industry: { code: "264", name: null },
    year: "2026",
    valuationDate: "20260630",
    beta: { weekly: null, monthly: null },
    ibd: { total: ibdTotal, current: [["단기차입금", ibdTotal, "borrowings"]], nonCurrent: [] },
    nci: 1,
    pretaxIncome: 2,
    marketCap: { price: null, shares: 1000, total: null },
    financials: { report: { rceptNo: `${filedDate}009999`, name: reportName, filedDate, period, fs: "CFS" }, cash: 10, incomeMonths: 6 },
  });
  fs.writeFileSync(
    path.join(tmp, "data", "valuation-cache", "20260630.json"),
    JSON.stringify({
      "005930": rec("005930", "삼성전자", "반기보고서 (2026.06)", "202606", "20260814", 111),
      "000660": rec("000660", "SK하이닉스", "분기보고서 (2026.03)", "202603", "20260515", 222),
    }),
  );
  const corp660 = await resolveCorpCode("000660");
  const corp5930 = await resolveCorpCode("005930");
  const gold = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/ibd-gold/000660-20260515002287.json"), "utf8"));
  const HALF_RCEPT = "20260814000660";

  // 가짜 DART: 공시 목록은 시험마다 바꾼다. 재무·주식수는 고정(재무 행은 회귀 시험 표본을 접수번호만 바꿔 쓴다)
  let listDocs: DartListDoc[] | "error" = [];
  const calls: string[] = [];
  const realAdapter = axios.defaults.adapter;
  const fake: AxiosAdapter = async (config) => {
    const url = String(config.url ?? "");
    const ep = url.slice(url.lastIndexOf("/") + 1);
    calls.push(`${ep}:${config.params?.corp_code ?? ""}`);
    const ok = (data: unknown) => ({ data, status: 200, statusText: "OK", headers: {}, config });
    if (ep === "company.json") return ok({ status: "000", corp_name: "SK하이닉스", induty_code: "264", acc_mt: "12" });
    if (ep === "list.json") {
      if (listDocs === "error") throw new Error("가짜 DART: 목록 조회 실패");
      return ok(listDocs.length ? { status: "000", list: listDocs } : { status: "013", message: "조회된 데이타가 없습니다." });
    }
    if (ep === "fnlttSinglAcntAll.json") {
      return ok({ status: "000", list: gold.items.map((i: Record<string, unknown>) => ({ ...i, rcept_no: HALF_RCEPT })) });
    }
    if (ep === "stockTotqySttus.json") {
      return ok({ status: "000", list: [{ se: "보통주", istc_totqy: "728,002,365", tesstk_co: "19,705,344", distb_stock_co: "708,297,021" }] });
    }
    throw new Error(`가짜 DART: 준비하지 않은 호출 ${ep}`);
  };
  axios.defaults.adapter = fake;
  const cwd0 = process.cwd();
  process.chdir(tmp);
  process.env.OPENDART_API_KEY = "test-key";
  delete process.env.DATA_GO_KR_API_KEY;
  delete process.env.KVD_BLOB_BASE_URL;

  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerValuationDataTool(server);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientT);
  async function call(args: Record<string, unknown>) {
    calls.length = 0;
    const res = await client.callTool({ name: "valuation_get_data", arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>).map((c) => c.text).join("");
    return JSON.parse(text);
  }
  const HALF = doc(HALF_RCEPT, "반기보고서 (2026.06)", "20260814");
  const Q1 = doc("20260515002287", "분기보고서 (2026.03)", "20260515");

  await test("캐시에 대상 보고기간 보고서가 있으면 DART 를 부르지 않고, 재무 시점 항목을 붙인다", async () => {
    const r = await call({ stock_code: "005930", valuation_date: "20260630" });
    assert.deepEqual(calls, []);
    const rp = r.financials.report;
    assert.equal(rp.name, "반기보고서 (2026.06)");
    assert.equal(rp.periodEnd, "20260630");
    assert.equal(rp.targetPeriodEnd, "20260630");
    assert.equal(rp.matchesValuationDate, true);
    assert.equal(rp.basis, "target");
    assert.equal(rp.note, undefined);
    assert.equal(r.ibd.total, 111);
  });
  await test("캐시가 앞선 보고서이고 대상 보고서가 공시됨 = 실시간으로 대상 보고서 사용", async () => {
    listDocs = [Q1, HALF];
    const r = await call({ stock_code: "000660", valuation_date: "20260630" });
    const rp = r.financials.report;
    assert.equal(rp.name, "반기보고서 (2026.06)");
    assert.equal(rp.rceptNo, HALF_RCEPT);
    assert.equal(rp.filedDate, "20260814");
    assert.equal(rp.periodEnd, "20260630");
    assert.equal(rp.matchesValuationDate, true);
    assert.equal(rp.basis, "target");
    assert.equal(r.valuationDate, "20260630");
    assert.equal(r.ibd.total, gold.expected.total); // 가짜 재무 행으로 다시 계산한 값(캐시의 222 가 아님)
    assert.equal(r.marketCap.shares, 708297021);
    assert.ok(calls.some((c) => c.startsWith("fnlttSinglAcntAll.json")));
  });
  await test("캐시가 앞선 보고서이고 대상 보고서가 아직 없음 = 캐시로 답하고 prior 로 표시", async () => {
    listDocs = [Q1];
    const r = await call({ stock_code: "000660", valuation_date: "20260630" });
    const rp = r.financials.report;
    assert.equal(rp.name, "분기보고서 (2026.03)");
    assert.equal(rp.periodEnd, "20260331");
    assert.equal(rp.targetPeriodEnd, "20260630");
    assert.equal(rp.matchesValuationDate, false);
    assert.equal(rp.basis, "prior");
    assert.match(rp.note, /2026\.06/);
    assert.equal(r.ibd.total, 222);
    assert.ok(!calls.some((c) => c.startsWith("fnlttSinglAcntAll.json"))); // 재무는 다시 받지 않는다
  });
  await test("공시 목록 조회가 실패해도 캐시로 답한다(prior)", async () => {
    listDocs = "error";
    const r = await call({ stock_code: "000660", valuation_date: "20260630" });
    assert.equal(r.financials.report.basis, "prior");
    assert.equal(r.ibd.total, 222);
  });
  await test("분기 말이 아닌 기준일 = 직전 분기 말 캐시·보고서, 평가기준일은 요청 값 그대로", async () => {
    listDocs = [Q1, HALF];
    const r = await call({ stock_codes: ["005930", "000660"], valuation_date: "20260715" });
    assert.equal(r.length, 2);
    for (const x of r) {
      assert.equal(x.valuationDate, "20260715");
      assert.equal(x.financials.report.name, "반기보고서 (2026.06)");
      assert.equal(x.financials.report.periodEnd, "20260630");
      assert.equal(x.financials.report.targetPeriodEnd, "20260630");
      assert.equal(x.financials.report.matchesValuationDate, false);
      assert.equal(x.financials.report.basis, "target");
      assert.match(x.financials.report.note, /분기 말이 아니어서/);
    }
    assert.equal(r[0].ibd.total, 111); // 005930 은 캐시
    assert.ok(!calls.includes(`list.json:${corp5930}`));
    assert.ok(calls.includes(`list.json:${corp660}`));
  });
  await test("캐시가 없는 분기 말(20260930) = 실시간, 대상 보고서가 없으면 앞선 보고서 + prior", async () => {
    listDocs = [Q1, HALF];
    const r = await call({ stock_code: "000660", valuation_date: "20260930" });
    const rp = r.financials.report;
    assert.equal(rp.name, "반기보고서 (2026.06)");
    assert.equal(rp.periodEnd, "20260630");
    assert.equal(rp.targetPeriodEnd, "20260930");
    assert.equal(rp.matchesValuationDate, false);
    assert.equal(rp.basis, "prior");
    assert.match(rp.note, /2026\.09/);
  });
  await test("시세 키가 없어도 재무와 재무 시점 항목은 그대로", async () => {
    const r = await call({ stock_code: "005930", valuation_date: "20260630" });
    assert.equal(typeof r.market.error, "string");
    assert.equal(r.financials.report.basis, "target");
  });

  await client.close();
  process.chdir(cwd0);
  axios.defaults.adapter = realAdapter;
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log("[5] 수집기·문서");
  await test("수집기가 같은 선택 함수와 정책 표시를 쓴다", () => {
    const src = fs.readFileSync(path.join(ROOT, "scripts/collect-valuation-cache.ts"), "utf8");
    assert.match(src, /selectReportForDate\(lists\[s\.corpCode\]/);
    assert.match(src, /financialsPolicy: FIN_POLICY/);
    assert.match(src, /needsPeriodRefresh\(/);
    assert.doesNotMatch(src, /selectAsOfReport/);
    assert.match(FIN_POLICY, /보고기간/);
  });

  console.log(`\n${passed}개 통과${process.exitCode ? " - 실패 있음" : ""}`);
}

/** 실제 DART 확인(--live) - 공시 기한이 지난 가장 최근 분기 말의 보고서가 그 보고기간인지 */
async function liveCheck() {
  console.log("[실제 DART] 공개 상장사");
  assert.ok(process.env.OPENDART_API_KEY, "OPENDART_API_KEY 필요(--env-file=.env.local)");
  const s2 = new McpServer({ name: "live", version: "0.0.0" });
  registerValuationDataTool(s2);
  const [c2, sv2] = InMemoryTransport.createLinkedPair();
  await s2.connect(sv2);
  const live = new Client({ name: "live-client", version: "0.0.0" });
  await live.connect(c2);
  // 공시 기한(47일)이 지난 가장 최근 분기 말 - 그 보고기간의 보고서가 나와야 한다
  const t = todayKst();
  const q = quarterEndsBetween(`${Number(t.slice(0, 4)) - 2}1231`, t)
    .reverse()
    .find((d) => monthsAfterDate(d, d.endsWith("1231") ? 4 : 2) <= t)!;
  await test(`분기 말 ${q} - 005930·000660 이 그 보고기간의 보고서로 답한다`, async () => {
    const res = await live.callTool({ name: "valuation_get_data", arguments: { stock_codes: ["005930", "000660"], valuation_date: q } });
    const out = JSON.parse((res.content as Array<{ text: string }>).map((c) => c.text).join(""));
    for (const x of out) {
      const rp = x.financials.report;
      console.log(`    ${x.code} ${x.name}: ${rp.name} / 공시 ${rp.filedDate} / 재무 기준일 ${rp.periodEnd} / 일치 ${rp.matchesValuationDate} / ${rp.basis} / IBD ${x.ibd?.total}`);
      assert.equal(rp.periodEnd, q);
      assert.equal(rp.matchesValuationDate, true);
      assert.equal(rp.basis, "target");
      assert.ok(rp.filedDate > q);
      assert.ok(x.ibd?.total > 0);
    }
  });
  await live.close();
  console.log(`\n${passed}개 통과${process.exitCode ? " - 실패 있음" : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
