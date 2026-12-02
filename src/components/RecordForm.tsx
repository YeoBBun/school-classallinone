import { useMemo, useState } from 'react';
import { formatKo, today } from '../domain/calendar';
import { findContinuation } from '../domain/continuation';
import {
  applicationDeadline,
  cleanRecord,
  computeWarnings,
  endsAM,
  startsPM,
  type DocContext,
  fieldTripCumulative,
  fieldTripDays,
  isCustomDoc,
  rebuildDocs,
  reportDeadline,
} from '../domain/rules';
import { APPROVED_REASONS, FAMILY_EVENTS, KINDS, STATUSES, type AttendanceRecord, type DocItem } from '../domain/types';
import { newId, useStore } from '../store';
import { KindGuide, kindLabel, Modal, PeriodPicker, recordDates, recordTitle, sortStudents } from './common';

const PERIODS = [1, 2, 3, 4, 5, 6, 7];

function blankRecord(studentId: string, date: string, ctx: DocContext, prefill?: Partial<AttendanceRecord>): AttendanceRecord {
  const base: AttendanceRecord = {
    id: newId(),
    studentId,
    status: '결석',
    kind: '질병',
    startDate: date,
    endDate: date,
    docs: [],
    memo: '',
    ...prefill,
  };
  return { ...base, docs: rebuildDocs([], { ...base, reason: base.kind === '출석인정' ? base.reason : undefined }, ctx) };
}

export const clean = cleanRecord;

/** 이어지는 기록을 하나로 합칠지 묻는 글 */
export function continuationMessage(existing: AttendanceRecord, merged: AttendanceRecord): string {
  const kindChanged = existing.kind !== merged.kind || existing.reason !== merged.reason;
  return [
    `${recordDates(existing)} ${recordTitle(existing)} 기록과 이어져요. 하나로 합칠까요?`,
    `→ ${recordDates(merged)} ${recordTitle(merged)}`,
    '',
    '서류는 한 벌로 합쳐지고, 나이스에는 날짜별로 조퇴·결석·지각이 나뉘어 들어가요.',
    ...(kindChanged ? [`종류는 결석 기록을 따라요: ${kindLabel(merged)}`] : []),
    '[취소]를 누르면 따로 기록해요.',
  ].join('\n');
}

export function RecordForm({
  initial,
  defaultDate,
  defaultStudentId,
  prefill,
  onClose,
}: {
  initial?: AttendanceRecord;
  defaultDate?: string;
  defaultStudentId?: string;
  /** 새 기록의 초기값 (간편 입력에서 넘어올 때) */
  prefill?: Partial<AttendanceRecord>;
  onClose: () => void;
}) {
  const { state, update, holidays, docContext, removeRecord } = useStore();
  const students = sortStudents(state.students);
  const isNew = !initial;
  const [draft, setDraft] = useState<AttendanceRecord>(
    () => initial ?? blankRecord(defaultStudentId ?? '', defaultDate ?? today(), docContext, prefill),
  );
  // 새 기록은 여러 학생에게 한 번에 넣을 수 있다 (예: 공문 대회 참가).
  const [selected, setSelected] = useState<string[]>(defaultStudentId ? [defaultStudentId] : []);
  const [customDoc, setCustomDoc] = useState('');
  const [error, setError] = useState('');

  const set = (patch: Partial<AttendanceRecord>) => {
    setDraft((d) => {
      const next = { ...d, ...patch };
      if (next.status !== '결석') next.endDate = next.startDate;
      if (next.endDate < next.startDate) next.endDate = next.startDate;
      // 질병결석은 기간(3일 이상·시험 기간)에 따라 필요서류가 달라지므로 날짜가 바뀌어도 다시 만든다.
      // 첫날 조퇴·마지막 날 지각은 결석일에서 빠지므로 (3일 규칙) 이것도 다시 만든다.
      const halfChanged = 'startPM' in patch || 'endAM' in patch;
      if (patch.status || patch.kind || 'reason' in patch || patch.startDate || patch.endDate || halfChanged) {
        next.docs = rebuildDocs(d.docs, { ...next, reason: next.kind === '출석인정' ? next.reason : undefined }, docContext, {
          resetRequired:
            next.kind === '질병' && (patch.startDate !== undefined || patch.endDate !== undefined || !!patch.kind || !!patch.status || halfChanged),
        });
      }
      return next;
    });
  };

  const setDoc = (key: string, patch: Partial<DocItem>) =>
    setDraft((d) => ({ ...d, docs: d.docs.map((doc) => (doc.key === key ? { ...doc, ...patch } : doc)) }));

  // 미리보기용: 첫 번째 선택 학생 기준으로 경고·누적 일수를 계산
  const previewStudent = isNew ? selected[0] : draft.studentId;
  const preview = useMemo(() => {
    if (!previewStudent) return null;
    const rec = clean({ ...draft, studentId: previewStudent });
    const records = [...state.records.filter((r) => r.id !== rec.id), rec];
    const warnings = computeWarnings({ records, holidays, settings: state.settings, today: today() }).get(rec.id) ?? [];
    return { rec, warnings, cumulative: fieldTripCumulative(records, holidays).get(rec.id) ?? 0 };
  }, [draft, previewStudent, state.records, state.settings, holidays]);

  const save = () => {
    const ids = isNew ? selected : [draft.studentId];
    if (ids.length === 0 || !ids[0]) return setError('학생을 선택하세요.');
    if (draft.kind === '출석인정' && !draft.reason) return setError('출석인정 세부 사유를 선택하세요.');
    const isTripDraft = draft.kind === '출석인정' && draft.reason === '체험학습';
    const c = clean(draft);
    const needLate = c.status === '지각' || (c.status === '결석' && endsAM(c));
    const needLeave = c.status === '조퇴' || (c.status === '결석' && startsPM(c));
    if (c.reason === '경조사' && !c.familyEvent) return setError('경조사 종류를 고르세요.');
    if (c.status === '결과' && !c.periods?.length) return setError('결과 교시(빠진 교시)를 고르세요.');
    if (needLate && c.lateUntil === undefined) return setError('지각 교시(몇 교시까지 빠졌는지)를 고르세요.');
    if (needLeave && c.leaveFrom === undefined) return setError('조퇴 교시(몇 교시부터 빠졌는지)를 고르세요.');
    if (!isTripDraft && !draft.memo.trim()) return setError('상세 사유를 입력하세요 (예: 감기, 생리통).');
    const cleaned = clean(draft);
    // 어제 조퇴 → 오늘 결석, 어제까지 결석 → 오늘 지각: 하나로 합칠지 묻는다 (서류 한 벌)
    if (isNew && ids.length === 1) {
      const cont = findContinuation(state.records, { ...cleaned, studentId: ids[0] }, holidays, docContext);
      if (cont && confirm(continuationMessage(cont.existing, cont.merged))) {
        update((s) => ({ ...s, records: s.records.map((r) => (r.id === cont.existing.id ? cont.merged : r)) }));
        onClose();
        return;
      }
    }
    update((s) => {
      if (!isNew) return { ...s, records: s.records.map((r) => (r.id === cleaned.id ? cleaned : r)) };
      const created = ids.map((studentId, i) => ({ ...cleaned, id: i === 0 ? cleaned.id : newId(), studentId }));
      return { ...s, records: [...s.records, ...created] };
    });
    onClose();
  };

  const remove = () => {
    if (!initial) return;
    const name = state.students.find((st) => st.id === initial.studentId)?.name ?? '';
    removeRecord(initial.id, `${name} ${recordDates(initial)} ${recordTitle(initial)}`);
    onClose();
  };

  const isTrip = draft.kind === '출석인정' && draft.reason === '체험학습';

  return (
    <Modal title={isNew ? '출결 기록 추가' : '출결 기록 수정'} onClose={onClose} wide>
      <div className="form">
        <section>
          <label className="field-label">학생{isNew && ' (여러 명 선택 가능)'}</label>
          {isNew ? (
            <div className="chips">
              {students.length === 0 && <p className="muted">설정에서 학생 명단을 먼저 등록하세요.</p>}
              {students.map((s) => {
                const on = selected.includes(s.id);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`chip${on ? ' on' : ''}`}
                    onClick={() => setSelected((sel) => (on ? sel.filter((x) => x !== s.id) : [...sel, s.id]))}
                  >
                    {s.number} {s.name}
                  </button>
                );
              })}
            </div>
          ) : (
            <select value={draft.studentId} onChange={(e) => set({ studentId: e.target.value })}>
              {students.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.number}. {s.name}
                </option>
              ))}
            </select>
          )}
        </section>

        <section className="row">
          <div>
            <label className="field-label">출결 상황</label>
            <div className="seg">
              {STATUSES.map((st) => (
                <button key={st} type="button" className={draft.status === st ? 'on' : ''} onClick={() => set({ status: st })}>
                  {st}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="field-label">종류</label>
            <div className="seg">
              {KINDS.map((k) => (
                <button key={k} type="button" className={draft.kind === k ? 'on' : ''} onClick={() => set({ kind: k })}>
                  {k}
                </button>
              ))}
            </div>
          </div>
        </section>

        {draft.kind === '출석인정' && (
          <section>
            <label className="field-label">출석인정 사유</label>
            <div className="seg">
              {APPROVED_REASONS.map((r) => (
                <button key={r} type="button" className={draft.reason === r ? 'on' : ''} onClick={() => set({ reason: r })}>
                  {r}
                </button>
              ))}
            </div>
          </section>
        )}

        {draft.kind === '출석인정' && draft.reason === '경조사' && (
          <section>
            <label className="field-label">경조사 종류 (인정 일수)</label>
            <div className="seg">
              {FAMILY_EVENTS.map((e) => (
                <button
                  key={e.key}
                  type="button"
                  className={draft.familyEvent === e.key ? 'on' : ''}
                  onClick={() => set({ familyEvent: e.key })}
                >
                  {e.key} ({e.days}일)
                </button>
              ))}
            </div>
          </section>
        )}
        <KindGuide kind={draft.kind} status={draft.status} />

        <section className="row">
          <div>
            <label className="field-label">{draft.status === '결석' ? '시작일' : '날짜'}</label>
            <input type="date" value={draft.startDate} onChange={(e) => e.target.value && set({ startDate: e.target.value })} />
          </div>
          {draft.status === '결석' && (
            <div>
              <label className="field-label">종료일</label>
              <input
                type="date"
                value={draft.endDate}
                min={draft.startDate}
                onChange={(e) => e.target.value && set({ endDate: e.target.value })}
              />
            </div>
          )}
          {draft.status === '결과' && (
            <div>
              <label className="field-label">빠진 교시 (필수, 여러 개)</label>
              <div className="seg">
                {PERIODS.map((p) => {
                  const on = draft.periods?.includes(p) ?? false;
                  return (
                    <button
                      key={p}
                      type="button"
                      className={on ? 'on' : ''}
                      onClick={() => {
                        const cur = draft.periods ?? [];
                        set({ periods: (on ? cur.filter((x) => x !== p) : [...cur, p]).sort((a, b) => a - b) });
                      }}
                    >
                      {p}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {(draft.status === '지각' || draft.status === '조퇴') && (
          <section>
            <PeriodPicker
              mode={draft.status}
              value={draft.status === '지각' ? draft.lateUntil : draft.leaveFrom}
              onChange={(n) => set(draft.status === '지각' ? { lateUntil: n } : { leaveFrom: n })}
            />
          </section>
        )}

        {draft.status === '결석' && draft.endDate > draft.startDate && (
          <section>
            <div className="row">
              <label className="check">
                <input type="checkbox" checked={startsPM(draft)} onChange={(e) => set({ startPM: e.target.checked })} />
                {isTrip ? '첫날은 오후부터 (인정조퇴, 0.5일)' : '첫날은 조퇴 (조퇴하고 다음 날부터 결석)'}
              </label>
              <label className="check">
                <input type="checkbox" checked={endsAM(draft)} onChange={(e) => set({ endAM: e.target.checked })} />
                {isTrip ? '마지막 날은 오전까지 (인정지각, 0.5일)' : '마지막 날은 지각 (결석하다 늦게 등교)'}
              </label>
            </div>
            {startsPM(draft) && <PeriodPicker mode="조퇴" label="첫날 몇 교시부터?" value={draft.leaveFrom} onChange={(n) => set({ leaveFrom: n })} />}
            {endsAM(draft) && <PeriodPicker mode="지각" label="마지막 날 몇 교시까지?" value={draft.lateUntil} onChange={(n) => set({ lateUntil: n })} />}
          </section>
        )}

        {draft.kind === '출석인정' && draft.reason === '법정감염병' && (
          <section className="row">
            <div>
              <label className="field-label">질병명</label>
              <input
                value={draft.illness?.disease ?? ''}
                placeholder="독감, 코로나19, 백일해 등"
                onChange={(e) => set({ illness: { ...draft.illness, disease: e.target.value } })}
              />
            </div>
            <div>
              <label className="field-label">소견서 인정 기간</label>
              <span className="inline">
                <input
                  type="date"
                  value={draft.illness?.certStart ?? ''}
                  onChange={(e) => set({ illness: { disease: '', ...draft.illness, certStart: e.target.value || undefined } })}
                />
                ~
                <input
                  type="date"
                  value={draft.illness?.certEnd ?? ''}
                  onChange={(e) => set({ illness: { disease: '', ...draft.illness, certEnd: e.target.value || undefined } })}
                />
              </span>
            </div>
          </section>
        )}

        {isTrip && (
          <section>
            <label className="field-label">체험학습</label>
            <div className="row">
              <label className="check">
                <input
                  type="checkbox"
                  checked={draft.fieldTrip?.abroad ?? false}
                  onChange={(e) => set({ fieldTrip: { guardianAccompanied: false, ...draft.fieldTrip, abroad: e.target.checked } })}
                />
                국외
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={draft.fieldTrip?.guardianAccompanied ?? false}
                  onChange={(e) =>
                    set({ fieldTrip: { abroad: false, ...draft.fieldTrip, guardianAccompanied: e.target.checked } })
                  }
                />
                보호자 동반
              </label>
            </div>
            {!(draft.status === '결석' && draft.endDate > draft.startDate) && (
              <p className="hint">
                하루 중 반일(0.5일)은 상황을 <b>지각</b>(오전) 또는 <b>조퇴</b>(오후)로 선택하세요.
              </p>
            )}
            {preview && (
              <p className="info">
                이번 사용 {fieldTripDays(preview.rec, holidays)}일 · 학년도 누적 {preview.cumulative}/
                {state.settings.fieldTripYearlyMax}일 · 신청서 기한{' '}
                {formatKo(applicationDeadline(preview.rec, state.settings, holidays))} · 보고서 기한{' '}
                {formatKo(reportDeadline(preview.rec, state.settings, holidays))}
              </p>
            )}
          </section>
        )}

        <section>
          <label className="field-label">서류</label>
          {draft.docs.length === 0 && <p className="muted">필요한 서류가 없습니다.</p>}
          <ul className="doc-edit">
            {draft.docs.map((doc) => (
              <li key={doc.key}>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={doc.received}
                    onChange={(e) =>
                      setDoc(doc.key, { received: e.target.checked, receivedDate: e.target.checked ? today() : undefined })
                    }
                  />
                  {doc.label}
                </label>
                {doc.received && (
                  <input
                    type="date"
                    value={doc.receivedDate ?? ''}
                    onChange={(e) => setDoc(doc.key, { receivedDate: e.target.value || undefined })}
                    title="받은 날짜"
                  />
                )}
                <button type="button" className="ghost small" onClick={() => setDoc(doc.key, { required: !doc.required })}>
                  {doc.required ? '필수' : '선택'}
                </button>
                {isCustomDoc(doc) && (
                  <button
                    type="button"
                    className="ghost small"
                    onClick={() => setDraft((d) => ({ ...d, docs: d.docs.filter((x) => x.key !== doc.key) }))}
                  >
                    삭제
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="inline">
            <input value={customDoc} placeholder="서류 직접 추가" onChange={(e) => setCustomDoc(e.target.value)} />
            <button
              type="button"
              disabled={!customDoc.trim()}
              onClick={() => {
                setDraft((d) => ({
                  ...d,
                  docs: [...d.docs, { key: `custom:${newId()}`, label: customDoc.trim(), required: true, received: false }],
                }));
                setCustomDoc('');
              }}
            >
              추가
            </button>
          </div>
        </section>

        <section>
          <label className="field-label">상세 사유{isTrip ? ' (선택)' : ' (필수)'}</label>
          <textarea rows={2} value={draft.memo} placeholder="예: 감기, 생리통, 가족여행(제주)" onChange={(e) => set({ memo: e.target.value })} />
        </section>

        {preview && preview.warnings.length > 0 && (
          <ul className="warnings">
            {preview.warnings.map((w) => (
              <li key={w}>⚠ {w}</li>
            ))}
          </ul>
        )}
        {error && <p className="error">{error}</p>}

        <footer className="form-actions">
          {!isNew && (
            <button type="button" className="danger" onClick={remove}>
              이 기록 삭제
            </button>
          )}
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button type="button" className="primary" onClick={save}>
            저장{isNew && selected.length > 1 ? ` (${selected.length}명)` : ''}
          </button>
        </footer>
      </div>
    </Modal>
  );
}
