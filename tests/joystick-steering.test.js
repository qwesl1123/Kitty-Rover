"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { DEADZONE_RADIUS, createSteering } = require("../static/js/joystick-steering.js");

const MIN_PWM = 70;

function atAngle(angle, radius = 1, gear = "low", steering = createSteering(MIN_PWM)) {
  const radians = angle * Math.PI / 180;
  return steering.sample(radius * Math.sin(radians), radius * Math.cos(radians), gear);
}

test("cardinal commands use the independent low and high joystick gear limits", () => {
  assert.deepEqual(atAngle(0), { left: 120, right: 120 });
  assert.deepEqual(atAngle(90), { left: 100, right: -100 });
  assert.deepEqual(atAngle(180), { left: -110, right: -110 });
  assert.deepEqual(atAngle(270), { left: -100, right: 100 });
  assert.deepEqual(atAngle(0, 1, "high"), { left: 180, right: 180 });
  assert.deepEqual(atAngle(90, 1, "high"), { left: 120, right: -120 });
  assert.deepEqual(atAngle(180, 1, "high"), { left: -160, right: -160 });
  assert.deepEqual(atAngle(270, 1, "high"), { left: -120, right: 120 });
});

test("diagonal boost uses 30 PWM at full travel and preserves the travel direction of both tracks", () => {
  assert.deepEqual(atAngle(45), { left: 150, right: 88 });
  assert.deepEqual(atAngle(-45), { left: 88, right: 150 });
  assert.deepEqual(atAngle(135), { left: -82, right: -140 });
  assert.deepEqual(atAngle(-135), { left: -140, right: -82 });
  assert.deepEqual(atAngle(45, 1, "high"), { left: 210, right: 123 });
  assert.deepEqual(atAngle(135, 1, "high"), { left: -112, right: -190 });
});

test("radial center stops exactly, and straight and pivot PWM stay quadratic", () => {
  const steering = createSteering(MIN_PWM);
  assert.deepEqual(steering.sample(0, 1, "low"), { left: 120, right: 120 });
  assert.deepEqual(steering.sample(0, 0, "low"), { left: 0, right: 0 });
  assert.deepEqual(atAngle(30, DEADZONE_RADIUS, "high", steering), { left: 0, right: 0 });
  assert.deepEqual(steering.sample(NaN, 1, "low"), { left: 0, right: 0 });
  assert.deepEqual(atAngle(0, 0.101), { left: 70, right: 70 });
  assert.deepEqual(atAngle(0, 0.325), { left: 73, right: 73 });
  assert.deepEqual(atAngle(0, 0.55), { left: 83, right: 83 });
  assert.deepEqual(atAngle(0, 0.55, "high"), { left: 98, right: 98 });
  assert.deepEqual(atAngle(180, 0.55), { left: -80, right: -80 });
  assert.deepEqual(atAngle(180, 0.55, "high"), { left: -93, right: -93 });
  assert.deepEqual(atAngle(90, 0.55), { left: 78, right: -78 });
  assert.deepEqual(atAngle(90, 0.55, "high"), { left: 83, right: -83 });
  assert.deepEqual(atAngle(45, 2), atAngle(45));
});

test("partial travel widens the track PWM difference compared with quadratic boost", () => {
  const cases = [
    // gear, angle, radius, previous targets, revised targets
    ["low", 30, 0.25, [72, 70], [78, 70]],
    ["low", 45, 0.25, [72, 70], [81, 70]],
    ["high", 45, 0.25, [74, 70], [82, 70]],
    ["low", 45, 0.55, [90, 70], [105, 70]],
    ["high", 45, 0.55, [105, 70], [120, 71]],
    ["low", 135, 0.55, [-70, -88], [-70, -103]],
    ["high", 135, 0.55, [-70, -100], [-70, -115]],
  ];
  for (const [gear, angle, radius, [previousLeft, previousRight], expected] of cases) {
    const { left, right } = atAngle(angle, radius, gear);
    const description = `${gear}, ${radius} radius, ${angle}°`;
    assert.deepEqual([left, right], expected, description);
    assert.ok(Math.abs(left - right) > Math.abs(previousLeft - previousRight), description);
  }
});

test("outer power rises to the diagonal and smoothly falls to the pivot", () => {
  let previous = atAngle(0).left;
  for (let angle = 1; angle <= 90; angle++) {
    const { left, right } = atAngle(angle);
    assert.ok(Math.abs(left - previous) <= 3, `outer track increment at ${angle}°`);
    assert.ok(angle <= 45 ? left >= previous : left <= previous, `outer track at ${angle}°`);
    assert.ok(right <= 120, `inner track boost at ${angle}°`);
    previous = left;
  }
  assert.ok(atAngle(60).right > 0);
  assert.equal(atAngle(75).right, 0);
  assert.ok(atAngle(82).right < 0);
  for (const gear of ["low", "high"]) {
    const pivot = atAngle(90, 1, gear);
    for (const angle of [89.9, 90.1, 449.9, 450.1]) {
      assert.deepEqual(atAngle(angle, 1, gear), pivot);
    }
  }
});

test("both sides of the inner reversal use narrower stop and wider restart thresholds", () => {
  for (const [direction, track] of [[1, "right"], [-1, "left"]]) {
    const steering = createSteering(MIN_PWM);
    const inner = (angle) => atAngle(direction * angle, 1, "low", steering)[track];
    assert.ok(inner(72.5) > 0);
    assert.ok(inner(73.5) > 0);
    assert.equal(inner(74.5), 0);
    assert.equal(inner(73.5), 0);
    assert.ok(inner(72.5) > 0);
    assert.equal(inner(75), 0);
    assert.equal(inner(76.5), 0);
    assert.ok(inner(77.5) < 0);
    assert.ok(inner(76.5) < 0);
    assert.equal(inner(75.5), 0);
    assert.equal(inner(76.5), 0);
    assert.ok(inner(77.5) < 0);
    steering.reset();
    assert.equal(inner(76.5), 0);
  }
  assert.equal(atAngle(105).left, 0);
  assert.equal(atAngle(255).right, 0);
});

test("radial sweeps at all 360 degrees are monotonic and preserve PWM bounds and mirroring", () => {
  for (const gear of ["low", "high"]) {
    for (let angle = 0; angle < 360; angle++) {
      const steering = createSteering(MIN_PWM);
      const mirroredSteering = createSteering(MIN_PWM);
      const reverse = angle > 90 && angle < 270;
      const ceiling = gear === "high" ? (reverse ? 190 : 210) : (reverse ? 140 : 150);
      let previousLeft = 0;
      let previousRight = 0;
      for (let percent = 0; percent <= 100; percent++) {
        const radius = percent / 100;
        const { left, right } = atAngle(angle, radius, gear, steering);
        const description = `${gear}, ${radius} radius, ${angle}°`;
        assert.deepEqual(atAngle(-angle, radius, gear, mirroredSteering), { left: right, right: left }, description);
        assert.ok(Math.abs(left) >= Math.abs(previousLeft), `left PWM decreased at ${description}`);
        assert.ok(Math.abs(right) >= Math.abs(previousRight), `right PWM decreased at ${description}`);
        previousLeft = left;
        previousRight = right;
        if (radius <= DEADZONE_RADIUS) {
          assert.deepEqual([left, right], [0, 0], description);
          continue;
        }
        assert.ok(left !== 0 || right !== 0, description);
        for (const pwm of [left, right]) {
          assert.ok(Number.isInteger(pwm), description);
          assert.ok(pwm === 0 || Math.abs(pwm) >= MIN_PWM, description);
          assert.ok(Math.abs(pwm) <= ceiling, description);
        }
        if (angle < 180) assert.ok(left >= right, description);
        if (angle > 180) assert.ok(right >= left, description);
      }
    }
  }
});
