/* ============================================================
   MUD DRAG RACING  —  a side-view mud-drag simulator
   Core skill: manage traction in the mud. Mash the gas and your
   tires spin, dig a hole and bog down. Feather it to hook up.
   ============================================================ */
(() => {
'use strict';

// ---------------------------------------------------------------------------
// Tuning / config  (SI units: metres, seconds, kg, newtons)
// ---------------------------------------------------------------------------
const CFG = {
  trackLen:   91.44,      // 300 ft pit
  sixtyFt:    18.288,     // 60-foot timing mark
  g:          9.81,

  mass:       2150,       // heavy mud truck
  tireR:      0.60,       // big tire radius
  gears:      [22, 14, 9.5, 7],  // engine:wheel reductions (incl final drive)
  idleRpm:    900,
  redline:    6800,
  shiftRpm:   6050,       // shift light
  peakTorque: 2100,       // N·m, fat diesel curve
  peakRpm:    3600,

  wheelInertia: 300,      // resistance of the tires to spinning up (lower = spins easier)
  pedalUpRate:  3.4,      // how fast the pedal presses (1/s)  -> ~0.3s to floor
  pedalDnRate:  7.0,      // how fast it lifts

  // mud traction model
  muPeak:     0.66,       // peak grip coefficient (mud is slick)
  muKinetic:  0.34,       // floor: spinning tires still throw mud & crawl
  slipOpt:    1.15,       // m/s of slip where grip peaks
  gripSpeedBonus: 0.34,   // grip improves as the truck planes out / firms up
  gripSpeedRef:   22,     // m/s where the speed bonus saturates
  rollMud:    0.12,       // rolling drag coefficient of the mud (heavy slog)
  aeroK:      6.0,        // 0.5*rho*Cd*A   (splashy truck)
  digRate:    0.80,       // how fast you dig a hole when spinning at low speed
  digRecover: 0.60,       // how fast the hole fills back in
  digGripLoss:0.40,       // grip lost at full dug-in
  digDrag:    1800,       // extra N of drag at full dug-in
  digMax:     0.80,       // deepest hole you can dig

  // launch assist / traction control (player only, when enabled)
  tcSlip:     1.30,       // TC starts easing the throttle past this much slip
  tcGain:     0.55,       // how hard TC eases off

  pxPerM:     26,         // world -> screen scale
};

const MPH = 2.23694;
const FT  = 3.28084;

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
let W = 0, H = 0, DPR = 1;

function resize() {
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.floor(W * DPR);
  canvas.height = Math.floor(H * DPR);
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
}
window.addEventListener('resize', resize);
resize();

// ---------------------------------------------------------------------------
// Engine physics for one truck
// ---------------------------------------------------------------------------
function makeTruck(name, color) {
  return {
    name, color,
    pos: 0,        // metres down track
    v: 0,          // vehicle speed m/s
    wheelV: 0,     // tire surface speed m/s
    rpm: CFG.idleRpm,
    gear: 0,
    pedal: 0,      // 0..1 actual pedal position
    throttleInput: false,
    tc: false,        // launch assist / traction control
    autoShift: false, // shift for me
    dugIn: 0,      // 0..1 how deep a hole the tires have dug
    slip: 0,
    grip: 1,       // 0..1 traction quality (for HUD / particles)
    wheelAngle: 0, // visual tire rotation
    bodyPitch: 0,  // visual squat

    // timing
    launched: false,
    foul: false,
    rt: null,      // reaction time
    sixty: null,   // 60-ft time
    et: null,      // elapsed (finish)
    trap: 0,       // mph at finish
    finished: false,
    shiftFlash: 0,
  };
}

function torqueCurve(rpm) {
  if (rpm >= CFG.redline) return 0;            // rev limiter
  const r = Math.max(rpm, CFG.idleRpm);
  // bell-ish curve peaking at peakRpm
  const x = (r - CFG.idleRpm) / (CFG.redline - CFG.idleRpm);     // 0..1
  const xp = (CFG.peakRpm - CFG.idleRpm) / (CFG.redline - CFG.idleRpm);
  // gaussian around the peak, with a floor so idle still pulls
  const shape = Math.exp(-Math.pow((x - xp) / 0.42, 2));
  return CFG.peakTorque * (0.35 + 0.65 * shape);
}

// mud grip vs slip: rises to a peak at slipOpt then falls off (spinning wastes it)
function mudMu(slip, dugIn) {
  const s = Math.max(0, slip) / CFG.slipOpt;
  const base = CFG.muPeak * (2 * s) / (1 + s * s);   // peaks at s=1
  const mu = Math.max(base, CFG.muKinetic);          // spinning tires still crawl
  return mu * (1 - CFG.digGripLoss * dugIn);
}

function rpmFromWheel(wheelV, gear) {
  const ratio = CFG.gears[gear];
  const omegaWheel = wheelV / CFG.tireR;             // rad/s
  const rpm = omegaWheel * ratio * 60 / (2 * Math.PI);
  return Math.max(CFG.idleRpm, rpm);
}

function stepTruck(t, dt, running) {
  // --- pedal position eases toward input ---
  const target = (running && t.throttleInput && !t.finished) ? 1 : 0;
  const rate = target > t.pedal ? CFG.pedalUpRate : CFG.pedalDnRate;
  t.pedal += Math.sign(target - t.pedal) * Math.min(Math.abs(target - t.pedal), rate * dt);

  // --- engine ---
  t.rpm = rpmFromWheel(t.wheelV, t.gear);
  // launch assist: traction control eases the throttle when the tires break loose,
  // so just holding the gas gives a clean launch instead of bogging.
  let pedalEff = t.pedal;
  if (t.tc && t.slip > CFG.tcSlip) {
    pedalEff *= Math.max(0.12, 1 - (t.slip - CFG.tcSlip) * CFG.tcGain);
  }
  const engTorque = torqueCurve(t.rpm) * pedalEff;
  const driveForce = engTorque * CFG.gears[t.gear] / CFG.tireR;   // force engine wants at contact patch

  // --- tire / mud ---
  t.slip = t.wheelV - t.v;
  const N = CFG.mass * CFG.g;
  const mu = mudMu(t.slip, t.dugIn);
  // grip improves as the truck gets up to speed (mud firms up / weight plants)
  const speedFactor = 1 + CFG.gripSpeedBonus * Math.min(1, t.v / CFG.gripSpeedRef);
  let Fx = mu * N * speedFactor;               // ground reaction (drives the truck)
  if (t.pedal < 0.02 && t.slip < 0.05) Fx = 0; // coasting, no spin

  // wheels spin up when the engine outpaces available grip
  const spinForce = driveForce - Fx;
  t.wheelV += (spinForce / CFG.wheelInertia) * dt;
  if (t.wheelV < t.v) t.wheelV = t.v;          // no negative slip under power
  if (t.wheelV < 0) t.wheelV = 0;

  // --- digging a hole: sustained spin at low speed bogs you down ---
  if (t.slip > 2.5 && t.v < 9) {
    t.dugIn += CFG.digRate * dt * Math.min(1, (t.slip - 2.5) / 6);
  } else {
    t.dugIn -= CFG.digRecover * dt;
  }
  t.dugIn = Math.max(0, Math.min(CFG.digMax, t.dugIn));

  // --- resistances ---
  const roll = CFG.rollMud * N;
  const aero = CFG.aeroK * t.v * t.v;
  const dig  = CFG.digDrag * t.dugIn;
  const resist = (t.v > 0.01 || Fx > roll) ? (roll + aero + dig) : 0;

  // --- accelerate the truck ---
  let dv = (Fx - resist) / CFG.mass;
  t.v += dv * dt;
  if (t.v < 0) t.v = 0;
  t.pos += t.v * dt;

  // grip quality for HUD (1 = perfectly hooked, 0 = spinning free)
  t.grip = Math.max(0, Math.min(1, mu / CFG.muPeak));

  // --- visuals ---
  t.wheelAngle += (t.wheelV / CFG.tireR) * dt;            // tires rotate at wheel speed
  const accelG = dv / CFG.g;
  t.bodyPitch += ((Math.max(-0.12, Math.min(0.32, accelG * 0.5 + t.dugIn * 0.18)) - t.bodyPitch)) * Math.min(1, dt * 8);

  if (t.shiftFlash > 0) t.shiftFlash -= dt;
}

function upshift(t) {
  if (t.gear < CFG.gears.length - 1 && t.rpm > 3200) {
    t.gear++;
    t.shiftFlash = 0.18;
    // engine drops; wheelV unchanged so slip recomputes naturally
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// AI driver: keeps slip near a target, shifts on the light, with imperfection
// ---------------------------------------------------------------------------
function makeAI(truck, skill) {
  return {
    truck, skill,                         // skill 0..1
    reaction: 0.18 + (1 - skill) * 0.45 + Math.random() * 0.12,
    slipTarget: 1.0 + (1 - skill) * 1.6,  // worse drivers spin more
    started: false,
    nextThink: 0,
    jitter: 0,
  };
}

function stepAI(ai, dt, sinceGreen) {
  const t = ai.truck;
  if (!ai.started) {
    if (sinceGreen >= ai.reaction) { ai.started = true; t.throttleInput = true; }
    else return;
  }
  // modulate throttle to chase a slip target (feathering the mud)
  ai.nextThink -= dt;
  if (ai.nextThink <= 0) {
    ai.nextThink = 0.05;
    ai.jitter = (Math.random() - 0.5) * 0.6 * (1 - ai.skill);
  }
  const targetSlip = ai.slipTarget + ai.jitter + (t.v < 4 ? -0.3 : 0);
  t.throttleInput = t.slip < targetSlip;
  // shift near the light
  if (t.rpm > CFG.shiftRpm - 150 + (1 - ai.skill) * 500) upshift(t);
}

// ---------------------------------------------------------------------------
// Particles (mud)
// ---------------------------------------------------------------------------
const parts = [];
function spawnMud(x, y, slip, dir) {
  const n = Math.min(6, Math.floor(slip * 0.7));
  for (let i = 0; i < n; i++) {
    const spd = 60 + slip * 22 + Math.random() * 120;
    const ang = -Math.PI * (0.18 + Math.random() * 0.42);   // up & back
    parts.push({
      x, y,
      vx: dir * Math.cos(ang) * spd * (0.6 + Math.random()),
      vy: Math.sin(ang) * spd - 40,
      life: 0.5 + Math.random() * 0.7,
      max: 1,
      r: 2 + Math.random() * 5 + slip * 0.3,
      tone: Math.random(),
    });
  }
}
const splats = [];   // mud thrown onto the "camera"
function spawnSplat() {
  splats.push({
    x: Math.random() * W, y: Math.random() * H,
    r: 18 + Math.random() * 46, life: 1.4, max: 1.4,
    tone: Math.random(),
  });
}
function stepParticles(dt) {
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    p.vy += 520 * dt;
    p.x += p.vx * dt; p.y += p.vy * dt;
    p.life -= dt;
    if (p.life <= 0) parts.splice(i, 1);
  }
  for (let i = splats.length - 1; i >= 0; i--) {
    splats[i].life -= dt;
    if (splats[i].life <= 0) splats.splice(i, 1);
  }
}

// ---------------------------------------------------------------------------
// Game state machine
// ---------------------------------------------------------------------------
const STATE = { MENU: 'menu', STAGE: 'stage', TREE: 'tree', RACE: 'race', RESULT: 'result' };
const G = {
  state: STATE.MENU,
  player: makeTruck('YOU', '#e8b923'),
  cpu: makeTruck('CPU', '#d23b3b'),
  ai: null,
  clock: 0,          // generic timer for the current state
  sinceGreen: 0,
  treeStep: -1,      // -1 staging, 0..2 ambers, 3 green
  treeTimer: 0,
  greenAt: 0,
  result: null,
  bestET: parseFloat(localStorage.getItem('mud_bestET')) || null,
  assist: localStorage.getItem('mud_assist') !== '0',   // launch assist on by default
  newBest: false,
  flashMsg: '',
  flashTimer: 0,
};

function resetTrucks(skill) {
  Object.assign(G.player, makeTruck('YOU', '#e8b923'));
  Object.assign(G.cpu, makeTruck('CPU', '#d23b3b'));
  G.player.pos = -2.2;        // staged just behind the line
  G.cpu.pos = -2.2;
  G.ai = makeAI(G.cpu, skill);
}

function startRace() {
  parts.length = 0; splats.length = 0;
  // assists on = you're learning, so the CPU eases up; assists off = "pro" CPU
  const cpuSkill = G.assist ? (0.30 + Math.random() * 0.22) : (0.60 + Math.random() * 0.28);
  resetTrucks(cpuSkill);
  G.player.tc = G.assist;
  G.player.autoShift = G.assist;
  G.state = STATE.STAGE;
  G.clock = 0;
  G.treeStep = -1;
  G.treeTimer = 0;
  G.sinceGreen = 0;
  G.newBest = false;
  audioStart();
}

function toResult() {
  const p = G.player, c = G.cpu;
  let outcome;
  if (p.foul && c.foul) outcome = p.et <= c.et ? 'WIN' : 'LOSE';
  else if (p.foul) outcome = 'FOUL — RED LIGHT';
  else if (c.foul) outcome = 'WIN';
  else outcome = (p.et != null && (c.et == null || p.et <= c.et)) ? 'WIN' : 'LOSE';

  const win = outcome === 'WIN';
  if (win && !p.foul && p.et != null && (G.bestET == null || p.et < G.bestET)) {
    G.bestET = p.et; G.newBest = true;
    localStorage.setItem('mud_bestET', String(p.et));
  }
  G.result = { outcome, win };
  G.state = STATE.RESULT;
}

function setFlash(msg, time) { G.flashMsg = msg; G.flashTimer = time; }

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------
function update(dt) {
  G.clock += dt;
  if (G.flashTimer > 0) G.flashTimer -= dt;

  switch (G.state) {
    case STATE.MENU: break;

    case STATE.STAGE:
      // both trucks creep up to the staging line and settle there
      for (const tk of [G.player, G.cpu]) {
        if (tk.pos < 0) { tk.pos = Math.min(0, tk.pos + 2.6 * dt); tk.wheelAngle += (2.6 / CFG.tireR) * dt; }
        idleTruck(tk, dt);
      }
      if (G.clock > 1.1) { G.state = STATE.TREE; G.clock = 0; G.treeStep = 0; G.treeTimer = 0; }
      break;

    case STATE.TREE: {
      G.treeTimer += dt;
      // sportsman tree: three ambers 0.5s apart, then green
      const interval = 0.5;
      if (G.treeStep < 3 && G.treeTimer >= interval) {
        G.treeTimer -= interval;
        G.treeStep++;
        if (G.treeStep === 3) { G.greenAt = G.clock; G.sinceGreen = 0; }
      }
      // jumping the green before it lights = red light foul
      if (G.treeStep < 3) {
        if (G.player.throttleInput && !G.player.foul) { G.player.foul = true; setFlash('🔴 RED LIGHT!', 1.6); }
        runTruck(G.player, dt, true);
        runTruck(G.cpu, dt, true);   // cpu waits (no input yet)
      } else {
        G.state = STATE.RACE;
      }
      break;
    }

    case STATE.RACE: {
      G.sinceGreen = G.clock - G.greenAt;
      // CPU driver
      stepAI(G.ai, dt, G.sinceGreen);
      // record reaction times on first throttle after green
      if (G.player.throttleInput && G.player.rt == null && !G.player.foul) G.player.rt = G.sinceGreen;
      if (G.cpu.throttleInput && G.cpu.rt == null) G.cpu.rt = G.sinceGreen;

      // auto-shift for the player when assists are on
      if (G.player.autoShift && G.player.rpm > CFG.shiftRpm) upshift(G.player);
      // coaching: warn a manual driver who's burying the throttle and bogging
      if (!G.player.tc && G.player.dugIn > 0.22 && G.player.v < 11) setFlash('EASE OFF — YOU’RE BOGGING!', 0.4);

      runTruck(G.player, dt, true);
      runTruck(G.cpu, dt, true);
      checkMarks(G.player); checkMarks(G.cpu);

      if (G.player.finished && G.cpu.finished) {
        if (G.clock - Math.max(playerFinAt, cpuFinAt) > 0.7) toResult();
      }
      break;
    }

    case STATE.RESULT: break;
  }

  stepParticles(dt);
  updateSound();
}

function idleTruck(t, dt) {
  t.rpm += ((CFG.idleRpm + (t.throttleInput ? 2600 : 0)) - t.rpm) * Math.min(1, dt * 6);
  t.wheelAngle += 0; t.bodyPitch += (0 - t.bodyPitch) * Math.min(1, dt * 5);
}

let playerFinAt = 0, cpuFinAt = 0;
function runTruck(t, dt, running) {
  stepTruck(t, dt, running);
  // emit mud from the rear contact patch when slipping
  if (running && t.slip > 1.5 && t.pos > -2) {
    const s = screenForTruck(t);
    spawnMud(s.rearX, s.groundY, t.slip, -1);
    if (t === G.player && t.slip > 7 && Math.random() < 0.10) spawnSplat();
  }
}

function checkMarks(t) {
  if (t.sixty == null && t.pos >= CFG.sixtyFt) t.sixty = G.sinceGreen;
  if (!t.finished && t.pos >= CFG.trackLen) {
    t.finished = true;
    t.et = G.sinceGreen;
    t.trap = t.v * MPH;
    if (t === G.player) playerFinAt = G.clock; else cpuFinAt = G.clock;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
// Camera follows the player; both lanes share the same world-x mapping.
function cameraX() {
  const lead = Math.max(G.player.pos, G.cpu.pos);
  return lead * CFG.pxPerM - W * 0.34;
}
function worldToScreenX(posM) { return posM * CFG.pxPerM - cameraX(); }

function laneY(which) {
  // player bottom, cpu top
  const base = H * 0.62;
  const lane = H * 0.20;
  return which === 'cpu' ? base - lane : base + lane * 0.55;
}

function screenForTruck(t) {
  const which = t === G.cpu ? 'cpu' : 'you';
  const x = worldToScreenX(t.pos);
  const gy = laneY(which);
  return { x, groundY: gy, rearX: x - 52, which };
}

function drawBackground() {
  // sky / treeline
  const sky = ctx.createLinearGradient(0, 0, 0, H * 0.42);
  sky.addColorStop(0, '#9fb8c9');
  sky.addColorStop(1, '#cdd6cf');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H * 0.42);

  // distant treeline (parallax)
  const tx = -(cameraX() * 0.15) % 140;
  ctx.fillStyle = '#3f5536';
  ctx.beginPath();
  ctx.moveTo(-10, H * 0.42);
  for (let x = -140; x < W + 140; x += 70) {
    ctx.lineTo(x + tx, H * 0.42 - 26 - ((x * 13) % 40));
    ctx.lineTo(x + 35 + tx, H * 0.42 - 6);
  }
  ctx.lineTo(W + 10, H * 0.42);
  ctx.closePath();
  ctx.fill();

  // mud field
  const mud = ctx.createLinearGradient(0, H * 0.42, 0, H);
  mud.addColorStop(0, '#6b4a2c');
  mud.addColorStop(0.5, '#553a22');
  mud.addColorStop(1, '#3d2916');
  ctx.fillStyle = mud;
  ctx.fillRect(0, H * 0.42, W, H * 0.58);
}

function drawLane(which) {
  const y = laneY(which);
  const camX = cameraX();
  // wet rutted lane strip
  ctx.save();
  const grad = ctx.createLinearGradient(0, y - 46, 0, y + 30);
  grad.addColorStop(0, '#4a3320');
  grad.addColorStop(0.6, '#34230f');
  grad.addColorStop(1, '#5a3d23');
  ctx.fillStyle = grad;
  ctx.fillRect(0, y - 46, W, 78);

  // wet sheen streaks scrolling with the world
  ctx.globalAlpha = 0.18;
  ctx.strokeStyle = '#caa36e';
  ctx.lineWidth = 2;
  for (let m = 0; m < CFG.trackLen + 6; m += 1.4) {
    const sx = m * CFG.pxPerM - camX;
    if (sx < -20 || sx > W + 20) continue;
    ctx.beginPath();
    ctx.moveTo(sx, y - 30 + ((m * 37) % 20));
    ctx.lineTo(sx - 14, y + 4 + ((m * 53) % 18));
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // ruts
  ctx.strokeStyle = 'rgba(20,12,4,0.55)';
  ctx.lineWidth = 6;
  ctx.beginPath(); ctx.moveTo(0, y - 14); ctx.lineTo(W, y - 14); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(0, y + 12); ctx.lineTo(W, y + 12); ctx.stroke();
  ctx.restore();
}

function drawDistanceMarkers() {
  const camX = cameraX();
  ctx.save();
  ctx.font = '700 12px "Trebuchet MS", sans-serif';
  ctx.textAlign = 'center';
  for (let ft = 0; ft <= 300; ft += 60) {
    const m = ft / FT;
    const sx = m * CFG.pxPerM - camX;
    if (sx < -30 || sx > W + 30) continue;
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(sx, laneY('cpu') - 50);
    ctx.lineTo(sx, laneY('you') + 36);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.fillText(ft + "'", sx, laneY('cpu') - 56);
  }
  // start line
  drawLine(0 * CFG.pxPerM - camX, '#ffffff');
  // finish line (checkered)
  drawFinish(CFG.trackLen * CFG.pxPerM - camX);
  ctx.restore();
}

function drawLine(sx, color) {
  if (sx < -10 || sx > W + 10) return;
  ctx.fillStyle = color;
  ctx.fillRect(sx - 2, laneY('cpu') - 52, 4, (laneY('you') + 36) - (laneY('cpu') - 52));
}

function drawFinish(sx) {
  if (sx < -20 || sx > W + 40) return;
  const top = laneY('cpu') - 54, bot = laneY('you') + 38, sq = 11;
  for (let y = top, r = 0; y < bot; y += sq, r++) {
    for (let c = 0; c < 2; c++) {
      ctx.fillStyle = ((r + c) % 2) ? '#111' : '#fff';
      ctx.fillRect(sx - sq + c * sq, y, sq, sq);
    }
  }
  // banner pole
  ctx.fillStyle = '#bbb';
  ctx.fillRect(sx - 3, top - 60, 6, 60);
  ctx.fillStyle = '#c62828';
  ctx.fillRect(sx - 46, top - 60, 92, 22);
  ctx.fillStyle = '#fff';
  ctx.font = '700 13px "Trebuchet MS", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('FINISH', sx, top - 44);
}

function drawTruck(t) {
  const s = screenForTruck(t);
  const flip = -1; // facing right -> tires/back on left
  ctx.save();
  ctx.translate(s.x, s.groundY);
  ctx.rotate(-t.bodyPitch * 0.12);

  const scale = s.which === 'cpu' ? 0.9 : 1;
  ctx.scale(scale, scale);

  // shadow
  ctx.fillStyle = 'rgba(0,0,0,0.28)';
  ctx.beginPath();
  ctx.ellipse(0, 26, 86, 12, 0, 0, Math.PI * 2);
  ctx.fill();

  const tireR = 24, wheelbase = 52;
  const tires = [-wheelbase, wheelbase];

  // chassis
  ctx.fillStyle = '#2b2b2b';
  ctx.fillRect(-wheelbase - 6, -6, wheelbase * 2 + 12, 12);

  // body
  ctx.fillStyle = t.color;
  roundRect(-66, -34, 96, 34, 6); ctx.fill();   // bed/body
  // cab
  ctx.fillStyle = shade(t.color, -18);
  roundRect(-2, -52, 44, 52, 7); ctx.fill();
  // window
  ctx.fillStyle = 'rgba(180,220,235,0.85)';
  roundRect(6, -46, 30, 22, 4); ctx.fill();
  // roll bar / lights
  ctx.strokeStyle = '#1a1a1a'; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.moveTo(2, -50); ctx.lineTo(-10, -50); ctx.stroke();
  ctx.fillStyle = '#ffd76a';
  ctx.fillRect(-12, -54, 14, 5);
  // exhaust stacks
  ctx.fillStyle = '#9a9a9a';
  ctx.fillRect(-4, -64, 5, 16);
  ctx.fillRect(4, -64, 5, 16);

  // tires
  for (const tx of tires) {
    ctx.save();
    ctx.translate(tx, 14);
    // tire
    ctx.fillStyle = '#111';
    ctx.beginPath(); ctx.arc(0, 0, tireR, 0, Math.PI * 2); ctx.fill();
    // mud knobs / tread (rotate with wheel)
    ctx.rotate(t.wheelAngle * flip);
    ctx.strokeStyle = '#2e2e2e'; ctx.lineWidth = 5;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * (tireR - 9), Math.sin(a) * (tireR - 9));
      ctx.lineTo(Math.cos(a) * tireR, Math.sin(a) * tireR);
      ctx.stroke();
    }
    // hub
    ctx.fillStyle = '#cfcfcf';
    ctx.beginPath(); ctx.arc(0, 0, 7, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  // spinning indicator: red heat when grip is poor
  if (t.slip > 3) {
    ctx.globalAlpha = Math.min(0.5, (t.slip - 3) / 12);
    ctx.fillStyle = '#ff7a1a';
    ctx.beginPath(); ctx.arc(-wheelbase, 14, tireR + 4, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;
  }

  // name tag
  ctx.fillStyle = '#fff';
  ctx.font = '700 12px "Trebuchet MS", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(t.name, -18, -72);

  ctx.restore();
}

function drawParticles() {
  for (const p of parts) {
    const a = Math.max(0, p.life / p.max);
    const br = 60 + p.tone * 40;
    ctx.fillStyle = `rgba(${br + 20},${br - 6},${br - 30},${a})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r * (0.6 + a * 0.6), 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawSplats() {
  for (const s of splats) {
    const a = Math.max(0, s.life / s.max) * 0.85;
    const br = 55 + s.tone * 30;
    ctx.fillStyle = `rgba(${br + 18},${br - 8},${br - 28},${a})`;
    ctx.beginPath();
    // blobby splat
    for (let i = 0; i < 7; i++) {
      const ang = (i / 7) * Math.PI * 2;
      const rr = s.r * (0.6 + ((i * 53) % 10) / 14);
      ctx.lineTo(s.x + Math.cos(ang) * rr, s.y + Math.sin(ang) * rr);
    }
    ctx.closePath();
    ctx.fill();
  }
}

// ---- Christmas tree ----
function drawTree() {
  if (G.state === STATE.MENU || G.state === STATE.RESULT) return;
  const cx = W * 0.5, top = Math.min(H * 0.12, 90);
  const r = 13, gap = 30;
  ctx.save();
  ctx.translate(cx, top);
  // pole
  ctx.fillStyle = '#111';
  roundRect(-22, -16, 44, gap * 5 + 30, 8); ctx.fill();

  const lit = (on, color, y) => {
    ctx.beginPath(); ctx.arc(0, y, r, 0, Math.PI * 2);
    ctx.fillStyle = on ? color : shade(color, -120);
    ctx.fill();
    if (on) { ctx.shadowColor = color; ctx.shadowBlur = 16; ctx.fill(); ctx.shadowBlur = 0; }
  };
  // pre-stage / stage (always on once staged)
  const staged = true;
  lit(staged, '#ffffff', -2);
  // three ambers
  lit(G.treeStep >= 0 && G.treeStep !== 3, '#ffae00', gap * 1);
  lit(G.treeStep >= 1 && G.treeStep !== 3, '#ffae00', gap * 2);
  lit(G.treeStep >= 2 && G.treeStep !== 3, '#ffae00', gap * 3);
  // green / red
  const green = G.treeStep >= 3 && !G.player.foul;
  const red = G.player.foul;
  lit(green, '#23d13a', gap * 4);
  if (red) lit(true, '#ff2a2a', gap * 4 + 2);
  ctx.restore();
}

// ---- HUD ----
function drawHUD() {
  const p = G.player;
  // bottom dashboard
  const hy = H - 92;
  ctx.save();
  ctx.fillStyle = 'rgba(15,10,6,0.55)';
  ctx.fillRect(0, hy, W, 92);

  // tach
  const tx = 90, ty = hy + 46, tr = 38;
  ctx.strokeStyle = 'rgba(255,255,255,0.18)'; ctx.lineWidth = 8;
  ctx.beginPath(); ctx.arc(tx, ty, tr, Math.PI * 0.8, Math.PI * 2.2); ctx.stroke();
  const rfrac = Math.min(1, p.rpm / CFG.redline);
  const a0 = Math.PI * 0.8, a1 = Math.PI * 2.2;
  ctx.strokeStyle = p.rpm > CFG.shiftRpm ? '#ff3b30' : '#7fd6ff';
  ctx.beginPath(); ctx.arc(tx, ty, tr, a0, a0 + (a1 - a0) * rfrac); ctx.stroke();
  ctx.fillStyle = '#fff'; ctx.textAlign = 'center';
  ctx.font = '800 20px "Trebuchet MS"';
  ctx.fillText(Math.round(p.rpm), tx, ty + 2);
  ctx.font = '600 10px "Trebuchet MS"';
  ctx.fillStyle = 'rgba(255,255,255,0.6)';
  ctx.fillText('RPM', tx, ty + 16);
  // gear
  ctx.font = '800 28px "Trebuchet MS"';
  ctx.fillStyle = p.shiftFlash > 0 ? '#23d13a' : '#fff';
  ctx.fillText('G' + (p.gear + 1), tx, ty - 24);

  // speed
  ctx.textAlign = 'left';
  ctx.fillStyle = '#fff'; ctx.font = '800 40px "Trebuchet MS"';
  ctx.fillText(Math.round(p.v * MPH), 160, hy + 52);
  ctx.font = '600 13px "Trebuchet MS"';
  ctx.fillStyle = 'rgba(255,255,255,0.65)';
  ctx.fillText('MPH', 162, hy + 70);

  // throttle + traction bars
  bar(250, hy + 18, 16, 56, p.pedal, '#ffb300', 'GAS');
  bar(286, hy + 18, 16, 56, p.grip, p.grip > 0.55 ? '#23d13a' : '#ff5a2a', 'GRIP');

  // timer + distance (top center-ish)
  ctx.textAlign = 'center';
  const et = G.state === STATE.RACE ? G.sinceGreen : (p.et || 0);
  ctx.fillStyle = '#fff'; ctx.font = '800 26px "Trebuchet MS"';
  ctx.fillText(et.toFixed(2) + 's', W * 0.5, hy + 34);
  ctx.font = '600 13px "Trebuchet MS"';
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  ctx.fillText(Math.max(0, Math.round(p.pos * FT)) + ' ft', W * 0.5, hy + 54);

  // lead indicator
  const lead = (p.pos - G.cpu.pos) * FT;
  ctx.font = '700 14px "Trebuchet MS"';
  ctx.fillStyle = lead >= 0 ? '#9be8a2' : '#ff9a9a';
  ctx.fillText(lead >= 0 ? `+${lead.toFixed(0)} ft AHEAD` : `${lead.toFixed(0)} ft behind`, W * 0.5, hy + 74);

  // shift light banner (only when you're shifting manually)
  if (p.rpm > CFG.shiftRpm && p.gear < CFG.gears.length - 1 && G.state === STATE.RACE && !p.autoShift) {
    ctx.fillStyle = (Math.floor(G.clock * 12) % 2) ? '#ff3b30' : '#ffd000';
    ctx.font = '800 18px "Trebuchet MS"';
    ctx.fillText('▲ SHIFT', W * 0.5, hy - 12);
  }

  ctx.restore();
}

function bar(x, y, w, h, frac, color, label) {
  ctx.fillStyle = 'rgba(255,255,255,0.15)';
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = color;
  const fh = h * Math.max(0, Math.min(1, frac));
  ctx.fillRect(x, y + h - fh, w, fh);
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  ctx.font = '600 9px "Trebuchet MS"';
  ctx.textAlign = 'center';
  ctx.fillText(label, x + w / 2, y + h + 11);
}

// ---- Overlays ----
function drawCountdownMsg() {
  if (G.flashTimer > 0 && G.flashMsg) {
    centerText(G.flashMsg, H * 0.34, 44, '#fff');
  }
  if (G.state === STATE.RACE && G.sinceGreen < 0.6) {
    centerText('GO!', H * 0.32, 70, '#23d13a');
  }
}

function drawMenu() {
  dim(0.62);
  const s = Math.max(0.55, Math.min(1.05, H / 820));   // scale to fit short screens

  const items = [
    { t: 'MUD DRAG', sz: 58, c: '#e8b923', gap: 56 },
    { t: 'RACING', sz: 58, c: '#fff', gap: 50 },
    G.assist
      ? { t: 'Launch Assist is ON — just hold the gas off the green.', sz: 16, c: '#9be8a2', gap: 42 }
      : { t: 'PRO MODE — feather the throttle or you’ll bog. Tougher CPU.', sz: 16, c: '#ffb38a', gap: 42 },
  ];
  const lines = G.assist ? [
    'SPACE / GAS — hold the throttle down',
    'Assist handles the wheelspin + shifting',
    'Wait for the GREEN, then go!',
  ] : [
    'SPACE / GAS — throttle (feather it!)',
    'SHIFT / ↑ — shift when the light flashes',
    'Wait for the GREEN, then launch clean.',
  ];
  lines.forEach((l) => items.push({ t: l, sz: 15, c: 'rgba(255,255,255,0.85)', gap: 25 }));
  items.push({ t: (G.assist ? '✓ ASSIST: ON' : '○ ASSIST: OFF') + '   —   press  A  to toggle',
    sz: 14, c: G.assist ? '#9be8a2' : 'rgba(255,255,255,0.7)', gap: 38 });
  items.push({ t: 'TAP or PRESS SPACE to race', sz: 22, c: '#ffd000', gap: G.bestET != null ? 28 : 0, pulse: true });
  if (G.bestET != null) items.push({ t: 'Best ET: ' + G.bestET.toFixed(2) + 's', sz: 14, c: 'rgba(255,255,255,0.6)', gap: 0 });

  const total = items.reduce((a, it) => a + it.gap, 0) * s;
  let y = Math.max(64 * s, (H - total) / 2 + 36 * s);
  for (const it of items) {
    if (it.pulse) pulseText(it.t, y, it.sz * s, it.c);
    else centerText(it.t, y, it.sz * s, it.c);
    y += it.gap * s;
  }
}

function drawResult() {
  dim(0.78);
  const r = G.result, p = G.player, c = G.cpu;
  const s = Math.max(0.6, Math.min(1.05, H / 760));
  const col = r.win ? '#23d13a' : (p.foul ? '#ff3b30' : '#ff7a3a');

  const rows = [
    ['Reaction', p.foul ? 'FOUL' : (p.rt != null ? p.rt.toFixed(3) + 's' : '—'),  c.rt != null ? c.rt.toFixed(3) + 's' : '—'],
    ['60-foot', fmt(p.sixty, 's'), fmt(c.sixty, 's')],
    ['ET (300ft)', fmt(p.et, 's'), fmt(c.et, 's')],
    ['Trap', p.trap ? p.trap.toFixed(1) + ' mph' : '—', c.trap ? c.trap.toFixed(1) + ' mph' : '—'],
  ];

  const titleGap = 52 * s, newBestGap = G.newBest ? 30 * s : 0, headGap = 30 * s, rowH = 30 * s;
  const total = titleGap + newBestGap + headGap + rows.length * rowH + 56 * s;
  let y = Math.max(56 * s, (H - total) / 2) + 38 * s;

  centerText(r.outcome, y, 50 * s, col); y += titleGap;
  if (G.newBest) { pulseText('★ NEW BEST ET! ★', y, 20 * s, '#ffd000'); y += newBestGap; }

  const colW = Math.min(120 * s, W * 0.24);
  const lblX = W * 0.5 - colW * 0.7, youX = W * 0.5 + colW * 0.45, cpuX = W * 0.5 + colW * 1.45;

  ctx.textAlign = 'center'; ctx.font = `700 ${14 * s}px "Trebuchet MS"`;
  ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.fillText('YOU', youX, y);
  ctx.fillStyle = '#e07a7a'; ctx.fillText('CPU', cpuX, y);
  y += headGap;
  rows.forEach((row) => {
    ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.font = `600 ${15 * s}px "Trebuchet MS"`; ctx.fillText(row[0], lblX, y);
    ctx.textAlign = 'center'; ctx.fillStyle = '#fff';
    ctx.font = `700 ${16 * s}px "Trebuchet MS"`; ctx.fillText(row[1], youX, y);
    ctx.fillStyle = 'rgba(255,255,255,0.85)'; ctx.fillText(row[2], cpuX, y);
    y += rowH;
  });

  pulseText('TAP or PRESS SPACE to run it again', y + 18 * s, 20 * s, '#ffd000');
}

// ---- text helpers ----
function centerText(txt, y, size, color) {
  ctx.fillStyle = color; ctx.textAlign = 'center';
  ctx.font = `800 ${size}px "Trebuchet MS", sans-serif`;
  ctx.fillText(txt, W * 0.5, y);
}
function pulseText(txt, y, size, color) {
  const a = 0.6 + 0.4 * Math.sin(G.clock * 5);
  ctx.globalAlpha = a; centerText(txt, y, size, color); ctx.globalAlpha = 1;
}
function dim(a) { ctx.fillStyle = `rgba(8,5,3,${a})`; ctx.fillRect(0, 0, W, H); }
function fmt(v, u) { return v != null ? v.toFixed(v < 10 ? 3 : 2) + u : '—'; }

function render() {
  ctx.clearRect(0, 0, W, H);
  drawBackground();
  drawLane('cpu');
  drawLane('you');
  drawDistanceMarkers();
  // draw far lane truck first
  drawTruck(G.cpu);
  drawTruck(G.player);
  drawParticles();
  drawTree();
  drawSplats();           // on top = "on the camera"

  if (G.state === STATE.MENU) { drawMenu(); return; }
  drawHUD();
  drawCountdownMsg();
  if (G.state === STATE.RESULT) drawResult();
}

// ---------------------------------------------------------------------------
// Small drawing utils
// ---------------------------------------------------------------------------
function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) + amt, g = ((n >> 8) & 255) + amt, b = (n & 255) + amt;
  r = Math.max(0, Math.min(255, r)); g = Math.max(0, Math.min(255, g)); b = Math.max(0, Math.min(255, b));
  return `rgb(${r},${g},${b})`;
}

// ---------------------------------------------------------------------------
// Audio (synthesized engine)
// ---------------------------------------------------------------------------
let AC = null, eng = null, muted = false;
function audioInit() {
  if (AC) return;
  try {
    AC = new (window.AudioContext || window.webkitAudioContext)();
    const master = AC.createGain(); master.gain.value = 0.0; master.connect(AC.destination);
    const o1 = AC.createOscillator(); o1.type = 'sawtooth';
    const o2 = AC.createOscillator(); o2.type = 'square'; o2.detune.value = -8;
    const sub = AC.createOscillator(); sub.type = 'triangle';
    const filt = AC.createBiquadFilter(); filt.type = 'lowpass'; filt.frequency.value = 800;
    const noise = AC.createBufferSource();
    const nb = AC.createBuffer(1, AC.sampleRate * 1, AC.sampleRate);
    const nd = nb.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    noise.buffer = nb; noise.loop = true;
    const nGain = AC.createGain(); nGain.gain.value = 0;
    const nFilt = AC.createBiquadFilter(); nFilt.type = 'bandpass'; nFilt.frequency.value = 1200;
    o1.connect(filt); o2.connect(filt); sub.connect(filt);
    filt.connect(master);
    noise.connect(nFilt); nFilt.connect(nGain); nGain.connect(master);
    o1.start(); o2.start(); sub.start(); noise.start();
    eng = { master, o1, o2, sub, filt, nGain, nFilt };
  } catch (e) { AC = null; }
}
function audioStart() {
  audioInit();
  if (AC && AC.state === 'suspended') AC.resume();
}
function updateSound() {
  if (!eng || !AC || muted) { if (eng) eng.master.gain.value = 0; return; }
  const p = G.player;
  const f = 26 + (p.rpm / CFG.redline) * 150;
  const now = AC.currentTime;
  eng.o1.frequency.setTargetAtTime(f, now, 0.02);
  eng.o2.frequency.setTargetAtTime(f * 0.5, now, 0.02);
  eng.sub.frequency.setTargetAtTime(f * 0.25, now, 0.02);
  eng.filt.frequency.setTargetAtTime(500 + p.pedal * 2600 + (p.rpm / CFG.redline) * 1400, now, 0.03);
  const vol = (G.state === STATE.RACE || G.state === STATE.TREE || G.state === STATE.STAGE)
    ? 0.05 + p.pedal * 0.16 : 0.02;
  eng.master.gain.setTargetAtTime(muted ? 0 : vol, now, 0.05);
  // gravel/spray noise when slipping
  eng.nGain.gain.setTargetAtTime(Math.min(0.14, Math.max(0, (p.slip - 2)) * 0.02), now, 0.04);
  eng.nFilt.frequency.setTargetAtTime(800 + p.slip * 120, now, 0.05);
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------
function advanceFromOverlay() {
  if (G.state === STATE.MENU || G.state === STATE.RESULT) { startRace(); return true; }
  return false;
}

function setThrottle(on) {
  audioStart();
  if (on && advanceFromOverlay()) return;
  G.player.throttleInput = on;
}
function doShift() {
  if (G.state === STATE.RACE) upshift(G.player);
}

window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (e.code === 'Space') { e.preventDefault(); setThrottle(true); }
  else if (e.code === 'ArrowUp' || e.code === 'ShiftLeft' || e.code === 'ShiftRight' || e.key === 'Shift') { e.preventDefault(); doShift(); }
  else if (e.key === 'r' || e.key === 'R') { if (G.state !== STATE.MENU) startRace(); }
  else if (e.key === 'm' || e.key === 'M') { toggleMute(); }
  else if (e.key === 'a' || e.key === 'A') { toggleAssist(); }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') { e.preventDefault(); G.player.throttleInput = false; }
});

// pointer on canvas = throttle (so desktop click works too)
canvas.addEventListener('pointerdown', (e) => { e.preventDefault(); setThrottle(true); });
canvas.addEventListener('pointerup', (e) => { e.preventDefault(); G.player.throttleInput = false; });
canvas.addEventListener('pointercancel', () => { G.player.throttleInput = false; });

// touch buttons
const touchWrap = document.getElementById('touch');
const btnThrottle = document.getElementById('btnThrottle');
const btnShift = document.getElementById('btnShift');
if (matchMedia('(pointer: coarse)').matches) touchWrap.classList.remove('hidden');

function bindHold(el, downFn, upFn) {
  el.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); downFn(); });
  el.addEventListener('pointerup', (e) => { e.preventDefault(); e.stopPropagation(); upFn(); });
  el.addEventListener('pointerleave', () => upFn());
  el.addEventListener('pointercancel', () => upFn());
}
bindHold(btnThrottle, () => setThrottle(true), () => { G.player.throttleInput = false; });
btnShift.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); audioStart(); doShift(); });

// mute
const btnMute = document.getElementById('btnMute');
function toggleMute() { muted = !muted; btnMute.textContent = muted ? '🔇' : '🔊'; }
btnMute.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); toggleMute(); });

// launch-assist toggle
const btnAssist = document.getElementById('btnAssist');
function syncAssistBtn() {
  if (!btnAssist) return;
  btnAssist.textContent = G.assist ? '🅰 Assist: ON' : '🅰 Assist: OFF';
  btnAssist.classList.toggle('off', !G.assist);
}
function toggleAssist() {
  G.assist = !G.assist;
  localStorage.setItem('mud_assist', G.assist ? '1' : '0');
  G.player.tc = G.assist; G.player.autoShift = G.assist;   // apply live mid-run too
  syncAssistBtn();
  setFlash(G.assist ? 'ASSIST ON — just hold the gas' : 'ASSIST OFF — PRO MODE', 1.3);
}
if (btnAssist) {
  btnAssist.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); toggleAssist(); });
  syncAssistBtn();
}

// ---------------------------------------------------------------------------
// Main loop (fixed timestep)
// ---------------------------------------------------------------------------
let last = performance.now(), acc = 0;
const STEP = 1 / 120;
function frame(now) {
  let dt = (now - last) / 1000; last = now;
  if (dt > 0.1) dt = 0.1;
  acc += dt;
  let guard = 0;
  while (acc >= STEP && guard++ < 8) { update(STEP); acc -= STEP; }
  render();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// expose for debugging / automated verification
window.__mud = {
  G, CFG, STATE, parts,
  start: startRace,
  step(n = 1) { for (let i = 0; i < n; i++) update(STEP); },
  // synchronous full-race fast-forward (independent of the render loop)
  sim(skill = 0.7, playerSkill = 1.0, holdFull = false) {
    startRace();
    G.ai = makeAI(G.cpu, skill);
    let guard = 0, peakDig = 0;
    const targetSlip = CFG.slipOpt * (0.85 + (1 - playerSkill) * 1.4);
    while (G.state !== STATE.RESULT && guard++ < 6000) {
      if (G.state === STATE.RACE) {
        G.player.throttleInput = holdFull ? true : (G.player.slip < targetSlip);
        if (G.player.rpm > CFG.shiftRpm) upshift(G.player);
        peakDig = Math.max(peakDig, G.player.dugIn);
      }
      update(STEP);
    }
    const o = (t) => ({ rt: t.rt, sixty: t.sixty, et: t.et, trap: +t.trap.toFixed(1), gear: t.gear + 1, pos: +t.pos.toFixed(1) });
    return { steps: guard, outcome: G.result && G.result.outcome, peakDig: +peakDig.toFixed(2), you: o(G.player), cpu: o(G.cpu) };
  },
  autoRun(skill = 0.7) {   // simulate a clean player run headlessly-ish
    startRace();
    return new Promise((res) => {
      const tick = setInterval(() => {
        if (G.state === STATE.TREE && G.treeStep >= 3) { /* will move to race */ }
        if (G.state === STATE.RACE) {
          G.player.throttleInput = G.player.slip < 1.05;
          if (G.player.rpm > CFG.shiftRpm) upshift(G.player);
        }
        if (G.state === STATE.RESULT) {
          clearInterval(tick);
          res({ result: G.result, you: { rt: G.player.rt, sixty: G.player.sixty, et: G.player.et, trap: G.player.trap },
                cpu: { et: G.cpu.et, trap: G.cpu.trap } });
        }
      }, 8);
    });
  }
};

})();
