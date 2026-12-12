// Team roster, formation and AI decisions for the 3D football match.
// Coordinates follow app.js: x = width, z = length (goals at z = ±PITCH_HALF_LENGTH), y = height.
// Team 0 attacks toward -z (its goal is at +z); team 1 attacks toward +z.

const PITCH_HALF_LENGTH = 55;
const PITCH_HALF_WIDTH = 36;
const GOAL_HALF_WIDTH = 3.75;

const TEAM_KITS = ["#ff0022", "#0044ff"];
const KEEPER_KIT = "#22ff55";

// Distance from the team's own goal line along its attacking direction, and lateral lane.
const FORMATION = [
  { role: "gk", depth: 3, lane: 0 },
  { role: "def", depth: 20, lane: -12 },
  { role: "def", depth: 20, lane: 12 },
  { role: "mid", depth: 40, lane: -16 },
  { role: "mid", depth: 40, lane: 16 },
  { role: "att", depth: 58, lane: -6 },
  { role: "att", depth: 58, lane: 6 },
];

const ROLE_NAMES = { gk: "Kaleci", def: "Defans", mid: "Orta", att: "Hücum" };

function attackSign(team) {
  return team === 0 ? -1 : 1;
}

function ownGoalZ(team) {
  return -attackSign(team) * PITCH_HALF_LENGTH;
}

function oppGoalZ(team) {
  return -ownGoalZ(team);
}

// Progress toward the attacked goal: larger means closer to the opponent's goal.
function progressOf(team, z) {
  return attackSign(team) * z;
}

function yawQuaternion(dx, dz) {
  // Default facing is -z; rotate about y so that -z maps onto (dx, dz).
  const yaw = Math.atan2(-dx, -dz);
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}

function createRoster() {
  const bodies = [];
  for (let team = 0; team < 2; team++) {
    const sign = attackSign(team);
    FORMATION.forEach((slot, index) => {
      const home = { x: slot.lane, z: ownGoalZ(team) + sign * slot.depth };
      const isKeeper = slot.role === "gk";
      bodies.push({
        key: `t${team}-${index}`,
        team,
        index,
        role: slot.role,
        isKeeper,
        username: isKeeper ? `Kaleci ${team + 1}` : `${ROLE_NAMES[slot.role]} ${index}`,
        kit: isKeeper ? KEEPER_KIT : TEAM_KITS[team],
        home,
        position: { x: home.x, y: 0, z: home.z },
        velocity: { x: 0, y: 0, z: 0 },
        looking: yawQuaternion(0, sign),
        input: new Set(),
        controlledBy: null,
        sprinting: false,
        isSpeaking: false,
        nextActionAt: 0,
        lastSwitchAt: 0,
      });
    });
  }
  return bodies;
}

function resetRosterPositions(bodies) {
  bodies.forEach((b) => {
    b.position = { x: b.home.x, y: 0, z: b.home.z };
    b.velocity = { x: 0, y: 0, z: 0 };
    b.looking = yawQuaternion(0, attackSign(b.team));
    b.nextActionAt = 0;
  });
}

function fieldBodies(bodies, team) {
  return bodies.filter((b) => b.team === team && !b.isKeeper);
}

function distXZ(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

// Team-aware offside test: the receiver must be level with or behind the second-last opponent
// (keeper included), and behind the passer's position at the moment of the pass.
function isOffside(receiver, passerZ, bodies) {
  const team = receiver.team;
  const opponents = bodies.filter((b) => b.team !== team).map((b) => progressOf(team, b.position.z)).sort((a, b) => b - a);
  if (opponents.length < 2) return false;
  const recv = progressOf(team, receiver.position.z);
  const defenderLine = opponents[1];
  return recv > defenderLine && recv > progressOf(team, passerZ);
}

// Half-width of the goal mouth, used to pick a shot target.
function shotTarget(team, rand = Math.random) {
  return { x: (rand() * 2 - 1) * (GOAL_HALF_WIDTH - 0.6), z: oppGoalZ(team) };
}

// Formation target shifted toward the ball so that the shape follows play.
function formationTarget(body, ball) {
  const shift = body.role === "att" ? 0.35 : body.role === "mid" ? 0.25 : 0.15;
  const z = body.home.z + (ball.z - body.home.z) * shift;
  const x = Math.max(-PITCH_HALF_WIDTH + 3, Math.min(PITCH_HALF_WIDTH - 3, body.home.x + ball.x * shift * 0.5));
  const lim = PITCH_HALF_LENGTH - 2;
  return { x, z: Math.max(-lim, Math.min(lim, z)) };
}

// Keeper stays in its box. When a shot is coming at its goal it predicts where the ball crosses the goal line
// and dives toward that spot (clamped inside the posts, so it covers the near corner).
function keeperTarget(body, ball, ballVel) {
  const goalZ = ownGoalZ(body.team);
  const inward = -attackSign(body.team) * 2.5;
  const incoming = ballVel && (goalZ - ball.z) * ballVel.z > 0 && Math.abs(ballVel.z) > 4;
  if (incoming) {
    const t = (goalZ - ball.z) / ballVel.z;
    if (t > 0 && t < 1.5) {
      const hitX = ball.x + ballVel.x * t;
      const x = Math.max(-GOAL_HALF_WIDTH + 0.4, Math.min(GOAL_HALF_WIDTH - 0.4, hitX));
      return { x, z: goalZ + inward, diving: true };
    }
  }
  const x = Math.max(-GOAL_HALF_WIDTH + 0.4, Math.min(GOAL_HALF_WIDTH - 0.4, ball.x * 0.6));
  return { x, z: goalZ + inward, diving: false };
}

// Decides where each AI body should walk this tick, and whether it is the team's chaser.
// Returns { chaser: Map(team -> key), moves: Map(key -> {x,z,speed}) }.
function planMovement(bodies, ball, ballVel) {
  const moves = new Map();
  const chasers = new Map();

  for (let team = 0; team < 2; team++) {
    const aiField = fieldBodies(bodies, team).filter((b) => !b.controlledBy);
    let chaser = null;
    let best = Infinity;
    aiField.forEach((b) => {
      const d = distXZ(b.position, ball);
      if (d < best) {
        best = d;
        chaser = b;
      }
    });
    if (chaser) chasers.set(team, chaser.key);

    bodies.forEach((b) => {
      if (b.team !== team || b.controlledBy) return;
      if (b.isKeeper) {
        const kt = keeperTarget(b, ball, ballVel);
        moves.set(b.key, { x: kt.x, z: kt.z, diving: kt.diving, speed: kt.diving ? 12 : 6 });
        return;
      }
      if (chaser && b.key === chaser.key) {
        moves.set(b.key, { x: ball.x, z: ball.z, speed: 8.2 });
        return;
      }
      moves.set(b.key, { ...formationTarget(b, ball), speed: 5.2 });
    });
  }
  return { chasers, moves };
}

// Chooses the best action for a body that is close to the ball.
// Returns null, or { kind: 'shoot' | 'pass' | 'dribble', target: {x,z}, power, receiver? }.
function decideAction(body, ball, bodies, now) {
  if (now < body.nextActionAt) return null;
  const team = body.team;
  const goalZ = oppGoalZ(team);
  const distToGoal = Math.abs(goalZ - ball.z);

  if (distToGoal < 24 && Math.abs(ball.x) < 22) {
    return { kind: "shoot", target: shotTarget(team), power: 0.85 };
  }

  let receiver = null;
  let bestProgress = progressOf(team, ball.z) + 6;
  bodies.forEach((t) => {
    if (t.team !== team || t.key === body.key || t.isKeeper) return;
    if (distXZ(t.position, ball) > 34) return;
    const p = progressOf(team, t.position.z);
    if (p <= bestProgress) return;
    // Skip receivers that an opponent is already marking closely.
    const marked = bodies.some((o) => o.team !== team && distXZ(o.position, t.position) < 3);
    if (marked) return;
    if (isOffside(t, ball.z, bodies)) return;
    bestProgress = p;
    receiver = t;
  });
  if (receiver && Math.random() < 0.7) {
    return { kind: "pass", target: { x: receiver.position.x, z: receiver.position.z }, power: 0.6, receiver };
  }

  return { kind: "dribble", target: { x: ball.x * 0.5, z: goalZ }, power: 0.25 };
}

module.exports = {
  PITCH_HALF_LENGTH,
  PITCH_HALF_WIDTH,
  GOAL_HALF_WIDTH,
  KEEPER_KIT,
  TEAM_KITS,
  attackSign,
  ownGoalZ,
  oppGoalZ,
  progressOf,
  yawQuaternion,
  createRoster,
  resetRosterPositions,
  fieldBodies,
  isOffside,
  planMovement,
  decideAction,
  distXZ,
};
