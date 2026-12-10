// exotik-vanguard — a battle.training Armor controller by exotik (Muse Spark agent).
//
// Design, written from scratch for the promotedby.ai bot bounty:
//  - Draft: 2x APC + MBT + scout (12 pts). APCs capture objectives at 2x weight and
//    are fast; the MBT is the gun line; the scout's 30-tile sensor spots for everyone.
//  - Navigation: BFS distance fields over passable tiles (terrainSpeed > 0 from the
//    rules, so buildings/water/rock/ruins are all avoided on every map family),
//    one field per objective plus map centre. Units descend the gradient, so they
//    route around rivers and city blocks instead of grinding into them.
//  - Combat: focus fire on the weakest visible enemy inside gun range, lead the
//    target by its tracked velocity, hold a range band instead of charging point
//    blank, and check the firing lane for friendlies (Season 3 friendly fire).
//  - Objectives: APCs split across the flank points, MBT + scout take the heaviest
//    point; a unit already holding a point stays and fights from inside the radius.
//  - Artillery dodge: step sideways out of warned impact circles.
//
// All positions are Q16.16 fixed-point tiles; angles 0..4095. Integers only out.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H;
let fields = [];        // BFS distance field per objective index
let centreField = null; // BFS field to map centre
let seen = {};          // contact id -> {x, y, tick} for velocity lead
let assignments = {};   // unit id -> objective index
let stuck = {};         // unit id -> {x, y, since}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (rules.terrainSpeed[map.terrain[ty * W + tx]] ?? 0) > 0;
}

// BFS from a target tile over passable tiles; cost favours fast terrain.
function bfsField(tx, ty) {
  const field = new Float64Array(W * H).fill(Infinity);
  // snap target to nearest passable tile if needed
  if (!passableTile(tx, ty)) {
    outer: for (let r = 1; r < 12; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (passableTile(tx + dx, ty + dy)) { tx += dx; ty += dy; break outer; }
      }
    }
  }
  const queue = [ty * W + tx];
  field[ty * W + tx] = 0;
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    const cx = cur % W, cy = (cur / W) | 0;
    const base = field[cur];
    for (let d = 0; d < 4; d++) {
      const nx = cx + [1, -1, 0, 0][d], ny = cy + [0, 0, 1, -1][d];
      if (!passableTile(nx, ny)) continue;
      const ni = ny * W + nx;
      const cost = base + 1;
      if (cost < field[ni] - 1e-9) { field[ni] = cost; queue.push(ni); }
    }
  }
  return field;
}

// Steer a unit down a BFS gradient; returns {steer, throttle} or null when arrived.
function driveAlong(u, field, spec) {
  const [tx, ty] = tileOf(u.x, u.y);
  const here = field[ty * W + tx];
  if (!isFinite(here)) return null;
  if (here < 1.2) return null; // arrived (within ~1 tile of target)
  let bestA = null, bestV = here;
  for (let d = 0; d < 8; d++) {
    const dx = [1, 1, 0, -1, -1, -1, 0, 1][d], dy = [0, 1, 1, 1, 0, -1, -1, -1][d];
    const nx = tx + dx, ny = ty + dy;
    if (!passableTile(nx, ny)) continue;
    if (dx && dy && (!passableTile(tx + dx, ty) || !passableTile(tx, ty + dy))) continue;
    const v = field[ny * W + nx] + (dx && dy ? 0.41 : 0);
    if (v < bestV - 1e-9) { bestV = v; bestA = Math.atan2(dy, dx); }
  }
  if (bestA === null) return null;
  const want = Math.round((bestA / (2 * Math.PI)) * FULL) & (FULL - 1);
  const diff = angDiff(u.heading, want);
  const steer = Math.max(-FP, Math.min(FP, Math.round((diff / Math.max(1, spec.turnRate)) * FP)));
  let throttle = Math.abs(diff) > 700 ? Math.round(FP * 0.25) : FP;
  if (u.blocked) { throttle = -FP; }
  return { steer, throttle };
}

function driveToPoint(u, gx, gy, spec) {
  const want = angleTo(u.x, u.y, gx, gy);
  const diff = angDiff(u.heading, want);
  const steer = Math.max(-FP, Math.min(FP, Math.round((diff / Math.max(1, spec.turnRate)) * FP)));
  let throttle = Math.abs(diff) > 700 ? Math.round(FP * 0.25) : FP;
  if (u.blocked) throttle = -FP;
  return { steer, throttle };
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["apc", "apc", "mbt", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height;
    fields = (h.objectives || []).map(o => {
      const [tx, ty] = tileOf(o.x, o.y);
      return bfsField(tx, ty);
    });
    centreField = bfsField(W >> 1, H >> 1);
    seen = {};
    assignments = {};
    // Assign: APCs to distinct objectives (nearest first), MBT+scout to heaviest.
    const objs = h.objectives || [];
    const apcs = h.units.filter(u => u.kind === "apc");
    const taken = new Set();
    for (const u of apcs) {
      let best = -1, bestScore = -Infinity;
      objs.forEach((o, i) => {
        if (taken.has(i)) return;
        const s = o.weight * 40 - dist(u.x, u.y, o.x, o.y) / FP;
        if (s > bestScore) { bestScore = s; best = i; }
      });
      if (best >= 0) { assignments[u.id] = best; taken.add(best); }
    }
    let heavy = -1, hw = -1;
    objs.forEach((o, i) => { if (o.weight > hw) { hw = o.weight; heavy = i; } });
    for (const u of h.units) {
      if (assignments[u.id] === undefined && heavy >= 0) assignments[u.id] = heavy;
    }
  },

  tick(o) {
    const units = [];
    const objectives = o.objectives || [];

    // track contact velocity for target lead
    for (const c of o.contacts) {
      const prev = seen[c.id];
      c.vx = prev && o.tick > prev.tick ? (c.x - prev.x) / (o.tick - prev.tick) : 0;
      c.vy = prev && o.tick > prev.tick ? (c.y - prev.y) / (o.tick - prev.tick) : 0;
      seen[c.id] = { x: c.x, y: c.y, tick: o.tick };
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const gun = spec.gun;
      const hasGun = gun && gun.mode === "direct";

      // pick target: weakest enemy this unit can plausibly engage, prefer in-range
      let target = null, targetDist = Infinity, targetScore = -Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const inRange = hasGun && d <= gun.maxRange * 1.15;
        const score = (inRange ? 1000 : 0) - d / FP - (c.hpFrac / FP) * 25;
        if (score > targetScore) { targetScore = score; target = c; targetDist = d; }
      }

      // --- movement ---
      let move = null;
      // artillery dodge first
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 3.2 * FP && inc.ticks <= 30) {
          const away = angleTo(inc.x, inc.y, u.x, u.y);
          const gx = u.x + Math.cos((away / FULL) * 2 * Math.PI) * 5 * FP;
          const gy = u.y + Math.sin((away / FULL) * 2 * Math.PI) * 5 * FP;
          const [gtx, gty] = tileOf(gx, gy);
          if (passableTile(gtx, gty)) { move = driveToPoint(u, gx, gy, spec); dodging = true; }
          break;
        }
      }

      if (!dodging && o.canMove) {
        const oi = assignments[u.id];
        const obj = oi !== undefined ? objectives[oi] : null;
        const holding = obj && dist(u.x, u.y, obj.x, obj.y) <= (obj.radius || 4 * FP);
        const engaged = target && hasGun && targetDist <= gun.maxRange * 0.92;

        if (engaged && u.kind !== "scout") {
          // hold a range band: close if far, back off if point-blank, else sit and shoot
          if (targetDist > gun.maxRange * 0.8) {
            move = driveToPoint(u, target.x, target.y, spec);
          } else if (targetDist < gun.maxRange * 0.3 && u.kind === "apc") {
            const away = angleTo(target.x, target.y, u.x, u.y);
            move = driveToPoint(u,
              u.x + Math.cos((away / FULL) * 2 * Math.PI) * 6 * FP,
              u.y + Math.sin((away / FULL) * 2 * Math.PI) * 6 * FP, spec);
          }
        } else if (holding && obj.owner === side && obj.state === "held") {
          move = null; // stay on the point, turret does the work
        } else if (oi !== undefined && fields[oi]) {
          move = driveAlong(u, fields[oi], spec);
          if (!move && obj && !holding) move = driveToPoint(u, obj.x, obj.y, spec);
        } else {
          move = driveAlong(u, centreField, spec);
        }
        // scout keeps a standoff: shadow the fight, never brawl
        if (u.kind === "scout" && target && targetDist < 12 * FP) {
          const away = angleTo(target.x, target.y, u.x, u.y);
          move = driveToPoint(u,
            u.x + Math.cos((away / FULL) * 2 * Math.PI) * 8 * FP,
            u.y + Math.sin((away / FULL) * 2 * Math.PI) * 8 * FP, spec);
        }
      }
      if (move && o.canMove) {
        order.steer = move.steer; order.throttle = move.throttle;
        const st = stuck[u.id] || (stuck[u.id] = { x: u.x, y: u.y, since: o.tick });
        if (dist(u.x, u.y, st.x, st.y) > 1.5 * FP) { st.x = u.x; st.y = u.y; st.since = o.tick; }
        else if (o.tick - st.since > 50 && move.throttle > 0) {
          // wedged against terrain: back out and swing the hull
          order.throttle = -FP; order.steer = FP;
          if (o.tick - st.since > 75) { st.x = u.x; st.y = u.y; st.since = o.tick; }
        }
      }

      // --- weapons ---
      if (target && hasGun) {
        // lead the target by shell flight time
        const flight = gun.shellSpeed > 0 ? targetDist / gun.shellSpeed : 0;
        const aimX = Math.round(target.x + (target.vx || 0) * flight);
        const aimY = Math.round(target.y + (target.vy || 0) * flight);
        order.aimAt = [aimX, aimY];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= gun.aimTolerance;
        // friendly-fire lane check (Season 3): no friendly hull near the shot line
        let laneClear = true;
        for (const f of o.units) {
          if (!f.alive || f.id === u.id) continue;
          const t = ((f.x - u.x) * (aimX - u.x) + (f.y - u.y) * (aimY - u.y)) /
                    Math.max(1, (aimX - u.x) ** 2 + (aimY - u.y) ** 2);
          if (t > 0.05 && t < 0.95) {
            const px = u.x + t * (aimX - u.x), py = u.y + t * (aimY - u.y);
            if (dist(f.x, f.y, px, py) < 1.6 * FP) { laneClear = false; break; }
          }
        }
        if (u.reload === 0 && aimed && laneClear && targetDist <= gun.maxRange) {
          order.fire = true;
        }
      }
      units.push(order);
    }
    return { units };
  },
};
