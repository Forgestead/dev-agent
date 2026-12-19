/** 화면에 보이는 글 만들기. */

type When = string | number | Date | null | undefined;

const date = (t: When): Date | null => {
  if (t === null || t === undefined || t === '') {
    return null;
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** `MM. DD. HH:mm` */
export function fmt(t: When): string {
  const d = date(t);
  return d === null
    ? t == null
      ? ''
      : String(t)
    : d.toLocaleString('ko-KR', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** `HH:mm:ss`(활동 로그의 시각) */
export function hhmm(t: When): string {
  const d = date(t);
  return d === null ? '' : d.toLocaleTimeString('ko-KR', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** 방금 · N분 전 · N시간 전 · N일 전 */
export function ago(t: When, now: number = Date.now()): string {
  const d = date(t);
  if (d === null) {
    return '';
  }
  const s = Math.max(0, (now - d.getTime()) / 1000);
  if (s < 60) {
    return '방금';
  }
  if (s < 3600) {
    return `${Math.floor(s / 60)}분 전`;
  }
  if (s < 86400) {
    return `${Math.floor(s / 3600)}시간 전`;
  }
  return `${Math.floor(s / 86400)}일 전`;
}

/** 걸린 시간: `42s` · `3m 05s` · `1h 12m` */
export function dur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || ms < 0) {
    return '';
  }
  const s = Math.round(ms / 1000);
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** 토큰 수: 1.2k · 340k · 1.5M · 12M */
export function kfmt(n: number | null | undefined): string {
  const v = n ?? 0;
  if (v >= 1e6) {
    return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  }
  if (v >= 1e3) {
    return `${(v / 1e3).toFixed(v >= 1e5 ? 0 : 1)}k`;
  }
  return String(v);
}

/** 이슈 세션 상태의 한국어 이름 */
export const STATE_NAMES: Readonly<Record<string, string>> = {
  NEW: '대기열',
  PREPARING: '선분석 중',
  READY: '설계 준비됨',
  ANALYZING: '분석 중',
  DESIGN_WAIT: '설계 확인 대기',
  FIXING: '수정 중',
  VERIFYING: '검증 중',
  REVIEW_WAIT: '리뷰 확인 대기',
  PUSHING: '푸시 중',
  CI_WAIT: 'CI 확인 중',
  PR_REVIEWING: 'PR 리뷰 중',
  PR_FIXING: 'PR 수정 중',
  MERGE_WAIT: '병합 대기',
  MERGING: '병합 중',
  DONE: '완료',
  ABORTED: '중단됨',
  FAILED: '실패',
};

/** 이슈 세션 상태의 색(칩·배지 클래스) */
export function stateClass(st: string | null | undefined): string {
  if (st === 'DONE') {
    return 'ok';
  }
  if (st === 'FAILED' || st === 'ABORTED') {
    return 'err';
  }
  if (st === 'DESIGN_WAIT' || st === 'REVIEW_WAIT' || st === 'MERGE_WAIT') {
    return 'wait';
  }
  if (st === 'NEW') {
    return 'gray';
  }
  return st === 'READY' ? 'info' : 'run';
}
