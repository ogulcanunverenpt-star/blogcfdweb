// RedShoe Football match engine: presence lobby, 1v1 invites, seating by match token,
// the 3D arena simulation and the game's PeerJS voice registration.
// Ported from redshoefootball/app.js. Video rooms are not included because calls run on PeerJS in this app.
import { createRequire } from 'node:module';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db.js';
import { verifyToken } from '../auth.js';

const require = createRequire(import.meta.url);
const { applyBallMotionForces, DEFAULT_CONFIG: BALL_CONFIG } = require('./physics/ballPhysics.js');
const {
  createRoster,
  resetRosterPositions,
  fieldBodies,
  planMovement,
  decideAction,
  isOffside,
  distXZ,
  yawQuaternion,
  attackSign,
} = require('./physics/footballRoster.js');

// Lobby chat: the server relays ciphertext only. Clients derive the key from this passphrase.
const CHAT_ROOM = 'chat:lobby';
const CHAT_MAX_LENGTH = 4096;
const CHAT_MIN_INTERVAL_MS = 100;
const CHAT_PASSPHRASE = process.env.CHAT_PASSPHRASE || 'redshoe-lobby';

const MATCH_START_TIMEOUT_MS = 30000;

function tokenPayload(token) {
  try {
    return verifyToken(token);
  } catch {
    return null;
  }
}

export function createMatchEngine(io) {
  // ---------- Arena state ----------
  const GAME_GRAVITY = -10;
  const SIDE_E = 0.85;

  // Pitch dimensions in metres, taken from League-Soccer (gamedefines.hpp pitchHalfW/pitchHalfH).
  // The long axis is z here; the C++ x axis maps onto it.
  const PITCH_HALF_LENGTH = 55;
  const PITCH_HALF_WIDTH = 36;
  const GOAL_HALF_WIDTH = 3.75;
  const GOAL_HEIGHT = 2.5;
  // Goal nets extend behind the goal line; players may step into that area through the goal mouth.
  const GOAL_AREA_DEPTH = 1.5;

  const gameBall = {
    position: { x: 0, y: 4, z: -4 },
    velocity: { x: 0, y: 0, z: 0 },
    acceleration: { x: 0, y: GAME_GRAVITY, z: 0 },
    spin: { x: 0, y: 0, z: 0 },
    angularVelocity: { x: 0, y: 0, z: 0 },
    orientation: { x: 0, y: 0, z: 0, w: 1 }
  };

  // Advances the ball orientation quaternion by angular velocity (world space), like Godot's RigidBody.
  function integrateBallOrientation(q, av, dt) {
    const speed = Math.hypot(av.x, av.y, av.z);
    if (speed < 1e-9) return;
    const half = speed * dt / 2;
    const s = Math.sin(half) / speed;
    const dx = av.x * s, dy = av.y * s, dz = av.z * s, dw = Math.cos(half);
    const { x, y, z, w } = q;
    const nx = dw * x + dx * w + dy * z - dz * y;
    const ny = dw * y - dx * z + dy * w + dz * x;
    const nz = dw * z + dx * y - dy * x + dz * w;
    const nw = dw * w - dx * x - dy * y - dz * z;
    const len = Math.hypot(nx, ny, nz, nw);
    q.x = nx / len; q.y = ny / len; q.z = nz / len; q.w = nw / len;
  }

  let gameGoal = false;
  let lastKick = null;
  const gameTeams = [new Set(), new Set()];
  const gameScore = [0, 0];
  let gameTimeLeft = 300;

  // Roster bodies (6 outfield + 1 keeper per team), keyed 't{team}-{index}'. A seated human controls one outfield body.
  const gamePlayers = {};
  const rosterBodies = createRoster();
  rosterBodies.forEach((b) => {
    b.homeName = b.username;
    gamePlayers[b.key] = b;
  });
  const controlBySocket = new Map(); // socket.id -> body key
  let lastTouch = null; // { key, team, z, time }
  let lastAutoCheck = 0;
  const tackleCooldown = [0, 0];

  function bodyOf(socketId) {
    const key = controlBySocket.get(socketId);
    return key ? gamePlayers[key] : null;
  }

  function publicRoster() {
    const out = {};
    rosterBodies.forEach((b) => {
      out[b.key] = {
        position: b.position,
        velocity: b.velocity,
        looking: b.looking,
        facing: b.facing || b.looking,
        team: b.team,
        role: b.role,
        isKeeper: b.isKeeper,
        kit: b.kit,
        username: b.username,
        controlledBy: b.controlledBy,
        sprinting: b.sprinting,
        isSpeaking: b.isSpeaking,
        health: 100,
      };
    });
    return out;
  }

  function assignControl(socketId, team, name, now) {
    const [body] = fieldBodies(rosterBodies, team)
      .filter((b) => !b.controlledBy)
      .sort((a, b) => distXZ(a.position, gameBall.position) - distXZ(b.position, gameBall.position));
    if (!body) return null;
    body.controlledBy = socketId;
    body.username = name;
    body.lastSwitchAt = now;
    controlBySocket.set(socketId, body.key);
    return body;
  }

  function releaseControl(socketId) {
    const body = bodyOf(socketId);
    controlBySocket.delete(socketId);
    if (!body) return;
    body.controlledBy = null;
    body.input = new Set();
    body.sprinting = false;
    body.username = body.homeName;
  }

  // Moves the human's control to another teammate; the input and facing carry over.
  function switchControl(socketId, from, to, now) {
    to.controlledBy = socketId;
    to.input = from.input;
    to.looking = from.looking;
    to.facing = from.facing;
    to.sprinting = false;
    to.username = from.username;
    to.lastSwitchAt = now;
    from.controlledBy = null;
    from.input = new Set();
    from.sprinting = false;
    from.username = from.homeName;
    controlBySocket.set(socketId, to.key);
  }

  function resetGameBall() {
    gameBall.position = { x: 0, y: 4, z: 0 };
    gameBall.velocity = { x: 0, y: 0, z: 0 };
    gameBall.acceleration = { x: 0, y: GAME_GRAVITY, z: 0 };
    gameBall.spin = { x: 0, y: 0, z: 0 };
    gameBall.angularVelocity = { x: 0, y: 0, z: 0 };
    gameBall.orientation = { x: 0, y: 0, z: 0, w: 1 };
    gameGoal = false;
    lastTouch = null;
  }

  // Match clock: counts down while the arena is running and resets at zero.
  setInterval(() => {
    gameTimeLeft = gameTimeLeft - 1;
    if (gameTimeLeft <= 0) {
      gameTimeLeft = 300;
      gameScore[0] = 0;
      gameScore[1] = 0;
    }
    io.emit('update clock', gameTimeLeft);
  }, 1000);

  function scoreGoal(team) {
    gameGoal = true;
    gameScore[team] += 1;
    console.log('[3D Game] GOAL!', gameScore, team, lastKick);
    io.emit('goal', { score: gameScore, team, scorer: lastKick });

    setTimeout(() => {
      resetGameBall();
      resetRosterPositions(rosterBodies);
    }, 3000);
  }

  function isCloseToBall(body) {
    return !!body && distXZ(gameBall.position, body.position) < 3.8;
  }

  // Shared kick for humans (kick_action) and AI. An offside touch restarts play instead of kicking.
  function performKick(body, data = {}) {
    if (recordTouch(body)) return;
    lastKick = body.key;
    // Keep dribble control off for a moment so the kick velocity is not overwritten by the body's velocity.
    body.kickLockUntil = Date.now() + 400;
    const type = data.type || 'boot';
    const power = data.power || 50;
    const normPower = Math.max(10, Math.min(100, power)) / 100;
    const curve = data.curve || 0;

    const direction = { x: 0, y: 0, z: -1 };
    applyQuaternion(direction, body.facing || body.looking);

    if (type === 'tap') {
      const speed = 6 + normPower * 10;
      direction.y = 0; normalise(direction);
      gameBall.velocity.x = direction.x * speed;
      gameBall.velocity.y = 1.2;
      gameBall.velocity.z = direction.z * speed;
    } else if (type === 'through_pass') {
      const speed = 8 + normPower * 12;
      direction.y = 0; normalise(direction);
      gameBall.velocity.x = direction.x * speed;
      gameBall.velocity.y = 0.8;
      gameBall.velocity.z = direction.z * speed;
    } else if (type === 'cross') {
      const speed = 10 + normPower * 14;
      normalise(direction);
      gameBall.velocity.x = direction.x * speed;
      gameBall.velocity.y = 7 + normPower * 8;
      gameBall.velocity.z = direction.z * speed;
    } else {
      // Elevation is chosen by the player (loft 0 = driven ground shot, 1 = high lofted shot).
      // Without an explicit loft, stronger strikes rise a little more.
      const speed = 16 + normPower * 24;
      const loft = Number.isFinite(data.loft) ? Math.max(0, Math.min(1, data.loft)) : normPower * 0.6;
      const elevation = 0.05 + loft * 0.35;
      normalise(direction);
      gameBall.velocity.x = direction.x * speed;
      gameBall.velocity.y = elevation * speed;
      gameBall.velocity.z = direction.z * speed;
    }

    if (curve !== 0) {
      gameBall.spin.y = curve * 18;
    }

    // Same spin formula as the League-Soccer kick: UP * curve * 18 + UP x horizontal velocity * 2.2.
    const kickVel = gameBall.velocity;
    gameBall.angularVelocity = {
      x: kickVel.z * 2.2,
      y: curve * 18,
      z: -kickVel.x * 2.2
    };

    io.emit('action', { id: body.key, type, power });
  }

  function length({ x, y, z }) {
    return Math.hypot(x, y, z);
  }

  function normalise(vector) {
    const magnitude = length(vector);
    if (magnitude !== 0) {
      const scalar = 1 / magnitude;
      vector.x *= scalar;
      vector.y *= scalar;
      vector.z *= scalar;
    }
  }

  function applyQuaternion(v, q) {
    const ix = q.w * v.x + q.y * v.z - q.z * v.y;
    const iy = q.w * v.y + q.z * v.x - q.x * v.z;
    const iz = q.w * v.z + q.x * v.y - q.y * v.x;
    const iw = - q.x * v.x - q.y * v.y - q.z * v.z;

    v.x = ix * q.w + iw * - q.x + iy * - q.z - iz * - q.y;
    v.y = iy * q.w + iw * - q.y + iz * - q.x - ix * - q.z;
    v.z = iz * q.w + iw * - q.z + ix * - q.y - iy * - q.x;
  }

  function handlePlayerPlayerCollisions() {
    const minDist = 0.95;

    for (let i = 0; i < rosterBodies.length; i++) {
      for (let j = i + 1; j < rosterBodies.length; j++) {
        const p1 = rosterBodies[i];
        const p2 = rosterBodies[j];

        const dx = p1.position.x - p2.position.x;
        const dz = p1.position.z - p2.position.z;
        const dist = Math.hypot(dx, dz);

        if (dist < minDist && dist > 0.001) {
          const overlap = (minDist - dist) / 2;
          const nx = dx / dist;
          const nz = dz / dist;
          p1.position.x += nx * overlap;
          p1.position.z += nz * overlap;
          p2.position.x -= nx * overlap;
          p2.position.z -= nz * overlap;
        }
      }
    }
  }

  // Records who last touched the ball. A teammate receiving a pass while level with the second-last
  // opponent is offside: the ball is restarted for the other team at the receiver's spot.
  // Returns true when an offside restart happened.
  function recordTouch(body) {
    const now = Date.now();
    if (lastTouch && lastTouch.key === body.key) {
      lastTouch.z = body.position.z;
      lastTouch.time = now;
      return false;
    }
    if (lastTouch && lastTouch.team === body.team && now - lastTouch.time < 5000 && isOffside(body, lastTouch.z, rosterBodies)) {
      restartBall(body.position.x, body.position.z, 1 - body.team, 'offside');
      return true;
    }
    lastTouch = { key: body.key, team: body.team, z: body.position.z, time: now };
    return false;
  }

  // Stops the ball at a spot and gives the restart to a team's nearest free outfield player after a short pause.
  function restartBall(x, z, restartTeam, reason) {
    const clampedX = Math.max(-PITCH_HALF_WIDTH + 1, Math.min(PITCH_HALF_WIDTH - 1, x));
    const clampedZ = Math.max(-PITCH_HALF_LENGTH + 1, Math.min(PITCH_HALF_LENGTH - 1, z));
    gameBall.position = { x: clampedX, y: BALL_CONFIG.ballRadius, z: clampedZ };
    gameBall.velocity = { x: 0, y: 0, z: 0 };
    gameBall.angularVelocity = { x: 0, y: 0, z: 0 };
    gameBall.spin = { x: 0, y: 0, z: 0 };
    lastTouch = null;

    const [taker] = fieldBodies(rosterBodies, restartTeam)
      .filter((b) => !b.controlledBy)
      .sort((a, b) => distXZ(a.position, gameBall.position) - distXZ(b.position, gameBall.position));
    if (taker) taker.nextActionAt = Date.now() + 1000;
    io.emit('referee', { reason, team: restartTeam });
  }

  // Tackles by AI defenders on the ball carrier: a clean steal, a foul (free kick for the carrier's team), or nothing.
  function checkTacklesAndFouls(now) {
    if (!lastTouch || now - lastTouch.time > 1500 || gameBall.position.y > 1.5) return;
    const carrier = gamePlayers[lastTouch.key];
    if (!carrier || distXZ(carrier.position, gameBall.position) > 2.2) return;

    const defenderTeam = 1 - carrier.team;
    if (now < tackleCooldown[defenderTeam]) return;
    const [defender] = fieldBodies(rosterBodies, defenderTeam)
      .filter((b) => !b.controlledBy && distXZ(b.position, carrier.position) < 1.4);
    if (!defender) return;

    tackleCooldown[defenderTeam] = now + 800;
    resolveTackle(defender, carrier);
  }

  // Steal, foul or nothing. Shared by AI defenders and the human "tackle" (markaj) action.
  function resolveTackle(defender, carrier) {
    const roll = Math.random();
    if (roll < 0.4) {
      // The ball is knocked away from the carrier's spot toward the defender, wherever they stand.
      const dx = defender.position.x - gameBall.position.x;
      const dz = defender.position.z - gameBall.position.z;
      const d = Math.hypot(dx, dz) || 1;
      gameBall.velocity = { x: (dx / d) * 4, y: 0, z: (dz / d) * 4 };
      recordTouch(defender);
    } else if (roll < 0.55) {
      restartBall(carrier.position.x, carrier.position.z, carrier.team, 'foul');
    }
  }

  // Keeper dives onto a ball close to the goal line and sends it back into play.
  function keeperSave(now) {
    for (const keeper of rosterBodies) {
      if (!keeper.isKeeper || keeper.nextActionAt > now) continue;
      const reach = keeper.diving ? 1.8 : 1.2;
      if (distXZ(keeper.position, gameBall.position) > reach || gameBall.position.y > 2.2) continue;
      recordTouch(keeper);
      gameBall.velocity = {
        x: (gameBall.position.x - keeper.position.x) * 3,
        y: 4,
        z: attackSign(keeper.team) * 10,
      };
      keeper.nextActionAt = now + 900;
      io.emit('action', { id: keeper.key, type: 'save', power: 60 });
    }
  }

  // Moves one body with a world-space direction, using the same gravity, ground and pitch clamps for everyone.
  function moveBody(body, direction, speed) {
    const dt = physicsDt;
    body.velocity.x = direction.x * speed;
    body.velocity.y += GAME_GRAVITY * dt;
    body.velocity.z = direction.z * speed;

    body.position.x += body.velocity.x * dt;
    body.position.y += body.velocity.y * dt;
    if (body.position.y <= 0) {
      body.position.y = 0;
      body.velocity.y = 0;
    }
    body.position.z += body.velocity.z * dt;

    const { x, z } = body.position;
    const inGoalMouth = Math.abs(x) < GOAL_HALF_WIDTH;
    const isGoalArea = Math.abs(z) > PITCH_HALF_LENGTH - 2 && inGoalMouth;

    if (!isGoalArea) {
      body.position.x = Math.max(-PITCH_HALF_WIDTH + 0.2, Math.min(PITCH_HALF_WIDTH - 0.2, x));
      body.position.z = Math.max(-PITCH_HALF_LENGTH + 0.2, Math.min(PITCH_HALF_LENGTH - 0.2, z));
    } else {
      body.position.x = Math.max(-GOAL_HALF_WIDTH + 0.1, Math.min(GOAL_HALF_WIDTH - 0.1, x));
      body.position.z = Math.max(-PITCH_HALF_LENGTH - GOAL_AREA_DEPTH, Math.min(PITCH_HALF_LENGTH + GOAL_AREA_DEPTH, z));
    }
  }

  // Advances momentum by forces, then integrates position (the caller's job in the C++ code).
  // C++ axes are (length, width, height) = server (z, x, y). This is a cyclic permutation, so
  // handedness is preserved and the C++ physics stays valid without mirroring.
  function stepBallPhysics(dt) {
    const p = gameBall.position;
    const v = gameBall.velocity;
    const state = {
      position: { x: p.z, y: p.x, z: p.y },
      momentum: { x: v.z, y: v.x, z: v.y },
    };
    applyBallMotionForces(state, {}, dt);
    state.position.x += state.momentum.x * dt;
    state.position.y += state.momentum.y * dt;
    state.position.z += state.momentum.z * dt;
    p.z = state.position.x;
    p.x = state.position.y;
    p.y = state.position.z;
    v.z = state.momentum.x;
    v.x = state.momentum.y;
    v.y = state.momentum.z;
  }

  function runAiPlayers(now) {
    const plan = planMovement(rosterBodies, gameBall.position, gameBall.velocity);

    rosterBodies.forEach((body) => {
      const move = plan.moves.get(body.key);
      if (!move) return;
      if (body.isKeeper) body.diving = !!move.diving;
      const dx = move.x - body.position.x;
      const dz = move.z - body.position.z;
      const dist = Math.hypot(dx, dz);
      const direction = { x: 0, y: 0, z: 0 };
      if (dist > 0.4) {
        direction.x = dx / dist;
        direction.z = dz / dist;
        body.looking = body.facing = yawQuaternion(dx, dz);
      }
      body.sprinting = false;
      moveBody(body, direction, move.speed);
    });

    keeperSave(now);

    // Only each team's chaser acts on the ball, so the AI does not crowd it.
    for (const [, key] of plan.chasers) {
      const body = gamePlayers[key];
      if (!body || body.controlledBy) continue;
      if (distXZ(body.position, gameBall.position) > 1.6 || gameBall.position.y > 1.5) continue;
      const act = decideAction(body, gameBall.position, rosterBodies, now);
      if (act) performAiAction(body, act, now);
    }
  }

  function performAiAction(body, act, now) {
    body.nextActionAt = now + 900 + Math.random() * 700;
    const dx = act.target.x - gameBall.position.x;
    const dz = act.target.z - gameBall.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 0.01) body.looking = yawQuaternion(dx, dz);
    body.facing = body.looking;

    if (act.kind === 'shoot') {
      performKick(body, { type: 'boot', power: 85, curve: (Math.random() - 0.5) * 0.6 });
    } else if (act.kind === 'pass') {
      performKick(body, {
        type: dist > 20 ? 'through_pass' : 'tap',
        power: Math.min(90, 40 + dist * 1.2),
      });
    } else {
      performKick(body, { type: 'tap', power: 25 });
    }
  }

  // Switches a human to the nearest free teammate when that player is clearly closer to the ball.
  function autoSelectControl(now) {
    if (now - lastAutoCheck < 250) return;
    lastAutoCheck = now;
    for (const seat of activeMatch.seats) {
      const current = seat.socketId ? bodyOf(seat.socketId) : null;
      if (!current) continue;
      // Whoever has the ball takes control immediately, bypassing the switch cooldown.
      const holder = ballHolderOn(current.team);
      if (holder && holder !== current) {
        switchControl(seat.socketId, current, holder, now);
        continue;
      }
      if (holder === current || now - current.lastSwitchAt < 2500) continue;
      const [best] = fieldBodies(rosterBodies, current.team)
        .filter((b) => !b.controlledBy)
        .sort((a, b) => distXZ(a.position, gameBall.position) - distXZ(b.position, gameBall.position));
      if (best && distXZ(best.position, gameBall.position) + 2 < distXZ(current.position, gameBall.position)) {
        switchControl(seat.socketId, current, best, now);
      }
    }
  }

  // The player of the given team in possession of the ball, or null. Possession is the last toucher while the ball stays close to them.
  function ballHolderOn(team) {
    if (!lastTouch || gameBall.position.y > 1.5) return null;
    const holder = gamePlayers[lastTouch.key];
    if (!holder || holder.team !== team || holder.controlledBy) return null;
    return distXZ(holder.position, gameBall.position) < 2.5 ? holder : null;
  }

  // Movement integrates real elapsed time so speeds in m/s hold even when the interval runs late.
  let physicsDt = 0.016;
  let lastPhysicsAt = Date.now();

  // Dribble: the player in possession keeps the ball on the ground in front of them, in their run direction.
  // The ball orbits the player when they turn (it never jumps through the body) and moves with them.
  const DRIBBLE_OFFSET = 0.55; // metres in front of the player's centre
  const DRIBBLE_REACH = 1.0; // beyond this the ball is no longer under control
  const DRIBBLE_TURN_RATE = 12; // rad/s the ball swings around the player
  let dribblerKey = null; // the body that is dribbling this tick; ball contacts skip it

  function dribbleBall(body) {
    if (!lastTouch || lastTouch.key !== body.key || !body.controlledBy) return;
    // A kick hands the ball over: no dribble control until the kicked ball has clearly left.
    if (Date.now() < (body.kickLockUntil || 0)) return;
    const p = gameBall.position;
    const v = gameBall.velocity;
    if (p.y > 0.25) return;

    // Run direction; when standing still, keep the last run direction (or the side the ball is on).
    let dx = body.moveDir ? body.moveDir.x : p.x - body.position.x;
    let dz = body.moveDir ? body.moveDir.z : p.z - body.position.z;
    const dirLen = Math.hypot(dx, dz);
    if (dirLen < 1e-4) return;
    dx /= dirLen;
    dz /= dirLen;

    let ox = p.x - body.position.x;
    let oz = p.z - body.position.z;
    const reach = Math.hypot(ox, oz);
    if (reach > DRIBBLE_REACH) return;

    // Swing the offset toward the run direction at a limited rate, and pull its length to DRIBBLE_OFFSET.
    if (reach > 0.05) {
      let diff = Math.atan2(dz, dx) - Math.atan2(oz, ox);
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      const maxStep = DRIBBLE_TURN_RATE * physicsDt;
      const angle = Math.atan2(oz, ox) + Math.max(-maxStep, Math.min(maxStep, diff));
      const len = reach + (DRIBBLE_OFFSET - reach) * 0.35;
      ox = Math.cos(angle) * len;
      oz = Math.sin(angle) * len;
    } else {
      ox = dx * DRIBBLE_OFFSET;
      oz = dz * DRIBBLE_OFFSET;
    }

    p.x = body.position.x + ox;
    p.z = body.position.z + oz;
    v.x = body.velocity.x;
    v.z = body.velocity.z;
    dribblerKey = body.key;
  }

  // Ball vs. robot contact: the ball is pushed out of each body's footprint and bounces off it (a kick if the body
  // was running into it). Runs once per physics sub-step, so a fast ball cannot tunnel through a player.
  const BODY_CONTACT_RADIUS = 0.45;
  const BODY_CONTACT_HEIGHT = 1.8;
  const BALL_BODY_RESTITUTION = 0.6;

  function handleBallBodyContacts() {
    const b = gameBall.position;
    const v = gameBall.velocity;
    if (b.y - BALL_CONFIG.ballRadius > BODY_CONTACT_HEIGHT) return;

    const minDist = BODY_CONTACT_RADIUS + BALL_CONFIG.ballRadius;
    for (const body of rosterBodies) {
      if (body.key === dribblerKey) continue;
      const dx = b.x - body.position.x;
      const dz = b.z - body.position.z;
      const dist = Math.hypot(dx, dz);
      if (dist >= minDist) continue;

      const nx = dist > 1e-4 ? dx / dist : 1;
      const nz = dist > 1e-4 ? dz / dist : 0;
      b.x = body.position.x + nx * minDist;
      b.z = body.position.z + nz * minDist;

      // Relative velocity along the contact normal; only bounce when the ball is closing in.
      const vn = (v.x - body.velocity.x) * nx + (v.z - body.velocity.z) * nz;
      if (vn < 0) {
        const j = -(1 + BALL_BODY_RESTITUTION) * vn;
        v.x += nx * j;
        v.z += nz * j;
      }
      if (recordTouch(body)) return; // offside restart moved the ball
    }
  }

  function updateGamePhysics() {
    const now = Date.now();
    physicsDt = Math.min(0.05, Math.max(0.001, (now - lastPhysicsAt) / 1000));
    lastPhysicsAt = now;
    dribblerKey = null;

    rosterBodies.forEach((body) => {
      if (!body.controlledBy) return;
      const { input, looking } = body;
      const direction = { x: 0, y: 0, z: 0 };
      let speed = 6.5;

      if (input.has('forward')) direction.z -= 1;
      if (input.has('backward')) direction.z += 1;
      if (input.has('right')) direction.x += 1;
      if (input.has('left')) direction.x -= 1;
      const moving = direction.x !== 0 || direction.z !== 0;
      if (input.has('sprint')) speed = 11.0;
      body.sprinting = input.has('sprint') && moving;

      applyQuaternion(direction, looking);
      direction.y = 0;
      normalise(direction);
      // `looking` is the camera-relative input frame; `facing` is where the player runs, and kicks go there.
      if (moving) {
        body.facing = yawQuaternion(direction.x, direction.z);
        body.moveDir = { x: direction.x, z: direction.z };
      }
      moveBody(body, direction, speed);
      dribbleBall(body);
    });

    if (activeMatch) {
      autoSelectControl(now);
      runAiPlayers(now);
      checkTacklesAndFouls(now);
    }

    handlePlayerPlayerCollisions();

    if (Math.abs(gameBall.spin.y) > 0.01) {
      const curveAcceleration = gameBall.spin.y * 0.35;
      gameBall.velocity.x += curveAcceleration * 0.016 * Math.sign(gameBall.velocity.z || 1);
      gameBall.velocity.z -= curveAcceleration * 0.016 * Math.sign(gameBall.velocity.x || 1);
      gameBall.spin.y *= 0.95;
    }

    const BALL_SUBSTEPS = 4;
    for (let i = 0; i < BALL_SUBSTEPS; i++) {
      stepBallPhysics(0.016 / BALL_SUBSTEPS);
      handleBallBodyContacts();
    }
    const RADIUS = BALL_CONFIG.ballRadius;
    const b = gameBall.position;
    const inMouth = b.x - RADIUS > -GOAL_HALF_WIDTH && b.x + RADIUS < GOAL_HALF_WIDTH && b.y < GOAL_HEIGHT;

    if (b.z + RADIUS > PITCH_HALF_LENGTH) {
      if (inMouth) {
        if (!gameGoal) scoreGoal(1);
      } else {
        b.z = PITCH_HALF_LENGTH - RADIUS;
        gameBall.velocity.z = -SIDE_E * gameBall.velocity.z;
      }
    } else if (b.z - RADIUS < -PITCH_HALF_LENGTH) {
      if (inMouth) {
        if (!gameGoal) scoreGoal(0);
      } else {
        b.z = -PITCH_HALF_LENGTH + RADIUS;
        gameBall.velocity.z = -SIDE_E * gameBall.velocity.z;
      }
    } else if (b.x + RADIUS <= -PITCH_HALF_WIDTH) {
      b.x = -PITCH_HALF_WIDTH + RADIUS;
      gameBall.velocity.x = -SIDE_E * gameBall.velocity.x;
    } else if (b.x - RADIUS >= PITCH_HALF_WIDTH) {
      b.x = PITCH_HALF_WIDTH - RADIUS;
      gameBall.velocity.x = -SIDE_E * gameBall.velocity.x;
    }

    // Rolling without slipping on the ground; in the air the spin only decays.
    const av = gameBall.angularVelocity;
    const onGround = b.y <= RADIUS + 0.01;
    if (onGround) {
      av.x = gameBall.velocity.z / RADIUS;
      av.z = -gameBall.velocity.x / RADIUS;
    }
    const damping = Math.exp(-0.14 * 0.016);
    av.y *= damping;
    if (!onGround) {
      av.x *= damping;
      av.z *= damping;
    }
    integrateBallOrientation(gameBall.orientation, av, 0.016);

    io.emit('tick', publicRoster(), gameBall);
  }

  // ---------- Lobby & 1v1 matches ----------
  // Only the two invited players are seated in the arena; other connections spectate.
  const lobbyUsers = new Map(); // socketId -> { name, userId }
  const pendingInvites = new Map(); // matchId -> { fromId, toId }
  let activeMatch = null; // { id, lobbyIds, seats: [{ index, name, token, socketId }] }

  function findSeatByToken(token) {
    if (!activeMatch || typeof token !== 'string' || !token) return null;
    return activeMatch.seats.find((s) => s.token === token) || null;
  }

  // One entry per account: the same user can hold several sockets (tabs, reconnects).
  function lobbySnapshot() {
    const busy = new Set(activeMatch ? activeMatch.lobbyIds : []);
    const byUser = new Map();
    for (const [id, u] of lobbyUsers) {
      const key = u.userId || id;
      const entry = byUser.get(key);
      const isBusy = busy.has(id);
      if (!entry) {
        byUser.set(key, { id, name: u.name, busy: isBusy });
      } else if (isBusy) {
        entry.busy = true;
      }
    }
    return Array.from(byUser.values());
  }

  function broadcastLobby() {
    io.emit('lobby_users', lobbySnapshot());
  }

  function endMatch(reason) {
    if (!activeMatch) return;
    const match = activeMatch;
    activeMatch = null;
    for (const seat of match.seats) {
      if (seat.socketId) {
        gameTeams[seat.index].delete(seat.socketId);
        releaseControl(seat.socketId);
      }
    }
    resetRosterPositions(rosterBodies);
    resetGameBall();
    gameScore[0] = 0;
    gameScore[1] = 0;
    io.emit('match_ended', { matchId: match.id, reason });
    broadcastLobby();
  }

  // Every connection (signed in or anonymous) gets the arena and lobby events; the lobby itself checks the token.
  function handleSocket(socket) {
    // Live Game Chat broadcast
    socket.on('game_chat_message', (data) => {
      const username = (data && data.username) ? data.username : 'Oyuncu';
      const text = (data && data.text) ? data.text : '';
      if (!text) return;
      socket.broadcast.emit('game_chat_message', { username, text });
    });

    // Only invited players holding a valid match token are seated; everyone else spectates (team -1).
    const seat = findSeatByToken(socket.handshake.query.matchToken);
    const team = seat ? seat.index : -1;

    if (seat) {
      seat.socketId = socket.id;
      gameTeams[team].add(socket.id);
      assignControl(socket.id, team, seat.name || 'Oyuncu', Date.now());
    }

    socket.emit('start', { id: socket.id, players: publicRoster(), team, score: gameScore, controlKey: bodyOf(socket.id)?.key ?? null });

    // Game PeerJS Voice Chat Registration
    socket.on('peer_register', ({ peerId, username, roomId } = {}) => {
      socket.gamePeerId = peerId;
      socket.gameRoomId = roomId || 'saha-1';

      socket.join(`game-${socket.gameRoomId}`);

      const roomSockets = io.sockets.adapter.rooms.get(`game-${socket.gameRoomId}`);
      const existingPeers = [];
      if (roomSockets) {
        roomSockets.forEach(sId => {
          const s = io.sockets.sockets.get(sId);
          if (s && s.gamePeerId && s.id !== socket.id) {
            existingPeers.push({ peerId: s.gamePeerId, socketId: s.id });
          }
        });
      }

      socket.emit('game_peer_list', existingPeers);
      socket.to(`game-${socket.gameRoomId}`).emit('game_peer_joined', { peerId, socketId: socket.id });
    });

    socket.on('set username', (username) => {
      const p = bodyOf(socket.id);
      if (p) {
        p.username = username || 'Oyuncu';
      }
    });

    socket.on('speaking', (isSpeaking) => {
      const p = bodyOf(socket.id);
      if (p) {
        p.isSpeaking = isSpeaking;
        io.emit('speaking_update', { id: p.key, isSpeaking });
      }
    });

    socket.on('input down', (input) => {
      const p = bodyOf(socket.id);
      if (p) p.input.add(input);
    });

    socket.on('input up', (input) => {
      const p = bodyOf(socket.id);
      if (p) p.input.delete(input);
    });

    socket.on('set looking', (vector) => {
      const p = bodyOf(socket.id);
      if (p) p.looking = vector;
    });

    socket.on('jump', () => {
      const p = bodyOf(socket.id);
      if (p && p.position.y === 0) {
        p.velocity.y = 5;
      }
    });

    socket.on('switch_player', () => {
      const current = bodyOf(socket.id);
      if (!current || !activeMatch) return;
      const ordered = fieldBodies(rosterBodies, current.team)
        .sort((a, b) => distXZ(a.position, gameBall.position) - distXZ(b.position, gameBall.position));
      const idx = ordered.indexOf(current);
      const next = ordered.find((b, i) => i !== idx && !b.controlledBy && (idx < 0 || i > idx)) ||
                   ordered.find((b) => b !== current && !b.controlledBy);
      if (next) switchControl(socket.id, current, next, Date.now());
    });

    socket.on('kick_action', (data = {}) => {
      const p = bodyOf(socket.id);
      if (p && isCloseToBall(p)) {
        performKick(p, data);
      }
    });

    // Markaj: the controlled player tackles the ball carrier when standing close enough.
    socket.on('tackle', () => {
      const defender = bodyOf(socket.id);
      if (!defender || !activeMatch) return;
      const now = Date.now();
      const carrier = lastTouch ? gamePlayers[lastTouch.key] : null;
      if (!carrier || carrier.team === defender.team || now - lastTouch.time > 1500) return;
      if (now < tackleCooldown[defender.team]) return;
      tackleCooldown[defender.team] = now + 800;
      resolveTackle(defender, carrier);
    });

    socket.on('shoot_hit', (targetId) => {
      // Legacy health hook kept for older clients; targets are roster body keys.
      const target = gamePlayers[targetId];
      const shooter = bodyOf(socket.id);
      if (target && shooter && shooter.position.z <= -50 && target.position.z <= -50) {
        target.health = Math.max(0, (target.health || 100) - 4);
        if (target.health === 0) {
          target.health = 100;
          target.position.x = 0;
          target.position.y = 0;
          target.position.z = -100;
        }
        io.emit('health_update', { id: targetId, health: target.health });
      }
    });

    socket.on('disconnect', () => {
      // 3D Game disconnect cleanup
      if (gameTeams[team]) gameTeams[team].delete(socket.id);
      releaseControl(socket.id);
      if (activeMatch && activeMatch.seats.some((s) => s.socketId === socket.id)) {
        endMatch('player_left');
      }

      // Lobby cleanup
      lobbyUsers.delete(socket.id);
      for (const [matchId, invite] of pendingInvites) {
        if (invite.fromId === socket.id || invite.toId === socket.id) {
          pendingInvites.delete(matchId);
          const otherId = invite.fromId === socket.id ? invite.toId : invite.fromId;
          io.to(otherId).emit('invite_cancelled', { matchId });
        }
      }
      broadcastLobby();
    });

    // --- LOBBY EVENTS ---
    socket.on('lobby_join', ({ token } = {}) => {
      // The lobby name is the account's display name, taken from the verified token and database (not client input).
      const payload = tokenPayload(token);
      let name = 'Oyuncu';
      if (payload) {
        const row = db.prepare('SELECT display_name FROM users WHERE id = ?').get(String(payload.sub));
        name = (row && row.display_name) || payload.name || name;
      }
      const cleanName = String(name).slice(0, 40);
      // The socket may have disconnected while the lookup was pending; don't re-add it.
      if (!socket.connected) return;
      lobbyUsers.set(socket.id, { name: cleanName, userId: payload ? String(payload.sub) : null });
      broadcastLobby();
    });

    socket.on('lobby_invite', (targetId) => {
      const from = lobbyUsers.get(socket.id);
      if (!from || !lobbyUsers.has(targetId) || targetId === socket.id) return;
      if (activeMatch) return socket.emit('lobby_error', 'Bir maç zaten sürüyor.');
      for (const invite of pendingInvites.values()) {
        if ([invite.fromId, invite.toId].includes(socket.id) || [invite.fromId, invite.toId].includes(targetId)) {
          return socket.emit('lobby_error', 'Bu oyuncu zaten bir davete cevap bekliyor.');
        }
      }
      const matchId = uuidv4();
      pendingInvites.set(matchId, { fromId: socket.id, toId: targetId });
      io.to(targetId).emit('invite_received', { matchId, fromId: socket.id, fromName: from.name });
    });

    // --- LOBBY CHAT (end-to-end encrypted: the server relays ciphertext only) ---
    let lastChatAt = 0;

    socket.on('chat_join', ({ token } = {}) => {
      if (!tokenPayload(token)) return;
      socket.join(CHAT_ROOM);
      // The passphrase is sent to signed-in lobby members only; users never type it.
      socket.emit('chat_ready', { passphrase: CHAT_PASSPHRASE });
    });

    socket.on('chat_send', (ciphertext) => {
      if (!socket.rooms.has(CHAT_ROOM)) return;
      if (typeof ciphertext !== 'string' || !ciphertext || ciphertext.length > CHAT_MAX_LENGTH) return;
      const now = Date.now();
      if (now - lastChatAt < CHAT_MIN_INTERVAL_MS) return;
      lastChatAt = now;
      socket.to(CHAT_ROOM).emit('chat_message', { ciphertext, at: now });
    });

    socket.on('match_respond', ({ matchId, accept } = {}) => {
      const invite = pendingInvites.get(matchId);
      if (!invite || invite.toId !== socket.id) return;
      pendingInvites.delete(matchId);

      const fromSocket = io.sockets.sockets.get(invite.fromId);
      if (!accept || !fromSocket || activeMatch) {
        io.to(invite.fromId).emit('invite_declined', { matchId });
        return;
      }

      const host = lobbyUsers.get(invite.fromId);
      const guest = lobbyUsers.get(invite.toId);
      activeMatch = {
        id: matchId,
        lobbyIds: [invite.fromId, invite.toId],
        seats: [
          { index: 0, name: host.name, token: uuidv4(), socketId: null },
          { index: 1, name: guest.name, token: uuidv4(), socketId: null },
        ],
      };
      resetRosterPositions(rosterBodies);
      resetGameBall();
      for (const s of activeMatch.seats) {
        io.to(s.index === 0 ? invite.fromId : invite.toId).emit('match_start', {
          matchId,
          url: `/game/?matchToken=${s.token}`,
        });
      }
      broadcastLobby();

      // If either player never opens the arena, free the slot.
      setTimeout(() => {
        if (activeMatch && activeMatch.id === matchId && activeMatch.seats.some((s) => !s.socketId)) {
          endMatch('timeout');
        }
      }, MATCH_START_TIMEOUT_MS);
    });
  }

  // Runs the physics loop; call once at startup.
  startGameEngine();
  setInterval(updateGamePhysics, 16);

  function startGameEngine() {
    resetGameBall();
  }

  return { handleSocket };
}
