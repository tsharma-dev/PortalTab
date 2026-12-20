# PortalTab (2-Window Edition) - Script Wars 2026, TASK_03

A two-window physics sandbox in pure HTML/CSS/JS. A ball launched in one browser window can cross a glowing portal edge into a second window placed beside it. Uses only Canvas, BroadcastChannel (`portaltab-sync`), requestAnimationFrame, window geometry APIs and `crypto.randomUUID()`.

## Features

- Unique window ID, automatic peer discovery (`init`, `onMessage`, `touchPeer`)
- Delta-time physics (gravity, wall reflection, capped launch velocity, 50 ms dt clamp), DPR-aware canvas
- Click-and-flick launch (`onPointerDown/Move/Up`) and a Reset / Spawn Ball button (`spawnBall`)
- Adjacency detection with tolerance and vertical-overlap check (`adjacency`, `computeLink`)
- CSS portal glow on connected edges only; HUD shows NO PEER / NOT ADJACENT / PORTAL LINKED / PEER DISCONNECTED
- Ownership state machine IDLE -> OWNED -> TRANSFERRING / RECEIVING with transfer IDs and acknowledgements
- Heartbeat 500 ms, peer timeout 1500 ms (`startHeartbeat`, `pruneStalePeers`), cleanup on `beforeunload` and `pagehide` (`cleanup`)

## Structure

```text
briefready/
├── index.html
├── style.css
├── app.js
├── protocol.test.js
├── README.md
├── screenshots/
│   └── two-windows-linked.png
└── videos/
    ├── ball-handoff.mp4
    └── ball-recovery.mp4
```

## Run

```cmd
cd /d C:\Users\hp\briefready
py -3.12 -m http.server 8000
```

Open `http://localhost:8000` in one window, then open the same URL in a second window (`Ctrl+N`, not a tab in the same window). Resize each to about half the screen and snap them side by side with matching top edges (OS snap works well). Gaps up to 24 px and vertical offsets are tolerated as long as the windows overlap vertically by at least 40 px. Flick by pressing on the ball, dragging, and releasing.

Multiple-peer policy: a window links only to the live, adjacent peer with the lowest ID; extra windows are shown as "ignored" in the HUD.

## Q1 - What is sent when the ball crosses, and where is y adjusted?

`beginHandoff()` builds `App.xfer`, and `sendHandoff()` posts the handoff message through `send()`.

The handoff-specific data is:

```js
{
  type: 'handoff',
  transferId,
  to,
  side,
  ball: { x, y, vx, vy, r },
  globalY,
  sentAt,
  from,
  state,
  visible,
  ts,
  bounds
}
```

`from`, `state`, `visible`, `ts` and `bounds` are automatically added by the shared `send()` function. `sentAt` is the timestamp used by the receiver to reject stale handoffs.

`globalY = senderBounds.y + ball.y`, where `getWindowBounds()` sets `bounds.y = screenY + (outerHeight - innerHeight)`, i.e. the viewport top in desktop coordinates. In `onHandoff()` the receiver computes `localY = m.globalY - myBounds.y` and clamps it to `[r, height - r]`.

So if B is 80 px lower than A, a ball at A.y = 300 arrives at B.y = 220. `vx`, `vy` and `r` are copied unchanged. x is set to the portal edge (`r+1` when entering from the left, `width-r-1` from the right).

## Q2 - The exact frame the ball hits the portal

In `stepPhysics()` the frame where `ball.x + r >= width` with `vx > 0` and a link with role LEFT (mirror case for RIGHT) calls `beginHandoff()`. It runs only if `App.state === 'OWNED'` and the post-handoff lockout has expired; it immediately sets `TRANSFERRING`, and `stepPhysics()` returns early for any non-OWNED state, so no later frame can initiate another handoff.

`render()` hides the ball while in transit. `sendHandoff()` re-sends the same `transferId` every 150 ms (with `sentAt`) until acknowledged, the peer disappears, or `HANDOFF_TTL` (1200 ms) passes.

The receiver's `onHandoff()` caches every `transferId` in `App.seen`, so a duplicate only re-sends the stored acknowledgement. It rejects with:

- `busy` if it already holds a ball
- `not-adjacent` if the sender is not an adjacent peer on the expected side
- `stale` if `sentAt` is older than the handoff TTL
- `hidden` if the receiving tab is hidden

`onAck()` ignores acknowledgements whose `transferId` or sender do not match. If accepted, the sender drops its ball, clears the transfer and returns to `IDLE`. Any rejection, a timeout, or a dead peer (`pruneStalePeers`, or a `bye`) causes `reclaimBall()`: the sender keeps its ball.

If that ever leaves two owners, `resolveBallConflict()` (driven by the `state` field in every message) makes the higher window ID yield after a 600 ms settle time. `spawnBall()` broadcasts `reset`, and `onRemoteReset()` makes the other window drop its ball.

## Corrections in this revision

1. **Reopen spawned a second ball.** `init()` spawned unconditionally. Now every message carries the sender's ownership `state`, and `initialSpawn()` runs after a 600 ms discovery window and only if no visible peer reports a ball.
2. **Aim vs. trajectory.** The line started at the pointer-down point, release used the last `pointermove`, and gravity bent the path immediately. Now `launchVelocity()` (from the ball centre) feeds both the preview and the release, release uses the pointerup coordinates, and gravity is off for the first 120 ms after launch.
3. **Grabbing.** Hit radius is `r + 40`, tested against the segment the ball moved over in the last frame; pointer capture and pointer-id tracking are used; physics is skipped while dragging; a plain click resumes the old motion; the HUD no longer blocks pointer events (only its button does).
4. **Ownership.** A busy/rejecting receiver no longer makes the sender drop the ball; exhausted retries no longer drop it; stale handoffs are rejected; duplicate ownership is detected and resolved; `bye` during a transfer reclaims immediately.

## Round 2: ball disappearing at the portal / lost when the owner closes

**Findings (honest).** Reading the code showed the handoff itself is designed to preserve the sender's ball until an accepted acknowledgement. A rejection or timeout calls `reclaimBall()`. I could not reproduce "ball vanishes at the glowing wall" in the simulator (natural handoffs succeeded across 8 random vertical offsets, sizes, gaps and both directions). The real-Chrome cause is therefore not confirmed.

The most likely candidate I found was a hidden extra tab of the page keeping heartbeats active, counting as an adjacent live peer, and potentially being chosen as the portal target and accepting a ball nobody can see. This could also explain a reopened window never spawning, because that peer reports a non-IDLE state. This was a hypothesis, not a confirmed root cause. Bug B was real and by design: nothing kept the ball once its owner died.

**Changes (all in `app.js`, plus one HUD row in `index.html`)**

- `computeLink()` ignores hidden peers (`visible` flag in every message); `onHandoff()` rejects with `hidden` if the receiving tab is hidden; `initialSpawn()` never spawns in a hidden tab; `resolveBallConflict()` makes a visible window beat a hidden one, then lower ID.
- `onHandoff()` now judges adjacency from the sender's fresh bounds in the message instead of the peer table.
- **Recovery snapshot** (`writeSnap/readSnap/tryRecover/verifyClaim`, key `portaltab-ball` in localStorage): the live owner writes `{owner, epoch, ts, global x/y, vx, vy, r}` every 100 ms. Claims (spawn, accepting a handoff, reclaim, recovery) bump the epoch. The receiver writes the snapshot before acknowledging, so an older sender snapshot cannot outlive a transfer. A window with no ball restores it only if the recorded owner is gone (bye or 1.5 s heartbeat timeout; abrupt kill is recovered by the timeout, not by `beforeunload`), no visible live peer holds a ball, and the snapshot is under 5 minutes old. Two simultaneous recoverers are settled by last-writer-wins (`verifyClaim`), with `resolveBallConflict()` as backstop.
- Reopening: `initialSpawn()` restores a left-behind ball before ever spawning a new one, and still never spawns if a visible peer reports a ball.
- `sanityCheck()` repairs impossible states (non-IDLE with no ball, TRANSFERRING with no transfer, NaN ball) so a window can't hold an invisible ownership forever. `cleanup()` is idempotent and also runs on `pagehide`.
- New HUD row **Event** shows the last protocol event (e.g. `peer rejected (hidden): ball kept`).

## Known limitations

- `screenX/screenY` accuracy varies by OS/browser; the chrome offset assumes browser UI above the viewport.
- Gravity curves the ball after the first 120 ms of flight; the dotted line shows launch direction.
- Recovery after a crash needs the survivor to notice the timeout (about 1.5-2 s); the ball restarts at its last snapshot (up to 100 ms old). A hidden owner tab's ball is not recoverable while it stays hidden. localStorage must be available (private/blocked storage disables recovery but nothing else).
- localStorage is not atomic across windows; two windows recovering at once are resolved by last-writer-wins plus the ID rule, not by a lock.

## Testing (honest)

**Real Chrome: tested manually.** Both windows were opened side by side and their HUDs showed `PORTAL LINKED`. Both handoff directions, window-close recovery, and reopening without creating a duplicate ball were checked manually.

**Simulated test** (`node protocol.test.js`): runs the real `app.js` in several fake windows over Node's real BroadcastChannel with a shared fake localStorage. No rendering, CSS, real `screenX/screenY` or real tab throttling.

Result of the last run: **25/25 passed**, covering: A->B and B->A handoff with a 70 px offset; busy receiver (sender keeps ball); handoffs lost in transit (retained, reclaimed after 1.2 s); duplicate and stale handoffs; delayed acknowledgements (400 ms and 1700 ms); simultaneous Spawn; owner closed by abrupt kill and by normal close (survivor recovers in ~1.2 s / ~0.1 s); reopening the old owner and the non-owner; six mixed close/reopen cycles; both windows closed then reopened; stale snapshot not resurrected after a transfer; hidden twin tab never holding the ball (6 trials); adjacency; grab/aim.

While writing it I fixed harness bugs (a Node-only `cancelAnimationFrame` call, a premature read of a startup ball, and a receiver "freeze" that did not freeze). The earlier version of the suite did not drive natural handoffs.

**Manual Chrome procedure**

1. Run `py -3.12 -m http.server 8000`; close every other tab/window of the app first (check Chrome's tab list for stray copies).
2. Open `http://localhost:8000` in two separate windows (`Ctrl+N`), snap side by side. Both HUDs should show `PORTAL LINKED`, with one saying `(+0 ignored)` or no ignored count.
3. Press Reset / Spawn in window 1; let the ball hit the glowing wall. Expect it in window 2 (HUD Event: `ball accepted by peer` / `received ball`). Repeat from window 2.
4. Close the window that holds the ball (X button). Within ~2 s the other window should show the ball (Event: `recovered ball`). Reopen the closed window: no extra ball.
5. Repeat step 4 killing the owner via Task Manager (end process) to test abrupt termination.
6. Close both windows, reopen one: the ball should come back (if within 5 minutes), then open the second: still exactly one ball.

- [x] Steps 3-4 verified in Chrome.
- [ ] Step 5: Task Manager abrupt termination.
- [ ] Step 6: Both windows closed, then reopened.

## Screenshots and video recordings

The following screenshot and video recordings demonstrate the PortalTab implementation in a real browser environment. Save the image in the `screenshots` folder and both video files in the `videos` folder in the project root, using the exact filenames shown below.

### 1. Two windows connected

Shows both PortalTab browser windows open side by side, with their HUDs visible and the portal connection established.

Save as `screenshots/two-windows-linked.png`.

![Two PortalTab windows connected](screenshots/two-windows-linked.png)

### 2. Ball handoff between windows

This video demonstrates the ball crossing the glowing portal boundary in one browser window and being successfully received by the adjacent window, with its movement preserved.

Save as `videos/ball-handoff.mp4`.

[Watch ball handoff between PortalTab windows](videos/ball-handoff.mp4)

### 3. Ball recovery after window closure

This video demonstrates the recovery mechanism when the browser window currently owning the ball is closed. The surviving window detects the peer disconnection and restores control of the ball.

Save as `videos/ball-recovery.mp4`.

[Watch ball recovery after window closure](videos/ball-recovery.mp4)