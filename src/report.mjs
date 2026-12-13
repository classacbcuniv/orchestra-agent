// 작업이 끝나면 모델을 부르지 않고 report.md 와 usage.json 을 만든다(0토큰).
import { summarizeCalls } from './usage.mjs';

const fmt = (n) => (Number.isFinite(n) ? Number(n).toLocaleString('ko-KR', { maximumFractionDigits: 1 }) : '—');
const when = (iso) => { if (!iso) return '—'; const d = new Date(iso); const p = (v) => String(v).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
const took = (a, b) => { if (!a || !b) return '—'; const s = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000)); return s >= 60 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${s}초`; };
const OUTCOME = { done: '완료', failed: '실패', stopped: '중지' };
const ROLE = { draft: '초안 모델', review: '검토 모델', fix: '수정 모델' };
const castText = (slot) => (slot ? `${slot.model}${slot.effort ? ` (${slot.effort})` : ''}` : '—');
const STEP = { draft: '초안', review: '검토', fix: '수정' };
const SKILL_ORDER = ['frontend-design', 'code-review'];

/** 지침에 붙인 스킬 목록(붙인 대화 순서를 맞춰 고른다). 돌려주는 값: [{ id, name, roles }] */
function skillsOf(data) {
  const rows = Array.isArray(data.skills) ? data.skills.filter((s) => s && s.id && Array.isArray(s.roles) && s.roles.length) : [];
  const rank = (id) => { const i = SKILL_ORDER.indexOf(id); return i < 0 ? SKILL_ORDER.length : i; };
  const steps = Object.keys(STEP);
  return [...rows].sort((a, b) => rank(a.id) - rank(b.id)).map((s) => ({ id: s.id, name: s.name || s.id, roles: [...s.roles].sort((a, b) => steps.indexOf(a) - steps.indexOf(b)) }));
}
/** 보고서의 한 줄: "화면 디자인(초안 · 수정), 코드 검토(검토)" 또는 "없음". */
export function skillsLine(data) {
  const rows = skillsOf(data);
  return rows.length ? rows.map((s) => `${s.name}(${s.roles.map((r) => STEP[r] || r).join(' · ')})`).join(', ') : '없음';
}

function measureLine(name, m) {
  if (!m) return `- ${name}: 돌리지 않음`;
  const verdict = m.gate.verdict === 'pass' ? '통과' : '실패';
  const gate = !m.gate.ran ? `게이트 건너뜀 (${m.gate.reason})`
    : m.gate.kind === 'cli' ? `게이트 ${verdict} (CLI · 예외·재실행 불일치 ${m.gate.exceptions}건 · 실행해 본 입력 ${m.gate.views.length}개)`
      : `게이트 ${verdict} (예외·콘솔 오류 ${m.gate.exceptions}건 · 화면 ${m.gate.views.length}개 · 눌러도 변화 없음 ${m.gate.dead}개)`;
  const tests = m.tests.ran ? `시험 ${m.tests.total}개 가운데 실패 ${m.tests.failures}건` : '시험 파일 없음';
  return `- ${name}: ${gate} · ${tests}`;
}

/** usage.json 에 들어갈 내용. */
export function buildUsage(data) {
  const { totals, byRole } = summarizeCalls(data.calls || []);
  return {
    runId: data.runId, title: data.title || data.runId, request: String(data.request || '').slice(0, 4000), mode: data.mode, draft: data.draft?.id, outcome: data.outcome, startedAt: data.startedAt, endedAt: data.endedAt, models: data.models, cast: data.cast,
    skills: skillsOf(data),
    note: '크레딧은 응답의 토큰 수에 pricing.json 단가를 곱한 환산값입니다(1 크레딧 = 0.001달러).',
    totals, byRole,
    jobCap: data.jobCap || null, cacheWarnings: data.cacheWarnings || [],
    month: data.budget || null,
    calls: (data.calls || []).map(({ ts, stage, role, model, input, cache_write, cache_read, output, credits, ms }) => ({ ts, stage, role, model, input, cache_write: cache_write || 0, cache_read, output, credits, ms })),
  };
}

/** report.md 내용. */
export function buildReport(data) {
  const usage = buildUsage(data);
  const cast = data.cast || {};
  const L = [];
  L.push(`# 작업 보고서 · ${data.title || data.runId}`, '');
  L.push(`- 결과: **${OUTCOME[data.outcome] || data.outcome}**${data.error ? ` — ${data.error}` : ''}`);
  L.push(`- 모드: ${data.modeName} (${data.modeTitle})${data.modeChosenBy === 'user' ? ' · 사용자가 바꿈' : ' · 라우터 추천 그대로'}`);
  if (data.modeDecision) L.push(`- 모드 결정(0토큰): ${data.modeDecision.reason}`);
  L.push(`- 초안: ${data.draft?.name || '초안 모델'} ${castText(cast.draft)}${data.draft?.chosenBy === 'user' ? ' · 사용자가 바꿈' : ' · 라우터 추천 그대로'}`);
  L.push(`- 검토: ${data.mode === 'review' ? castText(cast.review) : data.mode === 'auto' ? '없음' : '없음(Fast 모드)'} · 수정: ${data.fix ? castText(cast.fix) : '하지 않음'}`);
  L.push(`- 붙인 스킬: ${skillsLine(data)}`);
  L.push(`- 시간: ${when(data.startedAt)} ~ ${when(data.endedAt)} (${took(data.startedAt, data.endedAt)})`);
  L.push(`- 작업 폴더: ${data.workspace}`);
  L.push(`- 크레딧(환산): ${fmt(usage.totals.credits)} · 호출 ${usage.totals.calls}회${data.budget ? ` · 이번 달 누적 ${fmt(data.budget.used)} / ${fmt(data.budget.budget)}` : ''}`);
  L.push('', '## 요청', '', '```', String(data.request || '').trim(), '```');

  if (data.routeReasons?.length) L.push('', '## 라우터의 추천 근거 (0토큰)', '', ...data.routeReasons.map((r) => `- ${r}`));

  L.push('', '## 자동 점검 (0토큰 게이트)', '');
  L.push(measureLine('초안(체크포인트 #1)', data.measures?.m1));
  if (data.measures?.m2) L.push(measureLine('수정 뒤', data.measures.m2));
  const last = data.measures?.m2 && !data.rollback?.done ? data.measures.m2 : data.measures?.m1;
  if (last?.gate?.problems?.length) L.push('', '남아 있는 문제(판정에는 넣지 않음):', ...last.gate.problems.slice(0, 15).map((p) => `- ${p}`));

  if (data.review) {
    const r = data.review;
    L.push('', `## 검토 결과: ${!r.readable ? '읽지 못함' : r.verdict === 'approve' ? '승인' : `반려 (${r.defects.length}건)`}`, '');
    if (!r.readable) L.push('- 검토 모델의 답을 읽지 못해 검토 없이 진행했습니다. 원문은 실행 기록의 review.json 에 있습니다.');
    else if (r.verdict === 'approve') L.push(`- 고쳐야 할 결함이 없어 수정을 건너뛰었습니다.${r.defects.length ? ' 아래는 참고로 적힌 항목이며 고치지 않았습니다.' : ''}`);
    r.defects.forEach((d, i) => {
      L.push(`${i + 1}. **${d.title}**${d.where ? ` (${d.where})` : ''}`);
      if (d.problem) L.push(`   - 문제: ${d.problem}`);
      if (d.fix) L.push(`   - 고칠 방향: ${d.fix}`);
    });
  }

  if (data.fix || data.rollback) {
    L.push('', '## 수정 결과', '');
    if (data.fix) L.push(`- 수정한 까닭: ${data.fix.reason === 'review' ? '검토에서 반려됨(검토가 짚은 항목만 새 대화에 전달)' : '게이트 실패(게이트 리포트만 새 대화에 전달)'}`);
    if (data.rollback?.done) {
      L.push(`- **체크포인트 #1(초안)로 자동 롤백했습니다.**`, ...data.rollback.reasons.map((r) => `  - 사유: ${r}`));
      L.push(`  - 되살린 파일 ${data.rollback.restored?.length ?? 0}개, 지운 파일 ${data.rollback.removed?.length ?? 0}개`);
    } else if (data.rollback) L.push('- 수정본을 유지했습니다(게이트 예외와 시험 실패가 초안보다 늘지 않음).');
  } else if (data.mode === 'solo' && data.measures?.m1 && data.outcome === 'done') L.push('', '## 수정 결과', '', '- 게이트를 통과해 수정 없이 초안으로 마쳤습니다.');

  const c = data.changes;
  if (c) {
    L.push('', '## 바뀐 파일', '');
    if (!c.added.length && !c.modified.length && !c.deleted.length) L.push('- 없음');
    for (const [name, list] of [['새 파일', c.added], ['수정', c.modified], ['삭제', c.deleted]]) {
      if (list.length) L.push(`- ${name} ${list.length}개: ${list.slice(0, 40).join(', ')}${list.length > 40 ? ' …' : ''}`);
    }
  }

  L.push('', '## 사용량 (환산 크레딧)', '', '| 역할 | 모델 | 호출 | 입력 | 캐시 쓰기 | 캐시 읽기 | 출력 | 크레딧 |', '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [role, row] of Object.entries(usage.byRole)) L.push(`| ${ROLE[role] || role} | ${row.model} | ${row.calls} | ${fmt(row.input)} | ${fmt(row.cache_write || 0)} | ${fmt(row.cache_read)} | ${fmt(row.output)} | ${fmt(row.credits)} |`);
  L.push(`| 합계 | | ${usage.totals.calls} | ${fmt(usage.totals.input)} | ${fmt(usage.totals.cache_write || 0)} | ${fmt(usage.totals.cache_read)} | ${fmt(usage.totals.output)} | ${fmt(usage.totals.credits)} |`);
  for (const w of usage.cacheWarnings) L.push('', `주의: ${ROLE[w.role] || w.role}(${w.model}) 대화에서 캐시가 적용되지 않았습니다(${w.calls}번 부르는 동안 캐시 읽기 0토큰). 이 단계 비용이 예상보다 크게 나왔을 수 있습니다.`);
  L.push('', '0토큰 단계(라우터·게이트·체크포인트·이 보고서)는 모델을 부르지 않아 크레딧이 들지 않습니다.', '');
  return L.join('\n');
}
