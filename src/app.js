// 「読破か、爆破か」モック。文章はすべて content/ から読む（画面に直書きしない）。
const KEY = 'ytw-save', VER = 1, DEBUG = true; // DEBUG: 管理画面を有効にする（モックでは常に有効）
const $app = document.getElementById('app'), $admin = document.getElementById('admin');
let C = {}, state, cleanups = [];

// ---------- 小道具 ----------
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const k in attrs) {
    const v = attrs[k];
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat(3).filter(x => x != null && x !== false));
  return e;
};
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
// 縦書きの中の1〜2桁の数字を横に寝かせない
const vt = text => String(text).split(/(\d+)/).map((p, i) => (i % 2 && p.length <= 2) ? h('span', { class: 'tcy' }, p) : p);
const emph = (text, list = []) => {
  if (!list.length) return vt(text);
  const esc = [...list].sort((a, b) => b.length - a.length).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return text.split(new RegExp(`(${esc.join('|')})`)).map((p, i) => i % 2 ? h('span', { class: 'em' }, vt(p)) : vt(p));
};
// 答えの表記ゆれを吸収する
export const norm = s => (s || '').normalize('NFKC').replace(/[\s「」『』"'、。]/g, '')
  .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).toLowerCase();
// ISBN（978/979 で始まる13桁）だけ採用。192 で始まる下段は無視
export const asIsbn = raw => { const c = String(raw).replace(/\D/g, ''); return /^97[89]\d{10}$/.test(c) ? c : null; };
export const kanji = n => {
  const d = '〇一二三四五六七八九'; if (n < 10) return d[n];
  const H = Math.floor(n / 100), T = Math.floor(n % 100 / 10), O = n % 10;
  return (H ? (H > 1 ? d[H] : '') + '百' : '') + (T ? (T > 1 ? d[T] : '') + '十' : '') + (O ? d[O] : '');
};

// バーコードの読み取り器。ブラウザ標準が EAN-13 を読めるならそれを、
// 読めない端末（iPhone の Safari など）では同梱のライブラリ（vendor/barcode-detector）を使う
let detectorPromise = null;
export function getDetector() {
  return detectorPromise ??= (async () => {
    try {
      if ('BarcodeDetector' in window && (await window.BarcodeDetector.getSupportedFormats()).includes('ean_13'))
        return Object.assign(new window.BarcodeDetector({ formats: ['ean_13'] }), { kind: 'native' });
    } catch { }
    const lib = await import('../vendor/barcode-detector/ponyfill.js');
    const base = new URL('../vendor/barcode-detector/', import.meta.url).href;
    lib.prepareZXingModule({ overrides: { locateFile: (path, prefix) => path.endsWith('.wasm') ? base + path : prefix + path } }); // 外部CDNではなく同梱の wasm を読む
    return Object.assign(new lib.BarcodeDetector({ formats: ['ean_13'] }), { kind: 'vendor' });
  })().catch(e => { detectorPromise = null; throw e; });
}

// ---------- 保存 ----------
const fresh = () => ({ v: VER, scene: 'entrance', receiptOk: false, profile: null, solved: [], current: null, opt: { tts: true, fast: false, receipt: 'camera' } });
const load = () => {
  try {
    const s = JSON.parse(localStorage.getItem(KEY)), f = fresh();
    // 欠けた項目があっても止まらないよう、初期値に重ねる
    if (s && s.v === VER) return { ...f, ...s, solved: Array.isArray(s.solved) ? s.solved : [], opt: { ...f.opt, ...s.opt }, profile: s.profile?.job && s.profile?.age ? s.profile : null };
  } catch { }
  return fresh();
};
const save = () => localStorage.setItem(KEY, JSON.stringify(state));

// ---------- 読み上げ ----------
let speakToken = 0, speakTimer = null, audioEl = null;
function stopSpeech() {
  speakToken++; clearTimeout(speakTimer);
  if (window.speechSynthesis) speechSynthesis.cancel();
  if (audioEl) { audioEl.pause(); audioEl = null; }
}
function speak(line, onend) {
  stopSpeech();
  const tok = speakToken, text = line.text ?? line;
  let fired = false;
  const end = () => { if (fired || tok !== speakToken) return; fired = true; clearTimeout(speakTimer); onend(); };
  if (line.audio) { audioEl = new Audio(line.audio); audioEl.onended = end; audioEl.onerror = end; audioEl.play().catch(end); return; }
  const n = C.config.narration;
  if (state.opt.tts && !state.opt.fast && window.speechSynthesis) {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = n.lang; u.rate = n.rate; u.pitch = n.pitch; u.onend = end; u.onerror = end;
    speechSynthesis.speak(u);
    speakTimer = setTimeout(end, 3000 + text.length * 400); // 声が無い端末でも止まらないように
    return;
  }
  speakTimer = setTimeout(end, state.opt.fast ? 250 : Math.max(1500, text.length * 160));
}
// 一文ずつ字幕を出して読み上げる。最後の一文は「次へ」で進む
function narrate(lines, onDone, { vertical = false, heading } = {}) {
  const T = C.ui.call; let i = -1, t = null, finished = false;
  const text = h('p');
  const box = vertical ? h('div', { class: 'vbox' }, heading && h('h2', {}, vt(heading)), text) : h('div', { class: 'sub' }, text);
  const finish = () => { if (finished) return; finished = true; clearTimeout(t); stopSpeech(); onDone(); };
  const show = () => {
    const l = lines[i]; text.replaceChildren(...vt(l.text ?? l));
    text.classList.remove('fade'); void text.offsetWidth; text.classList.add('fade');
    speak(l, () => { if (i < lines.length - 1) t = setTimeout(step, state.opt.fast ? 100 : 600); });
  };
  const step = () => { clearTimeout(t); if (finished) return; i++; if (i >= lines.length) return finish(); show(); };
  cleanups.push(() => { finished = true; clearTimeout(t); });
  step();
  return {
    box, controls: h('div', { class: 'row' },
      h('button', { class: 'ghost', onclick: () => { if (!finished) { clearTimeout(t); show(); } } }, T.replay),
      h('button', { class: 'btn', onclick: step }, T.next),
      h('button', { class: 'ghost', onclick: finish }, T.skip))
  };
}

// ---------- 画面の土台 ----------
function reset() { cleanups.forEach(f => f()); cleanups = []; stopSpeech(); }
function mount({ bg, dim = .45, blur = 3, cls = '', badge } = {}, ...nodes) {
  $app.className = '';
  $app.style.setProperty('--bgimg', bg ? `url("${new URL(bg, document.baseURI).href}")` : 'none');
  $app.style.setProperty('--dim', dim); $app.style.setProperty('--blur', blur + 'px');
  const kids = [h('div', { class: 'scene ' + cls }, ...nodes)];
  if (C.ui.mockBanner) kids.unshift(h('div', { class: 'mockbar' }, C.ui.mockBanner)); // 公式ページと誤解されないための断り書き
  if (badge) kids.push(h('div', { class: 'badge' }, badge));
  if (DEBUG) kids.push(h('button', { class: 'dbg', 'aria-label': '管理画面', onclick: openAdmin }, '管'));
  $app.replaceChildren(...kids);
}
function go(id) { reset(); state.scene = id; save(); SCENES.find(s => s.id === id).run(); }
const later = (fn, ms) => { const t = setTimeout(fn, state.opt.fast ? Math.min(ms, 200) : ms); cleanups.push(() => clearTimeout(t)); };
const nextBtn = (onclick, label = C.ui.final.next) => h('button', { class: 'btn', onclick }, label);
const bookOf = id => C.books.books.find(b => b.id === id);
const fstep = id => C.final.steps.find(s => s.id === id);

// ---------- 部品 ----------
function profileForm(vals, frozen, onSubmit) {
  const P = C.sender.profile, U = C.ui.profile, cfg = C.config.profile, OTHER = cfg.jobs[cfg.jobs.length - 1];
  const age = h('input', { type: 'number', inputmode: 'numeric', min: 1, max: 120 });
  const sel = h('select', {}, h('option', { value: '' }, U.choose), cfg.jobs.map(j => h('option', { value: j }, j)));
  const other = h('input', { type: 'text', maxlength: cfg.freeTextMaxLength, placeholder: U.other, hidden: true });
  const msg = h('p', { class: 'small' });
  if (vals) {
    age.value = vals.age;
    const listed = cfg.jobs.includes(vals.job) && vals.job !== OTHER;
    sel.value = listed ? vals.job : OTHER;
    if (!listed) { other.value = vals.job; other.hidden = false; }
  }
  sel.onchange = () => { other.hidden = sel.value !== OTHER; };
  return h('form', {
    class: 'form' + (frozen ? ' frozen' : ''), 'aria-hidden': frozen ? 'true' : null,
    onsubmit: e => {
      e.preventDefault();
      const a = parseInt(age.value, 10), job = (sel.value === OTHER ? other.value : sel.value).trim().slice(0, cfg.freeTextMaxLength);
      if (!(a >= 1 && a <= 120) || !job) { msg.textContent = U.invalid; return; }
      onSubmit?.({ age: a, job });
    }
  }, h('label', {}, P.ageLabel, age), h('label', {}, P.jobLabel, sel, other), msg, h('button', { class: 'btn', type: 'submit' }, P.button));
}

function callScene(lines, onDone, bg) {
  const T = C.ui.call, name = C.sender.callerName;
  const who = () => [h('div', { class: 'avatar' }, '？'), h('div', { class: 'caller' }, name)];
  const talk = () => { reset(); const n = narrate(lines, onDone); mount({ bg, cls: 'center' }, who(), n.box, n.controls); };
  const ring = () => mount({ bg, cls: 'center ringing' }, h('div', { class: 'small' }, T.incoming), who(),
    h('div', { class: 'callbtns' },
      // 拒否しても物語は止めず、すぐかけ直してくる
      h('button', { class: 'round ng', onclick: () => { mount({ bg, cls: 'center' }, h('div', { class: 'small' }, '…')); later(ring, 1200); } }, T.decline),
      h('button', { class: 'round ok', onclick: talk }, T.accept)));
  ring();
}

// 穴埋め。mode: choice（札から選ぶ）/ text（打ち込む）
function fill({ template, blanks, items = [], mode = 'choice', orderFree, label, hints = [], onCorrect }) {
  const U = C.ui.riddle, vals = blanks.map(() => ''), blankEls = [], msg = h('p', { class: 'msg' });
  let fails = 0, locked = false;
  const sentence = h('p');
  template.split(/\{(\d)\}/).forEach((p, i) => {
    if (!(i % 2)) return sentence.append(...vt(p));
    const k = +p;
    blankEls[k] = mode === 'text'
      ? h('span', { class: 'blank' }, h('input', { 'aria-label': '答え', oninput: e => { vals[k] = e.target.value; } }))
      : h('span', { class: 'blank', role: 'button', onclick: () => { if (!locked) { vals[k] = ''; draw(); } } });
    sentence.append(blankEls[k]);
  });
  const list = mode === 'choice' ? shuffle(items) : [];
  const tiles = list.map(it => h('button', {
    class: 'tile', onclick: () => {
      if (locked) return;
      const j = vals.indexOf(it), e = vals.indexOf('');
      if (j >= 0) vals[j] = ''; else vals[e < 0 ? vals.length - 1 : e] = it;
      draw();
    }
  }, it));
  const draw = () => {
    if (mode !== 'text') blankEls.forEach((el, k) => { el.textContent = vals[k] || '　'; });
    tiles.forEach((t, i) => t.classList.toggle('used', vals.includes(list[i])));
  };
  const btn = h('button', {
    class: 'btn', onclick: () => {
      const ok = o => blanks.every((b, i) => [b.answer, ...(b.accept || [])].map(norm).includes(norm(vals[o[i]])));
      if (ok(blanks.map((_, i) => i)) || (orderFree && blanks.length === 2 && ok([1, 0]))) {
        locked = true; btn.disabled = true; msg.textContent = U.correct; onCorrect({ blankEls, msg });
      } else {
        fails++; msg.textContent = U.wrong + (hints.length && fails >= 2 ? ' ' + hints[Math.min(fails - 2, hints.length - 1)] : '');
      }
    }
  }, U.answerButton);
  draw();
  return { box: h('div', { class: 'vbox', style: 'height:210px;flex-shrink:0' }, label && h('h2', {}, label), sentence), tiles: h('div', { class: 'tiles' }, tiles), msg, btn };
}

function summaryCard(b) {
  const s = C.books.summaries[b.id];
  return h('div', { class: 'card' }, h('b', {}, b.title),
    s ? [h('div', {}, s.statement), h('div', { class: 'truth' }, emph(s.truth, s.highlights))] : h('div', {}, C.ui.hub.noSummary));
}

// ---------- シーン（この並びが流れの順。管理画面にもこの順で並ぶ） ----------
const SCENES = [
  { id: 'entrance', label: '入口', run() {
    const U = C.ui.entrance, hint = C.sender.entranceHint, book = bookOf(U.coverBookId) || C.books.books[0];
    let x0 = null;
    const cover = h('div', { class: 'cover', tabindex: 0, role: 'button', 'aria-label': book.title },
      h('div', { class: 't' }, book.title), h('div', { class: 'small' }, book.author, '　', U.swipe));
    const open = () => cover.classList.add('gone');
    cover.onpointerdown = e => { x0 = e.clientX; cover.setPointerCapture(e.pointerId); cover.classList.add('drag'); };
    cover.onpointermove = e => { if (x0 == null) return; const dx = Math.max(0, e.clientX - x0); cover.style.transform = `translateX(${dx}px) rotate(${dx / 20}deg)`; };
    cover.onpointerup = cover.onpointercancel = e => { if (x0 == null) return; const dx = e.clientX - x0; x0 = null; cover.classList.remove('drag'); cover.style.transform = ''; if (dx > 90) open(); };
    cover.onkeydown = e => { if (e.key === 'ArrowRight') open(); };
    mount({ bg: 'assets/bg/bg_11_room.jpg', cls: 'center' },
      h('div', { class: 'hint mincho' }, hint.text),
      h('div', { class: 'stage' }, h('button', { class: 'door', onclick: () => go('title') }, U.door), cover),
      h('details', {}, h('summary', {}, U.altSummary), h('button', { class: 'ghost', onclick: open }, U.altButton)));
  } },
  { id: 'title', label: 'タイトル', run() {
    const T = C.sender.title, U = C.ui.title;
    mount({ bg: 'assets/bg/bg_26_orange_aisle.jpg', dim: .3, cls: 'center' },
      h('div', { class: 'kicker' }, T.kicker), h('h1', { class: 'title' }, T.main),
      h('div', { class: 'copy' }, T.copy.map(c => h('p', {}, c))),
      h('ul', { class: 'notes' }, U.notes.map(n => h('li', {}, n))),
      nextBtn(() => go('receipt'), U.start),
      h('details', {}, h('summary', {}, U.infoSummary), h('ul', { class: 'notes' }, U.info.map(n => h('li', {}, n)))));
  } },
  { id: 'receipt', label: 'レシート確認', run() {
    const U = C.ui.receipt, cfg = C.config;
    let fails = 0;
    const msg = h('p', { class: 'msg' }), manualBtn = h('button', { class: 'ghost', hidden: true, onclick: () => { manual.hidden = false; } }, U.toManual);
    const passed = () => { state.receiptOk = true; save(); mount({ bg: 'assets/bg/bg_12_counter.jpg', cls: 'center' }, h('p', { class: 'mincho' }, U.ok), nextBtn(() => go('profile'), U.next)); };
    const failed = text => { fails++; msg.textContent = text; if (fails >= cfg.receipt.retryBeforeManual) manualBtn.hidden = false; };
    // モック：文字読み取りは未実装。画像は読まずに捨て、「読めない」として扱う。管理画面で結果を代用できる
    const result = () => { const r = state.opt.receipt; r === 'ok' ? passed() : failed(r === 'reject' ? U.rejected : U.unreadable); };
    const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true, onchange: () => { file.value = ''; result(); } });
    const date = h('input', { type: 'date' }), amount = h('input', { type: 'number', inputmode: 'numeric', min: 0 });
    const manual = h('form', {
      class: 'form', hidden: true, onsubmit: e => {
        e.preventDefault();
        const ok = date.value >= cfg.event.start && date.value <= cfg.event.end && +amount.value >= cfg.receipt.minAmount;
        ok ? passed() : (msg.textContent = U.manualRejected);
      }
    }, h('label', {}, U.date, date), h('label', {}, U.amount, amount), h('button', { class: 'btn', type: 'submit' }, U.confirm));
    mount({ bg: 'assets/bg/bg_12_counter.jpg', cls: 'center' },
      h('p', { class: 'mincho', style: 'font-size:1.2rem' }, C.sender.receiptPrompt),
      h('img', { class: 'receipt-img', src: 'assets/parts/receipt.png', alt: '' }),
      h('p', { class: 'small' }, U.note), file,
      nextBtn(() => state.opt.receipt === 'camera' ? file.click() : result(), U.shoot),
      msg, manualBtn, manual, h('p', { class: 'small' }, U.mock));
  } },
  { id: 'profile', label: '年齢・職業', run() {
    mount({ bg: 'assets/bg/bg_12_counter.jpg', cls: 'center' },
      profileForm(state.profile, false, p => { state.profile = p; go('call-opening'); }));
  } },
  { id: 'call-opening', label: '着信（オープニング）', run() { callScene(C.sender.opening.lines, () => go('hub'), 'assets/bg/bg_12_counter.jpg'); } },
  { id: 'hub', label: '探索ハブ', run() {
    const U = C.ui.hub, books = C.books.books, msg = h('p', { class: 'msg' });
    let busy = false;
    const video = h('video', { playsinline: true, muted: true, hidden: true });
    const startBtn = h('button', { class: 'btn', onclick: startCamera }, U.startCamera);
    const scanner = h('div', { class: 'scanner' }, video, h('div', { class: 'frame' }), h('div', { class: 'redline' }), startBtn);
    function onCode(raw) {
      const code = asIsbn(raw); if (busy || !code) return false;
      const b = books.find(x => x.isbn === code);
      if (!b) msg.textContent = U.notBomb;
      else if (state.solved.includes(b.id)) msg.textContent = U.already;
      else { busy = true; msg.textContent = ''; scanner.classList.add('hit'); navigator.vibrate?.(120); later(() => { state.current = b.id; go('story-front'); }, 750); }
      return true;
    }
    async function startCamera() {
      let gone = false; cleanups.push(() => { gone = true; });
      startBtn.disabled = true;
      let det;
      try { det = await getDetector(); } catch { msg.textContent = U.noDetector; startBtn.disabled = false; return; }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
        if (gone) { stream.getTracks().forEach(t => t.stop()); return; }
        cleanups.push(() => stream.getTracks().forEach(t => t.stop()));
        video.srcObject = stream; video.hidden = false; await video.play(); startBtn.remove();
        const iv = setInterval(async () => { if (busy || video.readyState < 2) return; try { (await det.detect(video)).forEach(c => onCode(c.rawValue)); } catch { } }, 300);
        cleanups.push(() => clearInterval(iv));
        const track = stream.getVideoTracks()[0];
        if (track.getCapabilities?.().torch) {
          let on = false;
          scanner.append(h('button', { class: 'ghost', style: 'position:absolute;right:8px;bottom:8px', onclick: () => { on = !on; track.applyConstraints({ advanced: [{ torch: on }] }).catch(() => { }); } }, U.torch));
        }
      } catch { msg.textContent = U.cameraDenied; startBtn.disabled = false; }
    }
    const isbn = h('input', { inputmode: 'numeric', 'aria-label': U.isbnLabel, placeholder: U.isbnLabel });
    const showSummary = b => { const m = h('div', { class: 'modal' }, summaryCard(b), h('button', { class: 'ghost', style: 'align-self:center', onclick: () => m.remove() }, U.close)); $app.append(m); };
    const all = state.solved.length >= books.length;
    mount({ bg: 'assets/bg/bg_14_aisle.jpg' }, scanner,
      h('form', { class: 'isbn', onsubmit: e => { e.preventDefault(); if (!onCode(isbn.value)) msg.textContent = U.isbnLabel; } }, isbn, h('button', { class: 'ghost', type: 'submit' }, U.isbnButton)),
      msg, h('h2', { class: 'hubhead' }, vt(C.sender.hub.heading)),
      h('div', { class: 'spines' }, books.map(b => {
        const solved = state.solved.includes(b.id);
        return h('button', { class: 'spine' + (solved ? ' solved' : ''), 'aria-label': b.title + (solved ? '（解決済み）' : ''), onclick: () => solved && showSummary(b) },
          h('div', { class: 's' }, b.spineLabel), h('div', { class: 'n' }, C.sender.hub.spineSuffix));
      })),
      all && nextBtn(() => go('call-eleven'), U.allSolved));
  } },
  { id: 'story-front', label: '小話・前半', run() { reader('story-front'); } },
  { id: 'riddle', label: '謎', run() { reader('riddle'); } },
  { id: 'story-back', label: '小話・後半', run() { reader('story-back'); } },
  { id: 'unimplemented', label: '未実装の本', run() {
    const b = bookOf(state.current); if (!b) return go('hub');
    const U = C.ui.reader;
    const done = () => { if (!state.solved.includes(b.id)) state.solved.push(b.id); state.current = null; go(state.solved.length >= C.books.books.length ? 'call-eleven' : 'hub'); };
    mount({ bg: 'assets/bg/bg_14_aisle.jpg', dim: .35, blur: 4 },
      h('div', { class: 'book' }, h('div', { class: 'page turn' }, h('p', {}, h('span', { class: 'head' }, b.title)), h('p', {}, U.unimplemented))),
      h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: () => { state.current = null; go('hub'); } }, U.back), nextBtn(done, U.markSolved)));
  } },
  { id: 'call-eleven', label: '着信（11個目の物語）', run() {
    const E = C.sender.eleven;
    const dark = () => { reset(); mount({ cls: 'center' }, h('p', { class: 'caption' }, vt(E.lead))); $app.style.setProperty('--bgimg', 'none'); later(() => callScene(E.lines, () => go('final-ki')), 2600); };
    mount({ bg: 'assets/bg/bg_14_aisle.jpg' }, h('h2', { class: 'hubhead' }, C.ui.final.summaryHeading), C.books.books.map(summaryCard), nextBtn(dark));
  } },
  { id: 'final-ki', label: '最後の謎・起', run() {
    const s = fstep('final-ki'), bg = 'assets/bg/bg_22_aisle.jpg';
    const head = h('h2', { class: 'mincho' }, s.heading);
    const parts = h('div', { class: 'parts' }, s.bombParts.map(p => h('div', { class: 'part' + (p.name === s.shinkan.from ? ' keep' : ''), 'data-name': p.name }, h('b', {}, p.name), p.desc)));
    const bomb = h('div', { style: 'text-align:center' }); // 単純な線画（仮）
    bomb.innerHTML = '<svg width="70" height="70" viewBox="0 0 100 100" fill="none" stroke="#E85D00" stroke-width="6" aria-hidden="true"><circle cx="45" cy="60" r="30" fill="#3E3E47"/><path d="M62 36 Q70 14 90 22" stroke-linecap="round"/><path d="M30 55 Q32 42 42 40" stroke="#fff" stroke-linecap="round"/></svg>';
    const shinkan = () => {
      parts.classList.add('focus');
      const word = h('div', { class: 'bigword' }, s.shinkan.from), lines = h('div', { class: 'copy', style: 'text-align:center' });
      mount({ bg, badge: s.badge }, head, parts, word, lines);
      later(() => { word.textContent = s.shinkan.reading; }, 1500);
      later(() => { word.textContent = s.shinkan.to; lines.append(...s.shinkan.lines.map(l => h('p', { class: 'fade' }, l)), nextBtn(() => go('final-sho'))); }, 3000);
    };
    const pairs = () => {
      s.bookParts.forEach(bp => [...parts.children].find(el => el.dataset.name === bp.pairsWith)?.append(h('div', { class: 'pair' }, h('b', {}, bp.name), bp.desc)));
      mount({ bg, badge: s.badge }, head, parts, nextBtn(shinkan));
    };
    const f = fill({ ...s, items: s.choices.items, onCorrect: () => later(pairs, 1000) });
    mount({ bg, badge: s.badge }, head, bomb, parts, f.box, f.tiles, f.msg, f.btn);
  } },
  { id: 'final-sho', label: '最後の謎・承', run() { blankStep('final-sho', 'final-ten'); } },
  { id: 'final-ten', label: '最後の謎・転', run() { blankStep('final-ten', 'final-ten-who'); } },
  { id: 'final-ten-who', label: '最後の謎・転（主人公）', run() {
    const s = fstep('final-ten-who'), p = state.profile, U = C.ui.riddle, msg = h('p', { class: 'msg' });
    const me = `${kanji(p.age)}歳　${p.job}`;
    const decoys = [...s.decoys.primary, ...s.decoys.spare].filter(d => d !== me).slice(0, 2);
    const reveal = () => {
      mount({ bg: 'assets/bg/bg_12_counter.jpg', badge: s.badge, cls: 'center' }, profileForm(p, true),
        h('div', { class: 'caption' }, s.afterCaption.map((l, i) => h('div', { class: i === 2 ? 'hl' : '' }, vt(l)))), nextBtn(() => go('final-ketsu')));
      $app.classList.add('mono'); // 冒頭の入力画面が白黒で戻ってくる
    };
    mount({ bg: 'assets/bg/bg_24_aisle.jpg', badge: s.badge }, h('h2', { class: 'mincho' }, s.heading),
      h('div', { class: 'grow', style: 'min-height:200px' }, h('div', { class: 'vbox' }, h('p', {}, vt(s.question)))),
      h('div', { class: 'tiles', style: 'flex-direction:column;align-items:stretch' },
        shuffle([me, ...decoys]).map(c => h('button', { class: 'tile', onclick: e => { if (c === me) { e.target.classList.add('used'); msg.textContent = U.correct; later(reveal, 900); } else msg.textContent = U.wrong; } }, c))),
      msg);
  } },
  { id: 'final-ketsu', label: '最後の謎・結', run() {
    const s = fstep('final-ketsu'), tw = s.twist, bg = 'assets/bg/bg_23_register.jpg';
    const head = h('h2', { class: 'mincho' }, s.heading);
    // 単独犯ではない → 仕入れ・陳列・POP を1枚ずつ → 多くの犯人
    const seq = [
      () => [h('p', { class: 'caption' }, tw.lead)],
      ...tw.accomplices.map(a => () => [h('img', { class: 'art fade', src: a.art, alt: a.label }), h('p', { class: 'caption', style: 'font-size:1.2rem' }, a.text)]),
      () => [h('p', { class: 'caption' }, tw.tail)]
    ];
    const show = i => mount({ bg, badge: s.badge, cls: 'center' }, head, seq[i](), nextBtn(() => i + 1 < seq.length ? show(i + 1) : go('culprit')));
    const f = fill({ template: s.template, blanks: [{ answer: s.firstAnswer }], items: s.choices.items, onCorrect: ({ blankEls, msg }) => { blankEls[0].textContent = s.firstAnswerShown; msg.textContent = ''; later(() => show(0), 1600); } });
    mount({ bg, badge: s.badge }, head, h('img', { class: 'art', src: 'assets/illust/s23_register.jpg', alt: '' }), f.box, f.tiles, f.msg, f.btn);
  } },
  { id: 'culprit', label: '犯人の明かし', run() {
    const c = C.final.culprit, btn = nextBtn(() => go('call-ending'));
    btn.style.visibility = 'hidden'; later(() => { btn.style.visibility = ''; }, 3500);
    mount({ bg: c.art, dim: .5, blur: 5, cls: 'center' }, h('div', { class: 'culprit' }, h('div', { class: 'l1' }, c.lines[0]), h('div', { class: 'l2' }, c.lines[1])), btn);
  } },
  { id: 'call-ending', label: '着信（エンディング）', run() { callScene(C.sender.ending.lines, () => go('finale'), 'assets/bg/bg_13_aisle.jpg'); } },
  { id: 'finale', label: '花火とおわり', run() {
    const U = C.ui.finale, T = C.ui.title, cv = h('canvas', { class: 'fw' });
    mount({ cls: 'center' },
      h('div', { class: 'backcover', role: 'img', 'aria-label': '閉じた本の裏表紙' }, h('div', { class: 'bars', style: 'top:24px' }), h('div', { class: 'bars', style: 'top:72px' })),
      h('details', {}, h('summary', {}, U.info), h('ul', { class: 'notes' }, T.info.map(n => h('li', {}, n)))),
      h('button', { class: 'ghost', onclick: () => { if (confirm(U.resetConfirm)) { localStorage.removeItem(KEY); state = fresh(); go('entrance'); } } }, U.reset));
    $app.prepend(cv); fireworks(cv);
  } },
];

// ---------- 読み画面（電子書籍のように読む。小話・前半 → 謎 → 小話・後半をひと続きで見せる） ----------
// 一文ごとに区切り、2〜3文ずつまとめて出す。文章そのものは変えない（つなげると元の一行に戻る）
const sentences = line => { const m = line.match(/[^。！？!?]+[。！？!?]*[」』）]*/g); return m && m.join('') === line ? m : [line]; };
const chunks = line => { const s = sentences(line), n = Math.ceil(s.length / 3), size = Math.ceil(s.length / n), out = []; for (let k = 0; k < s.length; k += size) out.push(s.slice(k, k + size).join('')); return out; };

function reader(part) {
  const b = bookOf(state.current); if (!b) return go('hub');
  const r = C.riddles[b.id]; if (!r) return go('unimplemented');
  const U = C.ui.reader, a = r.answer;
  // 読む順に並べた列。mark は場面の切り替わり
  const items = [];
  const para = (line, em) => chunks(line.text ?? line).forEach((text, k) => items.push({ t: 'text', text, first: k === 0, em }));
  items.push({ t: 'mark', scene: 'story-front', bg: r.art.front }, { t: 'head', text: r.heading });
  r.front.forEach(l => para(l));
  items.push({ t: 'mark', scene: 'riddle', bg: r.art.riddle, bank: true });
  r.riddle.lines.forEach(l => para(l, r.riddle.emphasis));
  items.push({ t: 'gap' }, { t: 'mark', scene: 'story-back', bg: r.art.back });
  r.back.forEach(l => para(l));
  items.push({ t: 'end' });

  let i = items.findIndex(x => x.t === 'mark' && x.scene === part);
  const pages = []; let live = -1, view = -1, curP = null, bankMode = false;
  let running = false, userPaused = false, gapOpen = false, ended = false, dead = false, timer = null;
  cleanups.push(() => { dead = true; clearTimeout(timer); });

  const host = h('div', { class: 'book' }), folio = h('div', { class: 'folio' });
  const showView = turn => { const pg = pages[view]; pg.classList.toggle('turn', !!turn); host.replaceChildren(pg, folio); folio.textContent = view + 1; };
  const newPage = () => { pages.push(h('div', { class: 'page' + (bankMode ? ' withbank' : '') })); live = view = pages.length - 1; curP = null; showView(true); };
  // ページに足す。あふれたら次のページへ
  const put = (el, newPara) => {
    let pg = pages[live];
    if (newPara || !curP) { curP = h('p'); pg.append(curP); }
    curP.append(el);
    if (pg.scrollWidth > pg.clientWidth + 1 && pg.textContent !== el.textContent) {
      el.remove(); if (!curP.childNodes.length) curP.remove();
      newPage(); curP = h('p', newPara ? {} : { class: 'cont' }); pages[live].append(curP); curP.append(el);
    }
  };
  const setBg = bg => $app.style.setProperty('--bgimg', `url("${new URL(bg, document.baseURI).href}")`);
  // 画面に置くだけ（読み上げなし）。早送りと通常の両方で使う
  const place = it => {
    if (it.t === 'mark') {
      state.scene = it.scene; save(); setBg(it.bg);
      if (it.bank || live < 0) { bankMode = !!it.bank; newPage(); } else { bankMode = false; pages[live].classList.remove('withbank'); }
    } else if (it.t === 'head') put(h('span', { class: 'ink head' }, vt(it.text)), true);
    else if (it.t === 'text') put(h('span', { class: 'ink' }, emph(it.text, it.em)), it.first);
  };
  const shouldRun = () => !dead && !ended && !userPaused && !gapOpen && view === live;
  const say = it => speak(it, () => { timer = setTimeout(next, state.opt.fast ? 80 : 500); });
  function next() {
    clearTimeout(timer); if (!shouldRun()) { running = false; return; }
    running = true;
    const it = items[i];
    // 終わりの手前で止めておく（一時停止やページ戻しのあとでも、再開すればここに戻ってくる）
    if (it.t === 'end') { running = false; timer = setTimeout(finish, state.opt.fast ? 200 : 1800); return; }
    i++;
    if (it.t === 'gap') return openGap();
    place(it);
    if (it.t === 'text') say(it); else timer = setTimeout(next, it.t === 'head' && !state.opt.fast ? 900 : 0);
  }
  const halt = () => { clearTimeout(timer); stopSpeech(); running = false; };
  const resume = () => { if (running || !shouldRun()) return; running = true; const it = items[i - 1]; if (it && it.t === 'text') say(it); else next(); };
  // 次の空欄（または終わり）まで一気に進める
  const skip = () => {
    if (gapOpen || ended) return; halt(); view = live; showView();
    while (!['gap', 'end'].includes(items[i].t)) place(items[i++]);
    pages[live].querySelectorAll('.ink').forEach(e => e.classList.remove('ink'));
    next();
  };
  function finish() {
    if (dead) return; ended = true;
    if (!state.solved.includes(b.id)) state.solved.push(b.id);
    state.current = null; go(state.solved.length >= C.books.books.length ? 'call-eleven' : 'hub');
  }

  // 抜けた言葉を、左に浮かぶ語群から引っぱってきて埋める
  function openGap() {
    gapOpen = true; running = false;
    const used = new Set(), blanks = [], sent = h('span', { class: 'ink' });
    a.template.split(/\{(\d)\}/).forEach((p, k) => {
      if (!(k % 2)) return sent.append(...vt(p));
      blanks[+p] = h('span', { class: 'gap', 'data-k': p, role: 'button', 'aria-label': U.gapLabel, onclick: e => { e.stopPropagation(); if (sel) attempt(sel.chip, sel.word, blanks[+p]); } });
      sent.append(blanks[+p]);
    });
    put(sent, true);
    const bank = h('div', { class: 'bank ink' });
    let sel = null;
    const match = (j, w) => [a.blanks[j].answer, ...(a.blanks[j].accept || [])].map(norm).includes(norm(w));
    const attempt = (chip, word, gap) => {
      if (gap.classList.contains('filled')) return;
      const k = +gap.dataset.k;
      const j = !used.has(k) && match(k, word) ? k : (a.orderFree ? a.blanks.findIndex((_, x) => !used.has(x) && match(x, word)) : -1);
      if (sel) { sel.chip.classList.remove('sel'); sel = null; }
      if (j < 0) { // ちがうときは、文字ではなく色と揺れで知らせる
        [chip, gap].forEach(e => { e.classList.remove('no'); void e.offsetWidth; e.classList.add('no'); });
        navigator.vibrate?.([40, 40, 40]);
        const t = setTimeout(() => [chip, gap].forEach(e => e.classList.remove('no')), 600); cleanups.push(() => clearTimeout(t));
        return;
      }
      used.add(j); gap.textContent = word; gap.classList.add('filled'); chip.remove();
      if (used.size === a.blanks.length) {
        navigator.vibrate?.(120); bank.classList.add('leave');
        // 一時停止やページ戻しで取り消されないよう、専用のタイマーで閉じる。完成した一文は「読みかけの文」として扱い、再開時に読み上げる
        const t = setTimeout(() => { if (dead) return; bank.remove(); gapOpen = false; items[i - 1] = { t: 'text', text: sent.textContent }; resume(); }, state.opt.fast ? 200 : 1100);
        cleanups.push(() => clearTimeout(t));
      }
    };
    const gapAt = (x, y) => blanks.find(el => { const q = el.getBoundingClientRect(); return !el.classList.contains('filled') && x > q.left - 26 && x < q.right + 26 && y > q.top - 18 && y < q.bottom + 18; });
    shuffle(a.choices.items).forEach((word, n) => {
      const chip = h('button', { class: 'chip', style: `animation-delay:${-n * .7}s` }, word);
      let sx = 0, sy = 0, active = false, moved = false;
      chip.onclick = e => e.stopPropagation();
      chip.onpointerdown = e => { active = true; moved = false; sx = e.clientX; sy = e.clientY; chip.setPointerCapture(e.pointerId); chip.classList.add('drag'); };
      chip.onpointermove = e => { if (!active) return; const dx = e.clientX - sx, dy = e.clientY - sy; if (Math.hypot(dx, dy) > 6) moved = true; chip.style.transform = `translate(${dx}px,${dy}px) scale(1.08)`; };
      chip.onpointerup = chip.onpointercancel = e => {
        if (!active) return; active = false; chip.classList.remove('drag'); chip.style.transform = '';
        if (!moved) { // ドラッグが難しいときは、語をタップ → 空欄をタップでも埋められる
          if (sel) sel.chip.classList.remove('sel');
          sel = sel && sel.chip === chip ? null : { chip, word }; if (sel) chip.classList.add('sel');
          return;
        }
        const gap = gapAt(e.clientX, e.clientY); if (gap) attempt(chip, word, gap);
      };
      bank.append(chip);
    });
    pages[live].append(bank);
  }

  const pauseBtn = h('button', { class: 'ghost mini', onclick: () => { userPaused = !userPaused; pauseBtn.textContent = userPaused ? U.resume : U.pause; userPaused ? halt() : resume(); } }, U.pause);
  // ページの右端をタップで前のページへ、それ以外で先へ（縦書きは左へ進む）
  host.onclick = e => {
    const q = host.getBoundingClientRect(), back = e.clientX > q.right - q.width * .28;
    if (back) { if (view > 0) { halt(); view--; showView(true); } return; }
    if (view < live) { view++; showView(true); if (view === live) resume(); return; }
    if (running && items[i - 1]?.t === 'text' && !userPaused) { halt(); next(); }
  };
  mount({ dim: .35, blur: 4 }, host, h('div', { class: 'row' }, pauseBtn, h('button', { class: 'ghost mini', onclick: skip }, U.skip)));
  next();
}

// 承・転の共通形：絵＋穴埋め →（あれば）重ねる文 → 次へ
function blankStep(id, nextId) {
  const s = fstep(id), bg = 'assets/bg/bg_24_aisle.jpg', head = h('h2', { class: 'mincho' }, vt(s.heading));
  const art = h('img', { class: 'art', src: s.art, alt: '' });
  const after = () => mount({ bg, badge: s.badge, cls: 'center' }, head, art,
    s.afterCaption && h('div', { class: 'caption' }, s.afterCaption.map((l, i) => h('div', { class: i === 2 ? 'hl' : '' }, vt(l)))), nextBtn(() => go(nextId)));
  const f = fill({ ...s, items: s.choices.items, onCorrect: () => later(after, 1000) });
  mount({ bg, badge: s.badge }, head, art, f.box, f.tiles, f.msg, f.btn);
}

function fireworks(cv) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const ctx = cv.getContext('2d'); let ps = [], raf, last = 0;
  const colors = ['#E85D00', '#FF4668', '#ffd27a', '#fff', '#D4145A'];
  const tick = t => {
    cv.width = cv.clientWidth; cv.height = cv.clientHeight;
    if (t - last > 800) { last = t; const x = Math.random() * cv.width, y = Math.random() * cv.height * .5 + 30, c = colors[Math.floor(Math.random() * colors.length)];
      for (let i = 0; i < 46; i++) { const a = Math.PI * 2 * i / 46, v = 1.2 + Math.random() * 2; ps.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, c }); } }
    ps = ps.filter(p => p.life > 0);
    for (const p of ps) { p.x += p.vx; p.y += p.vy; p.vy += .025; p.life -= .012; ctx.globalAlpha = Math.max(p.life, 0); ctx.fillStyle = p.c; ctx.fillRect(p.x, p.y, 3, 3); }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick); cleanups.push(() => cancelAnimationFrame(raf));
}

// ---------- 管理画面（デバッグ） ----------
// 飛び先のシーンが成り立つ状態を用意する
function prep(id) {
  const ix = x => SCENES.findIndex(s => s.id === x), i = ix(id);
  if (i > ix('receipt')) state.receiptOk = true;
  if (i > ix('profile')) state.profile ??= { age: 23, job: '大学生' };
  const real = C.books.books.find(b => b.riddle), blank = C.books.books.find(b => !b.riddle);
  if (['story-front', 'riddle', 'story-back'].includes(id) && !C.riddles[state.current]) state.current = real?.id ?? null;
  if (id === 'unimplemented' && (!state.current || C.riddles[state.current])) state.current = blank?.id ?? null;
  if (i >= ix('call-eleven')) state.solved = C.books.books.map(b => b.id);
}
function openAdmin() {
  if (!DEBUG) return;
  const close = () => { $admin.hidden = true; if (location.hash === '#admin') history.replaceState(null, '', location.pathname); };
  const jump = id => { prep(id); close(); go(id); };
  const re = () => { save(); openAdmin(); };
  const tog = (label, on, fn) => h('button', { class: on ? 'on' : '', onclick: () => { fn(); re(); } }, label);
  const books = C.books.books, p = state.profile || {};
  const age = h('input', { type: 'number', value: p.age ?? '', style: 'width:5em' }), job = h('input', { value: p.job ?? '', maxlength: 12, style: 'width:9em' });
  $admin.replaceChildren(...[
    h('button', { onclick: () => { close(); go(state.scene); } }, '× とじる（いまのシーンをやり直す）'),
    h('h2', {}, 'シーンへ飛ぶ（いま: ' + state.scene + '）'),
    SCENES.map(s => h('button', { class: s.id === state.scene ? 'on' : '', onclick: () => jump(s.id) }, s.label)),
    h('h2', {}, '進行'),
    h('button', { onclick: () => { const opt = state.opt; state = fresh(); state.opt = opt; save(); close(); go('entrance'); } }, '進行の初期化'),
    h('h2', {}, '年齢と職業'), age, job,
    h('button', { onclick: () => { state.profile = { age: parseInt(age.value, 10) || 23, job: job.value.trim() || '大学生' }; re(); } }, '書き換える'),
    h('h2', {}, '解決済みの本（タップで切り替え）'),
    books.map(b => tog(b.spineLabel, state.solved.includes(b.id), () => { state.solved = state.solved.includes(b.id) ? state.solved.filter(x => x !== b.id) : [...state.solved, b.id]; })),
    h('div', {}, h('button', { onclick: () => { state.solved = books.map(b => b.id); re(); } }, '10冊すべて'), h('button', { onclick: () => { state.solved = []; re(); } }, '0冊に戻す')),
    h('h2', {}, 'バーコード読み取りの代用（その本を読み取ったことにする）'),
    books.map(b => h('button', { onclick: () => { prep('hub'); state.solved = state.solved.filter(x => x !== b.id); state.current = b.id; close(); go('story-front'); } }, b.spineLabel)),
    h('h2', {}, 'レシート判定の代用'),
    [['camera', '実際に写す（未実装→読めない扱い）'], ['ok', '成功'], ['reject', '失敗'], ['unreadable', '読めない']].map(([v, l]) => tog(l, state.opt.receipt === v, () => { state.opt.receipt = v; })),
    h('h2', {}, '読み上げ・字幕'),
    tog('読み上げ ' + (state.opt.tts ? 'オン' : 'オフ'), state.opt.tts, () => { state.opt.tts = !state.opt.tts; }),
    tog('字幕の送りを速くする', state.opt.fast, () => { state.opt.fast = !state.opt.fast; }),
    h('h2', {}, '集計'), h('p', {}, 'このモックは集計を実装していません。外部への送信はありません。'),
    h('h2', {}, 'いまの保存内容'), h('pre', {}, JSON.stringify(state, null, 2))].flat(2));
  $admin.hidden = false;
}

// ---------- 起動 ----------
async function boot() {
  const get = p => fetch('content/' + p, { cache: 'no-cache' }).then(r => r.json()); // 差し替えた文章が古いまま残らないよう、毎回サーバーに確かめる
  const [config, books, sender, final, ui] = await Promise.all(['config.json', 'books.json', 'sender.json', 'final.json', 'ui-draft.json'].map(get));
  const riddles = {};
  await Promise.all(books.books.filter(b => b.riddle).map(async b => { riddles[b.id] = await get(b.riddle); }));
  C = { config, books, sender, final, ui, riddles };
  state = load();
  if (!SCENES.some(s => s.id === state.scene)) state = fresh();
  go(state.scene);
  const hash = () => { if (location.hash === '#admin') openAdmin(); };
  addEventListener('hashchange', hash); hash();
}
if (typeof document !== 'undefined') boot();
