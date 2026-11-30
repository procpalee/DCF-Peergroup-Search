/**
 * 분기 수집기(collect-valuation-cache·collect-peer-snapshot) 공용 - DART 장애·한도 판정과 종료코드.
 *
 * 2026-10 분기 수집 사고: DART 목록 호출이 전부 `DART list: undefined (undefined)` 로 돌아왔는데
 * 수집기가 종목별 오류로만 찍고 계속 진행해 "보고서 미선택 100%" 파일을 만들었다.
 * 종목 몇 개가 아니라 대부분이 실패하면 수집을 멈추고 별도 종료코드(3)로 알린다.
 */

/** 종료코드 - 워크플로가 이 값으로 다음 행동을 정한다 */
export const EXIT = {
  /** 끝까지 수집 */
  OK: 0,
  /** 코드·입력 오류 */
  ERROR: 1,
  /** DART 일일 한도 등 - 진행 파일을 남겼으니 다음 실행에서 이어받는다(실패 아님) */
  RESUME: 2,
  /** DART 전면 장애 - 진행 파일은 남기되 실패로 알린다 */
  OUTAGE: 3,
} as const;

/** DART 일일 한도 초과(020) */
export function isDartLimitError(message: string | undefined): boolean {
  return /\(020\)|status: 020|사용한도|요청 제한/.test(message ?? "");
}

/** 시도한 호출 중 실패가 이 비율을 넘으면 개별 종목 문제가 아니라 DART 장애로 본다 */
export const OUTAGE_RATIO = 0.5;
/** 표본이 이보다 적으면 장애 판정을 하지 않는다(--codes 로 몇 종목만 돌릴 때) */
export const OUTAGE_MIN_ATTEMPTS = 20;

export function isDartOutage(failed: number, attempted: number): boolean {
  return attempted >= OUTAGE_MIN_ATTEMPTS && failed / attempted > OUTAGE_RATIO;
}

export class DartOutageError extends Error {
  constructor(stage: string, failed: number, attempted: number, sample?: string) {
    super(
      `DART 전면 실패 의심 - ${stage} ${failed}/${attempted}건 실패(${((failed / Math.max(attempted, 1)) * 100).toFixed(0)}%)` +
        (sample ? `, 예: ${sample}` : ""),
    );
    this.name = "DartOutageError";
  }
}
