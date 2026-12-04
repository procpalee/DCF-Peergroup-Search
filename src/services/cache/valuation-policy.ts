/**
 * 밸류에이션 캐시의 재무 시점 정책 표시와 "공시 뒤 다시 수집" 판정.
 *
 * 정책(2026-12-05): 기준일의 보고기간 정기보고서(report-asof.ts). 분기말 직후에 만든 캐시에는 대상 보고서가
 * 아직 없어 그보다 앞선 보고서가 들어간다(meta.stats.periodPending). 공시 기한이 지나면 그 기준일을 다시 수집한다.
 *  - 분·반기보고서: 보고기간 종료 후 45일, 사업보고서: 90일. 여유 2일·7일을 더해 47일·97일 두 번 확인한다.
 *  - 97일 뒤에도 남는 종목(대상 보고기간 보고서를 내지 않는 회사·결산월이 다른 회사)은 더 기다리지 않는다.
 */

/** 캐시 meta.financialsPolicy 값 — 이 값이 아니면 옛 정책(기준일 당시 공시분)으로 만든 파일 */
export const FIN_POLICY = "기준일의 보고기간 정기보고서(공시 전이면 직전 보고서)";

/** 분기말 뒤 며칠째에 다시 수집할지 */
export const REFRESH_CHECKPOINT_DAYS = [47, 97] as const;

function addDays(ymd: string, days: number): string {
  const d = new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8))));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

/** ISO 시각 → KST 날짜 YYYYMMDD (형식이 틀리면 null) */
function kstDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, "");
}

/**
 * 앞선 보고서로 채운 종목이 남아 있고, 캐시를 만든 뒤에 공시 기한 확인일이 지났으면 true.
 * @param date 기준일(분기말) YYYYMMDD
 * @param generatedAt 캐시 meta.generatedAt(ISO)
 * @param periodPending meta.stats.periodPending
 * @param today 오늘(KST) YYYYMMDD
 */
export function needsPeriodRefresh(
  date: string,
  generatedAt: string | undefined,
  periodPending: number | undefined,
  today: string,
): boolean {
  if (!periodPending) return false;
  const made = kstDate(generatedAt);
  if (!made) return true;
  return REFRESH_CHECKPOINT_DAYS.some((n) => {
    const cp = addDays(date, n);
    return made < cp && cp <= today;
  });
}
