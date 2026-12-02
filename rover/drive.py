import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable, Optional

WATCHDOG_TIMEOUT_SECONDS = 0.5
# Serial samples the targets at 20 Hz. Hold zero through two nominal samples.
JOYSTICK_REVERSAL_HOLD_SECONDS = 0.1
MIN_PWM = 70
MAX_TRIM_PERCENT = 15
MOTOR_CALIBRATION_PATH = Path(__file__).resolve().parents[1] / "motor_calibration.json"


def _validate_motor_trim(value) -> int:
    if (
        type(value) not in (int, float)
        or not -MAX_TRIM_PERCENT <= value <= MAX_TRIM_PERCENT
        or int(value) != value
    ):
        raise ValueError(
            f"Trim must be a whole percent from -{MAX_TRIM_PERCENT} to +{MAX_TRIM_PERCENT}."
        )
    return int(value)


def _load_motor_trim() -> int:
    try:
        with MOTOR_CALIBRATION_PATH.open(encoding="utf-8") as config_file:
            config = json.load(config_file)
        return _validate_motor_trim(config.get("trim_percent") if isinstance(config, dict) else None)
    except (OSError, ValueError, RecursionError):
        return 0


def save_motor_trim(value) -> None:
    """Persist an accepted trim without holding the drive state lock."""
    trim = _validate_motor_trim(value)
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=MOTOR_CALIBRATION_PATH.parent,
            prefix=".motor_calibration.",
            suffix=".tmp",
            delete=False,
        ) as config_file:
            temporary_path = Path(config_file.name)
            json.dump({"trim_percent": trim}, config_file)
            config_file.write("\n")
            config_file.flush()
            os.fsync(config_file.fileno())
        os.replace(temporary_path, MOTOR_CALIBRATION_PATH)
        temporary_path = None
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


_lock = threading.Lock()
_motor_trim = _load_motor_trim()
_state = {
    "left": 0,
    "right": 0,
    "trim_limited": False,
    "time": time.monotonic(),
    "revision": 0,
}
_last_track_direction = {"left": 0, "right": 0}
_track_zero_since = {"left": 0.0, "right": 0.0}
_status_callback: Optional[Callable[[dict], None]] = None
_watchdog_started = False


def _clamp_speed(value: int) -> int:
    return max(-255, min(255, int(value)))


def _trim_pwm(value: int, reduction_percent: int) -> tuple[int, bool]:
    if value == 0:
        return 0, False

    magnitude = abs(value)
    scaled = magnitude * (100 - reduction_percent)
    rounded = (scaled + 50) // 100
    # Keep an already sub-floor command at its original magnitude.
    floor = min(magnitude, MIN_PWM)
    trimmed = max(floor, rounded)
    return trimmed if value > 0 else -trimmed, rounded < floor


def get_motor_trim() -> int:
    with _lock:
        return _motor_trim


def set_motor_trim_if_stopped(value) -> bool:
    """Apply a validated trim only when both current targets are zero."""
    global _motor_trim
    trim = _validate_motor_trim(value)
    with _lock:
        if _state["left"] != 0 or _state["right"] != 0:
            return False
        _motor_trim = trim
        return True


def _status_from_state(now: Optional[float] = None) -> dict:
    if now is None:
        now = time.monotonic()

    return {
        "left": _state["left"],
        "right": _state["right"],
        "trim_limited": _state["trim_limited"],
        "last_command_age": max(0.0, now - _state["time"]),
        "revision": _state["revision"],
    }


def get_drive_status() -> dict:
    with _lock:
        return _status_from_state()


def get_last_drive() -> dict:
    status = get_drive_status()
    return {
        "left": status["left"],
        "right": status["right"],
        "time": time.time() - status["last_command_age"],
    }


def set_status_callback(callback: Callable[[dict], None]) -> None:
    global _status_callback
    _status_callback = callback


def _emit_status(status: dict) -> None:
    if _status_callback is not None:
        _status_callback(status)


def _hold_track_reversal(track: str, target: int, now: float) -> int:
    if target * _last_track_direction[track] >= 0:
        return target
    if _state[track] != 0 or now - _track_zero_since[track] < JOYSTICK_REVERSAL_HOLD_SECONDS:
        return 0
    return target


def _set_track_target(track: str, target: int, now: float) -> None:
    if target:
        _last_track_direction[track] = 1 if target > 0 else -1
    elif _state[track] != 0:
        _track_zero_since[track] = now
    _state[track] = target


def _set_drive(left: int, right: int, *, notify: bool, hold_reversal: bool = False) -> dict:
    left = _clamp_speed(left)
    right = _clamp_speed(right)

    with _lock:
        now = time.monotonic()
        if hold_reversal:
            left = _hold_track_reversal("left", left, now)
            right = _hold_track_reversal("right", right, now)

        trim_limited = False
        if _motor_trim > 0:
            right, trim_limited = _trim_pwm(right, _motor_trim)
        elif _motor_trim < 0:
            left, trim_limited = _trim_pwm(left, -_motor_trim)

        changed = _state["left"] != left or _state["right"] != right
        _set_track_target("left", left, now)
        _set_track_target("right", right, now)
        _state["trim_limited"] = trim_limited
        _state["time"] = now
        _state["revision"] += 1
        status = _status_from_state(now)

    if changed:
        print(f"[drive] DRIVE {left} {right}")

    if notify:
        _emit_status(status)
    return status


def drive(left: int, right: int, *, notify: bool = True, hold_reversal: bool = False) -> dict:
    return _set_drive(left, right, notify=notify, hold_reversal=hold_reversal)


def stop(*, notify: bool = True) -> dict:
    return _set_drive(0, 0, notify=notify)


def start_watchdog(start_background_task=None, sleep_func=None) -> None:
    global _watchdog_started

    if sleep_func is None:
        sleep_func = time.sleep

    with _lock:
        if _watchdog_started:
            return
        _watchdog_started = True

    def watchdog_loop():
        while True:
            sleep_func(WATCHDOG_TIMEOUT_SECONDS / 2)
            status_to_emit = None

            with _lock:
                now = time.monotonic()
                moving = _state["left"] != 0 or _state["right"] != 0
                expired = now - _state["time"] > WATCHDOG_TIMEOUT_SECONDS

                if moving and expired:
                    _set_track_target("left", 0, now)
                    _set_track_target("right", 0, now)
                    _state["trim_limited"] = False
                    _state["time"] = now
                    _state["revision"] += 1
                    status_to_emit = _status_from_state(now)

            if status_to_emit is not None:
                print("[drive] DRIVE 0 0")
                _emit_status(status_to_emit)

    if start_background_task is not None:
        start_background_task(watchdog_loop)
    else:
        thread = threading.Thread(target=watchdog_loop, daemon=True)
        thread.start()
