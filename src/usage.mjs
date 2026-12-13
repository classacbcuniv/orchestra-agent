// 토큰 사용량 → 크레딧 환산, traces.jsonl 기록, 월 예산 가드.
// 여기 적는 크레딧은 응답의 토큰 수에 단가표를 곱한 환산값이다(게이트웨이가 실제로 뺀 값과 다를 수 있다).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_BUDGET = 5000;

export class BudgetError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'BudgetError';
    this.code = 'budget';
    Object.assign(this, detail);
  }
}

export function loadPricing(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  return { creditsPerUsd: Number(raw.creditsPerUsd) || 1000, models: raw.models || {}, fallback: raw.fallback || { input: 8, output: 40, cache_read: 0.2 } };
}

/** 모델 이름으로 단가를 찾는다. 정확히 같거나, 가장 길게 앞부분이 맞는 항목. 없으면 fallback(가장 비싼 쪽으로 잡아 예산을 넘기지 않게 한다). */
export function priceFor(model, pricing) {
  const name = String(model || '');
  if (pricing.models[name]) return { ...pricing.models[name], priced: true };
  const hit = Object.keys(pricing.models).filter((key) => name.startsWith(key)).sort((a, b) => b.length - a.length)[0];
  if (hit) return { ...pricing.models[hit], priced: true };
  return { ...pricing.fallback, priced: false };
}

/**
 * 게이트웨이 응답의 usage를 { input, cache_write, cache_read, output } 으로 맞춘다.
 * input 은 캐시와 상관없이 제값을 낸 입력, cache_write 는 이번에 캐시에 새로 적은 입력(Anthropic 형식에만 있다), cache_read 는 캐시에서 읽은 입력이다.
 */
export function normalizeUsage(raw) {
  const u = raw || {};
  const num = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);
  if (u.prompt_tokens !== undefined || u.completion_tokens !== undefined) { // OpenAI 호환
    const cached = num(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? u.cache_read_input_tokens);
    // 추론 토큰을 completion_tokens 에 넣지 않는 모델이 있다(팩트챗의 Gemini: total = prompt + completion + reasoning). 출력은 둘 가운데 큰 쪽으로 센다.
    const output = Math.max(num(u.completion_tokens), u.total_tokens !== undefined ? num(u.total_tokens) - num(u.prompt_tokens) : 0);
    return { input: Math.max(0, num(u.prompt_tokens) - cached), cache_write: 0, cache_read: cached, output };
  }
  if (u.input_tokens !== undefined || u.output_tokens !== undefined) { // Anthropic 형식
    const cached = num(u.cache_read_input_tokens ?? u.input_tokens_details?.cached_tokens);
    const separate = u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined; // Anthropic은 input_tokens에 캐시 읽기·쓰기를 넣지 않는다
    return { input: separate ? num(u.input_tokens) : Math.max(0, num(u.input_tokens) - cached), cache_write: num(u.cache_creation_input_tokens), cache_read: cached, output: num(u.output_tokens) };
  }
  return { input: 0, cache_write: 0, cache_read: 0, output: 0 };
}

/** 캐시에 새로 적는 입력의 단가. 단가표에 cache_write 가 없으면 입력 단가의 1.25배(5분 캐시)로 본다. */
export const CACHE_WRITE_RATE = 1.25;
export const cacheWritePrice = (price) => (Number.isFinite(Number(price.cache_write)) ? Number(price.cache_write) : price.input * CACHE_WRITE_RATE);

export function costCredits(model, usage, pricing) {
  const price = priceFor(model, pricing);
  const usd = (usage.input * price.input + (usage.cache_write || 0) * cacheWritePrice(price) + usage.cache_read * price.cache_read + usage.output * price.output) / 1e6;
  return usd * pricing.creditsPerUsd;
}

const round = (value) => Math.round(value * 1000) / 1000;
export const monthKey = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

export class UsageTracker {
  /**
   * budget: 사용자가 직접 정한 앱 한도(.env 의 FACTCHAT_MONTHLY_BUDGET). 비우면 한도를 고정하지 않고,
   * 팩트챗이 알려 주는 실제 한도와 잔액을 따른다(setLive). 잔액을 아직 못 받았으면 기본값(DEFAULT_BUDGET)으로 본다.
   */
  constructor({ tracesFile, pricing, budget = null, now = () => new Date() }) {
    this.tracesFile = tracesFile;
    this.pricing = pricing;
    this.cap = Number(budget) > 0 ? Number(budget) : null;
    this.live = null;
    this.now = now;
    this.month = '';
    this.total = 0;
    this.listeners = new Set();
    this.#reload();
  }

  #reload() {
    this.month = monthKey(this.now());
    this.total = 0;
    if (!existsSync(this.tracesFile)) return;
    for (const line of readFileSync(this.tracesFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row.month === this.month) this.total += Number(row.credits) || 0;
      } catch { /* 깨진 줄은 건너뛴다 */ }
    }
  }

  /** 이번 달에 이 앱이 기록한 환산 크레딧 합계. */
  monthTotal() {
    if (monthKey(this.now()) !== this.month) this.#reload();
    return round(this.total);
  }

  /**
   * 팩트챗이 알려 준 실제 잔액(합계 칸: { quota, used, remaining })을 받아 둔다. null 이면 지운다.
   * 한도가 도중에 늘어나도(추가 지원) 다음에 물을 때 그대로 따라간다.
   */
  setLive(total) {
    const ok = total && [total.quota, total.used, total.remaining].every((v) => Number.isFinite(Number(v)));
    if (!ok) { this.live = null; return; }
    const at = this.monthTotal(); // 이때까지 이 앱이 적은 양. 그 뒤에 쓴 만큼을 잔액에서 뺀다
    this.live = { quota: Number(total.quota), used: Number(total.used), remaining: Number(total.remaining), at, month: this.month };
  }

  /**
   * 지금의 한도·쓴 양·남은 양.
   *   source 'live'    팩트챗의 실제 한도와 잔액(받은 뒤에 이 앱이 쓴 만큼을 더 뺀 값)
   *   source 'cap'     사용자가 정한 앱 한도(이 앱의 기록으로 센다). 실제 잔액이 더 적으면 남은 양은 그쪽을 따른다
   *   source 'default' 잔액을 아직 못 받았고 정한 한도도 없음: 기본값과 이 앱의 기록
   */
  summary() {
    const appUsed = this.monthTotal();
    const live = this.live && this.live.month === this.month ? this.live : null;
    const since = live ? Math.max(0, appUsed - live.at) : 0;
    const liveRemaining = live ? Math.max(0, live.remaining - since) : null;
    let budget; let used; let remaining; let source;
    if (this.cap) { budget = this.cap; used = appUsed; remaining = Math.max(0, this.cap - appUsed); if (liveRemaining !== null) remaining = Math.min(remaining, liveRemaining); source = 'cap'; }
    else if (live) { budget = live.quota; used = live.used + since; remaining = liveRemaining; source = 'live'; }
    else { budget = DEFAULT_BUDGET; used = appUsed; remaining = Math.max(0, DEFAULT_BUDGET - appUsed); source = 'default'; }
    return { used: round(used), budget, remaining: round(remaining), month: this.month, blocked: remaining <= 0, source, appUsed };
  }

  /**
   * 이번 달 기록을 역할(초안·검토·수정)별로 모은다. runId 를 주면 그 작업 하나의 합도 함께 돌려준다.
   * 자세히 보기 창을 열 때만 부른다(기록 파일을 다시 읽는다).
   */
  breakdown(runId = null) {
    const month = monthKey(this.now());
    const slot = () => ({ model: '', calls: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, credits: 0 });
    const out = { month, calls: 0, credits: 0, unpriced: 0, byRole: {}, run: runId ? { id: runId, calls: 0, credits: 0 } : null };
    if (existsSync(this.tracesFile)) {
      for (const line of readFileSync(this.tracesFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.month !== month) continue;
        const credits = Number(row.credits) || 0;
        out.calls += 1; out.credits += credits;
        if (row.priced === false) out.unpriced += 1;
        const role = ['draft', 'review', 'fix', 'plan'].includes(row.role) ? row.role : 'other'; // plan: 기획 탭의 대화
        const into = (out.byRole[role] ||= slot());
        const model = String(row.model || '');
        if (model && !into.model.split(', ').includes(model)) into.model = into.model ? `${into.model}, ${model}` : model; // 초안은 과제에 따라 모델이 다를 수 있다
        into.calls += 1; into.credits += credits;
        for (const key of ['input', 'cache_write', 'cache_read', 'output']) into[key] += Number(row[key]) || 0;
        if (out.run && row.runId === runId) { out.run.calls += 1; out.run.credits += credits; }
      }
    }
    out.credits = round(out.credits);
    for (const into of Object.values(out.byRole)) into.credits = round(into.credits);
    if (out.run) out.run.credits = round(out.run.credits);
    return out;
  }

  /** 호출 하나의 최악 비용(출력 한도를 다 쓴다고 보고) 어림. 게이트웨이도 출력 한도 전체를 미리 잡는다. */
  estimateCall({ model, inputChars = 0, maxTokens = 0 }) {
    const price = priceFor(model, this.pricing);
    const inputTokens = Math.ceil(inputChars / 2.5);
    return ((inputTokens * price.input + maxTokens * price.output) / 1e6) * this.pricing.creditsPerUsd;
  }

  /** 예산을 넘기는 호출이면 던진다. 호출 전에 부른다. */
  guard({ model, inputChars = 0, maxTokens = 0 }) {
    const { used, budget, remaining } = this.summary();
    if (remaining <= 0) {
      throw new BudgetError(`이번 달 크레딧 예산(${budget.toLocaleString('ko-KR')})에 도달해 안전하게 멈췄습니다. 지금까지 ${used.toLocaleString('ko-KR')} 크레딧을 썼습니다.`, { used, budget });
    }
    const need = this.estimateCall({ model, inputChars, maxTokens });
    if (need > remaining) {
      throw new BudgetError(`남은 크레딧(${round(remaining).toLocaleString('ko-KR')})으로는 다음 호출(최대 약 ${Math.ceil(need).toLocaleString('ko-KR')})을 감당할 수 없어 안전하게 멈췄습니다.`, { used, budget, need });
    }
  }

  /** 응답 하나를 기록한다. 키·프롬프트·응답 글은 적지 않는다. */
  record({ runId = null, stage = null, role = null, model, usage, ms = null }) {
    if (monthKey(this.now()) !== this.month) this.#reload();
    const normalized = normalizeUsage(usage);
    const price = priceFor(model, this.pricing);
    const credits = round(costCredits(model, normalized, this.pricing));
    const row = { ts: this.now().toISOString(), month: this.month, runId, stage, role, model, ...normalized, credits, priced: price.priced, ms };
    mkdirSync(dirname(this.tracesFile), { recursive: true });
    appendFileSync(this.tracesFile, JSON.stringify(row) + '\n', 'utf8');
    this.total += credits;
    for (const fn of this.listeners) { try { fn(row, this.summary()); } catch { /* 듣는 쪽 오류는 무시 */ } }
    return row;
  }

  onRecord(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

/** 한 번의 작업(run)에 든 호출을 모아 usage.json 내용을 만든다. */
export function summarizeCalls(calls) {
  const totals = { calls: calls.length, input: 0, cache_write: 0, cache_read: 0, output: 0, credits: 0 };
  const byRole = {};
  for (const call of calls) {
    for (const key of ['input', 'cache_write', 'cache_read', 'output', 'credits']) totals[key] += Number(call[key]) || 0;
    const slot = (byRole[call.role || 'unknown'] ||= { model: call.model, calls: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, credits: 0 });
    slot.calls += 1;
    for (const key of ['input', 'cache_write', 'cache_read', 'output', 'credits']) slot[key] += Number(call[key]) || 0;
  }
  totals.credits = round(totals.credits);
  for (const slot of Object.values(byRole)) slot.credits = round(slot.credits);
  return { totals, byRole };
}
