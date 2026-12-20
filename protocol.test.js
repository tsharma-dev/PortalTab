// Headless protocol test (SIMULATED, not a real browser): the real app.js runs in several vm "windows" with fake
// geometry, Node's real BroadcastChannel, and a shared in-memory localStorage. No rendering, no real screenX/Y.
const vm = require('vm'), fs = require('fs'), path = require('path');
const code = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store = new Map();
const localStorage = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
let live = [];
function openWindow(g, o = {}) {
  const noop = () => {}, w = { screenX: g.x, screenY: g.y, innerWidth: g.w, innerHeight: g.h, outerHeight: g.h + 80, devicePixelRatio: 1, BroadcastChannel, addEventListener: noop, removeEventListener: noop };
  const el = () => ({ addEventListener: noop, style: {}, dataset: {}, getBoundingClientRect: () => ({ left: 0, top: 0 }), setPointerCapture: noop, releasePointerCapture: noop, getContext: () => new Proxy({}, { get: () => noop, set: () => true }) });
  const doc = { hidden: !!o.hidden, getElementById: el, body: { dataset: {} }, addEventListener: noop, removeEventListener: noop };
  const c = vm.createContext({ window: w, document: doc, localStorage, BroadcastChannel, crypto, performance, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, console,
    requestAnimationFrame: cb => setTimeout(() => cb(performance.now()), 16), cancelAnimationFrame: clearTimeout });
  vm.runInContext(code + '\n;globalThis.__api={App,adjacency,launchVelocity,onPointerDown,onPointerMove,onPointerUp,spawnBall,cleanup,getWindowBounds};', c);
  const W = { win: w, doc, api: c.__api, App: c.__api.App, geo: g, dead: false }; live.push(W); return W;
}
function kill(W) { // abrupt termination: NO bye, NO cleanup (crash / force quit)
  const A = W.App; A.timers.forEach(clearInterval); clearTimeout(A.raf); clearTimeout(A.spawnTimer); clearTimeout(A.claimTimer);
  if (A.xfer) clearTimeout(A.xfer.timer); if (A.ch) A.ch.close(); A.ch = null; W.dead = true;
}
function close(W) { W.api.cleanup(); W.dead = true; }       // normal close: beforeunload path (snapshot + bye)
const alive = () => live.filter(w => !w.dead), owners = () => alive().filter(w => w.App.state === 'OWNED');
async function reset() { live.forEach(w => { if (!w.dead) kill(w); }); live = []; store.clear(); await sleep(250); }
async function watch(ms) { let mx = 0; for (let i = 0; i < ms / 40; i++) { await sleep(40); mx = Math.max(mx, owners().length); } return mx; }
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return Date.now() - t0; await sleep(20); } return -1; }
function shoot(W, dir) { W.api.spawnBall(); const b = W.App.ball; b.y = 300; b.vy = 0; b.x = dir > 0 ? W.win.innerWidth - 40 : 40; b.vx = dir * 500; } // near the wall, heading out
const GA = { x: 0, y: 0, w: 800, h: 600 }, GB = { x: 800, y: 70, w: 700, h: 500 };
const res = []; const t = (n, ok, d = '') => { res.push(ok); console.log((ok ? 'PASS' : 'FAIL') + '  ' + n + (d ? '  [' + d + ']' : '')); };
async function pair(gb = GB) { const A = openWindow(GA), B = openWindow(gb); await sleep(1000); return { A, B }; }

(async () => {
  let A, B, ms, mx;
  // 1/2 normal handoffs, with a 70px vertical offset
  ({ A, B } = await pair()); shoot(A, 1);
  ms = await until(() => B.App.lastEvent === 'received ball' && A.App.state === 'IDLE', 1500); let b = B.App.ball;
  t('1 A->B handoff, y aligned across 70px offset (expect ~230)', ms >= 0 && A.App.state === 'IDLE' && b && Math.abs(b.y - 230) < 25 && b.vx > 400, b && 'y=' + b.y.toFixed(0));
  await reset(); ({ A, B } = await pair()); shoot(B, -1);
  ms = await until(() => A.App.lastEvent === 'received ball', 1500); b = A.App.ball;
  t('2 B->A handoff, y aligned (expect ~370)', ms >= 0 && B.App.state === 'IDLE' && b && Math.abs(b.y - 370) < 25 && b.vx < -400, b && 'y=' + b.y.toFixed(0));
  // 3 rejection (receiver busy)
  await reset(); ({ A, B } = await pair()); B.api.spawnBall(true); A.api.spawnBall(true); const ab = A.App.ball; ab.x = 760; ab.y = 300; ab.vx = 500; ab.vy = 0;
  await sleep(300); t('3 busy receiver: sender KEEPS the ball (not dropped)', A.App.state === 'OWNED' && !!A.App.ball, A.App.lastEvent);
  await sleep(2200); t('3 duplicate resolved to exactly one ball', owners().length === 1);
  // 4 receiver not responding
  await reset(); ({ A, B } = await pair()); const oa = A.App.ch.postMessage.bind(A.App.ch); A.App.ch.postMessage = m => { if (m.type !== 'handoff') oa(m); }; shoot(A, 1);   // handoffs are lost in transit; B stays alive but never answers
  await sleep(300); const mid = A.App.state === 'TRANSFERRING' && !!A.App.ball;
  await sleep(1500); t('4 no ack: ball retained while pending, reclaimed after TTL', mid && A.App.state === 'OWNED' && !!A.App.ball && !B.App.ball, A.App.lastEvent);
  // 5 duplicate handoff, 7 stale handoff
  await reset(); ({ A, B } = await pair()); [A, B].forEach(w => { w.App.ball = null; w.App.state = 'IDLE'; });
  const ch = new BroadcastChannel('portaltab-sync'), acks = []; ch.onmessage = e => { if (e.data.type === 'ack') acks.push(e.data); };
  const ab2 = A.api.getWindowBounds(A.App.id), bb = B.api.getWindowBounds(B.App.id);
  const mk = (id, sentAt) => ({ type: 'handoff', from: A.App.id, state: 'IDLE', ts: Date.now(), bounds: ab2, transferId: id, to: B.App.id, side: 'LEFT', ball: { x: 790, y: 300, vx: 200, vy: 50, r: 16 }, globalY: ab2.y + 300, sentAt });
  ch.postMessage(mk('dup', Date.now())); ch.postMessage(mk('dup', Date.now())); await sleep(50);
  t('5 duplicate handoff: one ball, two identical accepted acks', owners().length === 1 && acks.length === 2 && acks.every(a => a.accepted));
  t('5 y transform with offset (expect ~' + (ab2.y + 300 - bb.y) + ')', Math.abs(B.App.ball.y - (ab2.y + 300 - bb.y)) < 15, 'y=' + B.App.ball.y.toFixed(1));
  B.App.ball = null; B.App.state = 'IDLE'; ch.postMessage(mk('old', Date.now() - 5000)); await sleep(80);
  t('7 stale handoff rejected, no ball created', owners().length === 0 && acks[2] && acks[2].reason === 'stale'); ch.close();
  // 6 delayed acknowledgement (short and longer than the TTL)
  for (const delay of [400, 1700]) {
    await reset(); ({ A, B } = await pair()); const o = B.App.ch.postMessage.bind(B.App.ch);
    B.App.ch.postMessage = m => m.type === 'ack' ? setTimeout(() => o(m), delay) : o(m); shoot(A, 1);
    await sleep(250); const pend = A.App.state === 'TRANSFERRING' && !!A.App.ball && owners().length === 1;
    await sleep(delay === 400 ? 900 : 3600);
    t(`6 ack delayed ${delay}ms: ball never lost, ends with exactly one owner`, (delay === 400 ? pend : true) && owners().length === 1, 'A=' + A.App.state + ' B=' + B.App.state);
  }
  // 8 simultaneous spawn
  await reset(); ({ A, B } = await pair()); A.api.spawnBall(); B.api.spawnBall(); mx = await watch(2500);
  t('8 simultaneous Spawn: ends with one ball', owners().length === 1, 'max=' + mx);
  // 9-12 owner closes, recovery, reopen either window
  for (const [label, how] of [['abrupt kill (no bye)', kill], ['normal close (bye)', close]]) {
    await reset(); ({ A, B } = await pair()); A.api.spawnBall(); A.App.ball.vx = 0; await sleep(400); how(A);
    ms = await until(() => B.App.state === 'OWNED', 4000);
    t(`9 owner closed via ${label}: survivor recovers ball`, ms >= 0 && owners().length === 1, ms + 'ms');
    const A2 = openWindow(GA); mx = await watch(1800);
    t('10 reopen the closed (old owner) window: no 2nd ball', mx <= 1 && owners().length === 1 && A2.App.state !== 'OWNED', 'max=' + mx);
    const keep = owners()[0], other = alive().find(w => w !== keep); how(other);
    const O2 = openWindow(other.geo); mx = await watch(1800);
    t('11 reopen the non-owner window: no 2nd ball', mx <= 1 && owners().length === 1, 'max=' + mx);
  }
  // 13 repeated cycles
  await reset(); ({ A, B } = await pair()); A.api.spawnBall(); A.App.ball.vx = 0; mx = 0; let okc = true;
  for (let i = 0; i < 6; i++) {
    await sleep(500); const own = owners()[0], vic = i % 2 ? alive().find(w => w !== own) : own;
    (i % 3 === 2 ? close : kill)(vic); const geoV = vic.geo;
    const got = await until(() => owners().length === 1, 4000); okc = okc && got >= 0;
    openWindow(geoV); mx = Math.max(mx, await watch(1500)); okc = okc && owners().length === 1;
  }
  t('13 six close/reopen cycles (mixed owner/non-owner, kill/close): always exactly one ball', okc && mx <= 1, 'max=' + mx);
  // 14 both windows close, then reopen
  await reset(); ({ A, B } = await pair()); A.api.spawnBall(); A.App.ball.vx = 0; await sleep(400);
  kill(A); close(B); await sleep(1200);
  const A3 = openWindow(GA); ms = await until(() => A3.App.state === 'OWNED', 2500);
  t('14 both closed, first reopen restores the ball from snapshot', ms >= 0 && A3.App.lastEvent === 'recovered ball', A3.App.lastEvent);
  openWindow(GB); mx = await watch(1800); t('14 second reopen: no extra ball', mx <= 1 && owners().length === 1, 'max=' + mx);
  // 15 stale snapshot must not resurrect a ball after a transfer
  await reset(); ({ A, B } = await pair()); shoot(A, 1); await until(() => B.App.state === 'OWNED', 1500); await sleep(300);
  const snap = JSON.parse(localStorage.getItem('portaltab-ball'));
  t('15 after A->B transfer the recovery snapshot belongs to B', snap.owner === B.App.id);
  kill(A); await sleep(3000); t('15 old (idle) sender dying changes nothing: still one ball, held by B', owners().length === 1 && B.App.state === 'OWNED');
  // 16 hidden extra tab can never swallow the ball
  let leaked = 0, got = 0;
  for (let i = 0; i < 6; i++) {
    await reset(); const A5 = openWindow(GA), B5 = openWindow(GB), H = openWindow(GB, { hidden: true }); await sleep(1000); shoot(A5, 1);
    await sleep(1500); if (B5.App.state === 'OWNED') got++; if (H.App.ball || H.App.state !== 'IDLE') leaked++;
  }
  t('16 hidden twin tab (6 random-ID trials): visible window always gets the ball, hidden never holds one', got === 6 && leaked === 0, `visible=${got}/6 hiddenHeld=${leaked}`);
  // 17 adjacency + aiming (unchanged behaviour)
  await reset(); A = openWindow(GA); await sleep(900); const ad = A.api.adjacency, a = { x: 0, y: 0, width: 800, height: 600 };
  t('17 adjacency: offset/different size pair; stacked, no-overlap, gap, overlap unpaired', ad(a, { x: 800, y: 100, width: 600, height: 300 }) === 'LEFT' && [{ x: 0, y: 600 }, { x: 800, y: 600 }, { x: 860, y: 0 }, { x: 700, y: 0 }].every(p => ad(a, { ...p, width: 800, height: 600 }) === null));
  A.api.spawnBall(); await sleep(100); b = A.App.ball; const ev = (dx, dy) => ({ isPrimary: true, pointerType: 'mouse', button: 0, pointerId: 1, clientX: b.x + dx, clientY: b.y + dy, preventDefault() {} });
  A.api.onPointerDown(ev(50, 0)); const p0 = b.x; await sleep(120); const paused = b.x === p0; A.api.onPointerMove(ev(120, 50)); A.api.onPointerUp(ev(120, 50));
  const v = A.api.launchVelocity(b, b.x + 120, b.y + 50);
  t('17 grab, pause while held, release velocity == preview', paused && b.vx === v.vx && b.vy === v.vy && Math.abs(Math.atan2(b.vy, b.vx) - Math.atan2(50, 120)) < 1e-12);
  await reset(); console.log(res.filter(Boolean).length + '/' + res.length + ' passed'); process.exit(res.every(Boolean) ? 0 : 1);
})();
