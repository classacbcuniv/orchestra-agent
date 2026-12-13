// 0토큰 회귀 게이트. 모델을 부르지 않고 실제 Chrome/Edge(1440×900)로 결과물을 열어 본다.
//  1) 화면마다 갈무리 + 넘침·잘림·초점 점검 (web-probe)
//  2) 전수 클릭: 보이는 조작 요소를 하나씩 눌러 예외·무반응을 적는다
//  3) 창(모달)과 폼: 칸을 채운 뒤 단추마다 눌러 예외를 적는다
//  4) 갈무리를 review-board.jpg 한 장으로 모은다
// 판정: 예외·콘솔 오류 0건이면 통과. 넘침·잘림·초점·무반응은 리포트에 적기만 한다.
// 웹 화면이 없는 결과물은 CLI 게이트로 본다: 샘플 입력으로 두 번 실행해 예외와 재실행 불일치를 센다.
// 결과물의 id·클래스·업무 규칙을 모른 채, 화면에 보이는 것만으로 돈다.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findBrowser, launchBrowser, sleep } from './cdp.mjs';
import { buildReviewBoard, captureShot, captureView, describeMeasure, focusWalk, measurePage, runSteps, serveFolder, shotPlace } from './web-probe.mjs';

// 새 문서마다 먼저 도는 갈고리: 부수 효과(알림·인쇄·새 창·내려받기)를 막아 세고, 조작 요소·창·화면 전환을 찾는 함수를 심는다.
const HOOK = `(() => {
  const fx = (window.__fx = { alert: 0, confirm: 0, prompt: 0, print: 0, open: 0, download: 0, last: '' });
  window.alert = (m) => { fx.alert++; fx.last = String(m).slice(0, 160); };
  window.confirm = (m) => { fx.confirm++; fx.last = String(m).slice(0, 160); return true; };
  window.prompt = (m, d) => { fx.prompt++; return d || '테스트'; };
  window.print = () => { fx.print++; };
  window.open = () => { fx.open++; return { document: { write() {}, writeln() {}, close() {}, open() {}, body: {}, head: {} }, focus() {}, close() {}, print() {}, addEventListener() {}, location: {} }; };
  document.addEventListener('click', (e) => { const a = e.target && e.target.closest && e.target.closest('a[download]'); if (a) { fx.download++; e.preventDefault(); } }, true);
  const ac = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (this.hasAttribute('download')) { fx.download++; return; } return ac.call(this); };
  try { if (navigator.clipboard) navigator.clipboard.writeText = async () => {}; } catch {}

  const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const usable = (el) => vis(el) && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true';
  const SEL = 'button, a[href], input, select, textarea, summary, [role=button], [role=tab], [role=switch], [role=checkbox], [role=radio], [role=option], [role=menuitem], [tabindex]:not([tabindex="-1"]), [onclick]';
  const lab = (el) => norm(el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || el.value || el.getAttribute('placeholder') || el.name || '').slice(0, 40);
  const isBtn = (el) => { const t = el.tagName; const ty = (el.getAttribute('type') || '').toLowerCase(); if (t === 'INPUT') return ['button', 'submit', 'reset'].includes(ty); return t !== 'SELECT' && t !== 'TEXTAREA'; };
  const list = (R) => {
    R = R || document.body;
    let els = [...R.querySelectorAll(SEL)].filter((el) => el.type !== 'hidden');
    for (const el of R.querySelectorAll('*')) {
      if (getComputedStyle(el).cursor !== 'pointer') continue;
      if (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer') continue;
      if (els.some((e) => e === el || e.contains(el) || el.contains(e))) continue;
      els.push(el);
    }
    return els.filter(usable);
  };
  // 칸이 둘 이상 있는 작은 묶음(창이 아닌 화면 안의 폼)
  const formOf = (el) => { if (!isBtn(el)) return null; let p = el.parentElement; for (let k = 0; k < 6 && p && p !== document.body; k++, p = p.parentElement) { const ins = [...p.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=search]):not([type=hidden]), textarea, select')].filter(usable); if (ins.length >= 2) return norm(p.innerText).length < 1200 ? p : null; } return null; };
  const DSEL = 'dialog[open], [role=dialog], [role=alertdialog], [aria-modal="true"], [class*="modal" i], [class*="dialog" i], [class*="drawer" i], [class*="popover" i], [class*="sheet" i], [class*="overlay" i], [class*="backdrop" i]';
  const sig = (el) => { const named = el.tagName === 'DIALOG' || el.matches(DSEL); return el.tagName + '.' + (typeof el.className === 'string' ? el.className : '') + '#' + el.id + (named ? '|' + norm(el.innerText).replace(/\\d+/g, '#').slice(0, 40) : ''); };
  // 화면 위에 떠 있고 조작 요소를 품은 덩어리
  const floats = () => {
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el); const pos = cs.position;
      if (!(el.tagName === 'DIALOG' || pos === 'fixed' || (pos === 'absolute' && el.matches(DSEL)))) continue;
      if (!vis(el) || Number(cs.opacity) < 0.05) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < 20000 || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
      if (![...el.querySelectorAll('button, input, select, textarea, a[href], [role=button]')].some(vis)) continue;
      out.push(el);
    }
    return out;
  };
  window.__mark = () => { window.__base = new Set(floats().map(sig)); return window.__base.size; };
  window.__dlg = () => {
    const fl = floats(); const fresh = fl.filter((e) => !(window.__base || new Set()).has(sig(e)));
    let pick = null, isNew = false;
    if (fresh.length) { pick = fresh.sort((a, b) => norm(b.innerText).length - norm(a.innerText).length)[0]; isNew = true; }
    else if (window.__dlgSig) pick = fl.find((e) => sig(e) === window.__dlgSig) || null;
    window.__dlgEl = pick; window.__dlgSig = pick ? sig(pick) : '';
    if (!pick) return null;
    const h = [...pick.querySelectorAll('h1, h2, h3, h4, [class*="title" i], header, strong, legend')].filter(vis)[0];
    return { isNew, title: norm(h ? h.innerText : pick.innerText).slice(0, 40), text: norm(pick.innerText).slice(0, 400) };
  };
  const dlgRoot = () => { let d = window.__dlgEl; if (d && d.isConnected && vis(d)) return d; d = floats().find((e) => sig(e) === window.__dlgSig) || null; window.__dlgEl = d; return d; };
  // 문서 안 자리(body 부터 같은 종류 형제 사이의 차례). 같은 이름의 단추가 다른 패널에 있어도 서로 다른 요소로 본다
  const pathOf = (el) => { const parts = []; for (let e = el; e && e !== document.body && e.parentElement; e = e.parentElement) { let k = 1; for (let s = e.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === e.tagName) k++; parts.push(e.tagName.toLowerCase() + ':' + k); } return parts.reverse().join('>'); };
  // old: 탭 · 메뉴를 누르기 전(__nav)에도 같은 이름으로 보이던 바로 그 요소(같은 객체). 내용을 새로 그려 넣은 단추는 이름이 같아도 old 가 아니다
  window.__ctl = (inDlg) => {
    const els = list(inDlg ? dlgRoot() : null); window.__els = els;
    return els.map((el, i) => ({ i, tag: el.tagName.toLowerCase(), type: (el.getAttribute('type') || '').toLowerCase(), label: lab(el), btn: isBtn(el), form: !!formOf(el), old: !!window.__pre && window.__pre.get(el) === lab(el) }));
  };
  window.__aim = (i) => {
    const el = window.__els[i]; if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); // 부드러운 스크롤(scroll-behavior: smooth)이면 잰 자리가 누를 때와 달라진다
    const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return { x, y, hit: !!hit && (hit === el || el.contains(hit) || hit.contains(el)) };
  };
  window.__hit = (i) => { const el = window.__els[i]; if (el) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); return !!el; };
  const fire = (c) => { c.dispatchEvent(new Event('input', { bubbles: true })); c.dispatchEvent(new Event('change', { bubbles: true })); };
  const fillOnce = (R) => {
    let n = 0; if (!R) return 0;
    for (const c of R.querySelectorAll('input, textarea, select')) {
      if (!c.isConnected || !usable(c)) continue;
      const t = (c.getAttribute('type') || '').toLowerCase();
      if (c.tagName === 'SELECT') { const o = c.options[c.selectedIndex]; if (!o || o.disabled || o.value === '') { const k = [...c.options].findIndex((x) => !x.disabled && x.value !== ''); if (k >= 0) { c.selectedIndex = k; fire(c); n++; } } continue; }
      if (t === 'checkbox') { if (!c.checked) { c.click(); n++; } continue; }
      if (['radio', 'file', 'hidden', 'button', 'submit', 'reset', 'color', 'range', 'date', 'datetime-local', 'month', 'week'].includes(t)) continue;
      if (c.value) continue;
      c.value = t === 'number' ? (c.min || '1') : t === 'time' ? '14:00' : t === 'email' ? 'test@example.com' : '테스트';
      if (c.value) { fire(c); n++; }
    }
    return n;
  };
  const fill = (get) => { let total = 0; for (let k = 0; k < 3; k++) { const n = fillOnce(get()); total += n; if (!n) break; } return total; };
  window.__fill = () => fill(dlgRoot);
  window.__fillForm = (i) => { const el = window.__els[i]; const f = el && formOf(el); return f ? fill(() => (f.isConnected ? f : null)) : 0; };
  window.__fields = () => { const R = dlgRoot(); if (!R) return []; return [...R.querySelectorAll('input, textarea, select')].filter(vis).filter((c) => c.type !== 'hidden').map((c) => { let t = ''; if (c.id) { const l = document.querySelector('label[for="' + CSS.escape(c.id) + '"]'); if (l) t = norm(l.innerText); } if (!t && c.closest('label')) t = norm(c.closest('label').innerText); return (t || lab(c) || c.tagName.toLowerCase()).slice(0, 24); }); };

  // 화면 전환(왼쪽 메뉴·탭) 후보
  const nk = (s) => String(s || '').replace(/[\\s·\\d]/g, '');
  const NAVSEL = '[role=tab], [role=tablist] > *, nav a, nav button, nav li, nav [role=button], aside a, aside button, aside li, [role=navigation] a, [role=navigation] button, [data-tab], [data-view], [data-nav], [data-page], [data-route], [class*="tab" i] > button, [class*="tab" i] > a, [class*="tab" i] > li, [class*="nav" i] > a, [class*="nav" i] > button, [class*="nav" i] > li, [class*="menu" i] > a, [class*="menu" i] > button, [class*="menu" i] > li, [class*="sidebar" i] a, [class*="sidebar" i] button, [class*="sidebar" i] li';
  const navEls = () => {
    let els = [...document.querySelectorAll(NAVSEL)].filter(usable).filter((el) => !el.closest('dialog, [role=dialog], [aria-modal="true"]') && !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName));
    els = els.filter((el) => !els.some((o) => o !== el && el.contains(o)));
    const seen = new Set(); const out = [];
    for (const el of els) { const key = nk(lab(el)); if (!key || key.length > 20 || seen.has(key)) continue; seen.add(key); out.push(el); }
    return out;
  };
  // 같은 문서 안의 목차 링크: #조각이 지금 그려져 있는 요소의 id(나 a 의 name)를 가리켜, 누르면 그 요소로 스크롤만 한다. 화면이 아니다.
  // #/events 같은 해시 라우터 경로(가리키는 요소가 없음)와, 가리키는 요소가 숨어 있다가 누르면 드러나는 경우는 화면 후보로 남긴다.
  const inPage = (u) => {
    if (u.origin !== location.origin || u.pathname !== location.pathname || u.search !== location.search || u.hash.length < 2) return false;
    let id = u.hash.slice(1); try { id = decodeURIComponent(id); } catch {}
    const t = document.getElementById(id) || document.querySelector('a[name="' + CSS.escape(id) + '"]');
    return !!t && t !== document.body && t !== document.documentElement && t.getClientRects().length > 0 && getComputedStyle(t).visibility !== 'hidden';
  };
  window.__views = () => navEls().slice(0, 14).map((el) => {
    let page = '', anchor = false;
    if (el.tagName === 'A' && el.getAttribute('href')) { try { const u = new URL(el.getAttribute('href'), location.href); if (u.origin === location.origin && u.pathname !== location.pathname && /^https?:$/.test(u.protocol)) page = u.pathname + u.search; else anchor = inPage(u); } catch {} }
    return { label: lab(el), page, anchor };
  });
  window.__nav = (name) => { const el = navEls().find((e) => nk(lab(e)) === nk(name)); if (!el) return false; const pre = new Map(); for (const x of list()) pre.set(x, lab(x)); window.__pre = pre; window.__navEl = el; window.__navY = Math.round(el.getBoundingClientRect().top + scrollY); el.click(); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return true; };
  // 탭 · 단추를 누르기 전후의 문서 모습: 주소, 보이는 글 덩어리(직접 글자를 가진 요소), 보이는 조작 요소. 눌러서 문서의 얼마가 바뀌었는지 재는 데 쓴다(partialChange)
  window.__state = () => {
    const blocks = [];
    for (const el of document.body ? document.body.querySelectorAll('*') : []) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
      let t = ''; for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;
      t = norm(t); if (!t || !vis(el)) continue;
      const r = el.getBoundingClientRect();
      blocks.push({ k: el.tagName + '|' + t.slice(0, 80), n: t.length, y0: Math.round(r.top + scrollY), y1: Math.round(r.bottom + scrollY) });
    }
    return { path: location.pathname, search: location.search, hash: location.hash, blocks, controls: list().map((el) => ({ p: pathOf(el), k: el.tagName.toLowerCase() + '|' + lab(el) })) };
  };
  window.__snap = () => { const st = (s) => { let o = ''; for (let k = 0; k < s.length; k++) o += s.key(k) + '=' + s.getItem(s.key(k)) + ';'; return o; };
    return { u: location.href, h: document.body ? document.body.innerHTML : '', ls: st(localStorage) + st(sessionStorage), fx: JSON.stringify(window.__fx), f: [...document.querySelectorAll('input, select, textarea')].map((e) => (e.type === 'checkbox' || e.type === 'radio') ? String(e.checked) : String(e.value)).join('|') }; };
})();`;

// 라이브 게이트(보이는 창)에서만 심는 표시: 커서, 누른 자리의 물결, 위쪽 안내 띠.
// 결과물의 body 밖(<html> 바로 아래)의 닫힌 그림자 DOM 에 두어, 화면 비교(__snap) · 조작 요소 찾기 · 결과물의 CSS 와 서로 닿지 않는다. 누르기도 막지 않는다(pointer-events: none).
export const LIVE_HOOK = `(() => {
  const mk = () => {
    if (window.__live && window.__live.root.isConnected) return window.__live;
    const root = document.createElement('orchestra-live');
    root.setAttribute('aria-hidden', 'true');
    root.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647';
    const sh = root.attachShadow({ mode: 'closed' });
    sh.innerHTML = '<style>'
      + '.hud{position:fixed;left:50%;top:14px;transform:translateX(-50%);max-width:80vw;padding:8px 16px;border-radius:999px;background:rgba(14,26,43,.92);color:#fff;font:600 13px/1.4 "Malgun Gothic","Segoe UI",sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 6px 24px rgba(0,0,0,.28);opacity:0;transition:opacity .2s}'
      + '.hud b{display:inline-block;width:8px;height:8px;margin-right:8px;border-radius:50%;background:#5B8CFF;vertical-align:1px}'
      + '.cur{position:fixed;left:0;top:0;width:26px;height:26px;margin:-3px 0 0 -4px;opacity:0;filter:drop-shadow(0 2px 4px rgba(0,0,0,.45));will-change:transform}'
      + '.tag{position:absolute;left:17px;top:25px;padding:3px 7px 2px;border-radius:2px;background:#2350E6;color:#fff;font:700 10px/1.3 Consolas,"Courier New",monospace;letter-spacing:.1em;white-space:nowrap}'
      + '.rip{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:3px solid #2350E6;background:rgba(35,80,230,.18);animation:rip .55s ease-out forwards}'
      + '@keyframes rip{from{transform:scale(.3);opacity:1}to{transform:scale(1.5);opacity:0}}'
      + '</style><div class="hud"><b></b><span></span></div>'
      + '<div class="cur"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M4 2l15 9.5-6.6 1.4 3.9 7.3-2.9 1.5-3.9-7.3L4 19z" fill="#fff" stroke="#2350E6" stroke-width="2" stroke-linejoin="round"/></svg><span class="tag">ORCHESTRA</span></div>';
    (document.documentElement || document).appendChild(root);
    return (window.__live = { root, sh, hud: sh.querySelector('.hud'), text: sh.querySelector('.hud span'), cur: sh.querySelector('.cur') });
  };
  window.__hud = (text) => { const l = mk(); l.text.textContent = text || ''; l.hud.style.opacity = text ? '1' : '0'; return true; };
  window.__cur = (x0, y0, x1, y1, ms) => new Promise((done) => {
    const l = mk(); const c = l.cur;
    c.style.transition = 'none'; c.style.transform = 'translate(' + x0 + 'px,' + y0 + 'px)'; c.style.opacity = '1'; c.getBoundingClientRect();
    c.style.transition = 'transform ' + ms + 'ms cubic-bezier(.3,.7,.2,1)'; c.style.transform = 'translate(' + x1 + 'px,' + y1 + 'px)';
    setTimeout(done, ms + 30);
  });
  window.__ripple = (x, y) => { const l = mk(); const r = document.createElement('div'); r.className = 'rip'; r.style.left = x + 'px'; r.style.top = y + 'px'; l.sh.appendChild(r); setTimeout(() => r.remove(), 600); return true; };
  window.__liveShow = (on) => { if (window.__live) window.__live.root.style.display = on ? '' : 'none'; return true; };
})();`;

/** HTML · CSS · JS 한 파일이 글로 적어 둔 참조(주소가 붙은 바깥 자원은 뺀다). */
function localRefs(rel, text) {
  const out = [];
  const add = (ref) => { if (ref && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) out.push(ref.split(/[?#]/)[0]); };
  const html = /\.html?$/i.test(rel);
  if (html) for (const m of text.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
  if (html || /\.css$/i.test(rel)) { for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) add(m[1]); for (const m of text.matchAll(/@import\s+["']([^"']+)["']/gi)) add(m[1]); }
  if (html || /\.m?js$/i.test(rel)) for (const m of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)) add(m[1]);
  return out;
}

/**
 * 한 페이지가 끌어다 쓰는 파일들(내보내는 폴더 기준 경로, 소문자). 페이지 자신도 들어 있다.
 * HTML 의 src · href, CSS 의 url() · @import, JS 의 import 처럼 글로 적힌 참조만 따라간다(실행 중에 만드는 주소는 모른다).
 */
export function pageDeps(serveRoot, pageRel, max = 300) {
  const seen = new Set(); const queue = [pageRel];
  while (queue.length && seen.size < max) {
    const rel = queue.shift(); const key = rel.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!/\.(html?|css|m?js)$/i.test(rel)) continue;
    let text;
    try { const file = path.join(serveRoot, ...rel.split('/')); if (statSync(file).size > 2_000_000) continue; text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const ref of localRefs(rel, text)) {
      let plain = ref; try { plain = decodeURIComponent(ref); } catch { /* 그대로 쓴다 */ }
      const next = path.posix.normalize(plain.startsWith('/') ? plain.slice(1) : path.posix.join(path.posix.dirname(rel), plain));
      if (next && next !== '.' && !next.startsWith('..')) queue.push(next);
    }
  }
  return seen;
}

/**
 * 게이트가 "첫 화면"으로 삼을 페이지를 정한다.
 * 한 폴더에 서로 상관없는 결과물이 함께 있을 때(예: 전에 만든 index.html 옆에 이번 작업이 landing.html 을 새로 만듦),
 * 이번 작업과 닿지 않는 기존 첫 화면을 점검하면 엉뚱한 결과물을 검수하게 된다. 그때는 이번 작업의 페이지를 첫 화면으로 삼는다.
 * 조건: 이번 작업의 페이지(pages)가 첫 화면이 아니고, 바뀐 파일(changed) 가운데 기존 첫 화면이 끌어다 쓰는 것이 없고,
 * 어느 화면 것인지 알 수 없는 변경도 없다. 하나라도 어긋나면 전처럼 기존 첫 화면부터 본다. changed 를 주지 않으면 늘 전처럼 본다.
 * @returns {{ entry: object, focused: boolean, left?: string }}
 */
export function focusEntry(root, entry, pages = [], changed = null) {
  const keep = { entry, focused: false };
  if (!Array.isArray(changed)) return keep;
  const mine = touchedPages(root, entry, pages, 3);
  if (!mine.length) return keep;
  const served = [];
  for (const rel of changed) {
    const inside = path.relative(entry.serveRoot, path.resolve(root, String(rel)));
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue; // 내보내는 폴더 밖: 화면에 닿지 않는다
    const shown = inside.split(path.sep).join('/');
    if (!denyServed(shown) && !/^(tests|design)\//i.test(shown)) served.push(shown.toLowerCase());
  }
  const relOf = (page) => { try { return decodeURIComponent(page.slice(1)); } catch { return page.slice(1); } };
  const entryDeps = pageDeps(entry.serveRoot, relOf(entry.entry));
  if (served.some((rel) => entryDeps.has(rel))) return keep; // 기존 첫 화면(이나 그것이 쓰는 파일)을 손댔다
  const own = new Set(mine.flatMap((p) => [...pageDeps(entry.serveRoot, relOf(p.page))]));
  if (served.some((rel) => !own.has(rel))) return keep; // 어느 화면 것인지 알 수 없는 변경: 기존 화면도 본다
  return { entry: { ...entry, entry: mine[0].page, rel: mine[0].rel }, focused: true, left: entry.rel };
}

const digits = (s) => String(s).replace(/\d+/g, '#');
const nk = (s) => String(s || '').replace(/[\s·\d]/g, '');

/** 탭 · 단추를 누른 뒤에도 보이는 글(글자 수 기준)과 보이는 조작 요소가 둘 다 이 비율 이상 그대로면 "같은 문서에서 일부만 바뀐 상태"로 본다. */
export const PARTIAL_MIN_KEEP = 0.8;
/** 첫 화면의 보이는 글이 이보다 적으면(작은 화면) 비율이 흔들리기 쉬우므로 늘 전부 점검한다. 작은 화면은 전부 점검해도 빠르다. */
export const PARTIAL_MIN_TEXT = 400;

/**
 * 탭 · 내비게이션 단추를 누르기 전(before)과 뒤(after)의 문서 모습(__state)을 견줘, 그 화면을 "첫 화면에서 일부만 바뀐 상태"로 볼지 정한다.
 * 일부만 바뀐 상태면 게이트는 그 화면에서 바뀐 자리만 재고(넘침 · 잘림 · 예외 · 갈무리 · 바뀐 자리 스크롤), 문서 전체 스크롤 순회 · 전수 클릭 · Tab 초점 순회는
 * 첫 화면에서 이미 했으므로 되풀이하지 않는다. 새로 나타난 조작 요소만 눌러 본다.
 * 조건(모두 맞아야 한다. 하나라도 어긋나거나 애매하면 전부 점검한다):
 *  - 주소의 경로 · 쿼리 · 해시가 그대로다(해시 라우터 · 다른 페이지는 전부 점검).
 *  - 첫 화면의 보이는 글이 PARTIAL_MIN_TEXT 자 이상이다.
 *  - 보이는 글이 글자 수로 PARTIAL_MIN_KEEP 이상 그대로다(같은 요소 종류 · 같은 글의 덩어리를 짝지어 센다. 숫자는 무시한다).
 *  - 누르기 전에 보이던 조작 요소(문서 안 자리 · 종류 · 이름. 다른 패널의 같은 이름 단추는 다른 요소)가 개수로 PARTIAL_MIN_KEEP 이상 그대로 보인다(새로 나타난 것은 따로 눌러 보므로 비율에 넣지 않는다).
 * @returns {{ partial: boolean, why: string, text: number, controls: number, range: number[]|null, fresh: number }}
 *   range 는 새로 보이게 된 글 덩어리가 걸친 문서 세로 범위(px), fresh 는 새로 나타난 조작 요소 수다.
 */
/** 조작 요소 하나의 짝짓기 열쇠: 문서 안 자리 + 종류|이름(숫자는 무시). 자리를 모르면(문자열) 종류|이름만 쓴다. */
export const controlKey = (c) => (typeof c === 'string' ? digits(c) : `${c.p || ''} ${digits(c.k)}`);

export function partialChange(before, after) {
  const key = (s) => digits(s);
  const tally = (blocks) => { const m = new Map(); for (const b of blocks) { const k = key(b.k); const o = m.get(k) || { c: 0, n: 0 }; o.c += 1; o.n += b.n; m.set(k, o); } return m; };
  const A = tally(before.blocks || []); const B = tally(after.blocks || []);
  const total = (m) => [...m.values()].reduce((s, o) => s + o.n, 0);
  const tA = total(A); const tB = total(B);
  let kept = 0; for (const [k, a] of A) { const b = B.get(k); if (b) kept += Math.min(a.n, b.n); }
  const text = Math.max(tA, tB) ? kept / Math.max(tA, tB) : 1;
  const count = (list) => { const m = new Map(); for (const c of list) { const k = controlKey(c); m.set(k, (m.get(k) || 0) + 1); } return m; };
  const cA = count(before.controls || []); const cB = count(after.controls || []);
  let same = 0; for (const [k, n] of cA) same += Math.min(n, cB.get(k) || 0);
  // 조작 요소는 누르기 전에 보이던 것이 얼마나 남았는지로 잰다(새로 나타난 것은 어차피 눌러 본다)
  const nA = (before.controls || []).length;
  const controls = nA ? same / nA : 1;
  let fresh = 0; for (const [k, n] of cB) fresh += Math.max(0, n - (cA.get(k) || 0));
  // 새로 보이게 된 글 덩어리의 세로 범위: 바뀐 자리
  const seen = new Map(); let y0 = Infinity; let y1 = -Infinity;
  for (const b of after.blocks || []) { const k = key(b.k); const m = seen.get(k) || 0; seen.set(k, m + 1); if (m >= (A.get(k)?.c || 0)) { y0 = Math.min(y0, b.y0); y1 = Math.max(y1, b.y1); } }
  const range = Number.isFinite(y0) ? [y0, y1] : null;
  const pct = (x) => `${Math.round(x * 100)}%`;
  const ratios = `보이는 글 ${pct(text)} · 조작 요소 ${pct(controls)} 그대로`;
  const out = { partial: false, why: '', text: Math.round(text * 1000) / 1000, controls: Math.round(controls * 1000) / 1000, range, fresh };
  if (before.path !== after.path || before.search !== after.search) return { ...out, why: '주소의 경로가 바뀜(다른 페이지)' };
  if (before.hash !== after.hash) return { ...out, why: `주소의 해시가 바뀜(${before.hash || '없음'} → ${after.hash || '없음'}, 해시 라우터)` };
  if (tA < PARTIAL_MIN_TEXT) return { ...out, why: `첫 화면의 보이는 글이 ${tA}자로 적음(${PARTIAL_MIN_TEXT}자 미만)` };
  if (text < PARTIAL_MIN_KEEP || controls < PARTIAL_MIN_KEEP) return { ...out, why: `화면 대부분이 바뀜(${ratios}, 기준 ${pct(PARTIAL_MIN_KEEP)})` };
  return { ...out, partial: true, why: `주소 그대로 · ${ratios}(기준 ${pct(PARTIAL_MIN_KEEP)} 이상)` };
}

/** 결과물의 첫 화면 파일을 찾는다. { serveRoot, entry } 나 null. */
export function findEntry(root) {
  for (const dir of ['', 'public', 'dist', 'build', 'src', 'docs']) {
    const base = path.join(root, dir);
    if (existsSync(path.join(base, 'index.html'))) return { serveRoot: base, entry: '/index.html', rel: dir ? `${dir}/index.html` : 'index.html' };
  }
  try {
    const html = readdirSync(root).filter((f) => /\.html?$/i.test(f)).sort()[0];
    if (html) return { serveRoot: root, entry: '/' + encodeURIComponent(html), rel: html };
  } catch { /* 폴더를 읽지 못함 */ }
  return null;
}

/** 서버가 내보내지 않을 경로(앱 내부 폴더와 비밀 파일). */
export const denyServed = (rel) => /^(\.git|\.orchestra|node_modules)(\/|$)/i.test(rel) || /(^|\/)\.env(\.|$)/i.test(rel);

/**
 * 이번 작업이 만들거나 고친 HTML 가운데 첫 화면이 아닌 페이지를 골라, 게이트가 열 주소로 바꾼다.
 * 첫 화면에서 링크로 닿지 않는 새 페이지(예: 기존 앱 옆에 따로 만든 graph.html)를 게이트가 놓치지 않게 하려는 것이다.
 * @param {string[]} pages 작업 폴더 기준 경로들 @returns {{ rel: string, label: string, page: string }[]}
 */
export function touchedPages(root, entry, pages = [], max = 3) {
  const out = [];
  for (const rel of pages || []) {
    if (out.length >= max) break;
    if (!/\.html?$/i.test(String(rel))) continue;
    const file = path.resolve(root, rel);
    const inside = path.relative(entry.serveRoot, file);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) continue; // 내보내는 폴더 밖
    const shown = inside.split(path.sep).join('/');
    if (denyServed(shown) || /^(tests|design)\//i.test(shown) || !existsSync(file)) continue;
    const page = '/' + shown.split('/').map(encodeURIComponent).join('/');
    if (page === entry.entry || out.some((p) => p.page === page)) continue;
    out.push({ rel: String(rel).split(path.sep).join('/'), label: shown, page });
  }
  return out;
}

async function pool(items, size, worker) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async (_, slot) => {
    while (next < items.length) { const i = next++; out[i] = await worker(items[i], i, slot); }
  }));
  return out;
}

// 한 화면(view)의 조작 요소를 전부 눌러 보고, 열리는 창과 폼의 단추까지 눌러 본다.
// only 면 첫 화면에서 일부만 바뀐 화면이다: 탭 · 메뉴를 누르기 전(곧 첫 화면)에도 같은 이름으로 보이던 바로 그 요소(__ctl 의 old)는 첫 화면에서 이미 눌러 봤으므로 건너뛰고(skipped),
// 새로 나타난 것(fresh)만 눌러 본다. 화면은 이미 열려 있으므로 처음에 다시 열지 않는다.
async function deepView(page, { open, navLabels, limitMs, checkStop, live = null, only = false }) {
  const out = { controls: 0, tried: 0, clickErrors: [], dead: [], dialogs: [], forms: [], notes: [], ...(only ? { partial: true, skipped: 0, fresh: 0 } : {}) };
  const seenDlg = new Set(); const seenL2 = new Set();
  const t0 = Date.now(); const over = () => { checkStop(); return Date.now() - t0 > limitMs; };
  const isNav = (label) => navLabels.some((t) => nk(t) === nk(label));
  const ev = (expr) => page.evaluate(expr);

  // 라이브: 커서를 그 요소로 옮기고(멀면 움직임을 보여 준다) 누른 자리에 물결을 남긴다. live = { x, y, view } 는 커서의 지금 자리와 화면 이름이다.
  const moveTo = async (aim, ms) => {
    if (!live || !aim) return;
    if (Math.hypot(aim.x - live.x, aim.y - live.y) > 4) await ev(`__cur(${live.x},${live.y},${aim.x},${aim.y},${ms})`).catch(() => {});
    live.x = aim.x; live.y = aim.y;
  };
  const say = (text) => (live ? ev(`__hud(${JSON.stringify(`0토큰 게이트 · ${live.view} · ${text}`)})`).catch(() => {}) : null);
  const pointAt = async (i, label) => { if (!live) return; await say(`"${label || '이름 없는 요소'}" 눌러 보는 중`); await moveTo(await ev(`__aim(${i})`).catch(() => null), 380); await sleep(140); };
  const clickCtl = async (i) => {
    const aim = await ev(`__aim(${i})`); await sleep(50);
    if (live && aim) { await moveTo(aim, 140); await ev(`__ripple(${aim.x},${aim.y})`).catch(() => {}); }
    if (aim && aim.hit) await page.click(aim.x, aim.y); else await ev(`__hit(${i})`);
  };
  const locate = (list, st) => {
    const c = list[st.i]; if (c && c.label === st.label && c.tag === st.tag) return c.i;
    const same = list.filter((x) => x.label === st.label && x.tag === st.tag);
    return same.length ? same[Math.min(st.n || 0, same.length - 1)].i : -1;
  };
  // 단계 하나를 준비한다(바탕 표시 → 칸 채우기 → 요소 찾기). 누를 요소의 번호를 돌려준다
  const prepare = async (st) => {
    await ev('__mark()');
    if (st.fill === 'dlg') { await ev('__fill()'); await sleep(120); }
    const list = await ev(`__ctl(${st.dlg ? 'true' : 'false'})`);
    const i = locate(list, st); if (i < 0) return -1;
    if (st.fill === 'form') { await ev(`__fillForm(${i})`); await sleep(120); return locate(await ev('__ctl(false)'), st); }
    return i;
  };
  const replay = async (steps) => {
    if (!(await open())) return false;
    for (const st of steps) { const i = await prepare(st); if (i < 0) return false; await clickCtl(i); await sleep(450); await ev('__dlg()'); }
    return true;
  };
  const tryStep = async (steps, st) => {
    try {
      if (!(await replay(steps))) return { missing: true };
      const i = await prepare(st); if (i < 0) return { missing: true };
      await pointAt(i, st.label); // 화면 비교(a · b)보다 먼저 옮겨, 커서가 움직이는 시간이 '변화' 판정에 섞이지 않게 한다
      const a = await ev('__snap()'); await sleep(250); const b = await ev('__snap()');
      page.errors.length = 0;
      await clickCtl(i); await sleep(520);
      let d; try { d = await ev('__snap()'); } catch { await sleep(600); d = await ev('__snap()'); }
      const html = a.h === b.h ? d.h !== b.h : digits(d.h) !== digits(b.h);
      const changed = d.u !== b.u || d.ls !== b.ls || d.fx !== b.fx || d.f !== b.f || html;
      const dlg = await ev('__dlg()').catch(() => null);
      return { errors: page.errors.filter((e) => e.startsWith('예외') || e.startsWith('console.error')), changed, dlg, alert: JSON.parse(d.fx).last };
    } catch (error) {
      return { errors: [`조작 중 오류: ${String(error?.message || error).slice(0, 160)}`], changed: false, dlg: null, alert: '' };
    }
  };
  const deep = async (steps, info, depth) => {
    const list = await ev('__ctl(true)').catch(() => []);
    const btns = list.filter((x) => x.btn);
    const key = digits(info.title) + '|' + btns.map((b) => digits(b.label)).sort().join(',');
    if (seenDlg.has(key) || !btns.length) return;
    seenDlg.add(key);
    const rec = { path: steps.map((p) => p.label || '(이름 없는 요소)'), title: info.title, fields: await ev('__fields()').catch(() => []), buttons: [] };
    out.dialogs.push(rec);
    const cnt = new Map();
    for (const b of btns) {
      if (over()) { out.notes.push('시간 상한에 걸려 일부 창 단추를 못 눌러 봄'); break; }
      const n = cnt.get(b.label) || 0; cnt.set(b.label, n + 1); if (n >= 1) continue;
      const st = { i: b.i, tag: b.tag, label: b.label, n, dlg: true, fill: 'dlg' };
      const r = await tryStep(steps, st);
      if (r.missing) { rec.buttons.push({ label: b.label, missing: true }); continue; }
      rec.buttons.push({ label: b.label, errors: r.errors, changed: r.changed, open: !!r.dlg, next: r.dlg && r.dlg.isNew ? r.dlg.title : '', alert: r.alert || '' });
      if (r.dlg && r.dlg.isNew && depth < 2) await deep([...steps, st], r.dlg, depth + 1);
    }
  };
  const formTry = async (steps, st, name) => {
    const r = await tryStep(steps, { ...st, fill: 'form' });
    if (r.missing) return;
    out.forms.push({ label: name, errors: r.errors, changed: r.changed });
    if (r.dlg && r.dlg.isNew) await deep([...steps, { ...st, fill: 'form' }], r.dlg, 1);
  };

  if (!only && !(await open())) { out.notes.push('화면을 열지 못함'); return out; }
  const L1 = await ev('__ctl(false)');
  out.controls = L1.length;
  const baseCount = new Map(); for (const c of L1) baseCount.set(c.tag + '|' + c.label, (baseCount.get(c.tag + '|' + c.label) || 0) + 1);
  const cnt = new Map();
  if (only) for (const c of L1) { if (c.old) out.skipped++; else out.fresh++; }
  for (const c of L1) {
    if (only && c.old) continue; // 첫 화면에서 이미 눌러 본 요소
    if (over()) { out.notes.push('시간 상한에 걸려 일부 요소를 못 눌러 봄'); break; }
    const k = c.tag + '|' + digits(c.label); const n = cnt.get(k) || 0; cnt.set(k, n + 1);
    if (n >= 2 || isNav(c.label)) continue;
    const st = { i: c.i, tag: c.tag, label: c.label, n: 0, dlg: false };
    const r = await tryStep([], st);
    if (r.missing) continue;
    out.tried++;
    const name = c.label || '(이름 없는 요소)';
    if (r.errors.length) out.clickErrors.push({ label: name, errors: r.errors });
    else if (!r.changed && c.btn) out.dead.push({ tag: c.tag, label: name });
    if (r.dlg && r.dlg.isNew) { await deep([st], r.dlg, 1); continue; }
    // 눌러서 새로 생긴 단추(옆 상세 패널 등)를 한 번씩 눌러 본다
    let news = [];
    if (r.changed && c.btn) {
      const after = await ev('__ctl(false)').catch(() => []);
      const seen = new Map();
      for (const x of after) { const kk = x.tag + '|' + x.label; const m = seen.get(kk) || 0; seen.set(kk, m + 1); if (x.btn && x.label && m >= (baseCount.get(kk) || 0) && !seenL2.has(x.label) && !isNav(x.label)) news.push({ ...x, n: m }); }
      news = news.slice(0, 8);
    }
    if (c.btn && c.form) await formTry([], st, name);
    for (const nb of news) {
      if (over()) break;
      seenL2.add(nb.label);
      const st2 = { i: nb.i, tag: nb.tag, label: nb.label, n: nb.n, dlg: false };
      const r2 = await tryStep([st], st2);
      if (r2.missing) continue;
      if (r2.errors.length) out.clickErrors.push({ label: `${name} → ${nb.label}`, errors: r2.errors });
      if (r2.dlg && r2.dlg.isNew) await deep([st, st2], r2.dlg, 1);
      else if (nb.form) await formTry([st], st2, `${name} → ${nb.label}`);
    }
  }
  return out;
}

/**
 * 화면을 위에서 아래까지 휠로 내려 본다(0토큰). 스크롤해야 일어나는 일(나타나는 구간 · 붙어 있는 장면 · 지연 로딩)에서 나는 예외를 잡으려는 것이다.
 * 휠이 듣지 않는 화면(안쪽 상자가 스크롤을 가져가는 경우)은 scrollTo 로 내린다. 긴 화면은 중간 모습을 frames 장까지 갈무리한다(모음 보드용).
 * @returns {Promise<{ height: number, steps: number, end: number, errors: string[], shots: { at: number, pngPath: string }[] }>}
 */
export async function scrollTour(page, { live = null, checkStop = () => {}, outDir, name, frames = 0, errorsFrom = null, range = null }) {
  const out = { height: 0, steps: 0, end: 0, errors: [], shots: [] };
  const metrics = () => page.evaluate('({ y: Math.round(window.scrollY), h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0), vh: window.innerHeight })');
  // 앞서 스크롤 지점을 갈무리하며 내려 본 화면은 그때 난 예외부터 센다(한 번만 나는 예외를 놓치지 않게)
  const from = Number.isInteger(errorsFrom) && errorsFrom >= 0 && errorsFrom <= page.errors.length ? errorsFrom : page.errors.length;
  const to = (y) => page.evaluate(`window.scrollTo({ top: ${y}, left: 0, behavior: 'instant' })`); // 결과물의 scroll-behavior: smooth 를 따르지 않는다
  await to(0);
  let m = await metrics(); out.height = m.h;
  const span = m.h - m.vh;
  if (span < 80) return out; // 스크롤할 것이 없는 화면
  // range([y0, y1]): 일부만 바뀐 화면에서 바뀐 자리만 내려 본다(그 자리가 창 안에 들어오기 조금 전부터 다 지나갈 때까지)
  const top = range ? Math.max(0, Math.min(span, Math.round(range[0] - m.vh * 0.75))) : 0;
  const bottom = range ? Math.max(top, Math.min(span, Math.round(range[1] - m.vh * 0.25))) : span;
  if (range) { out.region = [Math.round(range[0]), Math.round(range[1])]; await to(top); await sleep(live ? 200 : 80); }
  const dist = bottom - top;
  const steps = range ? Math.min(live ? 12 : 6, Math.max(1, Math.ceil(dist / (live ? 320 : 700)))) : Math.min(live ? 36 : 18, Math.max(2, Math.ceil(span / (live ? 320 : 700))));
  const delta = Math.max(1, Math.ceil(dist / steps));
  const marks = !range && frames > 0 && m.h > m.vh * 2.5 ? Array.from({ length: frames }, (_, k) => Math.round(((k + 1) / (frames + 1)) * steps)) : [];
  if (live) await page.evaluate(`__hud(${JSON.stringify(`0토큰 게이트 · ${live.view} · ${range ? '바뀐 자리를 스크롤하며 살펴보는 중' : '스크롤하며 살펴보는 중'}`)})`).catch(() => {});
  let wheel = true;
  for (let s = 1; s <= steps; s++) {
    checkStop();
    const target = Math.min(bottom, top + delta * s);
    if (wheel) {
      const parts = live ? 4 : 1; // 보이는 창에서는 잘게 나눠 부드럽게 내린다
      for (let p = 0; p < parts; p++) { await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 720, y: 450, deltaX: 0, deltaY: delta / parts }); await sleep(live ? 45 : 20); }
    } else await to(target);
    await sleep(live ? 140 : 60);
    if (s === 1 && wheel && (await metrics()).y < top + Math.min(4, delta)) { wheel = false; await to(target); await sleep(60); }
    out.steps = s;
    const k = marks.indexOf(s);
    if (k >= 0 && outDir) {
      try {
        if (live) await page.evaluate('__liveShow(false)').catch(() => {});
        await sleep(250); // 부드러운 스크롤 · 등장 효과가 자리 잡을 시간
        const cap = await captureShot(page, 1440, outDir, `${name}-scroll-${k + 1}`, false);
        out.shots.push({ at: Math.round((s / steps) * 100), pngPath: cap.pngPath });
      } catch { /* 갈무리를 못 해도 순회는 계속한다 */ }
      finally { if (live) await page.evaluate('__liveShow(true)').catch(() => {}); }
    }
  }
  await sleep(live ? 400 : 200);
  m = await metrics();
  // 휠이 끝까지 닿지 못했으면(휠을 가로채는 화면, 부드러운 스크롤이 덜 끝남) 맨 끝으로 옮겨 마지막 구간도 본다
  if (range) { if (m.y < bottom - 4) { checkStop(); out.forced = m.y; await to(bottom); await sleep(live ? 300 : 120); m = await metrics(); } }
  else if (m.y < m.h - m.vh - 4) { checkStop(); out.forced = m.y; await to('Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)'); await sleep(live ? 400 : 200); m = await metrics(); }
  out.end = m.y; out.height = Math.max(out.height, m.h);
  out.errors = [...new Set(page.errors.slice(from).filter((e) => e.startsWith('예외') || e.startsWith('console.error')))].slice(0, 6);
  return out;
}

/** 게이트 리포트(gate-report.md)와 판정의 예외 수. 머리줄의 수가 곧 runGate 의 exceptions 다. */
export function buildReport({ views, steps = [], browserName, entryRel, touched = [] }) {
  let exceptions = 0;
  const problems = [];
  const out = [];
  out.push(`## 1. 화면 (화면별, 1440px)`);
  for (const v of views) {
    const shot = v.shotError ? ` (갈무리하지 못함: ${v.shotError.slice(0, 160)})`
      : v.shotMode === 'scroll' ? ` (갈무리: 창 크기 그대로 스크롤 지점 ${v.shots.length}곳 ${v.shots.map((s) => `${shotPlace(s.at)} ${s.file}`).join(', ')} — ${v.shotWhy})`
        : v.shot ? ` (갈무리: ${v.shot})` : '';
    out.push(`- **${v.label}**${shot}`);
    // 진짜 측정 실패(화면을 열지 못함, 점검 도중 브라우저 오류)는 화면마다 1건으로 센다. 갈무리를 못 한 것은 페이지의 예외가 아니므로 세지 않는다.
    if (v.error) { exceptions += 1; out.push(`  - 측정 실패: ${v.error}`); }
    if (!v.measure) { if (!v.error) { exceptions += 1; out.push('  - 측정 실패: 알 수 없음'); } continue; }
    exceptions += v.measure.errors.length;
    const part = v.partial?.partial;
    if (v.partial) out.push(part
      ? `  - 첫 화면과 같은 문서에서 탭 · 단추로 일부만 바뀐 상태(${v.partial.why}): 바뀐 자리만 쟀다. 문서 전체 스크롤 · Tab 초점 순회 · 전수 클릭은 첫 화면에서 이미 점검해 되풀이하지 않음`
      : `  - 첫 화면과 다른 화면으로 보고 전부 점검함(${v.partial.why})`);
    const d = describeMeasure(v.label, v.measure);
    for (const line of d.lines) out.push('  ' + line.slice(0, 260));
    problems.push(...d.problems);
    if (part && !v.measure.focus) out.push('  - 키보드 초점: 새로 나타난 조작 요소가 없어 첫 화면의 Tab 순회로 갈음함(되풀이하지 않음)');
    if (v.scroll && v.scroll.steps) {
      exceptions += v.scroll.errors.length;
      if (v.scroll.region) out.push(`  - 스크롤: 바뀐 자리(문서 ${v.scroll.region[0].toLocaleString('en-US')}~${v.scroll.region[1].toLocaleString('en-US')}px)를 ${v.scroll.steps}단계로 내려 봄 · 예외 ${v.scroll.errors.length}건 (문서 전체 스크롤은 첫 화면에서 이미 점검해 되풀이하지 않음)`);
      else out.push(`  - 스크롤: 높이 ${v.scroll.height.toLocaleString('en-US')}px 화면을 ${v.scroll.steps}단계로 끝까지 내려 봄 · 예외 ${v.scroll.errors.length}건`);
      for (const e of v.scroll.errors) out.push(`    - [예외] 스크롤 중 → ${e.slice(0, 200)}`);
    }
  }
  out.push('', '자동으로 잡힌 문제:', ...(problems.length ? problems.slice(0, 40).map((p) => `- ${p.slice(0, 260)}`) : ['- 없음']));

  out.push('', '## 2. 전수 클릭 (화면마다 보이는 조작 요소를 한 번씩 누름)');
  for (const v of views) {
    const d = v.deep;
    if (!d) { out.push(`- **${v.label}**: 측정 실패`); continue; }
    exceptions += d.clickErrors.length;
    const counted = d.partial ? `조작 요소 ${d.controls}개 중 첫 화면에도 있던 ${d.skipped}개는 첫 화면에서 이미 점검해 되풀이하지 않음 · 새로 나타난 ${d.fresh}개 중 ${d.tried}개를 누름` : `조작 요소 ${d.controls}개 중 ${d.tried}개를 누름`;
    out.push(`- **${v.label}**: ${counted} · 예외 ${d.clickErrors.length}개 · 눌러도 변화 없음 ${d.dead.length}개${d.notes.length ? ' · ' + [...new Set(d.notes)].join(' / ') : ''}`);
    for (const e of d.clickErrors.slice(0, 12)) out.push(`  - [예외] "${e.label}" 누름 → ${e.errors.join(' / ').slice(0, 200)}`);
    const seen = new Map();
    for (const c of d.dead) seen.set(`<${c.tag}> "${c.label}"`, (seen.get(`<${c.tag}> "${c.label}"`) || 0) + 1);
    for (const [name, n] of [...seen].slice(0, 12)) out.push(`  - [변화 없음] ${name}${n > 1 ? ` ×${n}` : ''}`);
  }
  out.push('  (변화 없음은 이미 선택된 항목이거나, 필수 칸이 빈 채 누른 제출 단추일 수 있다.)');

  out.push('', '## 3. 창(모달)과 폼의 단추 (칸을 채운 뒤 단추마다 눌러 봄)');
  for (const v of views) {
    const d = v.deep;
    if (!d) continue;
    out.push(`- **${v.label}**: 창 ${d.dialogs.length}개 · 화면 안 폼 ${d.forms.length}개`);
    for (const dl of d.dialogs) {
      out.push(`  - 창 "${dl.title}" (여는 길: ${dl.path.map((x) => `"${x}"`).join(' → ')}${dl.fields.length ? ' · 칸: ' + dl.fields.slice(0, 10).join(', ') : ' · 칸 없음'})`);
      for (const b of dl.buttons) {
        let res;
        if (b.missing) res = '칸을 채우니 단추가 사라짐';
        else if (b.errors.length) { exceptions += 1; res = '[예외] ' + b.errors.join(' / ').slice(0, 200) + (b.open ? ' (창이 닫히지 않음)' : ''); }
        else if (!b.changed) res = '[변화 없음]';
        else if (b.next) res = `다음 창 "${b.next}"이 열림`;
        else if (b.open) res = '화면이 바뀌었지만 창은 열려 있음' + (b.alert ? ` · 알림: ${b.alert.slice(0, 60)}` : '');
        else res = '정상 (창 닫힘)';
        out.push(`    - "${b.label}": ${res}`);
      }
    }
    for (const f of d.forms) {
      if (f.errors.length) { exceptions += 1; out.push(`  - 화면 안 폼의 "${f.label}": [예외] ${f.errors.join(' / ').slice(0, 200)}`); }
      else if (!f.changed) out.push(`  - 화면 안 폼의 "${f.label}": [변화 없음]`);
    }
  }

  if (steps.length) {
    const failed = steps.filter((s) => s.status !== 'pass');
    exceptions += failed.length;
    out.push('', `## 4. 기능 시나리오 (probe-steps.json · ${steps.length - failed.length}/${steps.length} 통과)`);
    for (const s of steps) out.push(`- ${s.n}. ${s.label}: ${s.status === 'pass' ? '통과' : '**실패**'}${s.issues.length ? ' — ' + s.issues.join('; ').slice(0, 240) : ''}`);
  }

  const head = ['# 자동 점검 리포트', '',
    `모델을 부르지 않고 실제 브라우저(${browserName}, 1440×900)로 ${entryRel} 의 화면 ${views.length}개를 열어 잰 값이다. 업무 규칙이 맞는지는 보지 않는다.`, '',
    ...(touched.length ? [`이번 작업이 만들거나 고친 페이지: ${touched.join(', ')} (첫 화면의 메뉴와 상관없이 따로 열어 봤다. 나머지 화면은 ${entryRel} 에 원래 있던 화면이다.)`, ''] : []),
    `**판정: ${exceptions === 0 ? '통과' : '실패'}** (예외·콘솔 오류 ${exceptions}건)`, ''];
  return { reportMd: head.concat(out).join('\n') + '\n', exceptions, problems };
}

/**
 * 게이트를 한 번 돌린다. 웹 화면(index.html)이 있으면 브라우저로, 없으면 CLI 게이트(runCliGate)로 본다. 둘 다 볼 것이 없으면 { ran: false } 를 돌려준다(시험만 보면 된다).
 * live(라이브 게이트): 같은 점검을 보이는 창에서 한다. 화면을 하나씩 차례로 열고, 커서가 조작 요소로 가서 누르는 모습과 스크롤을 보여 준다. 판정 기준은 같다.
 * 도중에 그 창이 닫히면(사용자가 닫음) 숨은 창에서 처음부터 다시 점검한다.
 * @returns {Promise<{ ran: boolean, kind?: 'web'|'cli', verdict: 'pass'|'fail'|'skipped', exceptions: number|null, problems: string[], dead: number, views: string[], reportMd: string, reportPath: string|null, boardPath: string|null, reason?: string, live?: boolean }>}
 */
export async function runGate(options = {}) {
  const first = await runGateOnce(options);
  if (!first.lostWindow) return first;
  (options.onLog || (() => {}))(first.lostWindow === 'launch' ? '보이는 창을 띄우지 못해, 보이지 않는 창에서 점검합니다.' : '점검 창이 닫혀, 보이지 않는 창에서 처음부터 다시 점검합니다.');
  return runGateOnce({ ...options, live: false });
}

async function runGateOnce({ root, outDir, viewLimitSec = 120, maxViews = 6, concurrency = 3, onLog = () => {}, signal, chrome, pages = [], changed = null, live = false, anchorPid = 0, liveHidden = false } = {}) {
  const skipped = (reason) => ({ ran: false, verdict: 'skipped', exceptions: null, problems: [], dead: 0, views: [], reportMd: `# 자동 점검 리포트\n\n게이트를 돌리지 않음: ${reason}\n`, reportPath: null, boardPath: null, reason });
  const found = findEntry(root);
  if (!found) return runCliGate({ root, outDir, onLog, signal }); // 웹 화면이 없으면 CLI 결과물로 보고 실행해 본다
  // 이번 작업의 페이지가 기존 첫 화면과 상관없는 것이면 그 페이지를 첫 화면으로 삼는다(기존 결과물은 점검하지 않는다)
  const focus = focusEntry(root, found, pages, changed);
  const entry = focus.entry;
  if (focus.focused) onLog(`점검할 화면: ${entry.rel} (이번 작업의 화면). 기존 화면(${focus.left})은 이번 작업이 바꾸지 않았고 바뀐 파일을 쓰지도 않아 점검하지 않습니다.`);
  const bin = findBrowser({ explicit: chrome });
  if (!bin) return skipped('Chrome이나 Edge를 찾지 못했습니다.');
  const checkStop = () => { if (signal?.aborted) throw Object.assign(new Error('작업을 중지했습니다.'), { code: 'aborted' }); };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const site = await serveFolder(entry.serveRoot, { deny: denyServed });
  let browser;
  try {
    browser = await launchBrowser({ bin, headed: !!live && !liveHidden }); // liveHidden: 라이브 경로(커서 · 안내 띠 · 잘게 나눈 스크롤)를 숨은 창으로 돌린다(시험용)
  } catch (error) {
    await site.close();
    if (live) return { lostWindow: 'launch' }; // 보이는 창을 못 띄우는 환경이면 숨은 창으로 점검한다
    return skipped(String(error?.message || error));
  }
  // 뒤에서 띄운 창은 앱 창 뒤에 깔리므로, 앱 창이 있는 모니터의 맨 앞으로 올린다(창 크기를 맞추기 전에 옮겨야 그 모니터 크기에 맞는다)
  if (live && !liveHidden) {
    const raised = await browser.front({ anchorPid }).catch(() => ({ ok: false }));
    if (raised.ok && (raised.above || raised.front)) onLog(`점검 창을 ${anchorPid ? 'Orchestra 창이 있는 화면의 ' : ''}맨 앞에 띄웠습니다.`);
    else onLog('점검 창을 맨 앞으로 올리지 못했습니다. 작업 표시줄에서 브라우저 창을 눌러 보세요(점검은 그대로 진행합니다).');
  }
  // 라이브에서도 숨은 창을 하나 더 띄운다: 보이는 창이 화면을 하나씩 보여 주는 동안 나머지 화면을 함께 점검해, 화면이 많은 결과물도 시간이 늘지 않게 한다
  let hidden = null;
  if (live) { try { hidden = await launchBrowser({ bin }); } catch { hidden = null; } }
  const hook = live ? HOOK + LIVE_HOOK : HOOK;
  const hud = (page, text) => (live ? page.evaluate(`__hud(${JSON.stringify(`0토큰 게이트 · ${text}`)})`).catch(() => {}) : null);
  if (live) onLog(`라이브 게이트: 보이는 창에서 점검합니다(화면을 하나씩 차례로 열어 눌러 봅니다${hidden ? ' · 화면이 여럿이면 나머지는 숨은 창이 함께 봅니다' : ''}. 창을 닫으면 숨은 창에서 다시 점검합니다).`);
  const openers = (page, view) => async () => {
    checkStop();
    await page.navigate('about:blank', { waitMs: 100 });
    await page.send('Storage.clearDataForOrigin', { origin: site.base, storageTypes: 'local_storage,session_storage,indexeddb,cookies' }).catch(() => {});
    await page.navigate(site.base + (view.page || entry.entry), { waitMs: 600 });
    if (view.nav) { const ok = await page.evaluate(`__nav(${JSON.stringify(view.nav)})`).catch(() => false); await sleep(350); return ok; }
    return true;
  };

  try {
    // 화면 찾기: 메뉴·탭 후보를 하나씩 눌러 실제로 화면이 바뀌는 것만 남긴다
    // 이번 작업이 손댄 페이지는 첫 화면 바로 다음에 넣는다(메뉴에 없어도 본다). 그만큼 볼 화면 수를 늘려 기존 화면 점검이 밀려나지 않게 한다.
    const extra = touchedPages(root, entry, pages);
    const views = [{ label: '첫 화면', nav: '', page: '' }, ...extra.map((p) => ({ label: p.label, nav: '', page: p.page, touched: true }))];
    const viewLimit = maxViews + extra.length;
    // 기존 결과물 옆에 새 페이지를 만든 작업(첫 화면은 손대지 않았고, 따로 손댄 페이지가 있다): 이번에 만든 페이지를 앞세운다.
    // 보이는 창에는 손댄 페이지만 보여 주고 기존 화면은 숨은 창에서 본다. 보이는 창이 예전 결과물부터 열면 "예전 것을 또 만들고 있다"로 보인다.
    const entryFile = path.resolve(root, entry.rel).toLowerCase();
    const aside = extra.length > 0 && !(pages || []).some((rel) => path.resolve(root, String(rel)).toLowerCase() === entryFile);
    const split = aside && live && !!hidden;
    const lead = aside ? 1 : 0; // 모음 보드에 스크롤 중간 모습까지 싣는 화면
    const scout = await (split ? hidden : browser).newPage({ isolated: true, hook: split ? HOOK : hook });
    let candidates = []; let anchors = [];
    try {
      await openers(scout, views[0])();
      await hud(scout, '화면(메뉴 · 탭)을 찾는 중');
      const found = await scout.evaluate('__views()').catch(() => []);
      anchors = found.filter((c) => c.anchor);
      candidates = found.filter((c) => !c.anchor); // 목차 링크는 화면 후보에서 빼고, 전수 클릭에서 다른 링크처럼 눌러 본다
      for (const c of candidates) {
        if (views.length >= viewLimit) break;
        checkStop();
        if (c.page) { if (!views.some((v) => v.page === c.page)) views.push({ label: c.label, nav: '', page: c.page }); continue; }
        await openers(scout, views[0])();
        await scout.evaluate('__mark()');
        const a = await scout.evaluate('(() => { const s = __snap(); return s.u + "|" + (document.body ? document.body.innerText : ""); })()');
        const pre = await scout.evaluate('__state()').catch(() => null);
        if (!(await scout.evaluate(`__nav(${JSON.stringify(c.label)})`).catch(() => false))) continue;
        await sleep(400);
        const b = await scout.evaluate('(() => { const s = __snap(); return s.u + "|" + (document.body ? document.body.innerText : ""); })()').catch(() => a);
        const dlg = await scout.evaluate('__dlg()').catch(() => null);
        if (digits(a) !== digits(b) && !(dlg && dlg.isNew)) {
          // 같은 문서에서 일부만 바뀐 상태인지 잰다. 문서 모습을 읽지 못하면(누르자 다른 문서로 넘어감 등) 전부 점검한다
          const post = pre ? await scout.evaluate('__state()').catch(() => null) : null;
          const part = pre && post ? partialChange(pre, post) : { partial: false, why: '누르기 전후의 문서 모습을 읽지 못함' };
          views.push({ label: c.label, nav: c.label, page: '', partial: part });
        }
      }
    } finally { await scout.close(); }
    const navLabels = candidates.map((c) => c.label);
    onLog(`화면 ${views.length}개를 찾았습니다: ${views.map((v) => v.label).join(', ')}${extra.length ? ` (이번 작업이 손댄 페이지 ${extra.map((p) => p.label).join(', ')} 포함 · 나머지는 ${entry.rel} 의 기존 화면${split ? ' · 보이는 창에는 손댄 페이지만 띄우고 기존 화면은 숨은 창에서 봅니다' : ''})` : ''}`);
    const partials = views.filter((v) => v.partial?.partial);
    if (partials.length) onLog(`첫 화면과 같은 문서에서 탭 · 단추로 일부만 바뀐 화면 ${partials.length}개(${partials.map((v) => `${v.label}: ${v.partial.why}`).join(' / ')})는 바뀐 자리만 재고 새로 나타난 조작 요소만 눌러 봅니다. 문서 전체 스크롤 · 전수 클릭 · Tab 초점 순회는 첫 화면에서 한 것으로 갈음합니다.`);
    if (anchors.length) onLog(`같은 문서 안으로 스크롤만 하는 목차 링크 ${anchors.length}개(${anchors.slice(0, 4).map((c) => c.label).join(', ')}${anchors.length > 4 ? ' …' : ''})는 화면으로 세지 않고 전수 클릭에서 눌러 봅니다.`);

    // 보이는 창에서는 한 번에 한 화면만 본다(여러 탭을 동시에 돌리면 맨 앞 탭만 보인다). 일꾼 0번이 보이는 창, 나머지는 숨은 창이다.
    const lanes = live ? [browser, ...(hidden ? Array.from({ length: Math.max(1, concurrency - 1) }, () => hidden) : [])] : Array.from({ length: concurrency }, () => browser);
    const work = async (view, index, lane) => {
      const shown = live && lane === browser; // 이 화면을 보이는 창에서 보는가
      const page = await lane.newPage({ isolated: true, hook: shown ? hook : HOOK });
      const liveState = shown ? { x: 720, y: 450, view: view.label } : null;
      // 첫 화면과 같은 문서에서 탭 · 단추로 일부만 바뀐 화면: 바뀐 자리만 재고, 새로 나타난 조작 요소만 눌러 본다(partialChange)
      const part = view.partial?.partial ? view.partial : null;
      const one = { label: view.label, shot: '', measure: null, deep: null, tile: null, ...(live ? { shown } : {}),
        ...(view.partial ? { partial: { partial: !!part, why: view.partial.why, text: view.partial.text, controls: view.partial.controls, range: view.partial.range || null, fresh: view.partial.fresh || 0 } } : {}) };
      try {
        const open = openers(page, view);
        page.errors.length = 0; page.failed.length = 0;
        if (!(await open())) throw new Error('화면으로 들어가지 못했습니다');
        if (shown && part) await hud(page, `${view.label} · 첫 화면과 같은 문서라 바뀐 자리만 점검하는 중`);
        const loadErrors = [...new Set(page.errors)].slice(0, 8); const failed = [...new Set(page.failed)].slice(0, 8);
        // 일부만 바뀐 화면에서 새로 나타난 조작 요소(누르기 전에는 없던 요소) 수
        const freshNow = part ? (await page.evaluate('__ctl(false)').catch(() => [])).filter((c) => !c.old).length : 0;
        const measure = await measurePage(page, { focus: !part, reducedMotion: index === 0 });
        // 일부만 바뀐 화면에 새 조작 요소가 나타났으면, 누른 탭 · 단추에서부터 Tab 으로 그 자리의 초점 표시만 본다(문서 전체 Tab 순회는 첫 화면에서 했다)
        if (freshNow > 0) {
          const f = await focusWalk(page, Math.min(30, freshNow + 4), { start: '(() => { const el = window.__navEl; if (!el || !el.isConnected || !el.focus) return false; el.focus({ preventScroll: true }); return document.activeElement === el; })()' }).catch(() => null);
          if (f) measure.focus = f;
        }
        one.measure = { ...measure, pageHeight: measure.layout.scrollHeight, errors: loadErrors, failedRequests: failed };
        const L = measure.layout;
        const bad = loadErrors.length || failed.length || L.scrollWidth > L.clientWidth + 1 || L.brokenText.length || L.clippedText.length || measure.focus?.noIndicator.length;
        const note = loadErrors[0] || L.brokenText[0]?.hit || (L.clippedText[0] ? `글자 잘림: ${L.clippedText[0].el} ${L.clippedText[0].why}` : '') || (L.scrollWidth > L.clientWidth + 1 ? '가로 넘침' : '');
        // 갈무리는 측정과 따로 한다. 갈무리를 못 해도 측정 · 스크롤 · 전수 클릭은 그대로 하고, 판정에는 넣지 않는다(리포트에 "갈무리하지 못함"으로 적는다).
        // 짧은 화면은 전처럼 통짜 한 장. 긴 화면(vh 구간 · 아주 긴 문서 · 통짜 갈무리 실패)은 창 크기 그대로 스크롤 지점 몇 곳을 찍는다(보드 6장 안에서 앞 화면에 더 준다).
        // 탭 · 메뉴를 눌러 들어간 화면이 긴 화면이면, 맨 위(첫 화면과 같은 그림) 대신 누른 자리 한 장을 찍는다
        const navY = view.nav ? await page.evaluate('typeof window.__navY === "number" ? window.__navY : null').catch(() => null) : null;
        let cap = null;
        try { cap = await captureView(page, 1440, outDir, `view-${index + 1}`, navY !== null ? { ys: [Math.max(0, navY - 160)] } : { points: index === lead ? Math.max(3, Math.min(5, 7 - views.length)) : 3 }); }
        catch (error) { if (error?.code === 'aborted') throw error; one.shotError = String(error?.message || error).slice(0, 200); }
        if (cap) {
          one.shot = path.basename(cap.shots[0].pngPath);
          one.measure.pageHeight = cap.pageHeight;
          const scrolled = cap.mode === 'scroll';
          if (scrolled) { one.shotMode = 'scroll'; one.shotWhy = cap.why + (navY !== null ? ' · 눌러 바뀐 자리를 찍음' : ''); one.shots = cap.shots.map((s) => ({ at: s.at, file: path.basename(s.pngPath) })); }
          one.tile = { label: scrolled ? `${view.label} · ${navY !== null ? '누른 자리' : shotPlace(cap.shots[0].at)}` : view.label, status: bad ? 'fail' : 'info', note, imgPath: cap.shots[0].pngPath };
          one.extraTiles = cap.shots.slice(1).map((s) => ({ label: `${view.label} · ${shotPlace(s.at)}`, status: 'info', note: '', imgPath: s.pngPath }));
        }
        // 스크롤 순회. 통짜로 찍은 첫 화면이 길면 중간 모습 두 장을 모음 보드에 더한다(스크롤 지점을 이미 찍은 화면은 더 찍지 않는다)
        // 일부만 바뀐 화면은 바뀐 자리(새로 보이게 된 글이 걸친 범위, 모르면 누른 자리부터 한 화면)만 내려 본다
        const region = part ? (part.range || (navY !== null ? [navY, navY + 900] : [0, 900])) : null;
        try {
          one.scroll = await scrollTour(page, { live: liveState, checkStop, outDir, name: `view-${index + 1}`, frames: !part && index === lead && cap?.mode === 'full' ? 2 : 0, errorsFrom: cap?.errorsFrom, range: region });
          one.extraTiles = [...(one.extraTiles || []), ...one.scroll.shots.map((s) => ({ label: `${view.label} · 스크롤 ${s.at}%`, status: 'info', note: '', imgPath: s.pngPath }))];
          delete one.scroll.shots;
        } catch (error) { if (error?.code === 'aborted') throw error; one.scroll = null; }
        one.deep = await deepView(page, { open, navLabels, limitMs: viewLimitSec * 1000, checkStop, live: liveState, only: !!part });
        if (shown) await hud(page, `${view.label} · 점검 끝`);
        const clicked = part ? `조작 요소 ${one.deep.controls}개 중 첫 화면에도 있던 ${one.deep.skipped}개는 첫 화면에서 이미 점검해 되풀이하지 않음 · 새로 나타난 ${one.deep.fresh}개 중 ${one.deep.tried}개 누름` : `조작 요소 ${one.deep.controls}개 중 ${one.deep.tried}개 누름`;
        onLog(`${view.label}: ${clicked} · 창 ${one.deep.dialogs.length}개 · 예외 ${one.deep.clickErrors.length}건${one.scroll?.steps ? ` · ${one.scroll.region ? '바뀐 자리 ' : ''}스크롤 ${one.scroll.steps}단계(예외 ${one.scroll.errors.length}건)` : ''}${one.shotError ? ` · 갈무리하지 못함(${one.shotError.slice(0, 80)})` : one.shotMode === 'scroll' ? ` · 긴 화면이라 창 크기 그대로 스크롤 지점 ${one.shots.length}곳을 갈무리` : ''}`);
      } catch (error) {
        if (error?.code === 'aborted') throw error;
        one.error = String(error?.message || error).slice(0, 200);
        onLog(`${view.label}: 점검 중 오류 — ${one.error}`);
      } finally { await page.close().catch(() => {}); }
      return one;
    };
    let results;
    if (split) {
      // 손댄 페이지는 보이는 창에서 하나씩, 기존 화면은 그동안 숨은 창에서. 결과의 순서는 views 그대로 둔다.
      results = new Array(views.length);
      const indexed = views.map((view, index) => ({ view, index }));
      const run = (list, size, lane) => pool(list, size, async ({ view, index }) => { results[index] = await work(view, index, lane); });
      await Promise.all([run(indexed.filter((x) => x.view.touched), 1, browser), run(indexed.filter((x) => !x.view.touched), Math.max(1, concurrency - 1), hidden)]);
    } else results = await pool(views, lanes.length, (view, index, slot) => work(view, index, lanes[slot]));

    if (live && browser.closed) return { lostWindow: true }; // 점검 도중 창이 닫혔다: 이 결과는 버린다

    let steps = [];
    const stepsFile = ['tests/probe-steps.json', 'probe-steps.json'].map((rel) => path.join(root, rel)).find((file) => existsSync(file));
    if (stepsFile) {
      try { steps = (await runSteps(hidden || browser, { base: site.base, steps: JSON.parse(readFileSync(stepsFile, 'utf8')), outDir, firstPath: entry.entry })).results; }
      catch (error) { onLog(`시나리오를 돌리지 못했습니다: ${String(error?.message || error).slice(0, 160)}`); }
    }

    let boardPath = null;
    // 화면별 갈무리를 먼저 싣고, 남는 자리에 스크롤 중간 모습을 싣는다(보드는 6장까지)
    // 새 페이지를 만든 작업이면 그 페이지를 보드의 맨 앞에 싣는다(끝난 뒤 결과 카드에 보이는 그림이 이 보드다)
    const boardOrder = aside ? [...results.filter((_, i) => views[i].touched), ...results.filter((_, i) => !views[i].touched)] : results;
    try { boardPath = await buildReviewBoard(hidden || browser, [...boardOrder.map((r) => r.tile), ...boardOrder.flatMap((r) => r.extraTiles || [])].filter(Boolean), path.join(outDir, 'review-board.jpg')); }
    catch (error) { onLog(`모음 보드를 만들지 못했습니다: ${String(error?.message || error).slice(0, 160)}`); }

    const report = buildReport({ views: results, steps, browserName: browser.version, entryRel: entry.rel, touched: extra.map((p) => p.label) });
    const exceptions = report.exceptions; // 리포트 머리줄 · gate.json · 엔진의 판정이 모두 이 한 수에서 나온다
    const reportPath = path.join(outDir, 'gate-report.md');
    writeFileSync(reportPath, report.reportMd, 'utf8');
    if (live && browser.closed) return { lostWindow: true };
    writeFileSync(path.join(outDir, 'gate.json'), JSON.stringify({ entry: entry.rel, browser: browser.version, live: !!live, exceptions, views: results.map(({ tile, extraTiles, ...rest }) => rest), steps }, null, 1), 'utf8');
    return { ran: true, kind: 'web', verdict: exceptions === 0 ? 'pass' : 'fail', exceptions, problems: report.problems, dead: results.reduce((n, r) => n + (r.deep?.dead.length || 0), 0),
      views: results.map((r) => r.label), reportMd: report.reportMd, reportPath, boardPath, live: !!live };
  } catch (error) {
    if (live && error?.code !== 'aborted' && browser.closed) return { lostWindow: true }; // 화면을 찾는 도중 창이 닫혔다
    throw error;
  } finally {
    await browser.close().catch(() => {});
    if (hidden) await hidden.close().catch(() => {});
    await site.close().catch(() => {});
  }
}

/** 모델이 쓴 코드를 실행할 때 넘길 환경 변수. API 키 같은 값이 넘어가지 않도록 추린다. */
function safeEnv() {
  const env = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ComSpec', 'PATHEXT', 'windir', 'HOME', 'LANG']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

// ---------------------------------------------------------------- CLI 게이트
const CLI_EXT = /\.(mjs|cjs|js|py)$/i;
const CLI_NAMES = ['cli', 'main', 'index', 'app', 'run'];
const SAMPLE_DIRS = ['samples', 'sample', 'examples', 'example', 'inputs', 'input'];
const SAMPLE_EXT = new Set(['.csv', '.tsv', '.txt', '.json', '.log', '.xml', '.yaml', '.yml', '.md']);

/** CLI 결과물의 진입 파일을 찾는다(작업 폴더 기준 상대 경로). package.json 의 bin·main → 최상위의 cli/main/index/app/run → 최상위에 하나뿐인 실행 파일. 없으면 null. */
export function findCliEntry(root) {
  const isFile = (rel) => { try { return statSync(path.join(root, ...rel.split('/'))).isFile(); } catch { return false; } };
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && typeof pkg.bin === 'object' ? Object.values(pkg.bin)[0] : null;
    for (const candidate of [bin, pkg.main]) {
      const rel = typeof candidate === 'string' ? candidate.replace(/\\/g, '/').replace(/^\.\//, '') : '';
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && CLI_EXT.test(rel) && isFile(rel)) return rel;
    }
  } catch { /* package.json 이 없거나 깨짐 */ }
  let names = [];
  try { names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isFile() && CLI_EXT.test(e.name) && !/\.(test|spec|config)\./i.test(e.name)).map((e) => e.name).sort(); } catch { return null; }
  for (const key of CLI_NAMES) { const hit = names.find((n) => n.toLowerCase().startsWith(`${key}.`) && n.split('.').length === 2); if (hit) return hit; }
  return names.length === 1 ? names[0] : null;
}

/** 실행해 볼 샘플 입력을 찾는다(상대 경로, 최대 max개). samples/·examples/·input/ 안의 글 파일과, 최상위의 sample*·example*·input* 글 파일. */
export function findSampleInputs(root, { max = 3, maxBytes = 2_000_000 } = {}) {
  const out = [];
  const take = (dir, rel, match) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !SAMPLE_EXT.has(path.extname(entry.name).toLowerCase()) || !match(entry.name)) continue;
      try { if (statSync(path.join(dir, entry.name)).size > maxBytes) continue; } catch { continue; }
      out.push(rel ? `${rel}/${entry.name}` : entry.name);
    }
  };
  for (const name of SAMPLE_DIRS) take(path.join(root, name), name, () => true);
  // data/ 는 넣지 않는다: 폴더를 통째로 읽는 프로그램(인자가 폴더 경로)에 파일 하나를 인자로 주면 멀쩡한 프로그램이 예외로 끝난다. 샘플이 없으면 인자 없이 돌린다.
  take(root, '', (name) => /^(sample|example|input)/i.test(name));
  return out.slice(0, max);
}

/**
 * 프로그램과 그것이 띄운 자식들까지 멈춘다. Windows 에서 child.kill() 은 그 프로세스 하나만 끝내서,
 * 손자 프로세스(예: node --test 가 파일마다 띄우는 프로세스)가 출력 통로를 쥔 채 남으면 'close' 가 영영 오지 않는다.
 */
export function stopTree(child) {
  if (!child || child.exitCode !== null || child.signalCode) { try { child?.kill(); } catch { /* 이미 끝남 */ } return; }
  if (process.platform === 'win32' && child.pid) {
    try { const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); killer.on('error', () => { try { child.kill(); } catch { /* 이미 끝남 */ } }); }
    catch { try { child.kill(); } catch { /* 이미 끝남 */ } }
    return;
  }
  try { child.kill('SIGKILL'); } catch { /* 이미 끝남 */ }
}
/** 멈춘 뒤에도 'close' 가 오지 않으면(출력 통로를 남이 쥐고 있으면) 기다리지 않고 통로를 닫아 끝낸다. */
function closeAfterStop(child, graceMs = 4000) {
  const timer = setTimeout(() => { try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* 이미 닫힘 */ } }, graceMs);
  timer.unref?.();
  child.once('close', () => clearTimeout(timer));
}

function runProgram(cmd, args, { cwd, input = '', timeoutMs, signal }) {
  return new Promise((resolve) => {
    let stdout = ''; let stderr = ''; let timedOut = false; let child;
    try { child = spawn(cmd, args, { cwd, env: safeEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { resolve({ started: false, error: String(error?.message || error) }); return; }
    const stop = () => { stopTree(child); closeAfterStop(child); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    const done = (result) => { clearTimeout(timer); signal?.removeEventListener('abort', stop); resolve(result); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (stdout.length < 1_000_000) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < 200_000) stderr += chunk; });
    child.stdin.on('error', () => {}); // 입력을 읽지 않고 끝나는 프로그램
    child.stdin.end(input);
    child.on('error', (error) => done({ started: false, error: String(error?.message || error) }));
    child.on('close', (code, sig) => done({ started: true, code, signal: sig, stdout, stderr, timedOut }));
  });
}
const crashed = (run) => /^\s+at .+:\d+:\d+\)?\s*$/m.test(run.stderr) || /Traceback \(most recent call last\)/.test(run.stderr);

/**
 * CLI 게이트(0토큰). 진입 파일을 샘플 입력마다 두 번씩 실행해 본다. 샘플 경로를 인자로 주고 같은 내용을 표준 입력으로도 흘려 준다.
 * 판정에 넣는 것: 잡히지 않은 예외(스택 추적), 같은 입력을 다시 돌렸을 때 달라지는 출력.
 * 스택 추적 없이 0이 아닌 코드로 끝난 것과 시간 초과는 리포트에 적기만 한다(입력을 받는 방식이 다르거나 계속 도는 프로그램일 수 있다).
 */
export async function runCliGate({ root, outDir, timeoutMs = 20000, onLog = () => {}, signal } = {}) {
  const skipped = (reason) => ({ ran: false, verdict: 'skipped', exceptions: null, problems: [], dead: 0, views: [], reportMd: `# 자동 점검 리포트\n\n게이트를 돌리지 않음: ${reason}\n`, reportPath: null, boardPath: null, reason });
  const entry = findCliEntry(root);
  if (!entry) return skipped('열어 볼 웹 화면(index.html)도, 실행해 볼 CLI 진입 파일도 찾지 못했습니다.');
  const python = /\.py$/i.test(entry);
  const cmd = python ? 'python' : process.execPath;
  const shown = python ? 'python' : 'node';
  const samples = findSampleInputs(root);
  const cases = samples.length ? samples : [null];
  const lines = []; const problems = []; let exceptions = 0;
  for (const sample of cases) {
    const label = sample || '(입력 없이 실행)';
    const args = sample ? [entry, sample] : [entry];
    const input = sample ? readFileSync(path.join(root, ...sample.split('/')), 'utf8') : '';
    const runs = [];
    for (let i = 0; i < 2; i++) {
      if (signal?.aborted) throw Object.assign(new Error('작업을 중지했습니다.'), { code: 'aborted' });
      const run = await runProgram(cmd, args, { cwd: root, input, timeoutMs, signal });
      if (!run.started) return skipped(`${shown} 을(를) 실행하지 못했습니다: ${run.error}`);
      runs.push(run);
      if (run.timedOut) break; // 끝나지 않는 프로그램(서버 등)은 한 번만 기다린다
    }
    if (signal?.aborted) throw Object.assign(new Error('작업을 중지했습니다.'), { code: 'aborted' });
    const a = runs[0]; const b = runs[1] || runs[0];
    const found = [];
    const slow = runs.some((run) => run.timedOut);
    if (slow) problems.push(`${label}: ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않아 멈췄습니다(서버처럼 계속 도는 프로그램일 수 있습니다)`);
    else {
      const bad = crashed(a) ? a : crashed(b) ? b : null;
      if (bad) found.push(`잡히지 않은 예외로 끝났습니다: ${bad.stderr.trim().split(/\r?\n/).find((l) => /Error|Exception/.test(l)) || '스택 추적'}`.slice(0, 300));
      if (a.code !== b.code || a.stdout !== b.stdout) found.push('같은 입력을 두 번 돌렸는데 출력이 다릅니다');
    }
    exceptions += found.length;
    if (!found.length && !slow && a.code !== 0) problems.push(`${label}: 종료 코드 ${a.code}${a.stderr.trim() ? ` — ${a.stderr.trim().split(/\r?\n/)[0].slice(0, 160)}` : ''}`);
    lines.push(`## ${label}`, '', `- 실행: \`${shown} ${args.join(' ')}\` (같은 내용을 표준 입력으로도 줌) × 2`, `- 종료 코드: ${a.code ?? '없음'} / ${b.code ?? '없음'} · 출력 ${a.stdout.length}자`,
      ...(found.length ? found.map((f) => `- **실패**: ${f}`) : ['- 예외 없음 · 다시 돌려도 출력이 같음']),
      ...(a.stderr.trim() ? ['', '오류 출력(앞부분):', '', '```', a.stderr.trim().slice(0, 1500), '```'] : []),
      ...(a.stdout.trim() ? ['', '출력(앞부분):', '', '```', a.stdout.trim().slice(0, 1500), '```'] : []), '');
    onLog(`${label}: ${found.length ? found.join(' · ') : '예외 없음 · 재실행 출력 같음'}`);
  }
  const reportMd = ['# 자동 점검 리포트 (CLI)', '', `- 진입 파일: ${entry}`, `- 샘플 입력: ${samples.length ? samples.join(', ') : '찾지 못해 입력 없이 실행'}`, '',
    `**판정: ${exceptions === 0 ? '통과' : '실패'}** (예외·재실행 불일치 ${exceptions}건)`, '', ...lines,
    ...(problems.length ? ['## 적어만 두는 것(판정에는 넣지 않음)', '', ...problems.map((p) => `- ${p}`), ''] : [])].join('\n');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const reportPath = path.join(outDir, 'gate-report.md');
  writeFileSync(reportPath, reportMd, 'utf8');
  writeFileSync(path.join(outDir, 'gate.json'), JSON.stringify({ kind: 'cli', entry, samples, exceptions, problems }, null, 1), 'utf8');
  return { ran: true, kind: 'cli', verdict: exceptions === 0 ? 'pass' : 'fail', exceptions, problems, dead: 0, views: cases.map((c) => c || '입력 없이 실행'), reportMd, reportPath, boardPath: null };
}

function findTestFiles(root) {
  const out = [];
  const walk = (dir, rel, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name === 'node_modules') continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), child, depth + 1);
      else if (/\.test\.(mjs|cjs|js)$/.test(entry.name)) out.push(child);
    }
  };
  walk(path.join(root, 'tests'), 'tests', 0);
  return out.sort();
}

/**
 * 작업 폴더의 tests/ 아래 시험(*.test.mjs|js|cjs)을 node --test 로 돌린다. 시험이 없으면 { ran: false, failures: 0 }.
 * 시험이 아예 돌지 않으면(문법 오류 등) failures 를 1 이상으로 잡는다.
 */
export function runTests({ root, timeoutMs = 120000, signal } = {}) {
  const files = findTestFiles(root);
  if (!files.length) return Promise.resolve({ ran: false, failures: 0, passed: 0, total: 0, output: '시험 파일이 없습니다(tests/*.test.mjs).', files: 0 });
  const env = safeEnv();
  return new Promise((resolve) => {
    let out = '';
    const child = spawn(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => { stopTree(child); closeAfterStop(child); };
    const timer = setTimeout(() => { out += '\n(시간 상한에 걸려 시험을 멈춤)\n'; stop(); }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    const take = (chunk) => { if (out.length < 400_000) out += chunk; };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', take); child.stderr.on('data', take);
    child.on('error', (error) => { clearTimeout(timer); resolve({ ran: true, failures: 1, passed: 0, total: 0, output: `시험을 시작하지 못했습니다: ${error.message}`, files: files.length }); });
    child.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      const pick = (name) => { const m = out.match(new RegExp(`^# ${name} (\\d+)`, 'm')); return m ? Number(m[1]) : null; };
      const fail = pick('fail'); const pass = pick('pass'); const total = pick('tests');
      const cancelled = pick('cancelled') || 0;
      const failures = fail === null ? 1 : fail + cancelled;
      resolve({ ran: true, failures, passed: pass ?? 0, total: total ?? 0, output: out, files: files.length, parsed: fail !== null });
    });
  });
}

/** 시험 출력에서 실패한 것만 추린다(모델과 화면에 보여 줄 짧은 글). */
export function summarizeTestOutput(result, max = 6000) {
  if (!result.ran) return result.output;
  const head = `시험 ${result.total}개 · 통과 ${result.passed} · 실패 ${result.failures}`;
  if (!result.failures) return head;
  const lines = result.output.split(/\r?\n/);
  const picked = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*not ok /.test(lines[i])) continue;
    picked.push(lines[i].trim());
    for (let j = i + 1; j < Math.min(lines.length, i + 30); j++) {
      if (/^\s*(not ok|ok) /.test(lines[j])) break;
      if (/error:|message:|expected:|actual:|operator:|code:|at /.test(lines[j])) picked.push('  ' + lines[j].trim());
    }
  }
  const body = picked.length ? picked.join('\n') : result.output.slice(-max);
  return `${head}\n${body}`.slice(0, max);
}
