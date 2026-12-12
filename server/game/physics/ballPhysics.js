// Port of League-Soccer src/onthepitch/ballphysics.cpp (ApplyBallMotionForces).
// Units and constants match the C++ defaults in ballphysics.hpp.

const DEFAULT_CONFIG = Object.freeze({
  ballRadius: 0.11,
  bounce: 0.64,
  linearBounce: 0.05,
  drag: 0.017,
  friction: 0.06,
  linearFriction: 1.55,
  gravity: -9.81,
  grassHeight: 0.025,
  wind: Object.freeze({ x: 0, y: 0, z: 0 }),
  wetness: 0,
});

const EPSILON = 0.000001;

function clamp(value, min, max) {
  if (min > value) return min;
  if (max < value) return max;
  return value;
}

function normalizedClamp(value, min, max) {
  return (clamp(value, min, max) - min) / (max - min);
}

function length(v) {
  const len = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  return len < EPSILON ? 0 : len;
}

// Mirrors Vector3::Normalize(ifNull) with a zero fallback.
function normalized(v) {
  if (Math.abs(v.x) < EPSILON && Math.abs(v.y) < EPSILON && Math.abs(v.z) < EPSILON) {
    return { x: 0, y: 0, z: 0 };
  }
  const f = 1 / Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
  return { x: v.x * f, y: v.y * f, z: v.z * f };
}

// Advances the ball's momentum and position by one step. Mutates `state`.
// Returns { frictionFactor, grassInfluenceBias } as the C++ version does.
function applyBallMotionForces(state, config, timeStep_s) {
  const c = { ...DEFAULT_CONFIG, ...config };
  const { position, momentum } = state;
  const interaction = { frictionFactor: 0, grassInfluenceBias: 0 };

  momentum.z += c.gravity * timeStep_s;

  const momentumVelo = length(momentum);
  const momentumVeloDragged = momentumVelo - c.drag * momentumVelo * momentumVelo * timeStep_s;
  const dir = normalized(momentum);
  momentum.x = dir.x * momentumVeloDragged;
  momentum.y = dir.y * momentumVeloDragged;
  momentum.z = dir.z * momentumVeloDragged;

  const ballBottom = position.z - c.ballRadius;
  interaction.grassInfluenceBias = Math.pow(
    clamp(1 - ballBottom / c.grassHeight, 0, 1),
    0.7
  );

  // Wind only affects the airborne ball; grounded balls are shielded by the grass.
  const airborneFactor = 1 - interaction.grassInfluenceBias;
  momentum.x += c.wind.x * airborneFactor * timeStep_s;
  momentum.y += c.wind.y * airborneFactor * timeStep_s;
  momentum.z += c.wind.z * airborneFactor * timeStep_s;

  if (position.z < c.ballRadius) {
    if (momentum.z < 0) {
      interaction.frictionFactor = normalizedClamp(-momentum.z - 0.5, 0, 12);
      momentum.z = -momentum.z * c.bounce;
      momentum.z = Math.max(momentum.z - c.linearBounce, 0);
    }
    position.z = c.ballRadius;
  }

  if (position.z < c.ballRadius + c.grassHeight) {
    const wetnessFrictionScale = 1 - clamp(c.wetness, 0, 1) * 0.5;
    const adaptedFriction = c.friction * interaction.grassInfluenceBias * wetnessFrictionScale;
    const xy = normalized({ x: momentum.x, y: momentum.y, z: 0 });
    const velo = Math.hypot(momentum.x, momentum.y);

    let newVelo = velo - adaptedFriction * velo * velo * timeStep_s;
    newVelo = clamp(
      newVelo -
        c.linearFriction * interaction.grassInfluenceBias * wetnessFrictionScale * timeStep_s,
      0,
      100000
    );

    momentum.x = xy.x * newVelo;
    momentum.y = xy.y * newVelo;
  }

  return interaction;
}

module.exports = { DEFAULT_CONFIG, applyBallMotionForces };
