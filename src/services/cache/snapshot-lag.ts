/**
 * 평가기준일과 실제로 쓴 Peer 스냅샷 날짜의 차이 판정 — peergroup_get_population 응답 meta 에 붙인다.
 *
 * floor 규칙(기준일 이하 가장 최근 스냅샷)은 스냅샷이 빠짐없이 쌓일 때만 "같은 입력 → 영원히 같은 결과"가 된다.
 * 분기 수집이 실패해 중간 분기말 스냅샷이 없으면 오류 없이 더 옛 스냅샷으로 내려가고,
 * 나중에 빠진 스냅샷을 채우면 같은 입력의 snapshotDate·populationHash 가 바뀐다.
 * 그래서 "기준일 이하 마지막 분기말"과 실제 snapshotDate 가 다르면 경고를 분명히 남긴다.
 */

const QUARTER_ENDS = ["0331", "0630", "0930", "1231"] as const;

/** YYYYMMDD → UTC 자정 Date (형식이 틀리면 null) */
function parseYmd(ymd: string): Date | null {
  if (!/^\d{8}$/.test(ymd)) return null;
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(4, 6));
  const d = Number(ymd.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null;
}

function daysBetween(from: string, to: string): number | null {
  const a = parseYmd(from);
  const b = parseYmd(to);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

/** 기준일 이하 마지막 분기말 (예: 20261115 → 20260930, 20260930 → 20260930) */
export function latestQuarterEndOnOrBefore(ymd: string): string {
  const y = Number(ymd.slice(0, 4));
  const mmdd = ymd.slice(4, 8);
  for (let i = QUARTER_ENDS.length - 1; i >= 0; i--) {
    if (QUARTER_ENDS[i] <= mmdd) return `${y}${QUARTER_ENDS[i]}`;
  }
  return `${y - 1}1231`;
}

/** from(제외) 초과 ~ to(포함) 이하 분기말 목록, 오름차순 */
export function quarterEndsBetween(fromExclusive: string, toInclusive: string): string[] {
  const out: string[] = [];
  const y0 = Number(fromExclusive.slice(0, 4));
  const y1 = Number(toInclusive.slice(0, 4));
  for (let y = y0; y <= y1; y++) {
    for (const q of QUARTER_ENDS) {
      const d = `${y}${q}`;
      if (d > fromExclusive && d <= toInclusive) out.push(d);
    }
  }
  return out;
}

export interface SnapshotLag {
  /** 기준일 이하 마지막 분기말 — 이 날짜 스냅샷이 있어야 정상 */
  expectedSnapshotDate: string;
  /** valuationDate - snapshotDate (일). 분기 중간 기준일이면 0~91 이 정상 범위 */
  snapshotLagDays: number | null;
  /** snapshotDate 가 expectedSnapshotDate 보다 이르다 = 중간 분기말 스냅샷이 빠졌다 */
  snapshotStale: boolean;
  /** snapshotDate 초과 ~ expectedSnapshotDate 이하에서 스냅샷이 없는 분기말 */
  missingSnapshotDates: string[];
  /** snapshotStale 일 때만 — 사람이 읽는 경고 문장 */
  warning?: string;
}

/**
 * @param valuationDate 요청 평가기준일 YYYYMMDD
 * @param snapshotDate  floor 로 고른 스냅샷 날짜
 * @param availableDates 서버가 가진 스냅샷 날짜 목록
 * @param today 오늘(KST) YYYYMMDD — 분기말 직후 수집 기간인지 안내에만 쓴다(결과 판정에는 쓰지 않음)
 */
export function assessSnapshotLag(
  valuationDate: string,
  snapshotDate: string,
  availableDates: readonly string[],
  today?: string,
): SnapshotLag {
  const expected = latestQuarterEndOnOrBefore(valuationDate);
  const have = new Set(availableDates);
  const missing = quarterEndsBetween(snapshotDate, expected).filter((d) => !have.has(d));
  const stale = snapshotDate < expected;
  const lag = daysBetween(snapshotDate, valuationDate);

  const result: SnapshotLag = {
    expectedSnapshotDate: expected,
    snapshotLagDays: lag,
    snapshotStale: stale,
    missingSnapshotDates: missing,
  };
  if (stale) {
    const parts = [
      `평가기준일 ${valuationDate} 에 맞는 스냅샷(${expected})이 없어 더 이른 ${snapshotDate} 스냅샷으로 답했습니다` +
        (lag != null ? `(기준일과 ${lag}일 차이)` : "") +
        ".",
      `빠진 분기말: ${missing.join(", ") || expected}.`,
      "이 모집단에는 그 사이 신규 상장·업종 변경·상장폐지가 반영되지 않았고, 빠진 스냅샷이 수집되면 같은 입력의 snapshotDate·populationHash 가 바뀝니다.",
      "조서에 확정 모집단으로 쓰지 말고 서버 관리자에게 스냅샷 수집을 요청하거나, 이 차이를 조서에 적고 쓰세요.",
    ];
    const t = today ? parseYmd(today) : null;
    const e = parseYmd(expected);
    if (t && e) {
      const since = Math.round((t.getTime() - e.getTime()) / 86_400_000);
      if (since >= 0 && since <= 15) {
        parts.push(`분기말 직후(${since}일 경과)라 아직 수집 중일 수 있습니다 - 보통 분기말 다음 달 1~12일에 수집합니다.`);
      }
    }
    result.warning = parts.join(" ");
  }
  return result;
}

/** 오늘 날짜(KST) YYYYMMDD */
export function todayKst(now: Date = new Date()): string {
  const t = new Date(now.getTime() + 9 * 3_600_000);
  return t.toISOString().slice(0, 10).replace(/-/g, "");
}
