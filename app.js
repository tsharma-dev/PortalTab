'use strict';
/* PortalTab - two-window physics portal. Vanilla JS only. */
const CFG = { HB: 500, TIMEOUT: 1500, TOL: 24, MIN_OVERLAP: 40, G: 900, REST: 0.88, R: 16,
  MAXV: 2200, FLICK: 6, ACK_MS: 150, HANDOFF_TTL: 1200, HIT: 40, SPAWN_GRACE: 600, GRAVITY_GRACE_MS: 120, OWN_SETTLE: 600, RECOVER_MAX: 300000, SNAP_MS: 100, RECOVER_DELAY: 120, LOCK: 350, MAXDT: 0.05 };
const TYPES = new Set(['hello', 'hb', 'geo', 'handoff', 'ack', 'reset', 'bye']);
const App = { id: crypto.randomUUID(), ch: null, peers: new Map(), ball: null,
  state: 'IDLE',               // IDLE | OWNED | TRANSFERRING | RECEIVING
  xfer: null, seen: new Map(), lockUntil: 0, drag: null, ownedSince: 0, spawnTimer: 0, noGravityUntil: 0, lastEvent: '', claimTimer: 0, px: 0, py: 0, lastGeoKey: '', lostAt: 0, hadPeer: false,
  raf: 0, timers: [], last: 0, hudAt: 0, dpr: 1, w: 0, h: 0, lastResetAt: 0 };
let cv, ctx, el;

/* ---------- Initialization ---------- */
function init() {
  if (!('BroadcastChannel' in window) || !crypto.randomUUID) {
    document.getElementById('hLink').textContent = 'BROWSER UNSUPPORTED'; return;
  }
  cv = document.getElementById('stage'); ctx = cv.getContext('2d');
  el = {}; ['hId','hLink','hPeer','hRole','hPortal','hBall','hState','hEvent','spawn'].forEach(k => el[k] = document.getElementById(k));
  el.hId.textContent = App.id.slice(0, 8); el.hId.title = App.id;
  App.ch = new BroadcastChannel('portaltab-sync');
  App.ch.onmessage = onMessage;
  resize();
  window.addEventListener('resize', onResize);
  window.addEventListener('beforeunload', cleanup);
  window.addEventListener('pagehide', cleanup);
  document.addEventListener('visibilitychange', onVisibility);
  cv.addEventListener('pointerdown', onPointerDown);
  cv.addEventListener('pointermove', onPointerMove);
  cv.addEventListener('pointerup', onPointerUp);
  cv.addEventListener('pointercancel', cancelDrag);
  cv.addEventListener('lostpointercapture', cancelDrag);
  el.spawn.addEventListener('click', spawnBall);
  send({ type: 'hello' });
  startHeartbeat();
  App.spawnTimer = setTimeout(initialSpawn, CFG.SPAWN_GRACE); // wait for peers to report the ball before spawning
  App.raf = requestAnimationFrame(frame);
}

/* ---------- Window identification / geometry ---------- */
// Global desktop coords of the *viewport* (canvas) top-left: screenY + browser chrome height.
function getWindowBounds(id) {
  const chromeOffsetY = window.outerHeight - window.innerHeight;
  return { id, x: window.screenX, y: window.screenY + chromeOffsetY,
    width: window.innerWidth, height: window.innerHeight, timestamp: Date.now() };
}
function onResize() { resize(); broadcastGeometry(true); }
function resize() {
  App.dpr = window.devicePixelRatio || 1; App.w = window.innerWidth; App.h = window.innerHeight;
  cv.width = Math.round(App.w * App.dpr); cv.height = Math.round(App.h * App.dpr);
  if (App.ball) { App.ball.x = clamp(App.ball.x, CFG.R, App.w - CFG.R); App.ball.y = clamp(App.ball.y, CFG.R, App.h - CFG.R); }
}
function broadcastGeometry(force) {
  const b = getWindowBounds(App.id), key = [b.x, b.y, b.width, b.height].join(',');
  if (!force && key === App.lastGeoKey) return;
  App.lastGeoKey = key; send({ type: 'geo', bounds: b });
}

/* ---------- Messaging / peer discovery ---------- */
function send(msg) {
  if (!App.ch) return;
  try { App.ch.postMessage(Object.assign({ from: App.id, state: App.state, visible: !document.hidden, ts: Date.now(), bounds: getWindowBounds(App.id) }, msg)); } catch (e) { /* closed */ }
}
const num = v => typeof v === 'number' && isFinite(v);
function validBounds(b) { return b && num(b.x) && num(b.y) && num(b.width) && num(b.height) && b.width > 0 && b.height > 0; }
function validMessage(m) {
  if (!m || typeof m !== 'object' || !TYPES.has(m.type)) return false;
  if (typeof m.from !== 'string' || m.from === App.id || !num(m.ts) || !validBounds(m.bounds)) return false;
  if (m.type === 'handoff') {
    const b = m.ball;
    return typeof m.transferId === 'string' && m.to === App.id && b && num(b.x) && num(b.y) && num(b.vx) && num(b.vy) && num(b.r) && num(m.globalY) && num(m.sentAt) && (m.side === 'LEFT' || m.side === 'RIGHT');
  }
  if (m.type === 'ack') return typeof m.transferId === 'string' && m.to === App.id && typeof m.accepted === 'boolean';
  return true;
}
function onMessage(ev) {
  const m = ev.data; if (!validMessage(m)) return;
  touchPeer(m); resolveBallConflict(m);
  switch (m.type) {
    case 'hello': send({ type: 'hb' }); break;           // answer discovery immediately
    case 'bye': App.peers.delete(m.from); if (App.state === 'TRANSFERRING' && App.xfer && App.xfer.to === m.from) reclaimBall(); scheduleRecover(); break;
    case 'handoff': onHandoff(m); break;
    case 'ack': onAck(m); break;
    case 'reset': onRemoteReset(m); break;
  }
}
function touchPeer(m) {
  const wasNew = !App.peers.has(m.from);
  App.peers.set(m.from, { id: m.from, bounds: m.bounds, lastSeen: Date.now(), visible: m.visible !== false, state: typeof m.state === 'string' ? m.state : 'IDLE' });
  if (wasNew) App.hadPeer = true;
}

/* ---------- Heartbeat ---------- */
function startHeartbeat() {
  App.timers.push(setInterval(() => { send({ type: 'hb' }); broadcastGeometry(false); }, CFG.HB));
  App.timers.push(setInterval(pruneStalePeers, 250));
  App.timers.push(setInterval(() => writeSnap(false), CFG.SNAP_MS)); // recovery snapshot while we own the ball
}
function pruneStalePeers() {
  const now = Date.now();
  let lost = false;
  for (const [id, p] of App.peers) if (now - p.lastSeen > CFG.TIMEOUT) { App.peers.delete(id); App.lostAt = now; lost = true; }
  if (App.state === 'TRANSFERRING' && App.xfer && !App.peers.has(App.xfer.to)) reclaimBall(); // peer dead: safe to take ball back
  if (lost) scheduleRecover();                        // owner may have died: restore its ball from the snapshot
  sanityCheck();
}

/* ---------- Adjacency ---------- */
function adjacency(a, b) { // returns 'LEFT' if a is left of b, 'RIGHT' if a is right of b, else null
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (overlap < CFG.MIN_OVERLAP) return null;
  if (Math.abs((a.x + a.width) - b.x) <= CFG.TOL) return 'LEFT';
  if (Math.abs((b.x + b.width) - a.x) <= CFG.TOL) return 'RIGHT';
  return null;
}
// Policy: among live, adjacent peers, link to the lowest ID (deterministic on both sides).
function computeLink() {
  const me = getWindowBounds(App.id); let best = null;
  for (const p of App.peers.values()) {
    if (p.visible === false) continue;              // hidden tabs can never be a portal target
    const role = adjacency(me, p.bounds);
    if (role && (!best || p.id < best.peer.id)) best = { peer: p, role };
  }
  return best;
}

/* ---------- Ball ownership / physics ---------- */
// Spawn on startup only if no discovered peer reports a ball (fixes duplicate ball on reopen).
function initialSpawn() {
  App.spawnTimer = 0;
  if (document.hidden) { App.spawnTimer = setTimeout(initialSpawn, CFG.SPAWN_GRACE); return; } // a hidden tab never creates a ball
  if (App.state !== 'IDLE' || App.ball) return;
  for (const p of App.peers.values()) if (p.state !== 'IDLE' && p.visible !== false) return;
  if (tryRecover()) return;                       // a ball left behind by a closed owner is restored, not replaced
  spawnBall(true);
}
function note(t) { App.lastEvent = t; }
function onVisibility() { send({ type: 'hb' }); }
/* ---------- Recovery snapshot (localStorage, shared by same-origin windows) ---------- */
// Snapshot = {owner, epoch, ts, gx, gy (global desktop position), ball:{vx,vy,r}}. Only the live OWNED window writes it.
// Claims (spawn / accept / reclaim / recover) bump the epoch; a handoff receiver writes it BEFORE acking, so a
// sender's older snapshot can never outlive a successful transfer.
const SNAP_KEY = 'portaltab-ball';
function readSnap() {
  try {
    const q = JSON.parse(localStorage.getItem(SNAP_KEY));
    return q && typeof q.owner === 'string' && num(q.epoch) && num(q.ts) && num(q.gx) && num(q.gy) && q.ball && num(q.ball.vx) && num(q.ball.vy) && num(q.ball.r) ? q : null;
  } catch (e) { return null; }
}
function writeSnap(force) {
  const b = App.ball; if (!b || App.state !== 'OWNED' || !App.ch) return;
  const cur = readSnap();
  if (!force && cur && cur.owner !== App.id && App.peers.has(cur.owner)) return; // another live window is the recorded owner
  const g = getWindowBounds(App.id), epoch = cur ? (cur.owner === App.id && !force ? cur.epoch : cur.epoch + 1) : 1;
  try { localStorage.setItem(SNAP_KEY, JSON.stringify({ owner: App.id, epoch, ts: Date.now(), gx: g.x + b.x, gy: g.y + b.y, ball: { vx: b.vx, vy: b.vy, r: b.r } })); } catch (e) { /* storage unavailable */ }
}
function scheduleRecover() { [CFG.RECOVER_DELAY, 700, 1500].forEach(ms => setTimeout(tryRecover, ms)); } // retries let peer states settle
function tryRecover() {
  if (!App.ch || App.state !== 'IDLE' || App.ball || document.hidden) return false;
  const q = readSnap();
  if (!q || q.owner === App.id || App.peers.has(q.owner) || Date.now() - q.ts > CFG.RECOVER_MAX) return false; // owner still alive: not ours
  for (const p of App.peers.values()) if (p.state !== 'IDLE' && p.visible !== false) return false;            // a live peer already has a ball
  const me = getWindowBounds(App.id), r = q.ball.r;
  App.ball = { x: clamp(q.gx - me.x, r, App.w - r), y: clamp(q.gy - me.y, r, App.h - r), vx: q.ball.vx, vy: q.ball.vy, r };
  App.xfer = null; App.drag = null; App.state = 'OWNED'; App.ownedSince = Date.now(); App.lockUntil = Date.now() + CFG.LOCK;
  writeSnap(true); send({ type: 'hb' }); note('recovered ball');
  clearTimeout(App.claimTimer); App.claimTimer = setTimeout(verifyClaim, 100);
  return true;
}
function verifyClaim() { // two survivors may both recover: the last snapshot writer wins, the other drops
  const q = readSnap();
  if (App.state === 'OWNED' && q && q.owner !== App.id && Date.now() - App.ownedSince < 1000) { App.ball = null; App.state = 'IDLE'; note('lost recovery race'); }
}
function sanityCheck() { // repair impossible states so a window can never hold an invisible, unreleasable ownership
  const b = App.ball;
  if (App.state !== 'IDLE' && !b) { App.state = 'IDLE'; App.xfer = null; note('state repaired'); return; }
  if (App.state === 'TRANSFERRING' && !App.xfer) { App.state = 'OWNED'; note('state repaired'); }
  if (b && !(isFinite(b.x) && isFinite(b.y) && isFinite(b.vx) && isFinite(b.vy))) { b.x = App.w / 2; b.y = App.h / 3; b.vx = 300; b.vy = 0; note('ball repaired'); }
}
// Safety net: two OWNED windows -> visible beats hidden, then the lower ID keeps the ball.
function resolveBallConflict(m) {
  if (m.type === 'handoff' || m.type === 'ack' || m.type === 'reset') return;
  if (App.state !== 'OWNED' || m.state !== 'OWNED' || Date.now() - App.ownedSince < CFG.OWN_SETTLE) return;
  const meVis = !document.hidden, peerVis = m.visible !== false;
  const iYield = meVis === peerVis ? App.id > m.from : !meVis;
  if (iYield) { App.ball = null; App.xfer = null; App.drag = null; App.state = 'IDLE'; note('yielded duplicate ball'); }
  else writeSnap(true);
}
function spawnBall(silent) {
  if (silent !== true) { App.lastResetAt = Date.now(); send({ type: 'reset' }); }
  if (App.xfer) clearTimeout(App.xfer.timer);
  App.xfer = null; App.drag = null; App.state = 'OWNED'; App.ownedSince = Date.now();
  App.ball = { x: App.w / 2, y: App.h / 3, vx: (Math.random() < .5 ? -1 : 1) * (250 + Math.random() * 200), vy: 0, r: CFG.R };
  writeSnap(true); send({ type: 'hb' }); note('spawned'); // announce ownership immediately
}
function onRemoteReset(m) { // another window spawned a ball: yield, unless we spawned at the same moment with a lower ID
  if (Date.now() - App.lastResetAt < 200 && App.id < m.from) return;
  if (App.xfer) clearTimeout(App.xfer.timer);
  App.ball = null; App.xfer = null; App.drag = null; App.state = 'IDLE';
}
function stepPhysics(dt) {
  const b = App.ball; if (!b || App.state !== 'OWNED') return;
  if (App.drag) return;                                  // physics fully paused while the ball is held
  App.px = b.x; App.py = b.y;                            // previous position, for the swept grab test
  if (Date.now() >= App.noGravityUntil) b.vy += CFG.G * dt; // brief no-gravity window so launch follows the aim line
  b.x += b.vx * dt; b.y += b.vy * dt;
  const link = computeLink(), now = Date.now();
  const portalR = link && link.role === 'LEFT', portalL = link && link.role === 'RIGHT';
  if (now >= App.lockUntil) {
    if (portalR && b.vx > 0 && b.x + b.r >= App.w) return beginHandoff(link);
    if (portalL && b.vx < 0 && b.x - b.r <= 0) return beginHandoff(link);
  }
  if (b.x - b.r < 0 && !(portalL && now < App.lockUntil)) { b.x = b.r; b.vx = Math.abs(b.vx) * CFG.REST; }
  if (b.x + b.r > App.w && !(portalR && now < App.lockUntil)) { b.x = App.w - b.r; b.vx = -Math.abs(b.vx) * CFG.REST; }
  if (b.y - b.r < 0) { b.y = b.r; b.vy = Math.abs(b.vy) * CFG.REST; }
  if (b.y + b.r > App.h) { b.y = App.h - b.r; b.vy = -Math.abs(b.vy) * CFG.REST; if (Math.abs(b.vy) < 30) b.vy = 0; }
}

/* ---------- Portal handoff (sender) ---------- */
function beginHandoff(link) {
  if (App.state !== 'OWNED') return;                    // guard: only OWNED may transfer (prevents repeat sends)
  const me = getWindowBounds(App.id), b = App.ball;
  App.state = 'TRANSFERRING';                           // simulation stops from this instant
  App.xfer = { id: crypto.randomUUID(), to: link.peer.id, tries: 0, start: Date.now(), side: link.role,
    ball: { x: b.x, y: b.y, vx: b.vx, vy: b.vy, r: b.r }, globalY: me.y + b.y, timer: 0 };
  note('handoff sent');
  sendHandoff();
}
function sendHandoff() {
  const x = App.xfer; if (!x) return;
  // Peer gone or no ack within TTL: keep the only ball (never drop it); resolveBallConflict covers a late-accepting peer.
  if (!App.peers.has(x.to) || Date.now() - x.start > CFG.HANDOFF_TTL) return reclaimBall();
  x.tries++;
  send({ type: 'handoff', transferId: x.id, to: x.to, side: x.side, ball: x.ball, globalY: x.globalY, sentAt: x.start });
  x.timer = setTimeout(sendHandoff, CFG.ACK_MS);
}
function onAck(m) {
  const x = App.xfer;
  if (App.state !== 'TRANSFERRING' || !x || x.id !== m.transferId || x.to !== m.from) return; // stale/foreign ack
  clearTimeout(x.timer);
  if (m.accepted) { App.ball = null; App.xfer = null; App.state = 'IDLE'; note('ball accepted by peer'); }   // permanently relinquished
  else { reclaimBall(); note('peer rejected (' + m.reason + '): ball kept'); } // busy / not-adjacent / stale / hidden: sender keeps its ball
}
function reclaimBall() { // receiver refused / is gone / never answered: the sender keeps the ball
  if (App.xfer) clearTimeout(App.xfer.timer);
  const b = App.ball;
  if (!b) { App.xfer = null; App.state = 'IDLE'; return; }
  b.vx = -b.vx; App.xfer = null; App.state = 'OWNED'; App.ownedSince = Date.now(); App.lockUntil = Date.now() + CFG.LOCK;
  writeSnap(true); note('handoff failed: ball kept');
}

/* ---------- Portal handoff (receiver) ---------- */
function onHandoff(m) {
  const prior = App.seen.get(m.transferId);
  if (prior !== undefined) { send({ type: 'ack', to: m.from, transferId: m.transferId, accepted: prior.accepted, reason: prior.reason }); return; } // duplicate: re-ack only
  const role = adjacency(getWindowBounds(App.id), m.bounds); // judge adjacency from the sender's fresh bounds, not the peer table
  let res = { accepted: true };
  if (Date.now() - m.sentAt > CFG.HANDOFF_TTL) res = { accepted: false, reason: 'stale' };
  else if (App.state !== 'IDLE') res = { accepted: false, reason: 'busy' };
  else if (document.hidden) res = { accepted: false, reason: 'hidden' };   // a hidden tab must never swallow the ball
  else if (!role || role === m.side) res = { accepted: false, reason: 'not-adjacent' };
  App.seen.set(m.transferId, res);
  if (App.seen.size > 50) App.seen.delete(App.seen.keys().next().value);
  if (res.accepted) {
    App.state = 'RECEIVING';
    const me = getWindowBounds(App.id), r = m.ball.r;
    const localY = m.globalY - me.y;                              // shared desktop Y -> my viewport Y
    App.ball = { x: m.side === 'LEFT' ? r + 1 : App.w - r - 1,    // enter at the portal edge
      y: clamp(localY, r, App.h - r), vx: m.ball.vx, vy: m.ball.vy, r };
    App.lockUntil = Date.now() + CFG.LOCK; App.xfer = null; App.state = 'OWNED'; App.ownedSince = Date.now();
    writeSnap(true); note('received ball');                   // persist ownership BEFORE acking
  }
  send({ type: 'ack', to: m.from, transferId: m.transferId, accepted: res.accepted, reason: res.reason });
}

/* ---------- User interaction ---------- */
function ptr(e) { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
// Single source of truth: the aim preview and the release both call this, from the ball centre.
function launchVelocity(b, px, py) {
  let vx = (px - b.x) * CFG.FLICK, vy = (py - b.y) * CFG.FLICK; const sp = Math.hypot(vx, vy);
  if (sp > CFG.MAXV) { vx *= CFG.MAXV / sp; vy *= CFG.MAXV / sp; }
  return { vx, vy };
}
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function onPointerDown(e) {
  if (App.drag || e.isPrimary === false || (e.pointerType === 'mouse' && e.button !== 0)) return;
  const p = ptr(e), b = App.ball; if (!b || App.state !== 'OWNED') return;
  if (distToSegment(p.x, p.y, App.px, App.py, b.x, b.y) > b.r + CFG.HIT) return; // enlarged, motion-swept hit area
  App.drag = { id: e.pointerId, cx: p.x, cy: p.y, vx: b.vx, vy: b.vy };
  b.vx = b.vy = 0;                                   // freeze (stepPhysics also returns early while dragging)
  try { cv.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  if (e.preventDefault) e.preventDefault();
}
function onPointerMove(e) { const d = App.drag; if (d && e.pointerId === d.id) { const p = ptr(e); d.cx = p.x; d.cy = p.y; } }
function onPointerUp(e) {
  const d = App.drag; if (!d || e.pointerId !== d.id) return;
  const p = ptr(e); App.drag = null;
  try { cv.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  const b = App.ball; if (!b || App.state !== 'OWNED') return;
  if (Math.hypot(p.x - b.x, p.y - b.y) < 6) { b.vx = d.vx; b.vy = d.vy; return; } // plain click: resume old motion
  const v = launchVelocity(b, p.x, p.y); b.vx = v.vx; b.vy = v.vy;
  App.noGravityUntil = Date.now() + CFG.GRAVITY_GRACE_MS;
}
function cancelDrag() { // pointercancel / lost capture: resume previous motion
  const d = App.drag; App.drag = null;
  if (d && App.ball && App.state === 'OWNED') { App.ball.vx = d.vx; App.ball.vy = d.vy; }
}

/* ---------- Rendering / loop ---------- */
function frame(ts) {
  const dt = Math.min((ts - (App.last || ts)) / 1000, CFG.MAXDT); App.last = ts;
  broadcastGeometryIfMoved();
  if (App.drag && App.state !== 'OWNED') App.drag = null;
  stepPhysics(dt); render();
  if (ts - App.hudAt > 100) { App.hudAt = ts; updateHud(); }
  App.raf = requestAnimationFrame(frame);
}
function broadcastGeometryIfMoved() {
  const b = getWindowBounds(App.id), k = [b.x, b.y, b.width, b.height].join(',');
  if (k !== App.lastGeoKey) broadcastGeometry(true);   // window moved/resized
}
function render() {
  ctx.setTransform(App.dpr, 0, 0, App.dpr, 0, 0); ctx.clearRect(0, 0, App.w, App.h);
  const b = App.ball; if (!b || App.state === 'TRANSFERRING') return;
  if (App.drag) { ctx.strokeStyle = 'rgba(34,211,238,.7)'; ctx.setLineDash([6, 6]); ctx.beginPath();
    const v = launchVelocity(b, App.drag.cx, App.drag.cy); ctx.moveTo(b.x, b.y); ctx.lineTo(b.x + v.vx / CFG.FLICK, b.y + v.vy / CFG.FLICK); ctx.stroke(); ctx.setLineDash([]); }
  ctx.shadowColor = '#fbbf24'; ctx.shadowBlur = 20; ctx.fillStyle = '#fde047';
  ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2); ctx.fill(); ctx.shadowBlur = 0;
}
function updateHud() {
  const link = computeLink(), np = App.peers.size, first = [...App.peers.values()][0];
  const peer = link ? link.peer : first;
  let status, cls;
  if (link) { status = 'PORTAL LINKED'; cls = 'ok'; }
  else if (np) { status = 'PEER FOUND - NOT ADJACENT'; cls = 'warn'; }
  else if (App.hadPeer && Date.now() - App.lostAt < 4000) { status = 'PEER DISCONNECTED'; cls = 'bad'; }
  else { status = 'NO PEER FOUND'; cls = 'bad'; }
  el.hLink.textContent = status; el.hLink.className = cls;
  el.hPeer.textContent = peer ? peer.id.slice(0, 8) + (np > 1 ? ' (+' + (np - 1) + ' ignored)' : '') : '-';
  el.hRole.textContent = link ? link.role : 'UNPAIRED';
  el.hPortal.textContent = link ? (link.role === 'LEFT' ? 'RIGHT edge open' : 'LEFT edge open') : 'walls solid';
  el.hState.textContent = App.state; el.hEvent.textContent = App.lastEvent || '-';
  const b = App.ball;
  el.hBall.textContent = b && App.state !== 'TRANSFERRING' ? 'mine  v=' + Math.round(Math.hypot(b.vx, b.vy)) : (App.state === 'TRANSFERRING' ? 'in transit' : 'not here');
  document.body.dataset.portal = link ? (link.role === 'LEFT' ? 'right' : 'left') : 'none';
}

/* ---------- Cleanup ---------- */
function cleanup() {
  if (!App.ch) return;
  writeSnap(false); send({ type: 'bye' });   // best effort only: the snapshot + heartbeat timeout are the real recovery path
  cancelAnimationFrame(App.raf); clearTimeout(App.spawnTimer); App.timers.forEach(clearInterval); App.timers = [];
  if (App.xfer) clearTimeout(App.xfer.timer);
  window.removeEventListener('resize', onResize); document.removeEventListener('visibilitychange', onVisibility); clearTimeout(App.claimTimer);
  if (App.ch) { App.ch.close(); App.ch = null; }
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
init();
