/**
 * 분기 수집 재발 방지 시험 - npm run test:collect-guards (외부 호출 없음)
 *   1. DART 한도·장애 판정(src/services/opendart/dart-outage.ts)
 *   2. 품질 검사 --failed-out 이 기준 초과 기준일만 적는지(지금 보유 캐시는 모두 통과해야 한다)
 *   3. 워크플로가 이 규칙들을 그대로 쓰는지(종료코드·캐시 저장·알림 단계)
 *   4. 수집기 동시 실행 잠금(src/services/cache/run-lock.ts)
 *   5. 상장사 로스터 지키기(src/services/cache/listed-roster.ts) - KIND 목록이 막히면 갱신을 멈추고,
 *      수집기는 시장구분 없는 행을 뺀다. 보유 company-industry.json 은 상장사만이어야 한다.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  DartOutageError,
  EXIT,
  isDartLimitError,
  isDartOutage,
  OUTAGE_MIN_ATTEMPTS,
} from "../src/services/opendart/dart-outage";
import {
  checkKrxListing,
  countByMarket,
  MIN_MARKET_COUNT,
  splitListedRoster,
} from "../src/services/cache/listed-roster";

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

const ROOT = path.resolve(__dirname, "..");

async function main() {
  console.log("[1] DART 한도·장애 판정");
  await test("한도 초과 메시지 형식들", () => {
    assert.ok(isDartLimitError("DART list: 사용한도를 초과하였습니다. (020)"));
    assert.ok(isDartLimitError("요청 제한을 초과하였습니다."));
    assert.ok(isDartLimitError("DART status: 020"));
    assert.ok(!isDartLimitError("DART list: undefined (undefined)")); // 2026-10-10 장애 - 한도가 아니다
    assert.ok(!isDartLimitError("timeout of 15000ms exceeded"));
    assert.ok(!isDartLimitError(undefined));
  });
  await test("대부분 실패하면 장애, 몇 건이면 아님", () => {
    assert.ok(isDartOutage(60, 60)); // 2026-10-10: 전부 실패
    assert.ok(isDartOutage(31, 60));
    assert.ok(!isDartOutage(30, 60)); // 절반은 아직 장애로 보지 않는다
    assert.ok(!isDartOutage(5, 2592));
    assert.ok(!isDartOutage(OUTAGE_MIN_ATTEMPTS - 1, OUTAGE_MIN_ATTEMPTS - 1)); // --codes 로 몇 종목만 돌릴 때
  });
  await test("종료코드 값(워크플로가 2·3 을 따로 다룬다)", () => {
    assert.deepEqual(EXIT, { OK: 0, ERROR: 1, RESUME: 2, OUTAGE: 3 });
    const e = new DartOutageError("공시목록", 60, 60, "DART list: undefined (undefined)");
    assert.match(e.message, /공시목록 60\/60건 실패\(100%\)/);
  });

  console.log("[2] 품질 검사 --failed-out");
  await test("보유 캐시 전부 통과 → 빈 목록·종료코드 0", () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "qc-")), "failed.json");
    const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
    execFileSync(process.execPath, [tsx, "scripts/check-valuation-cache.ts", "--failed-out", out], { cwd: ROOT, stdio: "pipe" });
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), []);
  });

  console.log("[3] 워크플로 규칙");
  const wf = fs.readFileSync(path.join(ROOT, ".github/workflows/collect-quarterly.yml"), "utf8");
  await test("진행 파일은 실패·취소돼도 저장", () => {
    assert.match(wf, /actions\/cache\/restore@v4/);
    assert.match(wf, /if: always\(\)\s+uses: actions\/cache\/save@v4/);
    assert.doesNotMatch(wf, /uses: actions\/cache@v4/); // 성공해야만 저장하는 형태로 되돌리지 않는다
  });
  await test("품질 검사 실패가 커밋을 막지 않는다(그 기준일만 뺌)", () => {
    assert.match(wf, /id: quality\s+continue-on-error: true/);
    assert.match(wf, /--failed-out/);
    assert.match(wf, /품질 미달 기준일 제외/);
  });
  await test("종료코드 3·창 마감·이슈 알림", () => {
    assert.match(wf, /\[ "\$VAL_EXIT" = "3" \]/);
    assert.match(wf, /\[ "\$PEER_EXIT" = "3" \]/);
    assert.match(wf, /WINDOW_LAST_DAY_UTC/);
    assert.match(wf, /cron: "30 17 1-(\d+) /);
    const lastDay = wf.match(/cron: "30 17 1-(\d+) /)![1];
    assert.match(wf, new RegExp(`WINDOW_LAST_DAY_UTC: "${lastDay}"`)); // cron 과 마지막 날이 어긋나지 않게
    assert.match(wf, /if: failure\(\) \|\| cancelled\(\)/);
    assert.match(wf, /issues: write/);
  });

  console.log("[4] 동시 실행 잠금");
  const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-"));
  const holder = path.join(lockDir, "holder.ts");
  const lockMod = path.join(ROOT, "src/services/cache/run-lock.ts").replace(/\\/g, "/");
  fs.writeFileSync(
    holder,
    [
      `import { acquireRunLock } from "${lockMod}";`,
      `acquireRunLock(process.argv[2], "t");`,
      `console.log("got");`,
      `setTimeout(() => {}, Number(process.argv[3] ?? 0));`,
    ].join("\n"),
  );
  const run = (ms: number) => spawnSync(process.execPath, [tsx, holder, lockDir, String(ms)], { encoding: "utf8" });
  await test("살아 있는 프로세스가 잡고 있으면 종료코드 1", async () => {
    const first = spawn(process.execPath, [tsx, holder, lockDir, "15000"], { stdio: "pipe" });
    await new Promise<void>((res, rej) => {
      first.stdout.on("data", (d) => String(d).includes("got") && res());
      setTimeout(() => rej(new Error("첫 프로세스가 잠금을 잡지 못함")), 20000);
    });
    const second = run(0);
    first.kill();
    await new Promise((r) => first.on("exit", r));
    assert.equal(second.status, 1);
    assert.match(second.stderr, /이미 실행 중/);
  });
  await test("죽은 프로세스의 잠금은 넘겨받고, 끝나면 지운다", () => {
    fs.writeFileSync(path.join(lockDir, ".t.lock"), "99999999 2026-11-30\n");
    const r = run(0);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /got/);
    assert.ok(!fs.existsSync(path.join(lockDir, ".t.lock")));
  });

  console.log("[5] 상장사 로스터");
  const prev = { KOSPI: 824, KOSDAQ: 1766 };
  await test("KIND 목록이 비면 멈춘다(2026-11-29 403)", () => {
    const p = checkKrxListing({ KOSPI: 0, KOSDAQ: 0 }, prev);
    assert.equal(p.length, 2);
  });
  await test("한 시장만 받아도 멈춘다", () => {
    const p = checkKrxListing({ KOSPI: 824, KOSDAQ: 0 }, prev);
    assert.equal(p.length, 1);
    assert.match(p[0], /KOSDAQ/);
  });
  await test("직전보다 10% 넘게 줄면 멈추고, 몇 건 증감은 통과", () => {
    assert.equal(checkKrxListing({ KOSPI: 700, KOSDAQ: 1766 }, prev).length, 1);
    assert.deepEqual(checkKrxListing({ KOSPI: 820, KOSDAQ: 1771 }, prev), []);
    // 처음 만들 때(직전 0건)는 최소 건수만 본다
    assert.deepEqual(checkKrxListing({ KOSPI: MIN_MARKET_COUNT.KOSPI, KOSDAQ: MIN_MARKET_COUNT.KOSDAQ }, { KOSPI: 0, KOSDAQ: 0 }), []);
  });
  await test("수집기 로스터는 시장구분 없는 행을 뺀다", () => {
    const { listed, excluded } = splitListedRoster([
      { code: "a", market: "KOSPI" },
      { code: "b", market: "KOSDAQ" },
      { code: "c" },
      { code: "d", market: "KONEX" },
      { code: "e", market: "" },
    ]);
    assert.deepEqual(listed.map((r) => r.code), ["a", "b"]);
    assert.deepEqual(excluded.map((r) => r.code), ["c", "d", "e"]);
  });
  await test("보유 company-industry.json 은 상장사만", () => {
    const rows = Object.values(
      JSON.parse(fs.readFileSync(path.join(ROOT, "data/company-industry.json"), "utf8")) as Record<string, { market?: string }>,
    );
    const { excluded } = splitListedRoster(rows);
    assert.equal(excluded.length, 0, `시장구분 없는 행 ${excluded.length}건`);
    assert.deepEqual(checkKrxListing(countByMarket(rows), { KOSPI: 0, KOSDAQ: 0 }), []);
  });
  await test("갱신 스크립트가 KIND 실패를 삼키지 않는다", () => {
    const src = fs.readFileSync(path.join(ROOT, "scripts/update-industry-data.ts"), "utf8");
    assert.match(src, /checkKrxListing\(/);
    assert.doesNotMatch(src, /krxListedCodes\.size > 0/); // 목록이 비면 거르지 않던 옛 분기
    assert.match(src, /process\.exit\(1\)/);
  });

  console.log(`\n${passed}개 통과${process.exitCode ? " - 실패 있음" : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
