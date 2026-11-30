/**
 * 수집기 동시 실행 막기 - 진행 파일(_shared·_progress)을 두 프로세스가 같이 읽고 쓰면
 * 한쪽이 옛 목록으로 만든 결과가 다른 쪽 결과를 덮어쓴다.
 * (2026-11-30 소급 수집: 셸을 멈춰도 그 안의 node 수집기가 살아 있어 두 실행이 겹쳤고,
 *  옛 목록을 가진 쪽이 20260331 스냅샷을 덮어써 27개사가 기준일 전 사업보고서 대신 3분기 보고서를 가리켰다.)
 */
import fs from "fs";
import path from "path";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 살아 있으나 권한 없음
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * dir 에 잠금 파일을 만든다. 다른 살아 있는 프로세스가 잡고 있으면 그 pid 를 알려 주고 종료(1)한다.
 * 프로세스가 끝나면(정상·process.exit·예외) 잠금을 지운다. 죽은 프로세스가 남긴 잠금은 넘겨받는다.
 */
export function acquireRunLock(dir: string, name: string): void {
  const file = path.join(dir, `.${name}.lock`);
  if (fs.existsSync(file)) {
    const held = Number(fs.readFileSync(file, "utf8").trim().split(/\s+/)[0]);
    if (held && held !== process.pid && isAlive(held)) {
      console.error(`[잠금] ${name} 수집기가 이미 실행 중입니다(pid ${held}, ${file}). 끝나거나 멈춘 뒤 다시 실행하세요.`);
      process.exit(1);
    }
    console.warn(`[잠금] 끝난 프로세스(pid ${held})의 잠금을 넘겨받습니다.`);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${process.pid} ${new Date().toISOString()}\n`);
  process.on("exit", () => {
    try {
      if (fs.readFileSync(file, "utf8").startsWith(`${process.pid} `)) fs.unlinkSync(file);
    } catch {
      /* 이미 지워짐 */
    }
  });
}
