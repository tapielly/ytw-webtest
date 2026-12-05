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
// 台詞を2〜3文ずつまとめる。文の数が3つになるか、合わせて80字を超えたところで区切る
// （台詞の1行は1文で書かれているので、文の切れ目＝意味の切れ目として扱う）
const groupLines = lines => {
  const out = []; let g = [], n = 0;
  for (const l of lines) {
    const len = (l.text ?? l).length;
    if (g.length && (g.length >= 3 || n + len > 80)) { out.push(g); g = []; n = 0; }
    g.push(l); n += len;
  }
  if (g.length) out.push(g);
  return out;
};
// まとまりの中の文を順に読み上げる（収録音声があれば1文ずつ鳴らせるように）
const speakSeq = (ls, done, k = 0) => k >= ls.length ? done() : speak(ls[k], () => speakSeq(ls, done, k + 1));
// 字幕を出して読み上げる。最後のまとまりは「次へ」で進む
function narrate(lines, onDone) {
  const T = C.ui.call, groups = groupLines(lines); let i = -1, t = null, finished = false;
  const text = h('p');
  const box = h('div', { class: 'sub' }, text);
  const finish = () => { if (finished) return; finished = true; clearTimeout(t); stopSpeech(); onDone(); };
  const show = () => {
    text.replaceChildren(...groups[i].flatMap(l => vt(l.text ?? l)));
    text.classList.remove('fade'); void text.offsetWidth; text.classList.add('fade');
    speakSeq(groups[i], () => { if (i < groups.length - 1) t = setTimeout(step, state.opt.fast ? 100 : 700); });
  };
  const step = () => { clearTimeout(t); if (finished) return; i++; if (i >= groups.length) return finish(); show(); };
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

function summaryCard(b) {
  const s = C.books.summaries[b.id];
  return h('div', { class: 'card' }, h('b', {}, b.title),
    s ? [h('div', {}, s.statement), h('div', { class: 'truth' }, emph(s.truth, s.highlights))] : h('div', {}, C.ui.hub.noSummary));
}

// ---------- シーン（この並びが流れの順。管理画面にもこの順で並ぶ） ----------
const SCENES = [
  { id: 'entrance', label: '入口', run() {
    const U = C.ui.entrance, hint = C.sender.entranceHint, book = bookOf(U.coverBookId) || C.books.books[0];
    const W = 210; // 本の幅（style.css の .book3d と合わせる）
    // 表紙。画像の指定があればそれを、無ければ文字で組んだ仮の表紙を使う
    const frontDim = h('div', { class: 'dim' }), backDim = h('div', { class: 'dim' });
    const front = h('div', { class: 'face front' }, frontDim, U.coverImage
      ? h('img', { src: U.coverImage, alt: '' })
      : [h('div', { class: 'ctitle' }, book.title), h('div', { class: 'cauthor' }, book.author)]);
    const back = h('div', { class: 'face back' }, backDim);
    const cover = h('div', { class: 'cover3d', tabindex: 0, role: 'button', 'aria-label': book.title }, front, back);
    const shade = h('div', { class: 'shade' });
    const door = h('button', { class: 'tobira', tabindex: -1, onclick: () => { if (opened) go('title'); } });
    door.innerHTML = '<svg viewBox="0 0 80 120" width="74" height="111" aria-hidden="true"><rect x="6" y="6" width="68" height="112" rx="3" fill="#6b4426" stroke="#3b2616" stroke-width="4"/><rect x="16" y="18" width="48" height="36" rx="2" fill="none" stroke="#8a633d" stroke-width="3"/><rect x="16" y="64" width="48" height="44" rx="2" fill="none" stroke="#8a633d" stroke-width="3"/><circle cx="62" cy="62" r="4" fill="#d9b25f"/></svg>';
    door.append(h('span', {}, U.door));
    const book3d = h('div', { class: 'book3d' }, h('div', { class: 'leaf' }, door, shade), cover);
    let angle = 0, opened = false, x0 = null, a0 = 0;
    // 背（右端）を軸に回す。開くほど本全体を左へずらし、見開きが画面の中央に来るようにする
    const set = a => {
      angle = Math.max(0, Math.min(180, a)); const p = angle / 180;
      cover.style.transform = `translateZ(1px) rotateY(${angle}deg)`;
      const k = 1 - .16 * p; book3d.style.transform = `translateX(${-p * W / 2 * k}px) scale(${k})`; // 見開きの幅（2冊分）が画面に収まるよう少し引く
      shade.style.opacity = String(.65 * (1 - p));
      frontDim.style.opacity = backDim.style.opacity = String(.35 * Math.sin(p * Math.PI));
      // 3Dの裏面の扱いが端末で違っても崩れないよう、90度を境に表と裏を出し分ける
      front.style.visibility = angle > 90 ? 'hidden' : ''; back.style.visibility = angle > 90 ? '' : 'hidden';
    };
    const settle = target => {
      book3d.classList.add('anim'); set(target);
      if (target === 180) { opened = true; cover.style.pointerEvents = 'none'; door.tabIndex = 0; cover.tabIndex = -1; cover.setAttribute('aria-hidden', 'true'); }
    };
    cover.onpointerdown = e => { if (opened) return; x0 = e.clientX; a0 = angle; try { cover.setPointerCapture(e.pointerId); } catch { } book3d.classList.remove('anim'); };
    cover.onpointermove = e => { if (x0 != null) set(a0 + (e.clientX - x0) / W * 180); };
    cover.onpointerup = cover.onpointercancel = () => { if (x0 == null) return; x0 = null; settle(angle > 60 ? 180 : 0); };
    cover.onkeydown = e => { if (['ArrowRight', 'Enter', ' '].includes(e.key)) { e.preventDefault(); settle(180); } };
    mount({ bg: 'assets/bg/bg_11_room.jpg', cls: 'center' },
      h('div', { class: 'hint mincho' }, hint.text),
      h('div', { class: 'stage3d' }, book3d),
      h('details', {}, h('summary', {}, U.altSummary), h('button', { class: 'ghost', onclick: () => settle(180) }, U.altButton)));
    set(0);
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
  { id: 'story-front', label: '小話・前半', run() { storyReader('story-front'); } },
  { id: 'riddle', label: '謎', run() { storyReader('riddle'); } },
  { id: 'story-back', label: '小話・後半', run() { storyReader('story-back'); } },
  { id: 'unimplemented', label: '未実装の本', run() {
    const b = bookOf(state.current); if (!b) return go('hub');
    const U = C.ui.reader;
    mount({ bg: 'assets/bg/bg_14_aisle.jpg', dim: .35, blur: 4 },
      h('div', { class: 'book' }, h('div', { class: 'page turn' }, h('p', {}, h('span', { class: 'head' }, b.title)), h('p', {}, U.unimplemented))),
      h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: () => { state.current = null; go('hub'); } }, U.back), nextBtn(() => solveBook(b), U.markSolved)));
  } },
  { id: 'call-eleven', label: '着信（11個目の物語）', run() {
    const E = C.sender.eleven;
    const dark = () => { reset(); mount({ cls: 'center' }, h('p', { class: 'caption' }, vt(E.lead))); $app.style.setProperty('--bgimg', 'none'); later(() => callScene(E.lines, () => go('final-ki')), 2600); };
    mount({ bg: 'assets/bg/bg_14_aisle.jpg' }, h('h2', { class: 'hubhead' }, C.ui.final.summaryHeading), C.books.books.map(summaryCard), nextBtn(dark));
  } },
  { id: 'final-ki', label: '最後の謎・起', run() { finalReader('final-ki'); } },
  { id: 'final-sho', label: '最後の謎・承', run() { finalReader('final-sho'); } },
  { id: 'final-ten', label: '最後の謎・転', run() { finalReader('final-ten'); } },
  { id: 'final-ten-who', label: '最後の謎・転（主人公）', run() { finalReader('final-ten-who'); } },
  { id: 'final-ketsu', label: '最後の謎・結', run() { finalReader('final-ketsu'); } },
  { id: 'culprit', label: '犯人の明かし', run() { finalReader('culprit'); } },
  { id: 'call-ending', label: '着信（エンディング）', run() { callScene(C.sender.ending.lines, () => go('finale'), 'assets/bg/bg_13_aisle.jpg'); } },
  { id: 'finale', label: 'クリア', run() {
    const U = C.ui.finale, T = C.ui.title, cv = h('canvas', { class: 'fw' });
    // シェアの文面に、年齢・職業などの入力は入れない
    const share = 'https://twitter.com/intent/tweet?' + new URLSearchParams({ text: U.shareText, url: location.origin + location.pathname });
    const ext = (href, cls, label) => h('a', { class: cls, href, target: '_blank', rel: 'noopener noreferrer' }, label);
    mount({ cls: 'center clear' },
      h('p', { class: 'cleartitle' }, C.sender.title.main),
      h('p', { class: 'clearmsg' }, U.cleared),
      h('img', { class: 'clearimg', src: U.image, alt: U.imageAlt }),
      ext(share, 'btn share', U.share),
      U.links.map(l => ext(l.url, 'ghost link', l.label)),
      h('details', {}, h('summary', {}, U.info), h('ul', { class: 'notes' }, T.info.map(n => h('li', {}, n)))),
      h('button', { class: 'ghost mini', onclick: () => { if (confirm(U.resetConfirm)) { localStorage.removeItem(KEY); state = fresh(); go('entrance'); } } }, U.reset));
    $app.prepend(cv); fireworks(cv);
  } },
];

// ---------- 読み画面（電子書籍のように、続き紙で読む） ----------
// 一文ごとに区切り、2〜3文ずつまとめて出す。文章そのものは変えない（つなげると元の一行に戻る）
const sentences = line => { const m = line.match(/[^。！？!?]+[。！？!?]*[」』）]*/g); return m && m.join('') === line ? m : [line]; };
const chunks = line => { const s = sentences(line), n = Math.ceil(s.length / 3), size = Math.ceil(s.length / n), out = []; for (let k = 0; k < s.length; k += size) out.push(s.slice(k, k + size).join('')); return out; };
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

// items を順に紙面へ置いていく。新しい行は左に足され、古い行は右の画面外へ流れる（右へスクロールすれば戻れる）
// 種類: mark（場面の切り替わり）/ head（見出し）/ text（地の文）/ lines（短い行の束）/ big（大きな文字）/ fig（図や絵）/ gap（穴埋め）/ end
function runReader({ items, start = 0, onEnd }) {
  const U = C.ui.reader, fast = () => state.opt.fast;
  let i = Math.max(0, start), running = false, userPaused = false, gapOpen = false, ended = false, dead = false, timer = null;
  let follow = true, touching = false, autoUntil = 0, curP = null, waiting = false, bankOpen = false;
  cleanups.push(() => { dead = true; clearTimeout(timer); });
  const sc = h('div', { class: 'scroll' });
  const toEnd = h('button', { class: 'toend', hidden: true, onclick: e => { e.stopPropagation(); follow = true; toEnd.hidden = true; reveal(); if (waiting) { waiting = false; next(); } } }, U.toEnd);
  const book = h('div', { class: 'book' }, sc, toEnd);
  // 紙面の最後に置く余白。新しい文を左端ではなく中央やや右に止めるための、スクロールの遊び
  const tail = h('div', { class: 'tail' }); sc.append(tail);
  // 画面の幅が変わったら（回転など）、余白を測り直し、追いかけている最中なら最新の文の位置へ送り直す
  const sizeTail = () => { tail.style.blockSize = Math.round(sc.clientWidth * .6) + 'px'; if (follow) requestAnimationFrame(() => reveal(false)); };
  addEventListener('resize', sizeTail); cleanups.push(() => removeEventListener('resize', sizeTail));
  // 縦書きの横スクロールは、右端が 0 で左へ行くほど負になる
  // 位置合わせに使う「いちばん新しいもの」。段落なら、その中で最後に足した文だけを見る（段落全体の幅では測らない）
  const newest = () => { const el = tail.previousElementSibling; return el && el.tagName === 'P' ? (el.lastElementChild || el) : el; };
  // いちばん新しい文の左端が、紙面の左から42%（語群が出ているときは語群のすぐ右）に来るまで左へ送る。
  // 図など幅の広いものは、右端が切れない位置に止める。送り先はその時点の絶対位置で毎回指定し直す
  // （送っている途中に次の文が足されても、送り足りなくならないように）
  let revealQueued = false;
  const reveal = (smooth = true) => {
    const el = newest(); if (!el) return;
    const q = sc.getBoundingClientRect(), r = el.getBoundingClientRect();
    const at = bankOpen ? 150 : Math.max(8, Math.min(q.width * .42, q.width - r.width - 12));
    const dx = r.left - (q.left + at);
    if (dx < -1) { autoUntil = Date.now() + (smooth ? 1000 : 120); sc.scrollTo({ left: sc.scrollLeft + dx, behavior: smooth && !reduceMotion() ? 'smooth' : 'auto' }); }
  };
  // いちばん新しい文の一部でも見えていれば「追いかけている」とみなす
  const atEnd = () => { const el = newest(); if (!el) return true; return el.getBoundingClientRect().right >= sc.getBoundingClientRect().left + 24; };
  // 指が触れている間は自動で送らない（読み返そうとする指と逆向きに引っぱらないため）
  sc.addEventListener('touchstart', () => { touching = true; autoUntil = 0; }, { passive: true });
  ['touchend', 'touchcancel'].forEach(ev => sc.addEventListener(ev, () => { touching = false; }, { passive: true }));
  sc.addEventListener('wheel', () => { autoUntil = 0; }, { passive: true }); // ホイールで動かしたら、自動送りの最中でも利用者の操作として扱う
  // 読み返しのために右へ戻しているあいだは、画面を勝手に左へ送らない。文章は読み進めるが、空欄と終わりの手前では戻ってくるのを待つ
  sc.addEventListener('scroll', () => {
    // 空欄の出ている間に読み返すときは、語群を薄くして本文の邪魔をしない
    book.querySelector('.bank')?.classList.toggle('away', !atEnd());
    // 自動で送っている最中のスクロールは数えない。それ以外（指・慣性・ホイール）は、止まった位置で判定する
    if (!touching && Date.now() < autoUntil) return;
    follow = atEnd(); toEnd.hidden = follow;
    if (follow && waiting) { waiting = false; next(); }
  });
  const grew = () => { if (!follow || revealQueued) return; revealQueued = true; requestAnimationFrame(() => { revealQueued = false; if (follow && !touching) reveal(); }); };
  const put = (el, newPara) => { if (newPara || !curP) { curP = h('p'); sc.insertBefore(curP, tail); } curP.append(el); grew(); };
  const block = el => { curP = null; sc.insertBefore(el, tail); grew(); };
  const setBg = bg => $app.style.setProperty('--bgimg', `url("${new URL(bg, document.baseURI).href}")`);
  const place = it => {
    if (it.t === 'mark') { state.scene = it.scene; save(); if (it.bg) setBg(it.bg); $app.classList.toggle('mono', !!it.mono); }
    else if (it.t === 'head') block(h('h2', { class: 'ink head' }, it.badge && h('span', { class: 'kbadge' }, it.badge), vt(it.text)));
    else if (it.t === 'text') put(h('span', { class: 'ink' }, emph(it.text, it.em)), it.first);
    else if (it.t === 'lines') block(h('div', { class: 'ink lines' }, it.lines.map(l => h('p', {}, vt(l)))));
    else if (it.t === 'big') block(h('div', { class: 'ink big ' + (it.cls || '') }, it.lines.map((l, k) => h('p', { class: k === it.hl ? 'hl' : '' }, vt(l)))));
    else if (it.t === 'fig') block(h('div', { class: 'ink fig' }, it.make()));
  };
  const spoken = it => it.t === 'text' ? it.text : (it.t === 'lines' || it.t === 'big') ? it.lines.join('。') : null;
  const shouldRun = () => !dead && !ended && !userPaused && !gapOpen;
  const say = it => speak({ text: spoken(it), audio: it.audio }, () => { timer = setTimeout(next, fast() ? 80 : 550); });
  function next() {
    clearTimeout(timer); if (!shouldRun()) { running = false; return; }
    running = true;
    const it = items[i];
    if ((it.t === 'gap' || it.t === 'end') && !follow) { running = false; waiting = true; return; } // 読み返し中は、戻ってくるまで待つ
    // 終わりの手前で止めておく（一時停止のあとでも、再開すればここに戻ってくる）
    if (it.t === 'end') { running = false; timer = setTimeout(() => { if (shouldRun()) { ended = true; onEnd(); } }, fast() ? 200 : (it.wait ?? 1600)); return; }
    i++;
    if (it.t === 'gap') return openGap(it);
    place(it);
    if (spoken(it)) say(it);
    else timer = setTimeout(next, fast() ? 0 : (it.wait ?? (it.t === 'head' ? 900 : it.t === 'fig' ? 1400 : 0)));
  }
  const halt = () => { clearTimeout(timer); stopSpeech(); running = false; };
  const resume = () => { if (running || !shouldRun()) return; running = true; const it = items[i - 1]; if (it && spoken(it)) say(it); else next(); };
  // 次の空欄（または終わり）まで一気に進める
  const skip = () => {
    if (gapOpen || ended) return; halt();
    while (!['gap', 'end'].includes(items[i].t)) place(items[i++]);
    sc.querySelectorAll('.ink').forEach(e => e.classList.remove('ink'));
    follow = true; waiting = false; toEnd.hidden = true; reveal(false); next();
  };

  // 抜けた言葉を、左に浮かぶ語群から引っぱってきて埋める
  function openGap(g) {
    gapOpen = true; bankOpen = true; running = false; follow = true; toEnd.hidden = true;
    const used = new Set(), blanks = [], sent = h('span', { class: 'ink' });
    let sel = null;
    const mk = k => (blanks[k] = h('span', { class: 'gap', 'data-k': k, role: 'button', 'aria-label': U.gapLabel, onclick: e => { e.stopPropagation(); if (sel) attempt(sel.chip, sel.word, blanks[k]); } }));
    if (g.template) g.template.split(/\{(\d)\}/).forEach((p, k) => { if (k % 2) sent.append(mk(+p)); else sent.append(...vt(p)); });
    else sent.append(mk(0));
    put(sent, true);
    const bank = h('div', { class: 'bank ink' });
    const match = (j, w) => [g.blanks[j].answer, ...(g.blanks[j].accept || [])].map(norm).includes(norm(w));
    const attempt = (chip, word, gap) => {
      if (gap.classList.contains('filled')) return;
      const k = +gap.dataset.k;
      const j = !used.has(k) && match(k, word) ? k : (g.orderFree ? g.blanks.findIndex((_, x) => !used.has(x) && match(x, word)) : -1);
      if (sel) { sel.chip.classList.remove('sel'); sel = null; }
      if (j < 0) { // ちがうときは、文字ではなく色と揺れで知らせる
        [chip, gap].forEach(e => { e.classList.remove('no'); void e.offsetWidth; e.classList.add('no'); });
        navigator.vibrate?.([40, 40, 40]);
        const t = setTimeout(() => [chip, gap].forEach(e => e.classList.remove('no')), 600); cleanups.push(() => clearTimeout(t));
        return;
      }
      used.add(j); gap.textContent = word; gap.classList.add('filled'); chip.classList.add('placed'); // 抜いた語の場所は空けたままにして、残りの語が動かないようにする
      if (used.size === g.blanks.length) {
        navigator.vibrate?.(120); g.after?.(blanks); bank.classList.add('leave');
        // 一時停止で取り消されないよう、専用のタイマーで閉じる。完成した一文は「読みかけの文」として扱い、再開時に読み上げる
        const t = setTimeout(() => { if (dead) return; bank.remove(); gapOpen = false; bankOpen = false; items[i - 1] = { t: 'text', text: sent.textContent }; resume(); }, fast() ? 200 : 1100);
        cleanups.push(() => clearTimeout(t));
      }
    };
    const gapAt = (x, y) => blanks.find(el => { const q = el.getBoundingClientRect(); return !el.classList.contains('filled') && x > q.left - 26 && x < q.right + 26 && y > q.top - 18 && y < q.bottom + 18; });
    shuffle(g.choices).forEach((word, n) => {
      const chip = h('button', { class: 'chip', style: `animation-delay:${-n * .7}s` }, word);
      let sx = 0, sy = 0, active = false, moved = false;
      chip.onclick = e => e.stopPropagation();
      chip.onpointerdown = e => { active = true; moved = false; sx = e.clientX; sy = e.clientY; try { chip.setPointerCapture(e.pointerId); } catch { } chip.classList.add('drag'); };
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
    book.append(bank);
    requestAnimationFrame(() => reveal());
  }

  const pauseBtn = h('button', { class: 'ghost mini', onclick: () => { userPaused = !userPaused; pauseBtn.textContent = userPaused ? U.resume : U.pause; userPaused ? halt() : resume(); } }, U.pause);
  // 紙面をタップすると、いま読んでいるまとまりを飛ばして次へ
  book.onclick = () => { if (running && !userPaused && spoken(items[i - 1] || {})) { halt(); next(); } };
  mount({ dim: .35, blur: 4 }, book, h('div', { class: 'row' }, pauseBtn, h('button', { class: 'ghost mini', onclick: skip }, U.skip)));
  sizeTail(); next();
}

// 解いた印をつけ、「〇〇の謎 解読成功」を見せてから戻る
function solveBook(b) {
  if (!state.solved.includes(b.id)) state.solved.push(b.id);
  state.current = null;
  const to = state.solved.length >= C.books.books.length ? 'call-eleven' : 'hub';
  state.scene = to; save(); // ここで閉じても、次は戻った先から始まる
  const U = C.ui.reader;
  let done = false; const leave = () => { if (!done) { done = true; go(to); } };
  navigator.vibrate?.([60, 60, 120]);
  $app.append(h('div', { class: 'solvedfx', role: 'status', onclick: leave },
    h('p', { class: 's1' }, vt(b.title + U.solvedSuffix)), h('p', { class: 's2' }, U.solved), h('p', { class: 's3' }, U.tapToContinue)));
  later(leave, 3600);
}

// 小話・前半 → 謎 → 小話・後半
function storyReader(part) {
  const b = bookOf(state.current); if (!b) return go('hub');
  const r = C.riddles[b.id]; if (!r) return go('unimplemented');
  const a = r.answer, items = [];
  const para = (line, em) => chunks(line.text ?? line).forEach((text, k) => items.push({ t: 'text', text, first: k === 0, em, audio: k === 0 ? line.audio : null }));
  items.push({ t: 'mark', scene: 'story-front', bg: r.art.front }, { t: 'head', text: r.heading });
  r.front.forEach(l => para(l));
  items.push({ t: 'mark', scene: 'riddle', bg: r.art.riddle });
  r.riddle.lines.forEach(l => para(l, r.riddle.emphasis));
  items.push({ t: 'gap', template: a.template, blanks: a.blanks, choices: a.choices.items, orderFree: a.orderFree });
  items.push({ t: 'mark', scene: 'story-back', bg: r.art.back });
  r.back.forEach(l => para(l));
  items.push({ t: 'end' });
  runReader({ items, start: items.findIndex(x => x.t === 'mark' && x.scene === part), onEnd: () => solveBook(b) });
}

// 最後の謎（起・承・転・転の主人公・結）と犯人の明かし
function finalReader(part) {
  const S = fstep, items = [], p = state.profile || { age: 23, job: '大学生' };
  const art = (src, alt = '') => ({ t: 'fig', make: () => h('img', { class: 'figart', src, alt }), wait: 1600 });
  const gapOf = s => ({ t: 'gap', template: s.template, blanks: s.blanks, choices: s.choices.items });
  const head = s => ({ t: 'head', text: s.heading, badge: s.badge });
  // 起：爆弾の部品 → 穴埋め「本」→ 本の部品との対応 → 信管＝新刊
  const ki = S('final-ki');
  items.push({ t: 'mark', scene: 'final-ki', bg: 'assets/bg/bg_22_aisle.jpg' }, head(ki));
  items.push({ t: 'fig', make: () => partsFig(ki.bombParts.map(x => [x])), wait: 2200 });
  items.push(gapOf(ki));
  items.push({ t: 'fig', make: () => partsFig(ki.bombParts.map(x => [x, ki.bookParts.find(bp => bp.pairsWith === x.name)]), ki.shinkan.from), wait: 3000 });
  items.push({ t: 'fig', make: () => shinkanFig(ki.shinkan), wait: 3600 });
  items.push({ t: 'lines', lines: ki.shinkan.lines });
  // 承
  const sho = S('final-sho');
  items.push({ t: 'mark', scene: 'final-sho', bg: 'assets/bg/bg_24_aisle.jpg' }, head(sho), art(sho.art), gapOf(sho));
  // 転
  const ten = S('final-ten');
  items.push({ t: 'mark', scene: 'final-ten', bg: 'assets/bg/bg_24_aisle.jpg' }, head(ten), art(ten.art), gapOf(ten));
  items.push({ t: 'big', lines: ten.afterCaption, hl: 2 });
  // 転・主人公：選択肢の1つは冒頭に入力した年齢と職業。正解すると入力画面が白黒で戻ってくる
  const who = S('final-ten-who'), me = `${kanji(p.age)}歳　${p.job}`;
  const decoys = [...who.decoys.primary, ...who.decoys.spare].filter(d => d !== me).slice(0, 2);
  items.push({ t: 'mark', scene: 'final-ten-who', bg: 'assets/bg/bg_24_aisle.jpg' });
  if (who.heading !== ten.heading || part === 'final-ten-who') items.push(head(who));
  items.push({ t: 'text', text: who.question, first: true });
  items.push({ t: 'gap', blanks: [{ answer: me }], choices: [me, ...decoys] });
  items.push({ t: 'fig', make: () => { $app.classList.add('mono'); return h('div', { class: 'formfig' }, profileForm(p, true)); }, wait: 2400 });
  items.push({ t: 'big', lines: who.afterCaption, hl: 2 });
  // 結：「レジにいた書店員さん…？」→ 単独犯ではない → 仕入れ・陳列・POP
  const ke = S('final-ketsu'), tw = ke.twist;
  items.push({ t: 'mark', scene: 'final-ketsu', bg: 'assets/bg/bg_23_register.jpg' }, head(ke), art('assets/illust/s23_register.jpg'));
  items.push({ t: 'gap', template: ke.template, blanks: [{ answer: ke.firstAnswer }], choices: ke.choices.items, after: bl => { bl[0].textContent = ke.firstAnswerShown; } });
  items.push({ t: 'text', text: tw.lead, first: true });
  tw.accomplices.forEach(a => items.push(art(a.art, a.label), { t: 'text', text: a.text, first: true }));
  items.push({ t: 'text', text: tw.tail, first: true });
  // 犯人の明かし
  const c = C.final.culprit;
  items.push({ t: 'mark', scene: 'culprit', bg: c.art }, { t: 'big', lines: c.lines, hl: 1, cls: 'culprit' }, { t: 'end', wait: 4500 }); // 犯人の明かしは少し長く見せる
  runReader({ items, start: items.findIndex(x => x.t === 'mark' && x.scene === part), onEnd: () => go('call-ending') });
}

// 爆弾の部品の一覧。pair があれば本の部品を隣に並べる。keep を指定すると、それ以外を少し沈める
function partsFig(rows, keep) {
  return h('div', { class: 'parts2' + (keep ? ' paired' : '') }, rows.map(([bp, kp]) =>
    h('div', { class: 'prow' + (keep && bp.name === keep ? ' keep' : '') },
      h('div', { class: 'pc' }, h('b', {}, bp.name), h('span', {}, bp.desc)),
      keep && h('div', { class: 'pa' }, kp ? '⇄' : ''),
      keep && h('div', { class: 'pc book' }, kp ? [h('b', {}, kp.name), h('span', {}, kp.desc)] : h('b', {}, '？')))));
}
// 「信管」の読みが「シンカン」に変わり、「新刊」になる
function shinkanFig(s) {
  const word = h('div', { class: 'bigword' }, s.from), sub = h('div', { class: 'small' }, '');
  later(() => { word.textContent = s.reading; word.classList.add('flip'); }, 1100);
  later(() => { word.textContent = s.to; word.classList.remove('flip'); void word.offsetWidth; word.classList.add('flip'); }, 2300);
  return h('div', { class: 'shinkan' }, word, sub);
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
