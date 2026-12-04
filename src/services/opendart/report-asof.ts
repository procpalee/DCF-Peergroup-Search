/**
 * 평가기준일에 맞는 정기보고서 선택과 재무 API 파라미터 매핑.
 *
 * 재무 시점 정책(2026-12-05 변경): 이자부부채·비지배지분·주식수 등은 **평가기준일이 속한
 * 보고기간의 정기보고서** 기준이다 - 시가총액(기준일 종가)과 재무의 날짜를 맞추기 위함.
 *  - 기준일이 분기 말(3/31·6/30·9/30·12/31)이면 그 날짜로 끝나는 보고기간의 보고서
 *    (예: 2026-09-30 → 분기보고서 2026.09). 공시일이 기준일보다 늦어도 조회 시점에 공시되어 있으면 쓴다.
 *  - 기준일이 분기 말이 아니면 기준일 직전 분기 말 보고서(예: 2026-11-15 → 분기보고서 2026.09).
 *  - 조회 시점에 그 보고서가 아직 없으면 그보다 앞선 가장 최근 보고서로 답하고, describeBasis 가
 *    그 사실(basis="prior")을 응답에 싣는다. 보고서가 공시된 뒤 다시 조회하면 값이 바뀐다.
 * 2026-09-30 ~ 2026-12-04 정책은 "기준일 당시 이미 공시된 최신 정기보고서"였다(2026-09-30 → 반기보고서 2026.06).
 * Peer 모집단 스냅샷의 사업내용 선택(selectPeriodicReportCandidates)은 그대로 기준일 당시 공시분이다.
 *
 * fnlttSinglAcntAll 은 접수번호가 아니라 (사업연도, 보고서코드)로 조회하므로, 보고서명의
 * 보고기간(YYYY.MM)과 결산월로 보고서코드를 정하고, 사업연도는 후보를 순서대로 시도해
 * 응답 접수번호가 선택한 보고서와 같은지로 확정한다(비12월 결산 법인의 사업연도 표기 차이 대응).
 */
import axios from "axios";
import { DART_API_BASE } from "./constants";
import { isAmend, type DartListDoc } from "./document-parser";
import { latestQuarterEndOnOrBefore } from "../cache/snapshot-lag";

export async function fetchPeriodicReports(
  corpCode: string,
  bgnDe: string,
  endDe: string,
  apiKey?: string,
): Promise<DartListDoc[]> {
  const key = apiKey || process.env.OPENDART_API_KEY;
  const res = await axios.get(`${DART_API_BASE}/list.json`, {
    params: { crtfc_key: key, corp_code: corpCode, bgn_de: bgnDe, end_de: endDe, pblntf_ty: "A", page_count: 100 },
    timeout: 15000,
  });
  if (res.data.status === "013") return [];
  if (res.data.status !== "000") throw new Error(`DART list: ${res.data.message} (${res.data.status})`);
  return res.data.list ?? [];
}

export interface AsOfReport {
  rceptNo: string;
  reportName: string;
  rceptDate: string;
  /** 보고기간 말 YYYYMM */
  period: string;
  reprtCode: "11011" | "11012" | "11013" | "11014";
  /** fnlttSinglAcntAll bsns_year 후보(앞쪽 우선) */
  yearCandidates: string[];
}

/** 보고서명 + 결산월 → 보고서코드. 결산월이 없으면 12월로 본다 */
export function mapReport(doc: DartListDoc, accMonth = "12"): AsOfReport | null {
  const m = doc.report_nm.match(/\((\d{4})\.(\d{2})\)/);
  if (!m) return null;
  const py = Number(m[1]);
  const pm = Number(m[2]);
  const fyEnd = Number(accMonth) || 12;
  const fyStart = (fyEnd % 12) + 1;
  const monthsIntoFy = ((pm - fyStart + 12) % 12) + 1; // 3·6·9·12
  let reprtCode: AsOfReport["reprtCode"];
  if (doc.report_nm.includes("사업보고서")) reprtCode = "11011";
  else if (doc.report_nm.includes("반기보고서")) reprtCode = "11012";
  else if (doc.report_nm.includes("분기보고서")) reprtCode = monthsIntoFy <= 3 ? "11013" : "11014";
  else return null;
  // 12월 결산이면 보고기간 연도 = 사업연도. 그 외에는 사업연도 표기가 시작연도·종료연도
  // 어느 쪽인지 회사·연도별로 섞여 있어 둘 다 시도한다.
  const yearCandidates = fyEnd === 12 ? [String(py)] : [String(py), String(py - 1)];
  return {
    rceptNo: doc.rcept_no,
    reportName: doc.report_nm.trim(),
    rceptDate: doc.rcept_dt,
    period: `${m[1]}${m[2]}`,
    reprtCode,
    yearCandidates,
  };
}

/** 평가기준일에 대응하는 보고기간 종료일 YYYYMMDD - 기준일 이하 마지막 분기 말(분기 말이면 그 날짜) */
export function targetPeriodEnd(valuationDate: string): string {
  return latestQuarterEndOnOrBefore(valuationDate);
}

/** 보고기간 YYYYMM → 그 달 말일 YYYYMMDD */
export function periodEndDate(period: string): string {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(4, 6));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period.slice(0, 6)}${String(last).padStart(2, "0")}`;
}

/**
 * 평가기준일의 보고기간 정기보고서 선택(결정론 - 같은 목록이면 같은 결과).
 *  1. 보고기간(report_nm 의 "(YYYY.MM)")이 대상 보고기간(기준일 이하 마지막 분기 말) 이하인 정기보고서만 후보.
 *     공시일은 기준일보다 늦어도 된다. lookupDate 를 주면 그 날짜까지 접수된 것만 본다(조회 시점 재현·시험용).
 *  2. 보고기간 내림차순 - 대상 보고기간 보고서가 있으면 그것, 없으면 그보다 앞선 가장 최근 보고서.
 *  3. 같은 보고기간이면 비정정 원본 우선, 그 다음 접수일 내림차순(모집단 스냅샷과 같은 순서).
 */
export function selectReportForDate(
  docs: DartListDoc[],
  valuationDate: string,
  accMonth?: string,
  lookupDate?: string,
): AsOfReport | null {
  const target = targetPeriodEnd(valuationDate).slice(0, 6);
  const cands = docs
    .filter((d) => !lookupDate || d.rcept_dt <= lookupDate)
    .map((d) => ({ d, r: mapReport(d, accMonth) }))
    .filter((x): x is { d: DartListDoc; r: AsOfReport } => !!x.r && x.r.period <= target)
    .sort((a, b) => {
      const period = b.r.period.localeCompare(a.r.period);
      if (period !== 0) return period;
      const aAmend = isAmend(a.d.report_nm) ? 1 : 0;
      const bAmend = isAmend(b.d.report_nm) ? 1 : 0;
      if (aAmend !== bAmend) return aAmend - bAmend;
      return b.d.rcept_dt.localeCompare(a.d.rcept_dt);
    });
  return cands[0]?.r ?? null;
}

/** 목록에 대상 보고기간(기준일 이하 마지막 분기 말) 정기보고서가 있는지 - 수집기가 목록을 다시 받을지 판단 */
export function hasTargetPeriodReport(docs: DartListDoc[], valuationDate: string, accMonth?: string): boolean {
  const target = targetPeriodEnd(valuationDate).slice(0, 6);
  return docs.some((d) => mapReport(d, accMonth)?.period === target);
}

/** 응답에 싣는 재무 시점 설명 - 쓴 보고서의 보고기간과 평가기준일의 관계 */
export interface FinancialBasis {
  /** 재무 기준일 = 쓴 보고서의 보고기간 종료일 YYYYMMDD */
  periodEnd: string;
  /** 평가기준일에 대응하는 보고기간 종료일(기준일 이하 마지막 분기 말) */
  targetPeriodEnd: string;
  /** 재무 기준일이 평가기준일과 같은 날인지 */
  matchesValuationDate: boolean;
  /** target = 대상 보고기간의 보고서, prior = 대상 보고서를 쓸 수 없어 그보다 앞선 보고서 */
  basis: "target" | "prior";
  /** 재무 기준일이 평가기준일과 다를 때 그 사유 */
  note?: string;
}

const dot = (ymd: string) => `${ymd.slice(0, 4)}.${ymd.slice(4, 6)}`;

/** 보고기간(YYYYMM)과 평가기준일(YYYYMMDD)로 재무 시점 설명을 만든다(순수 함수 - 캐시·실시간 결과에 똑같이 쓴다) */
export function describeBasis(period: string, valuationDate: string): FinancialBasis {
  const target = targetPeriodEnd(valuationDate);
  const periodEnd = periodEndDate(period);
  const isTarget = period.slice(0, 6) === target.slice(0, 6);
  const out: FinancialBasis = {
    periodEnd,
    targetPeriodEnd: target,
    matchesValuationDate: periodEnd === valuationDate,
    basis: isTarget ? "target" : "prior",
  };
  const notes: string[] = [];
  if (target !== valuationDate) {
    notes.push(`평가기준일(${valuationDate})이 분기 말이 아니어서 직전 분기 말(${target}) 보고기간을 기준으로 합니다.`);
  }
  if (!isTarget) {
    notes.push(
      `보고기간 ${dot(target)} 정기보고서를 조회 시점에 쓸 수 없어(미공시 등) 그보다 앞선 보고서(보고기간 ${dot(periodEnd)})를 썼습니다.` +
        ` 재무 기준일(${periodEnd})이 평가기준일과 다르고, 해당 보고서가 공시된 뒤 다시 조회하면 값이 바뀝니다.`,
    );
    if (Number(period.slice(4, 6)) % 3 !== 0) {
      notes.push("결산월이 3·6·9·12월이 아닌 회사라 보고기간 종료일이 분기 말과 맞지 않습니다.");
    }
  }
  if (notes.length) out.note = notes.join(" ");
  return out;
}

/** YYYYMMDD 에서 n개월 전(일자 01) — 공시 목록 조회 시작일 계산용 */
export function monthsBeforeDate(yyyymmdd: string, months: number): string {
  const y = Number(yyyymmdd.slice(0, 4));
  const mo = Number(yyyymmdd.slice(4, 6));
  const total = y * 12 + (mo - 1) - months;
  return `${Math.floor(total / 12)}${String((total % 12) + 1).padStart(2, "0")}01`;
}

/** YYYYMMDD 에서 n개월 뒤 같은 달의 말일 — 공시 목록 조회 종료일 계산용 */
export function monthsAfterDate(yyyymmdd: string, months: number): string {
  const y = Number(yyyymmdd.slice(0, 4));
  const mo = Number(yyyymmdd.slice(4, 6));
  const total = y * 12 + (mo - 1) + months;
  return periodEndDate(`${Math.floor(total / 12)}${String((total % 12) + 1).padStart(2, "0")}`);
}
