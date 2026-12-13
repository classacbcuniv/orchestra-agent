// Orchestra Agent 화면. 서버의 상태(/api/state)와 실시간 이벤트(/api/events)를 그린다. 키 원문은 이 화면에 오지 않는다.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  // 지금 보는 탭(기획 · 개발). 마지막에 보던 탭을 기억했다가 그대로 연다.
  const oc = $('orchestra');
  const VIEW_KEY = 'orchestra.view';
  let view = 'dev'; let viewKept = false;
  try { const kept = localStorage.getItem(VIEW_KEY); if (kept === 'plan' || kept === 'dev') { view = kept; viewKept = true; } } catch (_) { /* 저장소를 못 쓰면 기억하지 않을 뿐이다 */ }
  oc.dataset.view = view;
  const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
  const fmt = (n) => Number(n || 0).toLocaleString('ko-KR', { maximumFractionDigits: 1 });
  const svgChevron = (cls) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 10 10'); s.setAttribute('class', cls); s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', 'M3.5 2l3 3-3 3'); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.4'); p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round'); s.append(p); return s; };

  let state = null;
  let logs = [];
  let es = null;
  let helloCount = 0;
  let selectedStage = null;      // null 이면 전체 로그
  let expandAll = false;
  let follow = true;
  let routeInfo = null;
  let routePick = null;        // 고른 모드(solo · review)
  let draftPick = null;        // 고른 초안 모델(standard · design)
  let routeRequest = '';
  let sending = false;
  const openLines = new Set();
  const openFolders = new Map();
  let knownFiles = null;
  let detailTimer = null;
  const treeNodes = new Map();   // 작업 폴더 트리의 줄. 다시 그릴 때 같은 줄을 그대로 써야 펼침이 부드럽게 움직인다
  let quietSince = Date.now();   // 마지막으로 로그가 온 때. '작업하고 있어요' 옆에 흐른 시간을 보여 준다

  const WHO = { draft: '초안 모델', review: '검토 모델', fix: '수정 모델', gate: '0토큰 게이트', user: '', system: '' };
  const GLYPH = { user: '›', say: '✻', tool: '·', ok: '✓', fail: '✕', meta: '' };
  const AVATAR = { draft: '초', review: '검', fix: '수', gate: '0' };
  const withEffort = (model, effort) => (effort ? `${model} · ${effort}` : model);
  // 화면에 크게 보이는 이름은 '하는 일'로 적고, 기술 이름(초안 모델 · 0토큰 게이트 등)은 그 아래 작은 글씨로 둔다.
  const STAGE_NAME = { route: '계획', draft: '만들기', check: '점검', fix: '고치기' };
  const stageName = (stage) => (stage.id === 'check' && /검토/.test(stage.label || '') ? '점검·검토' : STAGE_NAME[stage.id] || stage.label);
  const AGENT_NAME = { draft: ['만들기', '초안 모델'], review: ['검토', '검토 모델'], fix: ['고치기', '수정 모델'], gate: ['자동 점검', '0토큰 게이트'] };
  const ROUTE_NAME = { auto: ['자동', '만든 양을 보고 검토할지 정함'], solo: ['빠르게', 'Fast 모드 · 만들고 자동 점검'], review: ['꼼꼼하게', 'Draft 모드 · 상위 모델이 한 번 검토'] };
  const routeName = (route) => (ROUTE_NAME[route.id] || [route.name])[0];
  const dur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`; };
  const ago = (iso) => { const t = Date.parse(iso); if (!Number.isFinite(t)) return ''; const m = Math.floor((Date.now() - t) / 60000); if (m < 1) return '방금'; if (m < 60) return `${m}분 전`; const h = Math.floor(m / 60); if (h < 24) return `${h}시간 전`; const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일`; };

  // ------------------------------------------------------------ 서버와 말하기
  async function api(method, url, body) {
    const init = { method, headers: {} };
    if (method === 'POST') { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify({ ...(body || {}), epoch: state ? state.epoch : undefined }); }
    let res;
    try { res = await fetch(url, init); }
    catch { throw Object.assign(new Error('서버에 연결하지 못했습니다. Orchestra Agent가 꺼져 있다면 다시 실행해 주세요.'), { code: 'offline' }); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.code === 'stale') await reload(true);
      throw Object.assign(new Error(data.message || `요청이 실패했습니다 (${res.status})`), { code: data.code, status: res.status, data });
    }
    return data;
  }
  const oneShot = (parent, cls) => { const node = el(cls === 'sweep-light' ? 'i' : 'span', cls); node.setAttribute('aria-hidden', 'true'); node.addEventListener('animationend', () => node.remove(), { once: true }); parent.append(node); };
  const say = (text) => { $('live').textContent = ''; setTimeout(() => { $('live').textContent = text; }, 30); };

  function resetLocal() {
    logs = []; selectedStage = null; routeInfo = null; routePick = null; draftPick = null; routeRequest = ''; follow = true; knownFiles = null;
    openLines.clear(); openFolders.clear(); treeNodes.clear();
    planBusy = false; planError = ''; briefEditing = false; planDrawn = ''; ownDraft = '';
    $('cli-lines').replaceChildren();
    $('file-tree').replaceChildren(); $('file-tree').classList.remove('ready');
  }
  function applyState(next, reset) {
    if (reset || (state && next.epoch !== state.epoch)) resetLocal();
    state = next;
    logs = next.logs || [];
    renderAll();
  }
  async function reload(reset) { applyState(await api('GET', '/api/state'), reset); }

  // 서버와 끊기면(서버가 꺼졌거나 멈췄으면) 안내 띠로 알린다. 다시 붙으면 지운다.
  let offline = false; let offlineTimer = null;
  function connect() {
    if (es) es.close();
    es = new EventSource('/api/events');
    const mine = es;
    es.onerror = () => { if (offline || offlineTimer) return; offlineTimer = setTimeout(() => { offlineTimer = null; if (es === mine && mine.readyState !== 1 && state) { offline = true; renderNotice(); } }, 2500); };
    es.addEventListener('hello', () => { clearTimeout(offlineTimer); offlineTimer = null; if (offline) { offline = false; renderNotice(); } });
    const on = (name, fn) => es.addEventListener(name, (event) => { const data = JSON.parse(event.data); if (state && data.epoch !== undefined && data.epoch !== state.epoch && name !== 'hello' && name !== 'reset') return; fn(data); });
    on('hello', (d) => { helloCount += 1; if (helloCount > 1 || (state && d.epoch !== state.epoch)) reload(state && d.epoch !== state.epoch).catch(() => {}); });
    on('reset', () => { es.close(); resetLocal(); reload(true).then(connect).catch(() => setTimeout(connect, 1500)); });
    on('started', (d) => { state.job = d.job; state.stages = d.stages; state.live = null; logs = d.logs || []; selectedStage = null; openLines.clear(); follow = true; routeInfo = null; renderAll(); oneShot($('stage-sweep'), 'sweep-light'); });
    on('live', (d) => { state.live = d.live; quietSince = Date.now(); renderLive(); });
    on('log', (d) => { if (logs.length && d.log.n <= logs[logs.length - 1].n) return; quietSince = Date.now(); logs.push(d.log); appendLog(d.log); });
    on('job', (d) => { state.job = d.job; state.stages = d.stages; state.agents = d.agents; state.budget = d.budget; state.result = d.result; renderJob(); watchCreditMoments(); });
    on('tree', (d) => { state.tree = d.tree; state.result = d.result; renderTree(); renderResult(); });
    on('prefs', (d) => { state.prefs = d.prefs; state.agents = d.agents; renderPrefs(); renderAgents(); });
    on('budget', (d) => { state.budget = d.budget; renderCredit(); if (creditOpen) { clearTimeout(detailTimer); detailTimer = setTimeout(loadCreditDetail, 800); } });
    on('credit', (d) => { state.credit = d.credit; renderCredit(); });
    on('key', (d) => { const was = state.key.masked; state.key = d.key; if (was !== d.key.masked) { state.credit = { state: 'none' }; creditDetail = null; } renderKey(); renderNotice(); renderInput(); renderPlan(); renderCredit(); watchCreditMoments(); });
    on('history', (d) => { state.history = d.history; renderHistory(); });
    on('plan', (d) => { state.plan = d.plan; if (d.budget) state.budget = d.budget; renderPlan(); renderCredit(); if (view === 'plan') renderHero(); });
  }

  // ------------------------------------------------------------ 위쪽: 키 · 제목 · 단계선
  function renderKey() {
    const key = state.key; const dot = $('key-dot');
    let text = 'API 키 없음 · 설정'; let cls = 'sdot warn';
    if (key.state === 'ok' && key.missingModels?.length) { text = `API 키 ${key.masked} · 연결됨 · 모델 이름 확인 필요`; cls = 'sdot warn'; }
    else if (key.state === 'ok') { text = '연결됨'; cls = 'sdot'; }
    else if (key.state === 'checking' || key.state === 'unchecked') { text = key.present ? `API 키 ${key.masked} · 확인 중` : 'API 키 없음 · 설정'; cls = key.present ? 'sdot off' : 'sdot warn'; }
    else if (key.present) text = `API 키 ${key.masked} · 확인 필요`;
    $('key-chip-text').textContent = text; dot.className = cls;
    $('open-settings').title = key.present ? `팩트챗 API 키 ${key.masked} · 누르면 키를 바꾸거나 연결 상태를 봅니다` : '팩트챗 API 키를 넣습니다';
    $('key-masked').textContent = key.present ? key.masked : '없음';
    $('key-state').textContent = key.message || (key.state === 'ok' ? '연결됐습니다.' : key.present ? '—' : '발급받은 팩트챗 API 키를 입력해 주세요.');
    $('fact-gateway').textContent = state.gatewayHost || '—';
    const m = state.models; const e = state.efforts || {};
    $('fact-draft').textContent = withEffort(m.draft, e.draft); $('fact-design').textContent = withEffort(m.designDraft, e.designDraft);
    $('fact-review').textContent = withEffort(m.review, e.review); $('fact-fix').textContent = withEffort(m.fix, e.fix);
    $('fact-plan').textContent = state.plan && state.plan.model ? withEffort(state.plan.model, state.plan.effort) : '—';
    $('fact-budget').textContent = `${fmt(state.budget.budget)} 크레딧${state.budget.source === 'live' ? ' (팩트챗 한도)' : state.budget.source === 'cap' ? ' (.env 에서 정함)' : ' (잔액 확인 전)'}`;
  }

  const DOING = {
    auto: { draft: '요청하신 것을 만들고 있어요. 다 만들면 양을 보고 검토할지 정해요', check: '만든 것을 하나하나 눌러 보며 점검하고 있어요', fix: '점검에서 나온 문제를 고치고 다시 점검하고 있어요' },
    solo: { draft: '요청하신 것을 만들고 있어요', check: '만든 것을 하나하나 눌러 보며 점검하고 있어요', fix: '점검에서 나온 문제를 고치고 다시 점검하고 있어요' },
    review: { draft: '요청하신 것을 만들고 있어요', check: '눌러 보며 점검한 뒤, 검토 모델이 한 번 더 살펴봐요', fix: '검토에서 짚은 곳을 고치고 다시 점검하고 있어요' },
  };
  function renderHero() {
    const job = state.job; const sub = $('hero-sub');
    if (view === 'plan') { // 기획 탭: 무엇을 정하고 있는지와 지금까지 쓴 크레딧
      const plan = planNow(); const first = plan.turns.find((turn) => turn.who === 'user');
      const said = first ? first.text.split(/\r?\n/)[0] : '';
      const topic = plan.title || (said.length > 32 ? said.slice(0, 32) + '…' : said);
      $('hero-title').textContent = '무엇을 만들지 함께 정해요'; $('hero-title').title = '';
      sub.className = 'hero-sub rise'; sub.firstElementChild.hidden = true;
      sub.lastElementChild.textContent = topic ? `${topic} · 지금까지 ${fmt(plan.credits)} 크레딧` : state.workspace.path ? '만들고 싶은 것을 적으면 몇 가지를 여쭤보고 기획서로 정리해 드려요' : '먼저 작업 폴더를 선택(설정)해 주세요';
      return;
    }
    $('hero-title').textContent = job ? job.title : '할 일을 기다리고 있어요';
    $('hero-title').title = job && job.request ? job.request : '';
    let text = state.workspace.path ? '요청을 적으면 만드는 방식과 예상 크레딧을 먼저 보여 드려요' : '먼저 작업 폴더를 선택(설정)해 주세요';
    let tone = ''; let dot = false;
    if (job) {
      const took = job.startedAt ? dur((job.endedAt || Date.now()) - job.startedAt) : '';
      if (job.status === 'running') { text = ((DOING[job.mode] || {})[job.stage] || '진행 중이에요') + (took ? ` · ${took}` : ''); tone = 'blue'; }
      else if (job.undo && job.undo.done) text = '작업 전 상태로 되돌렸어요';
      else if (job.status === 'done') text = `작업을 마쳤어요 · ${took} · ${fmt((job.summary || {}).credits)} 크레딧`; // 자세한 결과는 아래 결과 카드에
      else if (job.status === 'stopped') text = '작업을 중지했어요';
      else if (job.status === 'failed') text = `작업이 멈췄어요: ${job.error || '알 수 없는 오류'}`;
    }
    sub.className = 'hero-sub rise' + (tone ? ' ' + tone : '');
    sub.firstElementChild.hidden = !dot;
    sub.lastElementChild.textContent = text;
  }

  let timelineNodes = null;
  function renderTimeline() {
    const stages = state.stages;
    if (!timelineNodes) {
      timelineNodes = stages.map((stage, index) => {
        const cell = el('div', 'tcell'); let seg = null;
        const control = el('button', 'tn todo'); control.type = 'button';
        control.addEventListener('click', () => { selectedStage = selectedStage === stage.id ? null : stage.id; renderTimeline(); renderLogs(); });
        const dotWrap = el('span', 'tdw'); const arc = el('span', 'arc'); const pulse = el('span', 'wpulse'); arc.hidden = pulse.hidden = true;
        dotWrap.append(arc, pulse, el('span', 'tdot'));
        const head = el('span', 'thead'); const label = el('span', 'tlab', stageName(stage)); const owner = el('span', 'twho');
        head.append(dotWrap, label); control.append(head);
        if (index < stages.length - 1) { seg = el('span', 'tseg'); seg.setAttribute('aria-hidden', 'true'); seg.append(el('b')); control.append(seg); }
        control.append(owner); cell.append(control);
        $('timeline').append(cell);
        return { control, owner, arc, pulse, seg };
      });
    }
    const running = state.job && state.job.status === 'running';
    stages.forEach((stage, index) => {
      const n = timelineNodes[index]; if (!n) return;
      const shape = stage.state === 'skipped' ? 'todo' : stage.state;
      n.control.className = 'tn ' + shape;
      n.control.setAttribute('aria-pressed', String(selectedStage === stage.id));
      const word = { todo: '대기', active: '진행 중', done: '완료', skipped: '건너뜀' }[stage.state] || '대기';
      n.control.setAttribute('aria-label', `${stageName(stage)}(${stage.label}), ${word}. 누르면 이 단계의 로그만 봅니다`);
      n.owner.textContent = stage.state === 'skipped' ? '건너뜀' : stage.owner;
      n.arc.hidden = !(stage.state === 'active' && running);
      n.control.querySelector('.tlab').textContent = stageName(stage); // 모드에 따라 단계 이름이 달라진다
      if (n.seg) { const full = stage.state === 'done' || stage.state === 'skipped'; if (full && !n.seg.classList.contains('full') && stage.state === 'done' && running) oneShot(n.seg, 'pk'); n.seg.classList.toggle('full', full); }
    });
    const shown = stages.find((s) => s.id === selectedStage);
    $('stage-label').textContent = shown ? stageName(shown) : '전체 로그';
    $('stage-owner').textContent = shown ? shown.owner : '';
  }

  // ------------------------------------------------------------ 왼쪽: 팀 · 크레딧 · 지난 작업
  const agentNodes = new Map();
  const movingPanels = new Set();
  let openAgent = null;
  let litAgent = null;          // 파란 강조가 머무는 팀원. 작업이 도는 동안에는 호출 사이에도 꺼지지 않고 다음 팀원으로 미끄러진다.
  const STAGE_AGENT = { draft: 'draft', check: 'gate', fix: 'fix' };
  function pickLit() {
    const job = state.job;
    if (!job || job.status !== 'running') return null;
    const working = state.agents.find((agent) => agent.working);
    if (working) return working.id;
    return litAgent || STAGE_AGENT[job.stage] || null;
  }
  function updateTeamHighlight() {
    const hl = $('team-highlight'); const n = litAgent && agentNodes.get(litAgent);
    hl.style.transition = movingPanels.size ? 'opacity .5s ease' : ''; // 패널이 펼쳐지는 동안에는 줄을 그대로 따라간다
    if (n) { hl.style.transform = `translateY(${n.row.offsetTop}px)`; hl.style.height = n.row.offsetHeight + 'px'; }
    hl.style.opacity = n ? '1' : '0';
    for (const [id, nodes] of agentNodes) nodes.row.classList.toggle('lit', id === litAgent);
  }
  function sizeSkillPanel(n) {
    const style = getComputedStyle(n.list);
    const height = n.list.getBoundingClientRect().height + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
    n.panel.style.height = (openAgent === n.id ? height : 0) + 'px';
  }
  const skillResize = new ResizeObserver((entries) => {
    for (const entry of entries) { const n = entry.target.skillNodes; if (entry.target === n.list) sizeSkillPanel(n); }
    updateTeamHighlight();
  });
  function updateAgentPanels() {
    for (const n of agentNodes.values()) {
      const open = openAgent === n.id;
      n.row.setAttribute('aria-expanded', String(open));
      n.panel.setAttribute('aria-hidden', String(!open));
      n.arrow.classList.toggle('open', open);
      [...n.items.children].forEach((item, index) => { item.style.transitionDelay = open ? (120 + 45 * index) + 'ms' : '0ms'; });
      n.panel.classList.toggle('open', open);
      sizeSkillPanel(n);
    }
    updateTeamHighlight();
  }
  function renderAgents() {
    const team = $('agents');
    for (const agent of state.agents) {
      let n = agentNodes.get(agent.id);
      if (!n) {
        const row = el('button', 'agent agent-btn'); row.type = 'button';
        row.addEventListener('click', () => { openAgent = openAgent === agent.id ? null : agent.id; updateAgentPanels(); });
        const av = el('span', 'av', AVATAR[agent.id] || '·'); av.setAttribute('aria-hidden', 'true');
        const copy = el('span', 'agent-copy'); const heading = el('span', 'agent-name'); const name = el('span', 'aname'); const working = el('span', 'sr', ' 작업 중');
        heading.append(name, working);
        const roleLine = el('span', 'agent-role'); const role = el('span'); const arrow = svgChevron('achev'); roleLine.append(role, arrow);
        const detail = el('span', 'agent-detail');
        copy.append(heading, roleLine, detail); row.append(av, copy);
        const panel = el('div', 'skw'); const list = el('div', 'skl'); const note = el('div', 'skill-note'); const items = el('div');
        panel.id = 'skills-' + agent.id; row.setAttribute('aria-controls', panel.id);
        list.append(note, items); panel.append(list); team.append(row, panel);
        n = { id: agent.id, row, av, logo: undefined, name, working, role, detail, arrow, panel, list, note, items, rows: new Map() };
        agentNodes.set(agent.id, n);
        for (const target of [list, panel]) { target.skillNodes = n; skillResize.observe(target); }
        panel.addEventListener('transitionrun', (event) => { if (event.target === panel && event.propertyName === 'height') { movingPanels.add(panel); updateTeamHighlight(); } });
        const settled = (event) => { if (event.target === panel && event.propertyName === 'height') { movingPanels.delete(panel); updateTeamHighlight(); } };
        panel.addEventListener('transitionend', settled); panel.addEventListener('transitioncancel', settled);
      }
      const [easyName, techName] = AGENT_NAME[agent.id] || [agent.name, agent.role];
      n.name.textContent = easyName; n.role.textContent = `(${techName})`; n.detail.textContent = agent.detail;
      // 배정된 모델의 로고. 초안 모델이 바뀌면(예: 시안 초안 → gemini) 로고도 따라 바뀐다. 모르는 모델은 글자 아바타.
      const logo = /^(claude|gemini|codex)$/.test(agent.logo || '') ? agent.logo : null;
      if (n.logo !== logo) {
        n.logo = logo; n.av.textContent = ''; n.av.classList.toggle('has-logo', !!logo);
        if (logo) { const img = document.createElement('img'); img.src = `/logos/${logo}.png`; img.alt = ''; img.addEventListener('error', () => { n.av.classList.remove('has-logo'); n.av.textContent = AVATAR[agent.id] || '·'; }); n.av.append(img); }
        else n.av.textContent = AVATAR[agent.id] || '·';
      }
      n.row.setAttribute('aria-label', `${easyName}(${agent.name}) 스킬 보기`);
      n.working.hidden = !agent.working; n.row.classList.toggle('working', !!agent.working);
      const skills = agent.skills || []; const usedTotal = skills.reduce((sum, skill) => sum + (skill.used || 0), 0);
      n.note.textContent = `스킬 ${skills.length}개` + (usedTotal ? ` · 이번 작업에서 ${fmt(usedTotal)}회 사용` : state.job ? ' · 이번 작업에서는 아직 쓰지 않음' : '');
      for (const skill of skills) {
        let item = n.rows.get(skill.id);
        if (!item) {
          item = { box: el('div', 'sk'), name: el('span', 'skn'), used: el('span', 'sku'), desc: el('div', 'skd') };
          const head = el('div', 'skh'); head.append(item.name, item.used); item.box.append(head, item.desc);
          n.items.append(item.box); n.rows.set(skill.id, item);
        }
        item.name.textContent = skill.name; item.desc.textContent = skill.desc;
        item.used.textContent = skill.used ? `${fmt(skill.used)}회` : ''; item.used.hidden = !skill.used;
      }
    }
    litAgent = pickLit();
    updateAgentPanels();
    if (!team.classList.contains('ready')) { void $('team-highlight').offsetHeight; team.classList.add('ready'); } // 첫 그림은 미끄러지지 않고 제자리에
  }

  // ------------------------------------------------------------ 크레딧: 입력창의 둥근 아이콘 + 자세히 보기
  let creditOpen = false;
  let creditDetail = null;      // GET /api/credits 의 답(앱 기록의 역할별 합)
  let creditLoading = false;
  let creditError = '';
  let lastJobStatus = null;
  /** 화면에 쓸 한 벌의 숫자. 팩트챗이 알려 준 실제 잔액이 있으면 그것을, 없으면 이 앱의 기록(환산값)을 쓴다. */
  function creditView() {
    const b0 = state.budget;
    // 한도를 팩트챗에서 받아 쓰는 중이면 서버가 계산한 값을 쓴다(잔액을 받은 뒤에 이 앱이 쓴 만큼까지 뺀 값)
    if (b0.source === 'live') return { live: true, used: b0.used, quota: b0.budget, remaining: b0.remaining, ratio: b0.budget > 0 ? Math.min(1, Math.max(0, b0.used / b0.budget)) : b0.remaining > 0 ? 0 : 1 };
    const total = state.credit && state.credit.balance ? state.credit.balance.total : null;
    if (total) return { live: true, used: total.used, quota: total.quota, remaining: total.remaining, ratio: total.quota > 0 ? Math.min(1, Math.max(0, total.used / total.quota)) : total.remaining > 0 ? 0 : 1 };
    const b = state.budget;
    return { live: false, used: b.used, quota: b.budget, remaining: b.remaining, ratio: b.budget ? Math.min(1, b.used / b.budget) : 0 };
  }
  const cpRow = (label, value, sub, cls) => { const row = el('div', 'cp-row' + (cls ? ' ' + cls : '')); row.append(el('span', 'cp-label', label), el('span', 'cp-value num', value)); if (sub) row.append(el('span', 'cp-sub', sub)); return row; };
  // 크레딧 아이콘은 개발 탭(credit-btn)과 기획 탭(plan-credit-btn)에 하나씩 있고, 자세히 보기 창(credit-pop)은 하나를 지금 탭의 상자로 옮겨 쓴다
  const creditBtns = () => [$('credit-btn'), $('plan-credit-btn')];
  const creditHost = () => (view === 'plan' ? { box: $('plan-box'), form: $('plan-form'), btn: $('plan-credit-btn') } : { box: $('cli'), form: $('command-form'), btn: $('credit-btn') });
  function renderCredit() {
    const v = creditView();
    const full = v.ratio >= 1 || state.budget.blocked; const high = !full && v.ratio >= 0.8;
    const label = `팩트챗 크레딧 · 남은 ${fmt(v.remaining)} / ${fmt(v.quota)} (${v.live ? '실제 잔액' : '앱 기록 환산값'})`;
    for (const btn of creditBtns()) {
      btn.querySelector('.drop').style.setProperty('--level', String(v.ratio));
      btn.classList.toggle('high', high); btn.classList.toggle('full', full);
      btn.setAttribute('aria-label', label + ' · 자세히 보기'); btn.title = label;
      btn.setAttribute('aria-expanded', String(creditOpen && btn === creditHost().btn));
    }
    if (creditOpen) renderCreditPop(v, high, full);
  }
  function renderCreditPop(v, high, full) {
    const pop = $('credit-pop'); const live = state.credit || { state: 'none' };
    pop.classList.toggle('high', high); pop.classList.toggle('full', full);
    $('cp-remaining').textContent = `남은 ${fmt(v.remaining)}`;
    $('cp-of').textContent = `/ ${fmt(v.quota)}`;
    $('cp-used').textContent = `사용 ${fmt(v.used)} (${Math.round(v.ratio * 100)}%)`;
    $('cp-fill').style.transform = `scaleX(${v.ratio})`;
    const bar = $('credit-bar'); bar.setAttribute('aria-valuenow', String(Math.round(v.ratio * 100))); bar.setAttribute('aria-valuetext', `${fmt(v.used)} / ${fmt(v.quota)} 크레딧 사용`);
    const at = live.fetchedAt ? new Date(live.fetchedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : '';
    let source;
    if (creditLoading) source = '잔액 확인 중…';
    else if (creditError) source = creditError;
    else if (v.live && live.state === 'ok') source = `실제 잔액 · ${at} 확인`;
    else if (v.live) source = `${at} 잔액 · 다시 묻기 실패: ${live.message}`;
    else if (live.state === 'unsupported' || live.state === 'error') source = `앱 기록(환산값) · ${live.message}`;
    else source = '앱 기록(환산값)';
    if (state.budget.blocked) source += ' · 한도에 닿아 새 호출을 멈춥니다';
    $('cp-source').textContent = source;
    $('credit-refresh').disabled = creditLoading || !state.key.ok;

    const liveRows = $('cp-live-rows'); liveRows.replaceChildren();
    const balance = live.balance;
    if (balance) {
      const buckets = [['월 할당', balance.monthly], ['충전', balance.purchased], ['조직 부여', balance.orgGranted]].filter(([, bucket]) => bucket && (bucket.quota || bucket.used || bucket.remaining));
      for (const [label, bucket] of buckets) liveRows.append(cpRow(label, `${fmt(bucket.remaining)} / ${fmt(bucket.quota)}`, bucket.renewalDate ? `갱신 ${bucket.renewalDate}` : ''));
      if (buckets.length > 1) liveRows.append(cpRow('합계', `${fmt(balance.total.remaining)} / ${fmt(balance.total.quota)}`, '', 'sum')); // 칸이 하나면 위의 큰 숫자와 같다
    }
    $('cp-live').hidden = !liveRows.childElementCount;

    const appRows = $('cp-app-rows'); appRows.replaceChildren();
    const app = creditDetail && creditDetail.app;
    if (app) {
      for (const [role, label] of [['draft', '초안 모델'], ['review', '검토 모델'], ['fix', '수정 모델'], ['plan', '기획 모델'], ['other', '기타']]) {
        const slot = app.byRole[role]; if (!slot) continue;
        appRows.append(cpRow(label, fmt(slot.credits), `${slot.model} · ${fmt(slot.calls)}회\n입력 ${fmt(slot.input + (slot.cache_write || 0) + slot.cache_read)} · 캐시 ${fmt(slot.cache_read)} · 출력 ${fmt(slot.output)}`));
      }
      if (!app.calls) appRows.append(el('div', 'cp-empty', '아직 없음'));
      if (view !== 'plan' && app.run && app.run.calls) appRows.append(cpRow('이번 작업', fmt(app.run.credits), `${fmt(app.run.calls)}회`));
      if (app.unpriced) appRows.append(el('div', 'cp-empty', `가격표에 없는 모델 ${fmt(app.unpriced)}회 (기본 단가)`));
    }
    if (view === 'plan') { const plan = planNow(); appRows.append(cpRow('이번 기획', fmt(plan.credits || 0), `${fmt(plan.calls || 0)}회`)); } // 개발 탭의 '이번 작업'과 같은 줄. 새 기획이면 0
    appRows.append(cpRow('합계', fmt(state.budget.appUsed ?? state.budget.used), state.budget.source === 'cap' ? `앱 한도 ${fmt(state.budget.budget)} (.env)` : state.budget.source === 'live' ? '한도는 팩트챗 값을 따름' : `기본 한도 ${fmt(state.budget.budget)} (잔액 확인 전)`, 'sum'));

    const gw = live.usage; const gwRows = $('cp-gw-rows'); gwRows.replaceChildren();
    if (gw) {
      $('cp-gw-range').textContent = gw.from && gw.to ? `${gw.from} ~ ${gw.to}` : '이번 달';
      for (const row of gw.rows.slice(0, 6)) gwRows.append(cpRow(row.key, fmt(row.credits), `${fmt(row.calls)}회`));
      if (!gw.rows.length) gwRows.append(el('div', 'cp-empty', '아직 없음'));
      gwRows.append(cpRow('합계', fmt(gw.credits), `${fmt(gw.calls)}회`, 'sum'));
    }
    $('cp-gw').hidden = !gw;
  }
  function placeCreditPop() {
    const pop = $('credit-pop'); const host = creditHost();
    if (pop.parentElement !== host.box) host.box.insertBefore(pop, host.box.querySelector('.command-shell')); // 개발 탭에서는 원래 자리(입력칸 묶음 바로 앞)로 돌아간다
    pop.style.bottom = (host.form.offsetHeight + 8) + 'px';
  }
  async function loadCreditDetail() {
    try { creditDetail = await api('GET', '/api/credits'); state.budget = creditDetail.budget; state.credit = creditDetail.credit; } catch { /* 연결이 끊겼으면 가진 값으로 그린다 */ }
    renderCredit();
  }
  /** 팩트챗에 실제 잔액을 묻는다(서버가 15초 안의 반복 요청은 걸러 준다). */
  async function refreshLiveCredit(force) {
    if (creditLoading || !state || !state.key.ok) return;
    creditLoading = true; creditError = ''; renderCredit();
    try { creditDetail = await api('POST', '/api/credits/refresh', { force: !!force }); state.budget = creditDetail.budget; state.credit = creditDetail.credit; }
    catch (error) { creditError = `잔액을 묻지 못했습니다: ${error.message}`; }
    finally { creditLoading = false; renderCredit(); }
  }
  function setCreditOpen(open) {
    creditOpen = open; $('credit-pop').hidden = !open;
    if (open) {
      placeCreditPop(); renderCredit();
      const stale = !state.credit || !state.credit.fetchedAt || Date.now() - state.credit.fetchedAt > 60000;
      loadCreditDetail().then(() => { if (creditOpen && stale) refreshLiveCredit(false); });
    } else renderCredit();
  }
  /** 작업이 끝난 순간과 키가 연결된 순간에 실제 잔액을 다시 묻는다. */
  function watchCreditMoments() {
    const status = state.job ? state.job.status : null;
    const ended = lastJobStatus === 'running' && status !== 'running';
    lastJobStatus = status;
    if (ended) { refreshLiveCredit(true); attention(); }
    else if (state.key.ok && (!state.credit || state.credit.state === 'none')) refreshLiveCredit(false);
  }
  function renderHistory() {
    const box = $('done'); box.replaceChildren();
    const items = state.history || [];
    if (!items.length) { box.append(el('div', 'done-empty', '아직 끝낸 작업이 없어요')); return; }
    for (const item of items) {
      const row = el('button', 'done-row'); row.type = 'button';
      const mark = { done: '', failed: '실패', stopped: '중지' }[item.outcome] || '';
      row.append(el('span', 'done-title', item.title), el('span', 'done-time', [ago(item.endedAt), `${fmt(item.credits)} 크레딧`, mark].filter(Boolean).join(' · ')));
      row.title = `${item.request || item.title}\n\n누르면 같은 요청을 입력창에 넣습니다`;
      row.addEventListener('click', () => fillRequest(item.request || item.title));
      box.append(row);
    }
  }
  /** 입력창에 글을 채우고 커서를 둔다(보내지는 않는다). 작업 중이거나 입력이 막혀 있으면 알리기만 한다. */
  function fillRequest(text) {
    const input = $('oc-cmd');
    if (input.disabled) { say(jobBusy() ? '작업이 끝난 뒤에 넣을 수 있어요.' : '먼저 위 안내를 해결해 주세요.'); return; }
    input.value = text; input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus(); input.setSelectionRange(text.length, text.length);
  }

  // ------------------------------------------------------------ 빈 화면의 예시 요청
  const EXAMPLES = {
    fresh: [
      ['동아리 소개 페이지', '우리 동아리를 소개하는 한 장짜리 웹페이지를 만들어줘. 활동 소개, 이번 학기 일정, 가입 방법이 들어가면 좋겠어.'],
      ['가계부', '수입과 지출을 적으면 합계와 남은 돈을 보여 주는 가계부 웹앱을 만들어줘. 적은 내용은 새로 고쳐도 남아 있어야 해.'],
      ['집중 타이머', '25분 집중하고 5분 쉬는 것을 반복하는 타이머를 만들어줘. 시작, 멈춤, 처음으로 단추가 있어야 해.'],
      ['조 나누기', '이름을 여러 줄로 넣고 조 수를 정하면 무작위로 조를 나눠 주는 웹앱을 만들어줘.'],
    ],
    edit: [
      ['다크 모드 추가', '화면 오른쪽 위에 다크 모드로 바꾸는 단추를 추가해줘. 고른 값은 다음에 열어도 유지돼야 해.'],
      ['휴대폰 화면 맞춤', '휴대폰처럼 좁은 화면에서도 잘 보이게 배치를 고쳐줘. 기능은 그대로 둬.'],
      ['디자인 다듬기', '전체 색과 여백, 글자 크기를 더 깔끔하게 다듬어줘. 기능과 문구는 바꾸지 마.'],
      ['사용법 안내 추가', '처음 온 사람이 바로 쓸 수 있게 첫 화면에 짧은 사용법 안내를 추가해줘.'],
    ],
  };
  let examplesKind = null;
  function renderExamples() {
    const box = $('examples'); const input = $('oc-cmd');
    const show = !!state.workspace.path && !state.job && !logs.length && !routeInfo && !input.disabled && !selectedStage;
    box.hidden = !show; if (!show) return;
    const kind = state.result && state.result.available ? 'edit' : 'fresh';
    if (kind === examplesKind) return;
    examplesKind = kind;
    $('examples-title').textContent = kind === 'edit' ? '이 폴더의 결과물을 이렇게 고쳐 볼 수 있어요' : '이런 걸 시켜 보세요';
    const list = $('examples-list'); list.replaceChildren();
    for (const [name, text] of EXAMPLES[kind]) {
      const b = el('button', 'example'); b.type = 'button'; b.append(el('b', '', name), el('span', '', text));
      b.title = '누르면 입력창에 채워집니다. 고쳐 쓴 뒤 Enter 로 보내세요';
      b.addEventListener('click', () => fillRequest(text));
      list.append(b);
    }
  }

  // ------------------------------------------------------------ 작업이 끝났을 때의 결과 카드
  let finShot = { id: null, url: null }; let undoAsk = false; let undoBusy = false;
  function loadFinShot(id) {
    finShot = { id, url: null };
    api('GET', '/api/file?path=' + encodeURIComponent('.orchestra/review-board.jpg')).then((data) => { if (finShot.id === id && data.kind === 'image' && data.dataUrl) { finShot.url = data.dataUrl; renderFin(); if (follow) scrollToLatest(false); } }).catch(() => { /* 사진이 없으면 글만 보여 준다 */ });
  }
  function renderFin() {
    const job = state.job; const card = $('fin-card');
    const show = !!job && job.status !== 'running' && !selectedStage;
    card.hidden = !show; if (!show) { undoAsk = false; return; }
    const s = job.summary || {}; const undo = job.undo || {}; const done = job.status === 'done'; const undone = !!undo.done;
    card.className = 'fin-card ' + (undone ? 'undone' : job.status);
    $('fin-title').textContent = undone ? '작업 전 상태로 되돌렸어요' : done ? (s.changed > 0 ? '다 만들었어요' : '바꾼 파일 없이 끝났어요') : job.status === 'stopped' ? '작업을 중지했어요' : '작업이 멈췄어요';
    const stats = $('fin-stats'); stats.replaceChildren();
    const add = (text, cls) => { if (text) stats.append(el('span', cls || '', text)); };
    if (undone) { add(`되살린 파일 ${fmt(undo.restored)}개`); add(`지운 파일 ${fmt(undo.removed)}개`); }
    else {
      if (done) add(s.verdict === 'approve' ? '✓ 점검 통과 · 검토 승인' : s.verdict === 'reject' ? `✓ 검토에서 짚은 ${fmt(s.defects)}건을 고침` : s.verdict === 'unreadable' ? '✓ 점검 통과 · 검토 답은 읽지 못함' : s.fixed === 'gate' ? '✓ 점검에서 나온 문제를 고침' : '✓ 자동 점검 통과', 'good');
      if (s.changed !== undefined && s.changed !== null) add(`바뀐 파일 ${fmt(s.changed)}개`);
      if (s.credits !== undefined) add(`${fmt(s.credits)} 크레딧`);
      if (job.startedAt && job.endedAt) add(dur(job.endedAt - job.startedAt));
    }
    const note = $('fin-note');
    const noteText = undoAsk ? '이번 작업이 만든 파일은 지우고, 고친 파일은 작업 전 내용으로 돌려놓습니다. 작업이 끝난 뒤 직접 고친 내용도 함께 사라져요.'
      : undone ? '' : job.status === 'failed' ? (job.error || '알 수 없는 오류') : s.rollback ? '고친 결과가 처음 만든 것보다 나빠져서, 처음 만든 것으로 돌려놓았어요.' : done && s.exceptions ? `점검에서 확인이 필요한 곳 ${fmt(s.exceptions)}건이 남아 있어요. [보고서]에서 볼 수 있습니다.` : '';
    note.textContent = noteText; note.hidden = !noteText;
    const shot = $('fin-shot'); const wantShot = done && !undone && s.board;
    if (wantShot && finShot.id !== job.id) loadFinShot(job.id);
    const url = wantShot && finShot.id === job.id ? finShot.url : null;
    shot.hidden = !url; if (url && $('fin-img').getAttribute('src') !== url) $('fin-img').src = url;
    $('fin-open').hidden = !done || undone || undoAsk; $('fin-open').disabled = !state.result.available;
    $('fin-more').hidden = undoAsk; $('fin-more').textContent = undone ? '다시 요청하기' : done ? '이어서 고치기' : '다시 요청하기';
    $('fin-report').hidden = undoAsk || undone || !job.summary;
    const canUndo = !!undo.available && !undone;
    $('fin-undo').hidden = !canUndo; $('fin-undo').disabled = undoBusy;
    $('fin-undo').textContent = undoAsk ? (undoBusy ? '[되돌리는 중…]' : '[네, 되돌릴게요]') : '[되돌리기]'; $('fin-undo').classList.toggle('warn', undoAsk);
    $('fin-undo-cancel').hidden = !(undoAsk && canUndo) || undoBusy;
    $('fin-links').hidden = $('fin-undo').hidden && $('fin-report').hidden;
  }
  /** 작업이 끝난 순간, 이 창을 보고 있지 않으면 알린다: 앱 창이면 작업 표시줄 단추를 깜빡이고, 제목에도 적는다. */
  function attention() {
    const job = state.job; if (!job || document.hasFocus()) return;
    try { if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage({ type: 'attention' }); } catch { /* 브라우저에서 연 화면 */ }
    const base = document.title; document.title = (job.status === 'done' ? '✓ 완료 · ' : '! 멈춤 · ') + base.replace(/^[✓!] \S+ · /, '');
    window.addEventListener('focus', () => { document.title = base.replace(/^[✓!] \S+ · /, ''); }, { once: true });
  }

  // ------------------------------------------------------------ 가운데: 안내 · 로그
  function renderNotice() {
    const box = $('notice'); const action = $('notice-action'); let show = null;
    const key = state.key;
    if (offline) show = { title: '서버와 연결이 끊겼습니다', text: '다시 연결하는 중입니다. 프로그램을 껐다면 다시 실행해 주세요. 지금 화면은 끊기기 전 상태입니다.', label: '', run: null };
    else if (!state.workspace.path) show = { title: '먼저 작업 폴더를 선택(설정)해 주세요', text: state.workspace.notice || '에이전트가 파일을 읽고 쓸 폴더를 정해야 작업을 시작할 수 있습니다.', label: '작업 폴더 설정', run: openFolderModal };
    else if (!key.present || ['missing', 'invalid_format', 'auth', 'credit', 'rate', 'network', 'http'].includes(key.state)) show = { title: key.present ? 'API 키를 확인해 주세요' : '팩트챗 API 키가 필요합니다', text: key.message || '설정에서 키를 입력하고 연결을 확인해 주세요.', label: '설정 열기', run: openSettings };
    else if (state.budget.blocked) show = { title: '이번 달 크레딧 예산에 도달했습니다', text: `${fmt(state.budget.used)} / ${fmt(state.budget.budget)} 크레딧을 써서 새 작업을 시작할 수 없습니다.`, label: '', run: null };
    box.hidden = !show; if (!show) return;
    $('notice-title').textContent = show.title; $('notice-text').textContent = show.text;
    action.hidden = !show.label; action.textContent = show.label; action.onclick = show.run;
  }

  function buildLine(row, fresh) {
    const line = el('div', `ln ${row.kind}${fresh ? ' rise' : ''}`); line.dataset.n = String(row.n);
    const text = el('span', 't' + (fresh && (row.kind === 'user' || (row.text.length <= 90 && !/[\r\n]/.test(row.text))) ? ' type' : ''));
    if (WHO[row.who]) text.append(el('span', `speaker ${row.who}`, WHO[row.who]));
    text.append(document.createTextNode(row.text));
    line.append(el('span', 'g', GLYPH[row.kind] || ''), text);
    if (row.detail) {
      const block = el('div', 'ld');
      for (const part of row.detail.split('\n')) block.append(el('span', part.startsWith('+ ') ? 'add' : part.startsWith('- ') ? 'del' : '', part || ' '));
      line.append(block);
    }
    const long = row.text.length > 420 || row.text.split('\n').length > 5;
    if (long) {
      const more = el('button', 'log-more'); more.type = 'button';
      const sync = () => { const open = expandAll || openLines.has(row.n); text.classList.toggle('clamp', !open); more.textContent = open ? '접기' : '더 보기'; more.setAttribute('aria-expanded', String(open)); more.hidden = expandAll; };
      more.addEventListener('click', () => { if (openLines.has(row.n)) openLines.delete(row.n); else openLines.add(row.n); sync(); });
      line.sync = sync; sync(); line.append(more);
    }
    return line;
  }
  const stageLabel = (id) => { const stage = state.stages.find((s) => s.id === id); return stage ? stageName(stage) : STAGE_NAME[id] || id; };
  let lastStageShown = null;
  function addLineNode(row, fresh) {
    const box = $('cli-lines');
    if (!selectedStage && row.stage !== lastStageShown) {
      const mark = el('div', 'ln stage-mark'); mark.append(el('span', 'g', ''), el('span', 't', stageLabel(row.stage))); box.append(mark);
    }
    lastStageShown = row.stage;
    box.append(buildLine(row, fresh));
  }
  function visibleLogs() { return selectedStage ? logs.filter((r) => r.stage === selectedStage) : logs; }
  function renderLogs() {
    $('cli-lines').replaceChildren(); lastStageShown = null; renderLive();
    const rows = visibleLogs();
    for (const row of rows) addLineNode(row, false);
    afterLogs(rows.length);
    scrollToLatest(true);
  }
  function appendLog(row) {
    if (selectedStage && row.stage !== selectedStage) { afterLogs(visibleLogs().length); return; }
    addLineNode(row, true);
    afterLogs(visibleLogs().length);
    if (follow) scrollToLatest(false);
  }
  // 모델이 지금 쓰고 있는 글과 파일(스트리밍). 호출이 끝나면 사라지고, 같은 내용이 로그 줄로 남는다.
  const LIVE_VERB = { write_file: '쓰는 중', edit_file: '고치는 중', read_file: '읽는 중', list_files: '폴더 보는 중', run_test: '시험 돌리는 중' };
  function renderLive() {
    const box = $('cli-live'); const live = state.live; const job = state.job;
    const show = live && job && job.status === 'running' && (!selectedStage || selectedStage === job.stage);
    box.replaceChildren();
    if (!show) return;
    const speaker = () => el('span', `speaker ${live.who}`, WHO[live.who] || '');
    if (live.quiet) {
      if (live.chars) { const line = el('div', 'ln tool'); const t = el('span', 't'); t.append(speaker(), document.createTextNode(`답을 쓰는 중 · ${fmt(live.chars)}자`)); line.append(el('span', 'g', '·'), t); box.append(line); }
    } else if (live.text) {
      const line = el('div', 'ln say'); const t = el('span', 't'); const caret = el('span', 'caret');
      t.append(speaker(), document.createTextNode((live.chars > live.text.length ? '… ' : '') + live.text), caret);
      line.append(el('span', 'g', GLYPH.say), t); box.append(line);
    }
    for (const tool of live.tools || []) {
      const line = el('div', 'ln tool'); const t = el('span', 't');
      t.append(speaker(), document.createTextNode(`${tool.name}${tool.path ? ' ' + tool.path : ''} … ${LIVE_VERB[tool.name] || '준비 중'}${tool.lines ? ` · ${fmt(tool.lines)}줄` : ''}`));
      line.append(el('span', 'g', GLYPH.tool), t);
      if (tool.tail) { const block = el('div', 'ld live'); for (const part of tool.tail.split('\n')) block.append(el('span', '', part || ' ')); line.append(block); }
      box.append(line);
    }
    if (follow) scrollToLatest(false);
  }
  const THINKING = { draft: '초안 모델이 작업하고 있어요', review: '검토 모델이 초안을 읽고 있어요', fix: '수정 모델이 짚인 항목을 고치고 있어요', gate: '0토큰 게이트가 결과물을 점검하고 있어요' };
  function renderThinking() {
    const job = state.job; const busy = job && job.status === 'running' && (!selectedStage || selectedStage === job.stage);
    const who = busy ? (state.agents.find((a) => a.working) || {}).id : null;
    $('cli-thinking').hidden = !who;
    if (who) { const sec = Math.floor((Date.now() - quietSince) / 1000); $('cli-thinking-text').textContent = (THINKING[who] || '진행 중이에요') + (sec >= 3 ? ` · ${sec < 60 ? sec + '초' : Math.floor(sec / 60) + '분 ' + (sec % 60) + '초'}` : ''); }
    return !!who;
  }
  function afterLogs(count) {
    const thinking = renderThinking();
    $('cli-empty').hidden = count > 0 || thinking;
    $('cli-empty').lastElementChild.textContent = selectedStage ? '이 단계의 로그가 아직 없어요.' : '요청을 적으면 만드는 방식과 예상 크레딧을 먼저 보여 드려요.';
    renderExamples(); renderFin();
    $('line-count').textContent = count ? `${count}줄` : '';
  }
  function scrollToLatest(force) {
    if (force) follow = true;
    if (expandAll) $('command-form').scrollIntoView({ block: 'end' });
    else { const box = $('cli-scroll'); box.scrollTop = box.scrollHeight; }
    $('to-latest').hidden = true;
  }
  function watchScroll() {
    const box = $('cli-scroll');
    const near = expandAll ? window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 48 : box.scrollHeight - box.scrollTop - box.clientHeight <= 32;
    follow = near; $('to-latest').hidden = near || !visibleLogs().length;
  }
  function setExpandAll(on) {
    expandAll = on;
    const button = $('expand-all'); button.textContent = on ? '[접기]' : '[전체 펼치기]'; button.setAttribute('aria-pressed', String(on));
    $('cli').classList.toggle('expanded', on); $('orchestra').classList.toggle('log-expanded', on);
    for (const line of $('cli-lines').children) if (line.sync) line.sync();
    scrollToLatest(true);
  }

  // ------------------------------------------------------------ 모드·초안 모델 카드 · 입력
  /** 한 줄짜리 고르기 묶음(라디오). 방향키로 옮기고, 고르면 다시 그린다. */
  function fillOptions(box, items, picked, onPick, build) {
    box.replaceChildren();
    const order = items.map((item) => item.id);
    const pick = (id, byPointer) => { if (byPointer || id !== picked) stopAuto(); onPick(id); renderRouteCard(); const now = box.querySelector('[aria-checked="true"]'); if (now) now.focus(); };
    for (const item of items) {
      const option = el('button', 'route-option'); option.type = 'button'; option.setAttribute('role', 'radio'); option.setAttribute('aria-checked', String(picked === item.id));
      option.tabIndex = picked === item.id ? 0 : -1;
      const name = el('span', 'route-name'); name.append(el('span', '', ROUTE_NAME[item.id] ? routeName(item) : item.name)); if (item.recommended) name.append(el('span', 'route-tag', '추천'));
      option.append(name, ...build(item));
      if (item.steps) option.title = item.steps.join(' → '); // 흐름 전체는 마우스를 올리면 보인다
      option.addEventListener('click', (event) => pick(item.id, event.detail > 0)); // 마우스로 누른 것만 "골랐다"로 본다(Enter 가 되풀이되어 들어온 누름은 같은 선택이면 무시)
      option.addEventListener('keydown', (event) => {
        const at = order.indexOf(item.id);
        if (['ArrowRight', 'ArrowDown'].includes(event.key)) { event.preventDefault(); pick(order[(at + 1) % order.length]); }
        if (['ArrowLeft', 'ArrowUp'].includes(event.key)) { event.preventDefault(); pick(order[(at + order.length - 1) % order.length]); }
      });
      box.append(option);
    }
  }
  function renderRouteCard() {
    const card = $('route-card'); const busy = jobBusy();
    card.hidden = !routeInfo || busy; if (card.hidden) return;
    const recMode = routeInfo.routes.find((r) => r.recommended); const recDraft = routeInfo.drafts.find((d) => d.recommended);
    $('route-reasons').textContent = `추천: ${routeName(recMode)}${routeName(recMode) === recMode.name ? '' : `(${recMode.name})`} · ${recDraft.name} — ${routeInfo.reasons.join(' ')}`;
    renderExamples();
    fillOptions($('route-options'), routeInfo.routes, routePick, (id) => { routePick = id; },
      (route) => [el('span', 'route-title', (ROUTE_NAME[route.id] || [])[1] || route.title), el('span', 'route-cost', `예상 약 ${fmt((route.estimatesTypical || route.estimates)[draftPick])} 크레딧`),
        ...(route.estimatesMax ? [el('span', 'route-steps', `적으면 ${fmt(route.estimates[draftPick])} · 많으면 ${fmt(route.estimatesMax[draftPick])}`)] : []), el('span', 'route-steps', route.note)]);
    fillOptions($('draft-options'), routeInfo.drafts, draftPick, (id) => { draftPick = id; },
      (draft) => [el('span', 'route-title', withEffort(draft.model, draft.effort)), el('span', 'route-steps', draft.hint)]);
    const picked = routeInfo.routes.find((r) => r.id === routePick);
    const short = picked && (picked.estimatesMax || picked.estimates)[draftPick] > state.budget.remaining; // 범위의 위쪽으로 본다
    $('route-start').disabled = sending;
    $('route-start').textContent = autoLeft > 0 ? `이대로 시작 (${autoLeft})` : '이대로 시작';
    $('route-start').classList.toggle('counting', autoLeft > 0);
    card.querySelector('.route-note').textContent = autoLeft > 0 ? `${autoLeft}초 뒤 추천대로 시작합니다. 직접 고르려면 선택지를 누르세요.` : short ? `예상 크레딧이 남은 예산(${fmt(state.budget.remaining)})보다 큽니다. 도중에 안전 중단될 수 있어요.` : '예상 크레딧은 어림값입니다. 초안이 나오면 실제 코드로 다시 잽니다.';
  }
  // 추천 자동 시작: 추천 카드가 뜬 뒤 10초 동안 아무것도 고르지 않으면 추천대로 시작한다.
  // 선택지를 골라 바꾸면(마우스로 누르거나 화살표로 옮기면) 멈추고, 그때부터는 [이대로 시작]을 눌러야 한다. 다른 키 입력이나 스크롤로는 멈추지 않는다.
  // 예상 크레딧이 남은 예산보다 크면 세지 않는다.
  const AUTO_START_SEC = 10;
  let autoLeft = 0; let autoTimer = null;
  function stopAuto() { if (autoTimer) clearInterval(autoTimer); autoTimer = null; autoLeft = 0; }
  function paintAuto() { // 선택지를 다시 그리지 않고 남은 초만 고친다(초점이 풀리지 않게)
    if ($('route-card').hidden || !routeInfo) return;
    $('route-start').textContent = autoLeft > 0 ? `이대로 시작 (${autoLeft})` : '이대로 시작';
    $('route-start').classList.toggle('counting', autoLeft > 0);
    $('route-card').querySelector('.route-note').textContent = autoLeft > 0 ? `${autoLeft}초 뒤 추천대로 시작합니다. 직접 고르려면 선택지를 누르세요.` : '자동 시작을 멈췄습니다. 고른 뒤 [이대로 시작]을 눌러 주세요.';
  }
  function startAuto() {
    stopAuto();
    const route = routeInfo && routeInfo.routes.find((r) => r.id === routePick);
    if (!route || (route.estimatesMax || route.estimates)[draftPick] > state.budget.remaining) return;
    autoLeft = AUTO_START_SEC;
    autoTimer = setInterval(() => {
      if (!routeInfo || sending || jobBusy()) { stopAuto(); return; }
      autoLeft -= 1;
      if (autoLeft > 0) { paintAuto(); return; }
      stopAuto(); routePick = routeInfo.recommended; draftPick = routeInfo.draft; startJob();
    }, 1000);
  }
  const jobBusy = () => !!state.job && state.job.status === 'running';
  function renderInput() {
    const input = $('oc-cmd'); const running = jobBusy();
    const blocked = !state.workspace.path || !state.key.present || ['missing', 'invalid_format', 'auth'].includes(state.key.state) || state.budget.blocked;
    input.disabled = running || blocked;
    input.placeholder = running ? '작업이 진행 중이에요. 끝나면 다음 요청을 받을게요'
      : !state.workspace.path ? '먼저 작업 폴더를 선택(설정)해 주세요'
      : blocked ? '위 안내를 먼저 해결해 주세요' : '만들거나 고칠 것을 적어 주세요 (Shift+Enter 줄바꿈)';
    $('send').disabled = input.disabled || sending;
    $('stop-job').hidden = !running;
  }
  function growInput() { const input = $('oc-cmd'); input.style.height = 'auto'; input.style.height = Math.min(160, input.scrollHeight) + 'px'; if (creditOpen) placeCreditPop(); }

  async function submitRequest() {
    const text = $('oc-cmd').value.trim();
    if (!text || sending || jobBusy()) return;
    if (!state.workspace.path) { openFolderModal(); return; }
    sending = true; renderInput();
    try {
      const data = await api('POST', '/api/route', { request: text });
      routeInfo = data.route; routePick = data.route.recommended; draftPick = data.route.draft; routeRequest = text; state.budget = data.budget;
      renderRouteCard(); renderCredit();
      startAuto(); renderRouteCard();
      say(`추천: ${routeName(routeInfo.routes.find((r) => r.recommended))}, ${routeInfo.drafts.find((d) => d.recommended).name}${autoLeft > 0 ? `. ${autoLeft}초 뒤 추천대로 시작합니다.` : ''}`);
      const picked = $('route-options').querySelector('[aria-checked="true"]'); if (picked) picked.focus();
    } catch (error) { notifyError(error); }
    finally { sending = false; renderInput(); renderRouteCard(); }
  }
  async function startJob() {
    if (!routeInfo || sending) return;
    stopAuto(); sending = true; renderRouteCard();
    try {
      oneShot($('command-form'), 'ripple');
      await api('POST', '/api/job', { request: routeRequest, mode: routePick, draft: draftPick });
      $('oc-cmd').value = ''; growInput(); routeInfo = null;
    } catch (error) { notifyError(error); }
    finally { sending = false; renderRouteCard(); renderInput(); }
  }
  function notifyError(error) {
    if (error.code === 'no_workspace' || error.code === 'workspace_too_big') { openFolderModal(error.message); return; }
    if (error.code === 'no_key') { openSettings(); $('key-msg').textContent = error.message; $('key-msg').className = 'modal-msg'; return; }
    if (view === 'plan') { planError = error.message; renderPlan(); say(error.message); return; }
    const row = { n: (logs.length ? logs[logs.length - 1].n : 0) + 0.001 * (Date.now() % 1000), stage: state.job ? state.job.stage : 'route', kind: 'fail', who: 'system', text: error.message };
    addLineNode(row, true); afterLogs(visibleLogs().length + 1); scrollToLatest(true); say(error.message);
  }

  // ------------------------------------------------------------ 오른쪽: 작업 폴더
  function renderResult() { const b = $('open-result'); b.disabled = !state.result.available; b.title = state.result.available ? `${state.result.entry} 을(를) 새 창으로 엽니다` : '아직 열 수 있는 결과물(index.html)이 없습니다'; if (!$('fin-card').hidden) $('fin-open').disabled = !state.result.available; }
  function renderTree() {
    const ws = state.workspace; const name = $('repo-name'); $('open-folder').disabled = !ws.path;
    name.textContent = ws.path ? ws.name : '설정되지 않음'; name.title = ws.path || ''; name.classList.toggle('unset', !ws.path);
    const tree = state.tree; const changes = tree.changes || {};
    const root = { children: new Map() };
    for (const file of tree.files) {
      const parts = file.split('/'); let parent = root; let full = '';
      parts.forEach((part, index) => { full += (full ? '/' : '') + part; if (!parent.children.has(part)) parent.children.set(part, { name: part, path: full, dir: index < parts.length - 1, children: new Map() }); parent = parent.children.get(part); });
    }
    const changed = Object.keys(changes); const seen = new Set();
    const box = $('file-tree'); const before = knownFiles;
    const makeNode = (item, key) => {
      const row = el('button', 'fr' + (item.dir ? ' dir' : '')); row.type = 'button'; row.title = item.path;
      const n = { key, row, top: row, mark: el('span', 'tree-mark') };
      if (item.dir) {
        n.chev = svgChevron('chev'); row.append(n.chev);
        n.kids = el('div', 'kids'); n.inner = el('div', 'kids-in'); n.kids.append(n.inner);
        n.top = el('div', 'fd'); n.top.append(row, n.kids);
        row.addEventListener('click', () => { openFolders.set(item.path, !openFolders.get(item.path)); renderTree(); });
      } else {
        row.addEventListener('click', () => { if (!n.deleted) openFile(item.path); });
        if (before && !before.has(item.path) && !item.deleted) row.classList.add('born');
      }
      row.append(el('span', 'tree-name', item.name), n.mark);
      return n;
    };
    const sync = (container, items, depth) => {
      items.forEach((item, index) => {
        const key = (item.dir ? 'd:' : item.deleted ? 'x:' : 'f:') + item.path;
        seen.add(key);
        let n = treeNodes.get(key);
        if (!n) { n = makeNode(item, key); treeNodes.set(key, n); }
        const change = item.deleted ? 'deleted' : changes[item.path];
        n.deleted = !!item.deleted;
        n.row.style.paddingLeft = (8 + depth * 16 + (item.dir ? 0 : 18)) + 'px';
        n.mark.className = 'tree-mark' + (change ? ' ' + change : ''); n.mark.textContent = { added: '새 파일', modified: '수정', deleted: '삭제' }[change] || '';
        if (item.dir) {
          if (!openFolders.has(item.path)) openFolders.set(item.path, depth === 0 && tree.files.length <= 60 ? true : changed.some((p) => p.startsWith(item.path + '/')));
          const open = !!openFolders.get(item.path);
          n.chev.classList.toggle('open', open); n.row.setAttribute('aria-expanded', String(open));
          n.kids.classList.toggle('open', open); n.kids.inert = !open;
          sync(n.inner, sorted(item), depth + 1);
        }
        if (container.children[index] !== n.top) container.insertBefore(n.top, container.children[index] || null);
      });
    };
    const sorted = (parent) => [...parent.children.values()].sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    const gone = Object.entries(changes).filter(([, change]) => change === 'deleted').map(([file]) => ({ name: file, path: file, dir: false, deleted: true }));
    const top = [...sorted(root), ...gone];
    sync(box, top, 0);
    for (const [key, n] of treeNodes) if (!seen.has(key)) { n.top.remove(); treeNodes.delete(key); }
    if (!box.classList.contains('ready')) { void box.offsetHeight; box.classList.add('ready'); } // 처음 그릴 때는 움직이지 않고 제자리에
    knownFiles = new Set(tree.files);
    const empty = $('tree-empty');
    empty.hidden = top.length > 0;
    empty.textContent = !ws.path ? '작업 폴더를 설정하면 파일이 여기에 보입니다.' : '빈 폴더입니다. 작업을 시작하면 만들어지는 파일이 여기에 보입니다.';
    if (tree.truncated) { empty.hidden = false; empty.textContent = '파일이 많아 일부만 보입니다.'; }
  }
  async function openFile(file) {
    try {
      const data = await api('GET', '/api/file?path=' + encodeURIComponent(file));
      $('file-title').textContent = data.path;
      const text = $('file-text'); const image = $('file-image');
      image.hidden = data.kind !== 'image' || !data.dataUrl; text.hidden = !image.hidden;
      if (!image.hidden) { image.src = data.dataUrl; image.alt = data.path; }
      else text.textContent = data.kind === 'text' ? data.text + (data.truncated ? '\n\n… (뒤는 생략)' : '') : data.kind === 'image' ? '이미지가 커서 여기서는 보여 주지 않습니다.' : '글 파일이 아니어서 보여 줄 수 없습니다.';
      $('file-modal').showModal();
    } catch (error) { say(error.message); }
  }

  // ------------------------------------------------------------ 창: 설정 · 작업 폴더
  function openSettings() { $('key-input').value = ''; $('key-msg').textContent = ''; renderKey(); if (!$('settings-modal').open) $('settings-modal').showModal(); $('key-input').focus(); }
  async function saveKey(event) {
    event.preventDefault();
    const msg = $('key-msg'); const value = $('key-input').value.trim();
    if (!value) { msg.className = 'modal-msg'; msg.textContent = '새 키를 입력해 주세요.'; return; }
    msg.className = 'modal-msg info'; msg.textContent = '저장하고 연결을 확인하고 있습니다…'; $('key-save').disabled = true;
    try {
      const data = await api('POST', '/api/key', { key: value });
      state.key = data.key; $('key-input').value = '';
      msg.className = 'modal-msg' + (data.ok ? ' good' : ''); msg.textContent = data.message;
      renderKey(); renderNotice(); renderInput();
    } catch (error) { msg.className = 'modal-msg'; msg.textContent = error.message; }
    finally { $('key-save').disabled = false; }
  }
  function openFolderModal(message) {
    const ws = state.workspace;
    $('folder-input').value = ws.path || '';
    const msg = $('folder-msg'); msg.className = 'modal-msg'; msg.textContent = typeof message === 'string' ? message : '';
    $('folder-force').hidden = true;
    const list = $('folder-recent-list'); list.replaceChildren();
    const recent = (ws.recent || []).filter((p) => p !== ws.path);
    $('folder-recent').hidden = !recent.length;
    for (const item of recent) { const b = el('button', 'recent-item', item); b.type = 'button'; b.addEventListener('click', () => { $('folder-input').value = item; $('folder-input').focus(); }); list.append(b); }
    if (!$('folder-modal').open) $('folder-modal').showModal();
    $('folder-input').focus(); $('folder-input').select();
  }
  async function saveFolder(force) {
    const msg = $('folder-msg'); const value = $('folder-input').value;
    msg.className = 'modal-msg info'; msg.textContent = force ? '작업을 중지하고 폴더를 바꾸고 있습니다…' : '폴더를 확인하고 있습니다…';
    $('folder-save').disabled = true; $('folder-force').disabled = true;
    try {
      const data = await api('POST', '/api/workspace', { path: value, force: !!force, epoch: undefined });
      $('folder-modal').close();
      applyState(data.state, true);
      helloCount = 0; connect();
      say(`작업 폴더를 바꿨습니다: ${data.path}`);
    } catch (error) {
      msg.className = 'modal-msg'; msg.textContent = error.message;
      $('folder-force').hidden = error.code !== 'busy';
    } finally { $('folder-save').disabled = false; $('folder-force').disabled = false; }
  }
  /** OrchestraAgent.exe 안에서는 프로그램이 직접 탐색기 창을 띄운다. 브라우저 창에서는 null(서버가 띄운다). */
  function hostPickFolder() {
    const host = window.chrome && window.chrome.webview;
    if (!host) return null;
    return new Promise((resolve, reject) => {
      const done = (event) => { const data = event.data; if (!data || data.type !== 'folder-picked') return; host.removeEventListener('message', done); if (data.error) reject(new Error(`폴더 선택 창을 열지 못했습니다. 경로를 직접 적어 주세요. (${data.error})`)); else resolve(data.path || ''); };
      host.addEventListener('message', done);
      host.postMessage({ type: 'pick-folder', start: $('folder-input').value.trim() });
    });
  }
  async function pickFolder() {
    const msg = $('folder-msg'); msg.className = 'modal-msg info'; msg.textContent = '폴더 선택 창을 열었습니다. 창이 뒤에 숨어 있으면 작업 표시줄을 확인해 주세요.';
    $('folder-pick').disabled = true;
    try { const hosted = hostPickFolder(); const picked = hosted ? await hosted : (await api('GET', '/api/workspace/pick')).path; if (picked) $('folder-input').value = picked; msg.textContent = ''; }
    catch (error) { msg.className = 'modal-msg'; msg.textContent = error.message; }
    finally { $('folder-pick').disabled = false; $('folder-input').focus(); }
  }

  // ------------------------------------------------------------ 한꺼번에 그리기
  function renderJob() { renderPrefs(); renderHero(); renderTimeline(); renderAgents(); renderLive(); afterLogs(visibleLogs().length); if (follow) scrollToLatest(false); renderCredit(); renderInput(); renderRouteCard(); renderResult(); renderNotice(); renderPlan(); }
  // 라이브 게이트 토글: 켜면 0토큰 게이트가 보이는 창에서 점검한다. 설정은 서버(data/prefs.json)에 남는다.
  let prefsBusy = false; let hostSent = ''; let hostSpread = null;
  /** 앱 창(exe) 안이면 창 테두리와 제목줄도 화면 색에 맞추라고 알린다(기획 탭이면 주황 바탕과 그 중심 자리도). 브라우저에서는 할 일이 없다. */
  function tellHost() {
    if (!state) return;
    const dark = !!(state.prefs && state.prefs.theme === 'dark'); const k = window.devicePixelRatio || 1; const p = tabPoint('plan');
    const message = { type: 'theme', theme: dark ? 'dark' : 'light', view, x: Math.round(p.x * k), y: Math.round(p.y * k), scale: k };
    const key = JSON.stringify(message); if (key === hostSent) return; hostSent = key;
    if (hostSpread) { message.spread = { x: Math.round(hostSpread.x * k), y: Math.round(hostSpread.y * k), r: Math.round(hostSpread.r * k) }; hostSpread = null; } // 창의 제목줄도 같은 원으로 퍼진다
    try { const host = window.chrome && window.chrome.webview; if (host) host.postMessage(message); } catch (_) { /* 브라우저 */ }
  }
  function renderPrefs() {
    const dark = !!(state.prefs && state.prefs.theme === 'dark');
    if (dark) document.documentElement.dataset.theme = 'dark'; else delete document.documentElement.dataset.theme;
    $('color-scheme').setAttribute('content', dark ? 'only dark' : 'only light');
    $('theme-toggle').setAttribute('aria-checked', dark ? 'true' : 'false');
    tellHost();
    const on = !!(state.prefs && state.prefs.liveGate); const b = $('live-gate');
    const locked = jobBusy();
    b.setAttribute('aria-checked', on ? 'true' : 'false'); b.disabled = prefsBusy || locked;
    b.title = locked ? `작업이 끝날 때까지 바꿀 수 없습니다(지금 ${on ? '켜짐: 보이는 창에서 점검' : '꺼짐: 보이지 않는 창에서 점검'}).` : on ? '켜짐: 0토큰 게이트가 보이는 브라우저 창에서 결과물을 눌러 보고 스크롤합니다. 모델은 부르지 않습니다. 누르면 보이지 않는 창에서 점검합니다.' : '꺼짐: 점검을 보이지 않는 창에서 합니다. 켜면 점검하는 모습을 브라우저 창으로 보여 줍니다(모델은 부르지 않습니다).';
  }
  function renderAll() { renderKey(); renderJob(); renderHistory(); renderTree(); renderLogs(); renderPrefs(); placeGround(); }

  // ------------------------------------------------------------ 기획 · 개발 탭 바꾸기
  function tabPoint(which) { const b = $(which === 'plan' ? 'tab-plan' : 'tab-dev').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }
  /** 기획 탭의 바탕은 기획 단추에서 퍼지는 그라데이션이다. 단추 자리와, 단계선이 맞출 상자 폭을 적어 둔다. */
  function placeGround() {
    const p = tabPoint('plan'); const base = oc.getBoundingClientRect();
    oc.style.setProperty('--tab-x', Math.round(p.x - base.left) + 'px'); oc.style.setProperty('--tab-y', Math.round(p.y - base.top) + 'px');
    const main = document.querySelector('main'); if (main.offsetWidth) oc.style.setProperty('--main-w', main.offsetWidth + 'px');
    tellHost();
  }
  function applyView(next) {
    view = next; oc.dataset.view = next;
    $('tab-plan').setAttribute('aria-pressed', String(next === 'plan')); $('tab-dev').setAttribute('aria-pressed', String(next === 'dev'));
    try { localStorage.setItem(VIEW_KEY, next); } catch (_) { /* 기억하지 못할 뿐이다 */ }
    if (next !== 'dev') setTeam(false);
    if (!state) return;
    if (creditOpen) setCreditOpen(false);
    renderHero(); renderPlan(); placeGround(); updateTeamHighlight();
    if (next === 'dev' && follow) scrollToLatest(false);
  }
  const SPREAD = 500; const RISE = 380; const STAGGER = 60;
  let riseTimer = null; let riseEnd = null;
  /**
   * 탭을 바꾼다. 누른 탭 단추에서 새 바탕이 원으로 퍼지고(기획으로 갈 때는 주황빛이 함께 번졌다 가라앉는다), 다 퍼지면 글자와 칸이 아래에서 차례로 올라온다.
   * 움직임을 줄이라는 설정이거나 지원하지 않는 브라우저면 바로 바꾼다. 돌려주는 값: 다 그려질 때까지 걸리는 시간(ms).
   */
  function setView(next, animate = true) {
    if (next === view) return 0;
    if (!animate || !document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) { applyView(next); return 0; }
    const from = tabPoint(next); const r = Math.hypot(Math.max(from.x, innerWidth - from.x), Math.max(from.y, innerHeight - from.y));
    const root = document.documentElement; const wash = $('view-wash');
    clearTimeout(riseTimer); clearTimeout(riseEnd); oc.classList.remove('rise-go'); wash.classList.remove('on'); wash.hidden = true;
    root.classList.add('theme-swap');
    hostSpread = { x: from.x, y: from.y, r };
    const swap = document.startViewTransition(() => {
      applyView(next); oc.classList.add('rise-pre'); hostSpread = null;
      if (next === 'plan') { wash.hidden = false; void wash.offsetWidth; wash.classList.add('on'); }
    });
    swap.ready.then(() => root.animate({ clipPath: [`circle(0px at ${from.x}px ${from.y}px)`, `circle(${r}px at ${from.x}px ${from.y}px)`] }, { duration: SPREAD, easing: 'cubic-bezier(.4,0,.2,1)', pseudoElement: '::view-transition-new(root)' })).catch(() => {});
    swap.finished.finally(() => root.classList.remove('theme-swap'));
    const total = RISE + STAGGER * 5;
    riseTimer = setTimeout(() => { oc.classList.remove('rise-pre'); oc.classList.add('rise-go'); riseEnd = setTimeout(() => { oc.classList.remove('rise-go'); wash.classList.remove('on'); wash.hidden = true; }, total + 80); }, Math.round(SPREAD * 0.9));
    return Math.round(SPREAD * 0.9) + total;
  }

  // ------------------------------------------------------------ 팀 서랍(넓은 화면): 왼쪽 끝에 커서가 닿으면 나오고, 벗어나면 들어간다. > 를 누르면 닫을 때까지 머문다.
  let teamOpen = false; let teamPinned = false; let teamTimer = null;
  const wideLayout = () => matchMedia('(min-width:900px) and (min-height:640px)').matches;
  const syncTeam = () => { $('team-panel').inert = wideLayout() && !teamOpen; };
  function setTeam(open) {
    clearTimeout(teamTimer); teamTimer = null;
    if (!open) teamPinned = false;
    if (teamOpen !== open) { teamOpen = open; oc.classList.toggle('team-on', open); $('team-open').setAttribute('aria-expanded', String(open)); }
    syncTeam();
    if (open && state) updateTeamHighlight();
  }
  const teamLater = (open, ms) => { clearTimeout(teamTimer); teamTimer = setTimeout(() => { teamTimer = null; setTeam(open); }, ms); };
  document.addEventListener('mousemove', (event) => {
    if (view !== 'dev' || !wideLayout() || tourOpen() || document.querySelector('dialog[open]')) return;
    const edge = event.clientX <= 40 && event.clientY > 64;
    if (!teamOpen) { if (edge) { if (!teamTimer) teamLater(true, 140); } else if (teamTimer) { clearTimeout(teamTimer); teamTimer = null; } return; }
    if (teamPinned) return;
    const box = $('team-panel').getBoundingClientRect();
    const near = event.clientX <= box.right + 16 && event.clientY >= box.top - 16 && event.clientY <= box.bottom + 16;
    if (edge || near) { clearTimeout(teamTimer); teamTimer = null; } else if (!teamTimer) teamLater(false, 320);
  });
  document.documentElement.addEventListener('mouseleave', () => { if (teamOpen && !teamPinned && !tourOpen()) teamLater(false, 320); else if (!teamOpen && teamTimer) { clearTimeout(teamTimer); teamTimer = null; } });
  $('team-open').addEventListener('click', () => { setTeam(true); teamPinned = true; $('team-close').focus({ preventScroll: true }); });
  $('team-close').addEventListener('click', () => { setTeam(false); $('team-open').focus({ preventScroll: true }); });

  // ------------------------------------------------------------ 기획 탭: 묻고 답하며 기획서 한 장으로 정리한다
  const ORDINAL = ['첫', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉', '열'];
  const COUNT = ['영', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉', '열'];
  const PLAN_STARTERS = [['동아리 모집', '우리 동아리 신입 모집 페이지를 만들고 싶어'], ['가게 소개', '우리 가게 메뉴와 위치를 알리는 사이트를 만들고 싶어'], ['나만의 도구', '혼자 쓰는 가계부를 만들고 싶어']];
  let planBusy = false; let planError = ''; let briefEditing = false; let planDrawn = ''; let planResetAsk = null; let ownDraft = '';
  const planNow = () => (state && state.plan) || { id: null, status: 'idle', turns: [], heard: [], asked: 0, cap: 7, brief: '', title: '', credits: 0, calls: 0, model: '' };
  const planWaiting = () => planBusy || planNow().status === 'thinking';
  const planBlocked = () => (!state.workspace.path ? '먼저 작업 폴더를 선택(설정)해 주세요'
    : !state.key.present || ['missing', 'invalid_format', 'auth'].includes(state.key.state) ? '오른쪽 위에서 API 키를 먼저 설정해 주세요'
    : state.budget.blocked ? '이번 달 크레딧을 모두 써서 이어갈 수 없어요' : '');
  function growPlan() { const input = $('plan-cmd'); input.style.height = 'auto'; input.style.height = Math.min(160, input.scrollHeight) + 'px'; }
  function planLine(cls, glyph, text) { const row = el('div', 'ln ' + cls); row.append(el('span', 'g', glyph), el('span', 't', text)); return row; }
  /** 보기 하나. index 가 -1 이면 "알아서 정해 줘"(글로 보낸다). 색이 딸린 질문이면 보기마다 색 조각을 붙인다. */
  function planOption(option, index, recommended, waiting, boxed) {
    const b = el('button', 'plan-opt' + (recommended ? ' rec' : '') + (index < 0 ? ' any' : '')); b.type = 'button'; b.disabled = waiting;
    if (boxed) { const sw = el('span', 'po-sw' + (option.color ? '' : ' q'), option.color ? '' : '?'); sw.setAttribute('aria-hidden', 'true'); if (option.color) sw.style.background = option.color; b.append(sw); }
    const copy = el('span', 'po-copy'); const name = el('span', 'po-name'); name.append(el('span', '', option.label)); if (recommended) name.append(el('span', 'po-tag', '추천'));
    copy.append(name); if (option.detail) copy.append(el('span', 'po-detail', option.detail));
    b.append(copy);
    b.addEventListener('click', () => planSend(index < 0 ? { text: option.label } : { option: index }));
    return b;
  }
  /** 보기 끝에 늘 붙는 직접 입력 칸. 보기 중에 맞는 것이 없으면 여기에 자기 말로 적어 보낸다. */
  function planOwn(waiting, boxed, wide) {
    const form = el('form', 'plan-opt own' + (wide ? ' wide' : '') + (waiting ? ' off' : ''));
    if (boxed) { const sw = el('span', 'po-sw q', '✎'); sw.setAttribute('aria-hidden', 'true'); form.append(sw); }
    const input = el('input', 'po-input'); input.type = 'text'; input.autocomplete = 'off'; input.placeholder = '직접 입력'; input.maxLength = 400; input.value = ownDraft; input.disabled = waiting;
    input.setAttribute('aria-label', '보기에 없는 답을 직접 입력');
    const go = el('button', 'po-go', '→'); go.type = 'submit'; go.setAttribute('aria-label', '직접 입력한 답 보내기'); go.disabled = waiting || !ownDraft.trim();
    input.addEventListener('input', () => { ownDraft = input.value; go.disabled = !ownDraft.trim(); });
    form.addEventListener('click', (event) => { if (event.target === form) input.focus(); });
    form.addEventListener('submit', (event) => { event.preventDefault(); const text = input.value.trim(); if (text) planSend({ text }); });
    form.append(input, go);
    return form;
  }
  /** 기획서 글(마크다운)을 제목 · 목록 · 문단으로만 가볍게 그린다. 맨 위 제목은 카드 머리에 따로 나온다. */
  function briefBody(text) {
    const box = el('div', 'brief-text'); let list = null; let titled = false;
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim().replace(/\*\*(.+?)\*\*/g, '$1');
      if (!line) { list = null; continue; }
      if (/^#\s/.test(line) && !titled) { titled = true; list = null; continue; }
      const heading = line.match(/^#{1,4}\s+(.*)$/); const item = line.match(/^[-*•]\s+(.*)$/);
      if (heading) { box.append(el('h3', '', heading[1])); list = null; }
      else if (item) { if (!list) { list = el('ul'); box.append(list); } list.append(el('li', '', item[1])); }
      else { box.append(el('p', '', line)); list = null; }
    }
    return box;
  }
  function briefCard(plan, waiting) {
    const card = el('section', 'brief-card'); card.id = 'brief-card'; card.setAttribute('aria-label', '기획서');
    card.append(el('div', 'brief-kicker', '기획서'), el('div', 'brief-title', plan.title || '정리한 기획'));
    const actions = el('div', 'brief-actions');
    const button = (cls, text, fn, off, title) => { const b = el('button', cls, text); b.type = 'button'; b.disabled = !!off; if (title) b.title = title; b.addEventListener('click', fn); actions.append(b); return b; };
    if (briefEditing) {
      const area = el('textarea', 'brief-edit'); area.value = plan.brief; area.spellcheck = false; area.setAttribute('aria-label', '기획서 고치기'); card.append(area);
      button('btn pri', '저장', () => saveBrief(area.value), waiting);
      button('btn', '취소', () => { briefEditing = false; renderPlan(); });
    } else {
      card.append(briefBody(plan.brief));
      const busy = jobBusy();
      button('btn pri', '이 기획으로 만들기 →', planBuild, waiting || busy, busy ? '개발 탭의 작업이 끝나면 넘길 수 있어요' : '개발 탭으로 넘어가 이 기획서대로 만들기 시작합니다');
      button('btn', '직접 고치기', () => { briefEditing = true; renderPlan(); const area = $('plan-lines').querySelector('.brief-edit'); if (area) area.focus(); }, waiting);
      button('ghost', '[더 물어봐 줘]', () => planSend({ action: 'more' }), waiting, '질문을 두 번 더 받고 기획서를 다듬습니다');
    }
    card.append(actions);
    return card;
  }
  function renderPlan() {
    if (!state) return;
    const plan = planNow(); const waiting = planWaiting(); const blocked = planBlocked();
    const asking = plan.status === 'asking'; const total = Math.max(plan.cap, plan.asked); const filled = asking ? plan.asked - 1 : plan.asked;
    // 질문 횟수: 답한 것은 채운 점, 지금 질문은 고리, 남은 것은 빈 점
    const dots = $('plan-dots');
    while (dots.children.length < total) dots.append(el('i'));
    while (dots.children.length > total) dots.lastChild.remove();
    [...dots.children].forEach((dot, i) => { dot.className = i < filled ? 'done' : asking && i === plan.asked - 1 ? 'now' : ''; });
    $('plan-count-now').textContent = plan.status === 'brief' ? '기획서가 나왔어요' : asking ? `${ORDINAL[plan.asked - 1] || plan.asked} 번째 질문` : waiting ? '생각하는 중' : '';
    $('plan-count-rest').textContent = plan.status === 'brief' ? (plan.asked ? `질문 ${COUNT[plan.asked] || plan.asked} 번으로 정리했습니다` : '묻지 않고 바로 정리했습니다')
      : `많아야 ${COUNT[plan.cap] || plan.cap} 번 묻고, 충분하면 그 전에 기획서로 정리합니다`;
    $('plan-model').textContent = plan.model ? `기획 모델 ${plan.model}` : '';

    const lastTurn = plan.turns[plan.turns.length - 1];
    const drawn = JSON.stringify([plan.id, plan.turns.length, plan.status, plan.brief, briefEditing, waiting, jobBusy()]);
    if (drawn !== planDrawn) {
      planDrawn = drawn;
      const nodes = [];
      if (!plan.turns.length) {
        nodes.push(el('p', 'plan-intro', '만들고 싶은 것을 편하게 적어 주세요. 몇 가지를 여쭤본 뒤, 그대로 만들 수 있는 기획서 한 장으로 정리해 드려요.'));
        const box = el('div', 'examples'); const list = el('div', 'examples-list');
        for (const [name, text] of PLAN_STARTERS) {
          const b = el('button', 'example'); b.type = 'button'; b.append(el('b', '', name), el('span', '', text));
          b.addEventListener('click', () => { const input = $('plan-cmd'); input.value = text; growPlan(); if (!input.disabled) input.focus(); });
          list.append(b);
        }
        box.append(el('div', 'examples-title', '이렇게 시작해 보세요'), list); nodes.push(box);
      }
      const lastBrief = plan.turns.map((turn) => turn.kind).lastIndexOf('brief');
      plan.turns.forEach((turn, index) => {
        if (turn.who === 'user') { nodes.push(planLine('user', '›', turn.text)); return; }
        if (turn.say) nodes.push(planLine('say', '✻', turn.say));
        if (turn.kind === 'question') {
          const row = planLine('say plan-q', '✻', turn.question);
          if (turn.why) row.append(el('div', 'plan-why', turn.why));
          if (turn === lastTurn && asking && turn.options && turn.options.length) {
            const opts = el('div', 'plan-opts'); const boxed = turn.options.some((option) => option.color);
            turn.options.forEach((option, i) => opts.append(planOption(option, i, i === turn.recommended, waiting, boxed)));
            opts.append(planOption({ label: '알아서 정해 줘', detail: turn.recommended >= 0 ? '추천안으로 정하고 넘어갑니다' : '알맞게 정하고 넘어갑니다' }, -1, false, waiting, boxed));
            opts.append(planOwn(waiting, boxed, turn.options.length % 2 === 1)); // 앞의 카드가 짝수 개면 한 줄을 다 쓴다
            row.append(opts);
          }
          nodes.push(row);
        } else if (index === lastBrief && plan.brief) nodes.push(briefCard(plan, waiting));
        else if (!turn.say) nodes.push(planLine('meta', '', '기획서를 정리했어요. 고친 판은 아래에 있습니다.'));
      });
      $('plan-lines').replaceChildren(...nodes);
      requestAnimationFrame(() => { const scroll = $('plan-scroll'); scroll.scrollTop = scroll.scrollHeight; });
    }
    const input = $('plan-cmd');
    input.disabled = waiting || !!blocked;
    input.placeholder = blocked || (waiting ? '답을 기다리고 있어요' : plan.status === 'brief' ? '고치고 싶은 곳이 있으면 적어 주세요'
      : asking ? (lastTurn && lastTurn.options && lastTurn.options.length ? '보기를 고르거나 직접 적어 주세요' : '답을 적어 주세요')
      : '무엇을 만들고 싶은지 편하게 적어 주세요 (Shift+Enter 줄바꿈)');
    $('plan-send').disabled = input.disabled;
    $('plan-enough').hidden = !asking; $('plan-enough').disabled = waiting;
    $('plan-thinking').hidden = !waiting;
    $('plan-error').hidden = !planError; $('plan-error-text').textContent = planError;
    $('plan-reset').hidden = !plan.turns.length; $('plan-reset').textContent = planResetAsk ? '[한 번 더 누르면 지웁니다]' : '[처음부터]';
    $('plan-view-brief').hidden = !plan.brief;
    const heard = $('heard'); const heardKey = JSON.stringify(plan.heard || []);
    if (heard.dataset.drawn !== heardKey) {
      heard.dataset.drawn = heardKey;
      heard.replaceChildren(...((plan.heard || []).length ? plan.heard.map((line) => el('div', 'heard-row', line)) : [el('div', 'heard-empty', '이야기를 나누면 알게 된 것이 여기에 한 줄씩 쌓여요.')]));
    }
  }
  /** 말 한마디(또는 누른 보기 · 단추)를 보낸다. 답이 "만들라"는 뜻이면 바로 개발 탭으로 넘긴다. */
  async function planSend(input, typed) {
    if (!state || planWaiting()) return;
    if (!state.workspace.path) { openFolderModal(); return; }
    const box = $('plan-cmd'); const kept = box.value;
    planBusy = true; planError = '';
    if (typed) { box.value = ''; growPlan(); }
    renderPlan();
    try {
      const data = await api('POST', '/api/plan/say', input);
      state.plan = data.plan; if (data.budget) state.budget = data.budget; planBusy = false; ownDraft = ''; renderPlan(); renderHero(); renderCredit();
      if (data.handoff) await planBuild();
      else if (!box.disabled && view === 'plan') box.focus({ preventScroll: true });
    } catch (error) {
      planBusy = false;
      if (typed && !box.value) { box.value = kept; growPlan(); } // 보내지 못한 말은 입력칸에 돌려놓는다
      if (error.code !== 'stale') notifyError(error);
      renderPlan();
    }
  }
  async function saveBrief(text) {
    try { const data = await api('POST', '/api/plan/brief', { brief: text }); state.plan = data.plan; briefEditing = false; planError = ''; renderPlan(); renderHero(); }
    catch (error) { notifyError(error); }
  }
  /** 기획서를 개발 탭으로 넘긴다: 탭을 바꾸고, 기획서를 요청으로 넣어 평소처럼 만드는 방식을 고르는 카드부터 띄운다. */
  async function planBuild() {
    if (planWaiting()) return;
    planBusy = true; planError = ''; renderPlan();
    try {
      const data = await api('POST', '/api/plan/build');
      state.plan = data.plan; planBusy = false; renderPlan();
      const wait = setView('dev');
      const input = $('oc-cmd'); input.value = data.request; input.style.height = ''; input.scrollTop = 0; // 기획서 전체가 들어가지만 입력칸은 첫 줄만 보인다
      setTimeout(submitRequest, wait);
    } catch (error) { planBusy = false; notifyError(error); renderPlan(); }
  }
  $('plan-form').addEventListener('submit', (event) => { event.preventDefault(); const text = $('plan-cmd').value.trim(); if (text) planSend({ text }, true); });
  $('plan-cmd').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('plan-form').requestSubmit(); } });
  $('plan-cmd').addEventListener('input', growPlan);
  $('plan-enough').addEventListener('click', () => planSend({ action: 'build' }));
  $('plan-view-brief').addEventListener('click', () => { const card = $('brief-card'); if (card) card.scrollIntoView({ block: 'start', behavior: 'smooth' }); });
  $('plan-reset').addEventListener('click', async () => {
    if (!planResetAsk) { planResetAsk = setTimeout(() => { planResetAsk = null; renderPlan(); }, 4000); renderPlan(); return; } // 대화가 지워지므로 한 번 더 눌러야 한다
    clearTimeout(planResetAsk); planResetAsk = null;
    try { const data = await api('POST', '/api/plan/reset'); state.plan = data.plan; if (data.budget) state.budget = data.budget; planBusy = false; planError = ''; briefEditing = false; renderPlan(); renderHero(); renderCredit(); $('plan-cmd').focus(); }
    catch (error) { notifyError(error); }
  });
  $('tab-plan').addEventListener('click', () => setView('plan'));
  $('tab-dev').addEventListener('click', () => setView('dev'));
  window.addEventListener('resize', () => { placeGround(); syncTeam(); });
  new ResizeObserver(placeGround).observe(document.querySelector('main'));
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(placeGround).catch(() => {});

  // ------------------------------------------------------------ 이벤트 연결
  $('command-form').addEventListener('submit', (event) => { event.preventDefault(); submitRequest(); });
  $('oc-cmd').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submitRequest(); } });
  $('oc-cmd').addEventListener('input', () => { growInput(); if (routeInfo && $('oc-cmd').value.trim() !== routeRequest) { stopAuto(); routeInfo = null; renderRouteCard(); } });
  $('route-cancel').addEventListener('click', () => { stopAuto(); routeInfo = null; renderRouteCard(); $('oc-cmd').focus(); });
  $('route-start').addEventListener('click', startJob);
  $('fin-open').addEventListener('click', () => $('open-result').click());
  $('fin-more').addEventListener('click', () => { const input = $('oc-cmd'); if (!input.disabled) input.focus(); });
  $('fin-report').addEventListener('click', () => openFile('.orchestra/report.md'));
  $('fin-shot').addEventListener('click', () => openFile('.orchestra/review-board.jpg'));
  $('fin-undo-cancel').addEventListener('click', () => { undoAsk = false; renderFin(); $('fin-undo').focus(); });
  $('fin-undo').addEventListener('click', async () => {
    if (!undoAsk) { undoAsk = true; renderFin(); say('이번 작업이 바꾼 파일을 작업 전으로 되돌립니다. 한 번 더 누르면 되돌려요.'); return; }
    undoBusy = true; renderFin();
    try { await api('POST', '/api/job/undo', {}); say('작업 전 상태로 되돌렸어요.'); }
    catch (error) { notifyError(error); }
    finally { undoBusy = false; undoAsk = false; renderFin(); }
  });
  $('stop-job').addEventListener('click', async () => { try { await api('POST', '/api/job/stop'); } catch (error) { notifyError(error); } });
  $('expand-all').addEventListener('click', () => setExpandAll(!expandAll));
  $('to-latest').addEventListener('click', () => scrollToLatest(true));
  $('cli-scroll').addEventListener('scroll', watchScroll, { passive: true });
  window.addEventListener('scroll', () => { if (expandAll) watchScroll(); }, { passive: true });
  $('credit-btn').addEventListener('click', () => setCreditOpen(!creditOpen));
  $('plan-credit-btn').addEventListener('click', () => setCreditOpen(!creditOpen));
  $('credit-refresh').addEventListener('click', () => refreshLiveCredit(true));
  document.addEventListener('pointerdown', (event) => { if (creditOpen && !$('credit-pop').contains(event.target) && !creditBtns().some((btn) => btn.contains(event.target))) setCreditOpen(false); });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && teamOpen && !creditOpen && !tourOpen() && !document.querySelector('dialog[open]')) { setTeam(false); $('team-open').focus({ preventScroll: true }); } });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && creditOpen && !document.querySelector('dialog[open]')) { setCreditOpen(false); creditHost().btn.focus(); } });
  $('open-settings').addEventListener('click', openSettings);
  $('settings-form').addEventListener('submit', saveKey);
  $('settings-close').addEventListener('click', () => $('settings-modal').close());
  $('change-folder').addEventListener('click', () => openFolderModal());
  $('open-folder').addEventListener('click', async () => { try { await api('POST', '/api/workspace/open'); } catch (error) { notifyError(error); } });
  $('folder-form').addEventListener('submit', (event) => { event.preventDefault(); saveFolder(false); });
  $('folder-force').addEventListener('click', () => saveFolder(true));
  $('folder-pick').addEventListener('click', pickFolder);
  $('folder-close').addEventListener('click', () => $('folder-modal').close());
  $('file-close').addEventListener('click', () => $('file-modal').close());
  /** 화면 색을 바꾸는 순간의 움직임: 새 색이 스위치 자리에서 원으로 퍼져 나간다. 움직임을 줄이라는 설정이거나 지원하지 않는 브라우저면 바로 바꾼다. */
  function themeSwap(apply) {
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) { apply(); return; }
    const box = $('theme-toggle').querySelector('.live-track').getBoundingClientRect();
    const x = box.left + box.width / 2; const y = box.top + box.height / 2;
    const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const root = document.documentElement;
    root.classList.add('theme-swap');
    const swap = document.startViewTransition(apply);
    swap.ready.then(() => root.animate({ clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] }, { duration: 520, easing: 'cubic-bezier(.4,0,.2,1)', pseudoElement: '::view-transition-new(root)' })).catch(() => {});
    swap.finished.finally(() => root.classList.remove('theme-swap'));
  }
  // 다크 모드 토글: 누른 즉시 바꾸고, 저장에 실패하면 되돌린다
  $('theme-toggle').addEventListener('click', async () => {
    const before = state.prefs || {}; const theme = before.theme === 'dark' ? 'light' : 'dark';
    themeSwap(() => { state.prefs = { ...before, theme }; renderPrefs(); });
    try { const data = await api('POST', '/api/prefs', { theme }); state.prefs = data.prefs; }
    catch (error) { state.prefs = before; notifyError(error); }
    finally { renderPrefs(); }
  });
  $('live-gate').addEventListener('click', async () => {
    if (prefsBusy) return;
    prefsBusy = true; renderPrefs();
    try { const data = await api('POST', '/api/prefs', { liveGate: !(state.prefs && state.prefs.liveGate) }); state.prefs = data.prefs; }
    catch (error) { notifyError(error); }
    finally { prefsBusy = false; renderPrefs(); }
  });
  $('open-result').addEventListener('click', async () => {
    try { const data = await api('POST', '/api/result/open'); window.open(data.url, '_blank', 'noopener'); }
    catch (error) { notifyError(error); }
  });

  // ------------------------------------------------------------ 둘러보기(처음 실행)
  // 화면을 덮고 한 군데씩 밝혀 가며 설명한다. 끝내거나 건너뛰면 서버(data/prefs.json)에 적어 다음부터는 띄우지 않는다.
  const TOUR = [
    { target: null, title: 'Orchestra 에 오신 걸 환영해요', text: '기획 탭에서 무엇을 만들지 AI와 함께 정하면, 개발 탭에서 여러 AI 모델이 역할을 나눠 만들고 스스로 점검한 뒤 결과를 열어 드려요.', tip: '1분이면 둘러볼 수 있어요. ← → 키로 넘기고, Esc 로 건너뜁니다.' },
    { target: '#open-settings', title: '팩트챗 API 키 연결', text: '여기를 눌러 발급받은 팩트챗 API 키를 넣어 주세요. 처음 한 번만 하면 됩니다.', tip: '연결되면 파란 점과 함께 "연결됨"으로 바뀌어요.' },
    { target: '.folder', title: '작업 폴더 고르기', text: '결과물이 만들어질 폴더예요. 에이전트는 이 폴더 안에서만 파일을 읽고 씁니다.', tip: '새로 만들 때는 빈 폴더를, 고칠 때는 기존 폴더를 고르세요.' },
    { target: '#view-tabs', view: 'plan', title: '기획에서 정하고, 개발에서 만들어요', text: '기획 탭에서는 AI가 몇 가지를 물어보며 무엇을 만들지 함께 정리해요. 기획서가 나오면 단추 하나로 개발 탭에 넘어가 바로 만들기 시작합니다.', tip: '무엇을 만들지 이미 분명하면 개발 탭에 바로 적어도 돼요.' },
    { target: '#plan-form', view: 'plan', title: '만들고 싶은 것을 편하게 적기', text: '예: "우리 동아리 소개 페이지 만들고 싶어". 많아야 일곱 번 묻고, 충분하면 그 전에 기획서 한 장으로 정리해요.', tip: '보기를 누르거나 직접 적어 답하면 됩니다. 언제든 [이 정도면 됐어요 · 만들기]로 끝낼 수 있어요.' },
    { target: '#command-form', view: 'dev', title: '개발 탭에 바로 적기', text: '기획서가 넘어오거나 직접 요청을 적으면, 어떤 방식으로 만들지와 예상 크레딧을 먼저 보여 드려요.', tip: '무엇을 적을지 모르겠으면 빈 화면의 예시를 눌러 보세요. 10초 동안 고르지 않으면 추천대로 시작합니다.' },
    { target: '.team-panel', view: 'dev', team: true, title: '팀이 나눠서 일해요', text: '"만들기"가 만들고, "자동 점검"이 단추를 하나하나 눌러 보며 확인하고, 문제가 있으면 "고치기"가 고칩니다. 큰 작업은 "검토"가 한 번 더 봐요.', tip: '화면 왼쪽 끝의 > 에 커서를 가져가면 팀이 나와요. 어느 단계인지는 위쪽 줄에 늘 표시돼요.' },
    { target: '#live-gate', view: 'dev', title: '라이브 게이트', text: '켜 두면 점검하는 브라우저 창이 화면 앞에 떠서, 커서가 결과물을 눌러 보는 모습을 직접 볼 수 있어요.', tip: '끄면 보이지 않는 창에서 조용히 점검합니다. 작업 중에는 바꿀 수 없어요.' },
    { target: '.side', view: 'dev', title: '끝나면 결과가 바로 열려요', text: '만든 파일은 작업 폴더에 쌓이고, 결과물은 자동으로 열립니다. [결과물 열기]로 언제든 다시 볼 수 있어요.', tip: '마음에 안 들면 결과 카드의 [되돌리기]로 작업 전으로 돌아갈 수 있어요. 끝낸 작업은 "지난 작업"에 남습니다.' },
  ];
  let tourAt = -1; let tourBack = null; let tourView = null;
  const tourOpen = () => tourAt >= 0;
  function tourEndLabel() { return !state.key.present ? 'API 키 넣기' : !state.workspace.path ? '작업 폴더 고르기' : '시작하기'; }
  function placeTour() {
    if (!tourOpen()) return;
    const step = TOUR[tourAt]; const hole = $('tour-hole'); const card = $('tour-card');
    const vw = window.innerWidth; const vh = window.innerHeight; const pad = 16; const gap = 14;
    const cw = card.offsetWidth; const ch = card.offsetHeight;
    const node = step.target ? document.querySelector(step.target) : null;
    // 팀 서랍은 밀려 나오는 중이면 화면 밖 자리가 재어진다. 다 나온 뒤의 자리(움직임을 뺀 자리)로 잰다
    const settled = node && step.team && getComputedStyle(node).position === 'fixed';
    const rect = node ? node.getBoundingClientRect() : null; // 세로는 움직이지 않으니 잰 그대로, 가로만 다 나온 자리로
    const box = !node ? null : settled ? { left: node.offsetLeft, top: rect.top, right: node.offsetLeft + node.offsetWidth, bottom: rect.bottom, width: node.offsetWidth, height: rect.height } : rect;
    if (!box || box.width < 1 || box.height < 1) { // 가리킬 곳이 없으면 가운데에 설명만
      hole.classList.add('none');
      hole.style.left = (vw / 2) + 'px'; hole.style.top = (vh / 2) + 'px'; hole.style.width = '0px'; hole.style.height = '0px';
      card.style.left = Math.max(pad, (vw - cw) / 2) + 'px'; card.style.top = Math.max(pad, (vh - ch) / 2) + 'px';
      return;
    }
    const m = 8; // 밝히는 자리를 조금 넉넉하게
    const x = Math.max(4, box.left - m); const y = Math.max(4, box.top - m);
    const w = Math.min(vw - 4, box.right + m) - x; const h = Math.min(vh - 4, box.bottom + m) - y;
    hole.classList.remove('none');
    hole.style.left = x + 'px'; hole.style.top = y + 'px'; hole.style.width = w + 'px'; hole.style.height = h + 'px';
    // 설명 카드는 아래 → 위 → 오른쪽 → 왼쪽 순으로, 들어갈 자리가 있는 쪽에 둔다
    const fits = { below: vh - (y + h) - gap - pad >= ch, above: y - gap - pad >= ch, right: vw - (x + w) - gap - pad >= cw, left: x - gap - pad >= cw };
    const tall = h > vh * 0.5; // 세로로 긴 칸은 옆에 붙인다
    const order = tall ? ['left', 'right', 'below', 'above'] : ['below', 'above', 'left', 'right'];
    const side = order.find((name) => fits[name]) || 'inside';
    const clampX = (v) => Math.min(vw - cw - pad, Math.max(pad, v)); const clampY = (v) => Math.min(vh - ch - pad, Math.max(pad, v));
    let cx; let cy;
    if (side === 'below') { cx = clampX(x + w / 2 - cw / 2); cy = y + h + gap; }
    else if (side === 'above') { cx = clampX(x + w / 2 - cw / 2); cy = y - gap - ch; }
    else if (side === 'right') { cx = x + w + gap; cy = clampY(y + Math.min(h, 240) / 2 - ch / 2); }
    else if (side === 'left') { cx = x - gap - cw; cy = clampY(y + Math.min(h, 240) / 2 - ch / 2); }
    else { cx = clampX(x + w - cw - gap); cy = clampY(y + h - ch - gap); }
    card.style.left = cx + 'px'; card.style.top = cy + 'px';
  }
  function showTourStep(index) {
    tourAt = Math.min(TOUR.length - 1, Math.max(0, index));
    const step = TOUR[tourAt]; const last = tourAt === TOUR.length - 1; const card = $('tour-card');
    $('tour-step').textContent = tourAt === 0 ? '둘러보기' : `${tourAt} / ${TOUR.length - 1}`;
    $('tour-title').textContent = step.title; $('tour-text').textContent = step.text;
    $('tour-tip').textContent = step.tip || ''; $('tour-tip').hidden = !step.tip;
    $('tour-prev').hidden = tourAt === 0; $('tour-skip').hidden = last;
    $('tour-next').textContent = tourAt === 0 ? '둘러보기 시작' : last ? tourEndLabel() : '다음';
    const dots = $('tour-dots'); dots.replaceChildren();
    for (let i = 0; i < TOUR.length; i++) dots.append(el('i', i === tourAt ? 'on' : ''));
    card.classList.remove('swap'); void card.offsetWidth; card.classList.add('swap');
    if (step.view && step.view !== view) applyView(step.view); // 설명하는 탭을 보여 준다(움직임 없이)
    if (!!step.team !== teamOpen) { setTeam(!!step.team); teamPinned = !!step.team; setTimeout(placeTour, 560); } // 서랍이 다 나온 뒤에 자리를 다시 잰다
    const node = step.target ? document.querySelector(step.target) : null;
    if (node && node.scrollIntoView && window.innerWidth < 900) node.scrollIntoView({ block: 'center' });
    placeTour();
    $('tour-next').focus({ preventScroll: true });
    say(`둘러보기 ${tourAt + 1}/${TOUR.length}: ${step.title}. ${step.text}`);
  }
  function startTour() {
    if (tourOpen()) return;
    for (const id of ['settings-modal', 'folder-modal', 'file-modal']) if ($(id).open) $(id).close();
    if (creditOpen) setCreditOpen(false);
    tourBack = document.activeElement; tourView = view;
    document.querySelector('.shell').inert = true;
    $('tour').hidden = false;
    showTourStep(0);
  }
  /** done 이 참이면 끝까지 본 것: 다음에 할 일(키 → 폴더 → 입력)로 바로 이어 준다. */
  function endTour(done) {
    if (!tourOpen()) return;
    tourAt = -1; $('tour').hidden = true;
    setTeam(false); if (tourView && tourView !== view) applyView(tourView);
    tourView = null;
    document.querySelector('.shell').inert = false;
    const first = !(state.prefs && state.prefs.onboarded);
    if (first) { state.prefs = { ...(state.prefs || {}), onboarded: true }; api('POST', '/api/prefs', { onboarded: true }).then((data) => { state.prefs = data.prefs; renderPrefs(); }).catch(() => { /* 못 적었으면 다음에 한 번 더 뜰 뿐이다 */ }); }
    if (!state.key.present && (done || first)) openSettings();
    else if (done && !state.workspace.path) openFolderModal();
    else if (done) $(view === 'plan' ? 'plan-cmd' : 'oc-cmd').focus();
    else if (tourBack && tourBack.focus) tourBack.focus();
    tourBack = null;
  }
  $('tour-next').addEventListener('click', () => { if (tourAt === TOUR.length - 1) endTour(true); else showTourStep(tourAt + 1); });
  $('tour-prev').addEventListener('click', () => showTourStep(tourAt - 1));
  $('tour-skip').addEventListener('click', () => endTour(false));
  $('open-tour').addEventListener('click', startTour);
  $('tour').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); endTour(false); }
    else if (event.key === 'ArrowRight' && tourAt < TOUR.length - 1) { event.preventDefault(); showTourStep(tourAt + 1); }
    else if (event.key === 'ArrowLeft' && tourAt > 0) { event.preventDefault(); showTourStep(tourAt - 1); }
    else if (event.key === 'Tab') { // 설명 카드 안에서만 돈다
      const items = [...$('tour-card').querySelectorAll('button')].filter((b) => !b.hidden);
      const at = items.indexOf(document.activeElement);
      event.preventDefault(); items[(at + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
    }
  });
  window.addEventListener('resize', placeTour);

  let tick = 0;
  setInterval(() => { if (!state) return; if (!$('cli-thinking').hidden) renderThinking(); if (jobBusy()) renderHero(); if (++tick % 60 === 0) renderHistory(); }, 1000);
  // 처음 켰을 때는 둘러보기부터, 그다음 API 키가 없으면 키를 넣는 창을 띄운다(둘 다 이미 했으면 띄우지 않는다)
  reload(true).then(() => { applyView(viewKept ? view : jobBusy() || state.job || (state.history || []).length ? 'dev' : 'plan'); lastJobStatus = state.job ? state.job.status : null; connect(); watchCreditMoments(); if (!(state.prefs && state.prefs.onboarded)) startTour(); else if (!state.key.present) openSettings(); }).catch((error) => { $('hero-title').textContent = '서버에 연결하지 못했어요'; $('hero-sub').lastElementChild.textContent = error.message; });
})();
