(() => {
  "use strict";

  const DEADZONE_RADIUS = 0.10;
  const STEERING_BOOST = 30;
  const DIAGONAL_ANGLE = 45;
  const REVERSAL_ANGLE = 75;
  const HORIZONTAL_ANGLE = 90;
  const TRACK_STOP_ANGLE = 1;
  const TRACK_RESTART_ANGLE = 2;
  const LOW = { forward: 120, reverse: 110, ceiling: 150, pivot: 100 };
  const HIGH = { forward: 180, reverse: 160, ceiling: 210, pivot: 120 };

  function smoothstep(fraction) {
    return fraction * fraction * (3 - 2 * fraction);
  }

  function createSteering(minPwm) {
    let left = 0;
    let right = 0;

    function reset() {
      left = 0;
      right = 0;
    }

    function innerTrack(reference, outer, theta, longitudinalSign, previous) {
      const ratio = theta <= REVERSAL_ANGLE
        ? Math.cos(Math.PI / 2 * theta / REVERSAL_ANGLE)
        : -Math.sin(Math.PI / 2 * (theta - REVERSAL_ANGLE) / (HORIZONTAL_ANGLE - REVERSAL_ANGLE));
      const direction = longitudinalSign * Math.sign(ratio);
      const threshold = direction === Math.sign(previous) ? TRACK_STOP_ANGLE : TRACK_RESTART_ANGLE;
      if (Math.abs(theta - REVERSAL_ANGLE) <= threshold) return 0;

      // Cap the inner track at the unboosted reference, even when the ratio is near one.
      const magnitude = Math.min(reference, outer * Math.abs(ratio));
      return direction * Math.max(minPwm, Math.round(magnitude));
    }

    // x is positive rightward, y is positive forward. One unit is full knob travel.
    function sample(x, y, gear) {
      const radius = Math.hypot(x, y);
      if (!Number.isFinite(radius) || radius <= DEADZONE_RADIUS + Number.EPSILON) {
        reset();
        return { left, right };
      }

      const u = (Math.min(radius, 1) - DEADZONE_RADIUS) / (1 - DEADZONE_RADIUS);
      const response = u * u;
      const boostResponse = 1 - (1 - u) ** 2;
      const theta = Math.atan2(Math.abs(x), Math.abs(y)) * 180 / Math.PI;
      const limits = gear === "high" ? HIGH : LOW;
      const forward = y >= 0;
      const longitudinalSign = forward ? 1 : -1;
      const straightLimit = forward ? limits.forward : limits.reverse;
      const pivotBlend = smoothstep(Math.max(0, theta - DIAGONAL_ANGLE) / DIAGONAL_ANGLE);
      const directionLimit = straightLimit + (limits.pivot - straightLimit) * pivotBlend;
      const reference = minPwm + (directionLimit - minPwm) * response;
      const boostBlend = smoothstep(Math.min(theta, HORIZONTAL_ANGLE - theta) / DIAGONAL_ANGLE);
      const outer = Math.min(limits.ceiling, straightLimit + STEERING_BOOST,
        reference + STEERING_BOOST * boostBlend * boostResponse);
      const outerPwm = longitudinalSign * Math.round(outer);

      // In reverse the outer track swaps sides to keep the requested heading rotation.
      if ((x >= 0) === forward) {
        right = innerTrack(reference, outer, theta, longitudinalSign, right);
        left = outerPwm;
      } else {
        left = innerTrack(reference, outer, theta, longitudinalSign, left);
        right = outerPwm;
      }
      return { left, right };
    }

    return { reset, sample };
  }

  const steering = { DEADZONE_RADIUS, createSteering };
  if (typeof module === "object" && module.exports) {
    module.exports = steering;
  } else {
    window.KittyRoverJoystick = steering;
  }
})();
