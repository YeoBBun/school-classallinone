/**
 * 이어지는 출결을 기록 하나로 합친다.
 * - 오늘 조퇴 → 다음 수업일부터 결석: 첫날이 조퇴인 결석 (startPM)
 * - 결석 → 다음 수업일 지각: 마지막 날이 지각인 결석 (endAM)
 * 하나의 기록이라 서류도 한 벌이고, 나이스·통계에는 날마다 조퇴/결석/지각으로 나뉘어 나간다 (rules.statusOn).
 * 종류(질병·인정 등)는 결석 기록을 따른다 (예: 질병조퇴 다음 날 독감 진단 → 소견서 기준 인정).
 */
import { addSchoolDays, type HolidayIndex } from './calendar';
import { cleanRecord, endsAM, rebuildDocs, startsPM, type DocContext } from './rules';
import type { AttendanceRecord, DocItem } from './types';

export interface Continuation {
  /** 이미 있는 기록 (합친 기록이 이 id 를 이어받는다) */
  existing: AttendanceRecord;
  /** 앞의 것과 뒤의 것 */
  early: AttendanceRecord;
  late: AttendanceRecord;
  /** 합친 기록 */
  merged: AttendanceRecord;
}

/** early 바로 다음 수업일에 late 가 이어지고, 조퇴→결석 또는 결석→지각인가 */
export function joinable(early: AttendanceRecord, late: AttendanceRecord, holidays: HolidayIndex): boolean {
  if (early.studentId !== late.studentId || early.id === late.id) return false;
  if (addSchoolDays(early.endDate, 1, holidays) !== late.startDate) return false;
  if (early.status === '조퇴' && late.status === '결석') return !startsPM(late);
  if (early.status === '결석' && late.status === '지각') return !endsAM(early);
  return false;
}

/** 같은 서류는 하나로. 어느 쪽에서든 받았으면 받은 것으로 (먼저 받은 날짜) */
function unionDocs(a: DocItem[], b: DocItem[]): DocItem[] {
  const out = new Map<string, DocItem>();
  for (const d of [...a, ...b]) {
    const old = out.get(d.key);
    if (!old) {
      out.set(d.key, d);
      continue;
    }
    const received = old.received || d.received;
    const dates = [old.received ? old.receivedDate : undefined, d.received ? d.receivedDate : undefined].filter((x): x is string => !!x).sort();
    out.set(d.key, { ...old, required: old.required || d.required, received, ...(received && dates[0] ? { receivedDate: dates[0] } : {}) });
  }
  return [...out.values()];
}

function joinMemo(a: string, b: string): string {
  const [x, y] = [a.trim(), b.trim()];
  if (!x || x === y || x.includes(y)) return x || y;
  if (!y || y.includes(x)) return y;
  return `${x}, ${y}`;
}

/** 두 기록을 하나로. id 는 keepId 를 쓴다 */
export function mergeRecords(early: AttendanceRecord, late: AttendanceRecord, keepId: string, ctx: DocContext): AttendanceRecord {
  const absent = early.status === '결석' ? early : late;
  const base: AttendanceRecord = {
    ...absent,
    id: keepId,
    status: '결석',
    startDate: early.startDate,
    endDate: late.endDate,
    startPM: early.status === '조퇴' || startsPM(early),
    endAM: late.status === '지각' || endsAM(late),
    leaveFrom: early.status === '조퇴' ? early.leaveFrom : absent.leaveFrom,
    lateUntil: late.status === '지각' ? late.lateUntil : absent.lateUntil,
    memo: joinMemo(early.memo, late.memo),
    docs: [],
  };
  const cleaned = cleanRecord(base);
  // 질병결석은 합친 기간(결석한 날 수)에 따라 진료확인서 필수 여부가 달라진다. 직접 추가한 서류는 그대로 남는다
  const docs = rebuildDocs(unionDocs(early.docs, late.docs), cleaned, ctx, { resetRequired: cleaned.kind === '질병' });
  return { ...cleaned, docs };
}

/** 새로 넣을 기록 rec 과 이어지는 기존 기록이 있으면 합친 결과를 돌려준다 */
export function findContinuation(
  records: AttendanceRecord[],
  rec: AttendanceRecord,
  holidays: HolidayIndex,
  ctx: DocContext,
): Continuation | null {
  for (const o of records) {
    if (o.studentId !== rec.studentId || o.id === rec.id) continue;
    const pair = joinable(o, rec, holidays) ? [o, rec] : joinable(rec, o, holidays) ? [rec, o] : null;
    if (!pair) continue;
    const [early, late] = pair;
    return { existing: o, early, late, merged: mergeRecords(early, late, o.id, ctx) };
  }
  return null;
}
