/**
 * 상장사 로스터 지키기 - data/company-industry.json 은 다음 분기 Peer 스냅샷의 로스터이자
 * search_by_industry·search_stock 이 보는 상장사 목록이다.
 * (2026-11-29 주간 갱신: KRX KIND 상장사 목록 조회가 403 으로 막혔는데, 갱신 스크립트가 "목록 없음 = 거르지 않음"으로
 *  처리해 DART 종목코드 전체에서 상장폐지·비상장 1,431건(market 없음)이 들어가 4,021건이 됐다.)
 *
 * 두 겹으로 막는다.
 *  1. 갱신(update-industry-data.ts): KIND 목록이 비었거나 시장별 건수가 크게 줄면 파일을 쓰지 않고 실패한다.
 *  2. 수집(collect-peer-snapshot.ts): market 이 KOSPI·KOSDAQ 이 아닌 행은 로스터에서 뺀다.
 */

export const LISTED_MARKETS = ["KOSPI", "KOSDAQ"] as const;
export type ListedMarket = (typeof LISTED_MARKETS)[number];

/** 시장별 최소 건수 - 2026-11 KIND 목록은 KOSPI 824·KOSDAQ 1,766 */
export const MIN_MARKET_COUNT: Record<ListedMarket, number> = { KOSPI: 600, KOSDAQ: 1200 };
/** 직전 파일 대비 시장별로 이만큼은 남아야 한다(한 주에 10% 넘게 상장폐지되는 일은 없다) */
export const MIN_KEEP_RATIO = 0.9;

export function isListedEntry(e: { market?: string | null }): boolean {
  return (LISTED_MARKETS as readonly string[]).includes(e.market ?? "");
}

/** 시장별 건수 */
export function countByMarket(entries: Iterable<{ market?: string | null }>): Record<ListedMarket, number> {
  const out: Record<ListedMarket, number> = { KOSPI: 0, KOSDAQ: 0 };
  for (const e of entries) if (isListedEntry(e)) out[e.market as ListedMarket] += 1;
  return out;
}

/**
 * 받은 KIND 목록이 믿을 만한지 - 문제 목록을 돌려준다(빈 배열이면 통과).
 * previous 는 직전 company-industry.json 의 시장별 건수(처음 만들 때는 0).
 */
export function checkKrxListing(
  fetched: Record<ListedMarket, number>,
  previous: Record<ListedMarket, number>,
): string[] {
  const problems: string[] = [];
  for (const m of LISTED_MARKETS) {
    if (fetched[m] < MIN_MARKET_COUNT[m]) {
      problems.push(`${m} ${fetched[m]}건 - 최소 ${MIN_MARKET_COUNT[m]}건에 못 미침`);
    } else if (previous[m] > 0 && fetched[m] < previous[m] * MIN_KEEP_RATIO) {
      problems.push(`${m} ${fetched[m]}건 - 직전 ${previous[m]}건의 ${MIN_KEEP_RATIO * 100}%에 못 미침`);
    }
  }
  return problems;
}

/** 로스터에서 상장사(market 이 KOSPI·KOSDAQ)만 남긴다 */
export function splitListedRoster<T extends { market?: string | null }>(entries: T[]): { listed: T[]; excluded: T[] } {
  const listed: T[] = [];
  const excluded: T[] = [];
  for (const e of entries) (isListedEntry(e) ? listed : excluded).push(e);
  return { listed, excluded };
}
