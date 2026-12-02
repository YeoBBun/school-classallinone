import { describe, expect, it } from 'vitest';
import { indexHolidays } from './calendar';
import { findContinuation, joinable } from './continuation';
import { buildNeisFile } from './neis';
import { absenceDays, cleanRecord, DOC_ABSENCE_NOTE, DOC_MEDICAL, illnessNeedsEvidence, rebuildDocs, statusOn } from './rules';
import type { AttendanceRecord, Holiday, Student } from './types';

// 2026-10-09(금) 한글날. 10-12 월 ~ 10-16 금, 10-19 월
const HOLIDAYS: Holiday[] = [{ date: '2026-10-09', name: '한글날', type: '공휴일' }];
const hol = indexHolidays(HOLIDAYS);
const ctx = { holidays: hol, exams: [] };
const students: Student[] = [{ id: 's1', number: 7, name: '김하늘' }];

let seq = 0;
function rec(p: Partial<AttendanceRecord>): AttendanceRecord {
  const status = p.status ?? '결석';
  const kind = p.kind ?? '질병';
  const startDate = p.startDate ?? '2026-10-13';
  const endDate = p.endDate ?? startDate;
  return {
    id: p.id ?? `r${++seq}`,
    studentId: 's1',
    status,
    kind,
    startDate,
    endDate,
    memo: '',
    ...p,
    docs: p.docs ?? rebuildDocs([], { status, kind, reason: p.reason, startDate, endDate }, ctx),
  };
}

describe('이어지는 출결 합치기', () => {
  it('질병조퇴 다음 날 독감(법정감염병) 결석 → 결석 기록 하나, 종류는 결석 기준, 서류 한 벌', () => {
    const leave = rec({ id: 'leave', status: '조퇴', startDate: '2026-10-15', leaveFrom: 4, memo: '발열' });
    const absent = rec({
      id: 'new',
      status: '결석',
      kind: '출석인정',
      reason: '법정감염병',
      startDate: '2026-10-16',
      illness: { disease: '독감', certStart: '2026-10-15', certEnd: '2026-10-20' },
      memo: '독감',
    });
    const c = findContinuation([leave], absent, hol, ctx)!;
    expect(c.existing.id).toBe('leave');
    const m = c.merged;
    expect(m).toMatchObject({
      id: 'leave',
      status: '결석',
      kind: '출석인정',
      reason: '법정감염병',
      startDate: '2026-10-15',
      endDate: '2026-10-16',
      startPM: true,
      leaveFrom: 4,
      memo: '발열, 독감',
    });
    expect(m.illness?.disease).toBe('독감');
    expect(m.docs.map((d) => d.label)).toEqual(['결석계', '의사 소견서']);
    expect(statusOn(m, '2026-10-15')).toBe('조퇴');
    expect(statusOn(m, '2026-10-16')).toBe('결석');
    expect(absenceDays(m, hol)).toBe(1);
    const f = buildNeisFile(students, [m], hol, '2026-10-01', '2026-10-31');
    expect(f.records.map((x) => [x.date, x.att_type, x.note])).toEqual([
      ['2026-10-15', '출석인정조퇴', '4교시~'],
      ['2026-10-16', '출석인정결석', ''],
    ]);
  });

  it('결석 다음 날 지각 → 마지막 날이 지각인 결석. 받은 서류는 그대로', () => {
    const absent = rec({ id: 'abs', startDate: '2026-10-13', endDate: '2026-10-14', memo: '장염' });
    absent.docs = absent.docs.map((d) => (d.key === DOC_ABSENCE_NOTE ? { ...d, received: true, receivedDate: '2026-10-15' } : d));
    const late = rec({ id: 'new', status: '지각', startDate: '2026-10-15', lateUntil: 2, memo: '병원 들렀다 옴' });
    const m = findContinuation([absent], late, hol, ctx)!.merged;
    expect(m).toMatchObject({ id: 'abs', status: '결석', kind: '질병', startDate: '2026-10-13', endDate: '2026-10-15', endAM: true, lateUntil: 2 });
    expect(m.startPM).toBeUndefined();
    expect(m.docs.find((d) => d.key === DOC_ABSENCE_NOTE)).toMatchObject({ received: true, receivedDate: '2026-10-15' });
    expect(statusOn(m, '2026-10-15')).toBe('지각');
    const f = buildNeisFile(students, [m], hol, '2026-10-01', '2026-10-31');
    expect(f.records.map((x) => [x.date, x.att_type, x.note])).toEqual([
      ['2026-10-13', '질병결석', ''],
      ['2026-10-14', '질병결석', ''],
      ['2026-10-15', '질병지각', '~2교시'],
    ]);
  });

  it('조퇴를 나중에 넣어도 (다음 날 결석이 이미 있으면) 합친다', () => {
    const absent = rec({ id: 'abs', startDate: '2026-10-16' });
    const leave = rec({ id: 'new', status: '조퇴', startDate: '2026-10-15', leaveFrom: 5 });
    const m = findContinuation([absent], leave, hol, ctx)!.merged;
    expect(m).toMatchObject({ id: 'abs', startDate: '2026-10-15', endDate: '2026-10-16', startPM: true, leaveFrom: 5 });
  });

  it('주말·공휴일을 사이에 두어도 다음 수업일이면 이어진다', () => {
    expect(joinable(rec({ status: '조퇴', startDate: '2026-10-16' }), rec({ startDate: '2026-10-19' }), hol)).toBe(true);
    expect(joinable(rec({ status: '조퇴', startDate: '2026-10-08' }), rec({ startDate: '2026-10-12' }), hol)).toBe(true);
  });

  it('하루 건너뛰었거나, 다른 학생이거나, 조퇴→지각·결과 등은 합치지 않는다', () => {
    const leave = rec({ status: '조퇴', startDate: '2026-10-13' });
    expect(findContinuation([leave], rec({ startDate: '2026-10-15' }), hol, ctx)).toBeNull();
    expect(findContinuation([leave], { ...rec({ startDate: '2026-10-14' }), studentId: 's2' }, hol, ctx)).toBeNull();
    expect(findContinuation([leave], rec({ status: '지각', startDate: '2026-10-14' }), hol, ctx)).toBeNull();
    expect(findContinuation([leave], rec({ status: '결과', startDate: '2026-10-14', periods: [1] }), hol, ctx)).toBeNull();
    // 이미 첫날 조퇴인 결석 앞에는 또 붙이지 않는다
    const already = rec({ startDate: '2026-10-14', endDate: '2026-10-15', startPM: true, leaveFrom: 3 });
    expect(findContinuation([already], rec({ status: '조퇴', startDate: '2026-10-13', leaveFrom: 5 }), hol, ctx)).toBeNull();
  });
});

describe('첫날 조퇴·마지막 날 지각과 질병결석 3일 규칙', () => {
  it('조퇴·지각 날은 결석일로 세지 않는다', () => {
    const base = { status: '결석' as const, kind: '질병' as const, startDate: '2026-10-13', endDate: '2026-10-15' };
    expect(illnessNeedsEvidence(base, ctx)).toBe(true);
    expect(illnessNeedsEvidence({ ...base, startPM: true }, ctx)).toBe(false);
    expect(illnessNeedsEvidence({ ...base, endDate: '2026-10-16', startPM: true }, ctx)).toBe(true);
  });

  it('합친 질병결석의 진료확인서 필수 여부도 결석일 기준', () => {
    const leave = rec({ status: '조퇴', startDate: '2026-10-13', leaveFrom: 4 });
    const two = findContinuation([leave], rec({ id: 'n1', startDate: '2026-10-14', endDate: '2026-10-15' }), hol, ctx)!.merged;
    expect(two.docs.find((d) => d.key === DOC_MEDICAL)?.required).toBe(false);
    const three = findContinuation([leave], rec({ id: 'n2', startDate: '2026-10-14', endDate: '2026-10-16' }), hol, ctx)!.merged;
    expect(three.docs.find((d) => d.key === DOC_MEDICAL)?.required).toBe(true);
  });

  it('시험 기간은 조퇴한 날만 걸치면 세지 않는다', () => {
    const exams = [{ start: '2026-10-13', end: '2026-10-13', name: '중간고사' }];
    const r = { status: '결석' as const, kind: '질병' as const, startDate: '2026-10-13', endDate: '2026-10-14' };
    expect(illnessNeedsEvidence(r, { holidays: hol, exams })).toBe(true);
    expect(illnessNeedsEvidence({ ...r, startPM: true }, { holidays: hol, exams })).toBe(false);
  });
});

describe('cleanRecord', () => {
  it('예전 체험학습 기록의 첫날 오후부터(fieldTrip.startPM)를 기록으로 옮긴다', () => {
    const old = rec({
      kind: '출석인정',
      reason: '체험학습',
      startDate: '2026-10-14',
      endDate: '2026-10-15',
      leaveFrom: 5,
      fieldTrip: { abroad: false, guardianAccompanied: true, startPM: true },
    });
    const c = cleanRecord(old);
    expect(c.startPM).toBe(true);
    expect(c.fieldTrip).toEqual({ abroad: false, guardianAccompanied: true });
    expect(c.leaveFrom).toBe(5);
  });

  it('하루짜리가 되면 첫날 조퇴·마지막 날 지각과 그 교시를 지운다', () => {
    const c = cleanRecord(rec({ startDate: '2026-10-14', endDate: '2026-10-14', startPM: true, leaveFrom: 3, endAM: true, lateUntil: 2 }));
    expect(c.startPM).toBeUndefined();
    expect(c.endAM).toBeUndefined();
    expect(c.leaveFrom).toBeUndefined();
    expect(c.lateUntil).toBeUndefined();
  });
});
