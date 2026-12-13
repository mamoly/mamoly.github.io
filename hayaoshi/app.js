'use strict';
/*
 * Buzzer for phones. No server of our own: messages go through two public MQTT relays at
 * once and duplicates are dropped, so one relay being down does not stop the game.
 *
 * The phone that made the room (the host) is the judge. Every phone keeps its clock aligned to
 * the host's, and sends the moment it was pressed. The host sorts by that moment, not by arrival,
 * so a slow connection does not lose the race.
 *
 * The relays are public: anyone who knows the topic can read it. Only nicknames go through.
 */
const RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const PREFIX = 'hayaoshi-k7w2/1/';
const WINDOW = 500;        // ms to wait for other presses before announcing a place
const OFFLINE = 9000;      // ms of silence before a phone counts as gone
const $ = id => document.getElementById(id);
const rnd = () => Math.random().toString(36).slice(2, 10);
const now = () => performance.timeOrigin + performance.now();
const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 10);

let me = null;             // {id, name, role: 'host' | 'guest', code}
let S = null;              // shared state, owned by the host
let net = null;

/* ---------- storage: survive a reload of the same tab ---------- */
const save = () => { try { sessionStorage.hayaoshi = JSON.stringify({ me, S: me.role === 'host' ? S : null, t: Date.now() }); } catch (e) {} };
const forget = () => { try { delete sessionStorage.hayaoshi; } catch (e) {} };
const remember = n => { try { localStorage.hayaoshiName = n; } catch (e) {} };

/* ---------- network ---------- */
function openNet(code, role, onMsg) {
  const inbox = PREFIX + code + (role === 'host' ? '/h' : '/c');
  const outbox = PREFIX + code + (role === 'host' ? '/c' : '/h');
  const seen = new Set(), ready = new Set();
  const conns = RELAYS.map(url => {
    const c = mqtt.connect(url, { clientId: 'hy' + rnd() + rnd(), clean: true, keepalive: 20, connectTimeout: 4000, reconnectPeriod: 500, queueQoSZero: false });
    c.on('connect', () => c.subscribe(inbox, { qos: 0 }, err => { if (!err) { ready.add(c); if (role === 'host' && running()) broadcast(); else paint(); } }));
    c.on('close', () => { ready.delete(c); paint(); });
    c.on('error', () => {});
    c.on('message', (t, buf) => {
      let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
      if (!m || typeof m !== 'object' || typeof m.m !== 'string' || seen.has(m.m)) return;
      seen.add(m.m);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
      onMsg(m);
    });
    return c;
  });
  return {
    send(msg) { const s = JSON.stringify({ ...msg, m: rnd() }); ready.forEach(c => c.publish(outbox, s, { qos: 0 })); },
    up: () => ready.size > 0,
    all: () => ready.size === conns.length,
    wake() { conns.forEach(c => { if (!c.connected) c.reconnect(); }); },
    close() { conns.forEach(c => c.end(true)); },
  };
}
const until = (ok, ms) => new Promise(res => {
  const t0 = Date.now(), h = setInterval(() => { if (ok() || Date.now() - t0 > ms) { clearInterval(h); res(ok()); } }, 50);
});

/* ---------- host: the judge ---------- */
let epoch = rnd();         // changes when this phone's clock may have jumped
let pending = [], flushTimer = null;
const lastSeen = {};

function hostMsg(m) {
  if (m.t === 'probe') return broadcast();
  const id = String(m.id || '');
  if (!id || !S) return;
  if (m.t === 'join') return hostJoin(id, m.name);
  if (m.t === 'bye') { S.players = S.players.filter(p => p.id !== id); return broadcast(); }
  if (!S.players.some(p => p.id === id)) return;
  lastSeen[id] = Date.now();
  if (m.t === 'ping') net.send({ t: 'pong', to: id, c: m.c, s: now(), ep: epoch });
  if (m.t === 'press') hostPress(id, m.round, +m.at);
}
function hostJoin(id, name) {
  const known = S.players.find(p => p.id === id);
  if (!known) {
    if (S.players.length >= S.cap) {
      // A phone that dropped out gives up its seat, e.g. when the QR code is opened again in a new tab.
      const gone = S.players.find(p => p.id !== me.id && Date.now() - (lastSeen[p.id] || 0) > OFFLINE);
      if (!gone) return net.send({ t: 'full', to: id });
      S.players = S.players.filter(p => p !== gone);
    }
    let n = 1; while (S.players.some(p => p.n === n)) n++;
    S.players.push({ id, n, name: clean(name) || 'プレイヤー' + n });
    S.players.sort((a, b) => a.n - b.n);
  }
  lastSeen[id] = Date.now();
  broadcast();
}
function hostPress(id, round, at) {
  if (!S.started || round !== S.round || S.order.some(o => o.id === id) || pending.some(o => o.id === id)) return;
  const t = now();
  pending.push({ id, at: Number.isFinite(at) ? Math.min(t, Math.max(S.openedAt, at)) : t });
  // Once everyone has pressed there is nobody left to wait for.
  if (S.order.length + pending.length >= S.players.length) flush();
  else if (!flushTimer) flushTimer = setTimeout(flush, WINDOW);
}
function flush() {
  clearTimeout(flushTimer); flushTimer = null;
  if (!pending.length) return;
  for (const p of pending) {
    const pl = S.players.find(x => x.id === p.id);
    S.order.push({ id: p.id, name: pl ? pl.name : '?', at: p.at });
  }
  // A press that arrives late still goes where its time puts it, even above an announced place.
  S.order.sort((a, b) => a.at - b.at);
  for (const o of S.order) o.gap = Math.round(o.at - S.order[0].at);
  pending = [];
  broadcast();
}
function newRound() {
  clearTimeout(flushTimer); flushTimer = null; pending = [];
  S.round++; S.order = []; S.openedAt = now(); S.started = true;
  broadcast();
}
function broadcast() {
  S.seq = Math.max((S.seq || 0) + 1, Date.now());
  for (const p of S.players) p.on = p.id === me.id || Date.now() - (lastSeen[p.id] || 0) < OFFLINE;
  net.send({ t: 'state', s: S });
  save();
  applied(S);
}

/* ---------- guest ---------- */
let samples = [], clockEpoch = '', stateAt = 0, pressTimer = null;
function guestMsg(m) {
  if (m.t === 'state' && m.s && Array.isArray(m.s.players) && Array.isArray(m.s.order)) {
    stateAt = Date.now();
    if (S && m.s.seq <= S.seq) return;
    S = m.s;
    applied(S);
  } else if (m.to !== me.id) {
    return;
  } else if (m.t === 'full') {
    quit('この部屋は満員です。');
  } else if (m.t === 'pong') {
    const t = now();
    if (m.ep !== clockEpoch) { clockEpoch = m.ep; samples = []; }
    samples.push({ rtt: t - m.c, off: m.s - (m.c + t) / 2 });
    if (samples.length > 12) samples.shift();
    paint();
  }
}
// The quickest round trip gives the best estimate of the clock difference.
const offset = () => samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;
const synced = () => me.role === 'host' || samples.length >= 4;

/* ---------- pressing ---------- */
let pressedRound = -1;
function press(ev) {
  if (!S || !S.started || pressedRound === S.round || !synced() || $('buzz').disabled) return;
  const t = now();
  const evT = performance.timeOrigin + ev.timeStamp;
  const at = evT <= t && t - evT < 500 ? evT : t;   // when the finger landed, not when the script ran
  pressedRound = S.round;
  const seat = (S.players.find(p => p.id === me.id) || { n: 1 }).n;
  sound.press(seat);
  if (navigator.vibrate) navigator.vibrate(60);
  if (me.role === 'host') {
    hostPress(me.id, S.round, at);
  } else {
    const msg = { t: 'press', id: me.id, round: S.round, at: at + offset() };
    net.send(msg);
    // Delivery is not guaranteed, so repeat until the host shows our place. The time stays the same.
    clearInterval(pressTimer);
    pressTimer = setInterval(() => {
      if (!S || S.round !== msg.round || S.order.some(o => o.id === me.id)) clearInterval(pressTimer);
      else net.send(msg);
    }, 150);
  }
  paint();
}

/* ---------- sound ---------- */
const sound = {
  ctx: null,
  unlock() {
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback';  // iPhone: play even in silent mode
      this.ctx = this.ctx || new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state !== 'running') this.ctx.resume();
    } catch (e) {}
  },
  tone(f, at, len, type, vol) {
    const c = this.ctx; if (!c) return;
    const o = c.createOscillator(), g = c.createGain(), t = c.currentTime + at;
    o.type = type; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.008);
    g.gain.setValueAtTime(vol, t + len * 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    o.connect(g).connect(c.destination); o.start(t); o.stop(t + len + 0.02);
  },
  press(seat) {            // each seat has its own pitch
    this.unlock();
    const f = 440 * Math.pow(2, [0, 4, 7, 12, 2, 5, 9, 14][(seat - 1) % 8] / 12);
    this.tone(f, 0, 0.35, 'square', 0.35); this.tone(f * 1.5, 0, 0.35, 'square', 0.2);
  },
  first() { [988, 784, 988, 784].forEach((f, i) => this.tone(f, i * 0.16, i % 2 ? 0.3 : 0.16, 'triangle', 0.7)); },
  reset() { this.tone(660, 0, 0.1, 'sine', 0.35); },
};

/* ---------- screen ---------- */
let shown = { round: -1, first: '' };
function applied(s) {
  if (!s.players.some(p => p.id === me.id) && me.role === 'guest' && net) net.send({ t: 'join', id: me.id, name: me.name });
  if (s.started) {
    if (s.round !== shown.round) { if (shown.round >= 0) sound.reset(); shown = { round: s.round, first: '' }; }
    if (s.order.length && s.order[0].id !== shown.first) {
      shown.first = s.order[0].id;
      const spectator = !s.players.some(p => p.id === me.id);
      if (s.order[0].id === me.id || spectator) sound.first();
    }
  }
  paint();
}
function li(parts) {
  const el = document.createElement('li');
  for (const [cls, text] of parts) { const s = document.createElement('span'); s.className = cls; s.textContent = text; el.append(s); }
  return el;
}
function paintNet() {
  if (!me || !net) return;
  const hostLost = me.role === 'guest' && S && Date.now() - stateAt > OFFLINE;
  const ok = net.up() && !hostLost;
  $('net').textContent = !net.up() ? 'つなぎ直しています' : hostLost ? '部屋の親と切れています' : 'つながっています';
  $('net').classList.toggle('bad', !ok);
}
function paint() {
  const inRoom = !!(me && S && running());   // not while still connecting
  $('home').hidden = inRoom; $('bar').hidden = !inRoom;
  $('lobby').hidden = !inRoom || S.started; $('play').hidden = !inRoom || !S.started;
  if (!inRoom) return;
  const host = me.role === 'host', player = S.players.some(p => p.id === me.id);
  $('barCode').textContent = me.code;
  paintNet();

  if (!S.started) {
    $('invite').hidden = !host; $('start').hidden = !host; $('waitMsg').hidden = host;
    $('count').textContent = 'そろった人 ' + S.players.length + ' / ' + S.cap;
    $('members').replaceChildren(...S.players.map(p => li([['nm', p.name + (p.id === me.id ? '（自分）' : '')], [p.on ? '' : 'off', p.on ? 'OK' : '切れています']])));
    $('start').disabled = S.players.length < 1 || !net || !net.up();
    $('start').textContent = S.players.length < S.cap ? 'この人数ではじめる' : 'はじめる';
    return;
  }

  const mine = S.order.findIndex(o => o.id === me.id), b = $('buzz');
  const pressed = mine >= 0 || pressedRound === S.round, ready = synced();
  b.hidden = !player;
  b.disabled = pressed || !ready;
  b.className = (mine === 0 ? 'r1' : '') + (!ready && !pressed ? ' wait' : '');
  b.textContent = mine >= 0 ? (mine + 1) + '位' : pressed ? '…' : ready ? '押す' : '準備中';
  $('hint').textContent = '第' + S.round + '問' + (S.order.length ? '' : player ? '　わかったら押す' : '　ボタン待ち');
  $('ranks').classList.toggle('big', !player);
  $('ranks').replaceChildren(...S.order.map((o, i) => li([['rk', (i + 1) + '位'], ['nm', o.name], ['gap', i ? '+' + (o.gap / 1000).toFixed(3) + '秒' : '']])));
  $('next').hidden = !host;
  $('next').disabled = !S.order.length || !net || !net.up();
  $('next').classList.toggle('main', !player && !!S.order.length);
}
function paintQr() {
  const url = roomUrl(), q = qrcode(0, 'M');
  q.addData(url); q.make();
  $('code').textContent = me.code;
  $('qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
}
const roomUrl = () => location.origin + location.pathname + '#' + me.code;

/* ---------- entering and leaving ---------- */
let timers = [];
const running = () => timers.length > 0;
function every(ms, fn) { timers.push(setInterval(fn, ms)); }
function quit(msg) {
  timers.forEach(clearInterval); timers = []; clearInterval(pressTimer); clearTimeout(flushTimer); flushTimer = null;
  if (net) net.close();
  net = null; S = null; me = null; samples = []; clockEpoch = ''; pending = []; pressedRound = -1; shown = { round: -1, first: '' };
  forget(); busy(false); paint();
  $('err').textContent = msg || '';
}
function busy(on, label) {
  $('join').disabled = $('make').disabled = on;
  $('join').textContent = on && label === 'join' ? 'つないでいます…' : '入る';
  $('make').textContent = on && label === 'make' ? '作っています…' : '部屋を作る';
}
function runHost() {
  paintQr();
  every(2000, broadcast);
  broadcast();
  keepAwake();
}
function runGuest() {
  let n = 0;
  every(250, () => { if (S && (samples.length < 8 || n++ % 8 === 0)) net.send({ t: 'ping', id: me.id, c: now() }); });
  every(2000, paintNet);
  paint();
  keepAwake();
}
async function makeRoom() {
  const cap = +document.querySelector('input[name=cap]:checked').value;
  const plays = document.querySelector('input[name=role]:checked').value === 'play';
  $('err').textContent = ''; busy(true, 'make');
  const name = clean($('name').value); remember(name);
  for (let i = 0; i < 5; i++) {
    const code = String(1000 + Math.floor(Math.random() * 9000));
    // Ask whether someone already uses this number before taking it.
    let taken = false;
    const probe = openNet(code, 'guest', m => { if (m.t === 'state') taken = true; });
    const up = await until(probe.up, 20000);
    if (up) { await until(probe.all, 2000); probe.send({ t: 'probe' }); await until(() => taken, 1200); }
    probe.close();
    if (!up) return quit('つながりませんでした。電波を確かめて、もう一度押してください。');
    if (taken) continue;
    me = { id: rnd(), name, role: 'host', code };
    S = { cap, players: plays ? [{ id: me.id, n: 1, name: name || 'プレイヤー1' }] : [], started: false, round: 0, order: [], openedAt: 0, seq: 0 };
    net = openNet(code, 'host', hostMsg);
    await until(net.up, 20000);
    await until(() => net.all(), 4000);   // be reachable through every relay before showing the code
    busy(false);
    return runHost();
  }
  quit('部屋を作れませんでした。もう一度押してください。');
}
async function joinRoom() {
  const code = $('joinCode').value.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).trim();
  if (!/^\d{4}$/.test(code)) { $('err').textContent = '部屋の番号を4けたの数字で入れてください。'; return; }
  $('err').textContent = ''; busy(true, 'join');
  const name = clean($('name').value); remember(name);
  me = { id: rnd(), name, role: 'guest', code };
  await enterGuest();
}
async function enterGuest() {
  const self = me;
  net = openNet(me.code, 'guest', guestMsg);
  if (!await until(() => net && net.up(), 20000)) { if (me === self) quit('つながりませんでした。電波を確かめて、もう一度押してください。'); return; }
  // The host and this phone may be on different relays at first, so keep asking while the rest connect.
  for (let i = 0; i < 10 && me === self && !S; i++) { net.send({ t: 'join', id: me.id, name: me.name }); await until(() => S || me !== self, 1200); }
  if (me !== self) return;             // the room was full
  if (!S) return quit('部屋 ' + self.code + ' が見つかりません。番号を確かめてください。');
  busy(false); save(); runGuest();
}

/* ---------- keep the phone awake, recover after it slept ---------- */
let lock = null;
async function keepAwake() { try { if (me && navigator.wakeLock && (!lock || lock.released)) lock = await navigator.wakeLock.request('screen'); } catch (e) {} }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !me || !net) return;
  samples = []; epoch = rnd(); keepAwake(); net.wake();
  if (me.role === 'host') broadcast(); else paint();
});

/* ---------- wiring ---------- */
for (const n of [2, 3, 4, 5, 6]) {
  const l = document.createElement('label'), r = document.createElement('input'), s = document.createElement('span');
  r.type = 'radio'; r.name = 'cap'; r.value = n; r.checked = n === 3; s.textContent = n + '人';
  l.append(r, s); $('capSeg').append(l);
}
$('make').onclick = () => { sound.unlock(); makeRoom(); };
$('join').onclick = () => { sound.unlock(); joinRoom(); };
$('start').onclick = () => { sound.unlock(); newRound(); };
$('next').onclick = () => { sound.unlock(); newRound(); };
$('leave').onclick = () => {
  if (!confirm(me.role === 'host' ? '部屋を閉じますか？ 全員の判定が止まります。' : '部屋を出ますか？')) return;
  if (me.role === 'guest') net.send({ t: 'bye', id: me.id });
  setTimeout(quit, 150);
};
$('share').onclick = async () => {
  const url = roomUrl();
  try {
    if (navigator.share) return await navigator.share({ title: '早押しボタン', text: '早押しの部屋 ' + me.code, url });
    await navigator.clipboard.writeText(url);
    $('share').textContent = 'リンクをコピーしました';
    setTimeout(() => { $('share').textContent = 'リンクを送る'; }, 2000);
  } catch (e) {}
};
$('buzz').addEventListener('pointerdown', e => { if (!$('buzz').disabled) $('buzz').classList.add('down'); press(e); });
$('buzz').addEventListener('keydown', e => { if (!e.repeat && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); press(e); } });
$('buzz').addEventListener('contextmenu', e => e.preventDefault());
// iPhone only allows sound to restart at the end of a touch.
document.addEventListener('pointerup', () => { if (me) sound.unlock(); });

function fromLink() {
  const c = (location.hash.match(/^#(\d{4})$/) || [])[1];
  if (!c || me) return;
  $('joinCode').value = c; $('makeBox').hidden = true;
}
window.addEventListener('hashchange', fromLink);
try { $('name').value = localStorage.hayaoshiName || ''; } catch (e) {}
let kept = null;
try { kept = JSON.parse(sessionStorage.hayaoshi || 'null'); } catch (e) {}
const linked = (location.hash.match(/^#(\d{4})$/) || [])[1];
if (kept && kept.me && Date.now() - kept.t < 6 * 3600e3 && (!linked || linked === kept.me.code)) {
  me = kept.me;
  if (me.role === 'host') {
    S = kept.S;
    S.players.forEach(p => { lastSeen[p.id] = Date.now(); });
    net = openNet(me.code, 'host', hostMsg);
    runHost();
  } else { busy(true, 'join'); enterGuest(); }
} else fromLink();
