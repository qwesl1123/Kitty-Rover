import contextlib
from concurrent.futures import ThreadPoolExecutor
import importlib
from itertools import count
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from types import ModuleType
import unittest
from unittest.mock import Mock, patch

from rover import drive


REPO_ROOT = Path(__file__).resolve().parents[1]


def load_test_app():
    """Load the real Flask handlers without starting the rover peripherals."""
    hardware = {
        "camera": ("camera", "back_camera"),
        "audio": ("mic_stream", "play_audio_file"),
        "webrtc_audio": ("close_audio_peer_sync", "get_audio_status", "handle_audio_offer_sync"),
        "webrtc_face_video": (
            "close_face_video_publisher_sync",
            "close_face_video_viewer_sync",
            "get_face_video_status",
            "handle_face_video_publish_offer_sync",
            "handle_face_video_view_offer_sync",
            "set_publisher_offline_callback",
        ),
        "serial_link": ("start",),
        "system_control": (
            "face_screen_start", "face_screen_stop", "get_system_status", "screen_off", "screen_on",
        ),
    }
    with contextlib.ExitStack() as stubs:
        rover = importlib.import_module("rover")
        for name, attributes in hardware.items():
            module = ModuleType(f"rover.{name}")
            for attribute in attributes:
                setattr(module, attribute, Mock())
            existing = sys.modules.get(module.__name__)
            if existing is None:
                stubs.callback(sys.modules.pop, module.__name__, None)
            else:
                stubs.callback(sys.modules.__setitem__, module.__name__, existing)
            sys.modules[module.__name__] = module
            stubs.enter_context(patch.object(rover, name, module, create=True))
        return importlib.import_module("app")


def pwm(status):
    return status["left"], status["right"]


def grant(client, event="control_claim"):
    client.emit(event)
    return next(packet["args"][0] for packet in client.get_received()
                if packet["name"] == "control_granted")


class DriveCalibrationTests(unittest.TestCase):
    def setUp(self):
        original_trim = drive.get_motor_trim()
        self.addCleanup(drive.set_motor_trim_if_stopped, original_trim)
        self.addCleanup(drive.stop, notify=False)
        self.set_trim(0)

    def set_trim(self, trim):
        drive.stop(notify=False)
        self.assertTrue(drive.set_motor_trim_if_stopped(trim))

    def assert_pwm(self, command, expected, limited=False):
        output = drive.drive(*command, notify=False)
        self.assertEqual(pwm(output), expected)
        self.assertEqual(output["trim_limited"], limited)
        self.assertEqual(pwm(drive.get_drive_status()), expected)

    def test_neutral_and_both_trim_directions(self):
        for trim, command, expected in (
            (0, (180, 180), (180, 180)),
            (5, (180, 180), (180, 171)),
            (5, (-160, -160), (-160, -152)),
            (5, (120, -120), (120, -114)),
            (-5, (180, 180), (171, 180)),
            (-5, (-160, -160), (-152, -160)),
            (-5, (-120, 120), (-114, 120)),
            (-15, (-255, 255), (-217, 255)),
            (15, (-999, 999), (-255, 217)),
            (0, (999, -999), (255, -255)),
        ):
            with self.subTest(trim=trim, command=command):
                self.set_trim(trim)
                self.assert_pwm(command, expected)

    def test_gear_floor_and_zero_preservation(self):
        self.set_trim(15)
        self.assert_pwm((180, 180), (180, 153))
        self.assert_pwm((80, 80), (80, 70), limited=True)
        self.assert_pwm((0, -70), (0, -70), limited=True)
        self.assert_pwm((0, -40), (0, -40), limited=True)
        self.assert_pwm((0, 1), (0, 1))
        self.assert_pwm((90, 0), (90, 0))
        self.assert_pwm((0, 0), (0, 0))
        self.set_trim(-15)
        self.assert_pwm((70, 0), (70, 0), limited=True)
        output = drive.stop(notify=False)
        self.assertEqual(pwm(output), (0, 0))
        self.assertFalse(output["trim_limited"])

    def test_invalid_trim_and_trim_while_running_leave_targets_unchanged(self):
        for invalid in (None, True, False, "5", [], {}, 5.5, 16, -16, 10 ** 1000,
                        float("inf"), float("-inf"), float("nan")):
            with self.subTest(value=invalid):
                with self.assertRaises(ValueError):
                    drive.set_motor_trim_if_stopped(invalid)
        self.assert_pwm((0, -150), (0, -150))
        age = drive.get_drive_status()["last_command_age"]
        self.assertFalse(drive.set_motor_trim_if_stopped(5))
        self.assertEqual(drive.get_motor_trim(), 0)
        self.assertEqual(pwm(drive.get_drive_status()), (0, -150))
        self.assertGreaterEqual(drive.get_drive_status()["last_command_age"], age)

    def test_corrupt_missing_or_invalid_files_fall_back_to_neutral(self):
        with tempfile.TemporaryDirectory(dir=REPO_ROOT) as directory:
            path = Path(directory) / "motor_calibration.json"
            with patch.object(drive, "MOTOR_CALIBRATION_PATH", path):
                self.assertEqual(drive._load_motor_trim(), 0)
                for invalid in ("{", "null", "[]", "{}", '{"trim_percent":true}',
                                '{"trim_percent":NaN}', '{"trim_percent":16}', '{"trim_percent":2.5}'):
                    with self.subTest(config=invalid):
                        path.write_text(invalid, encoding="utf-8")
                        self.assertEqual(drive._load_motor_trim(), 0)

    def test_failed_atomic_replace_preserves_previous_file(self):
        with tempfile.TemporaryDirectory(dir=REPO_ROOT) as directory:
            path = Path(directory) / "motor_calibration.json"
            with patch.object(drive, "MOTOR_CALIBRATION_PATH", path):
                drive.save_motor_trim(5)
                with patch.object(drive.os, "replace", side_effect=OSError("replace failed")):
                    with self.assertRaises(OSError):
                        drive.save_motor_trim(-10)
                self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {"trim_percent": 5})
                self.assertEqual(list(Path(directory).iterdir()), [path])


class DriveSettingsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = load_test_app()

    def setUp(self):
        drive.stop(notify=False)
        original_trim = drive.get_motor_trim()
        self.addCleanup(drive.set_motor_trim_if_stopped, original_trim)
        self.addCleanup(drive.stop, notify=False)
        self.assertTrue(drive.set_motor_trim_if_stopped(0))
        cleanup = contextlib.ExitStack()
        self.addCleanup(cleanup.close)
        directory = cleanup.enter_context(tempfile.TemporaryDirectory(dir=REPO_ROOT))
        self.config = Path(directory) / "motor_calibration.json"
        cleanup.enter_context(patch.object(drive, "MOTOR_CALIBRATION_PATH", self.config))
        self.owner = self.new_client()
        self.token = grant(self.owner)["drive_token"]
        self.sequences = count(1)

    def new_client(self):
        client = self.server.socketio.test_client(self.server.app)
        self.addCleanup(lambda: client.disconnect() if client.is_connected() else None)
        return client

    def send_drive(self, client, token, left=180, right=180, *, sequence=None, style=None):
        if sequence is None:
            sequence = next(self.sequences)
        client.emit("drive", {
            "drive_token": token, "left": left, "right": right,
            "sequence": sequence, "control_style": style,
        })

    def send_stop(self, event, token, sequence=None):
        if sequence is None:
            sequence = next(self.sequences)
        self.owner.emit(event, {"drive_token": token, "sequence": sequence})

    def settings(self, client, token, opened):
        return client.emit("drive_settings", {"drive_token": token, "open": opened}, callback=True)

    def save(self, client, token, trim):
        return client.emit(
            "save_motor_calibration", {"drive_token": token, "trim_percent": trim}, callback=True,
        )

    def test_only_owner_can_save_and_cannot_save_while_moving(self):
        guest = self.new_client()
        self.send_drive(self.owner, self.token)
        self.assertFalse(self.save(self.owner, self.token, 10)["ok"])
        self.assertEqual(pwm(drive.get_drive_status()), (180, 180))
        opened = self.settings(self.owner, self.token, True)
        self.assertTrue(opened["ok"])
        self.assertFalse(self.settings(guest, opened["drive_token"], True)["ok"])
        self.assertFalse(self.save(guest, opened["drive_token"], 10)["ok"])
        self.assertFalse(self.save(self.owner, self.token, 10)["ok"])
        for invalid in (True, "5", 3.5, -16, 16, float("inf"), float("nan")):
            with self.subTest(trim=invalid):
                self.assertFalse(self.save(self.owner, opened["drive_token"], invalid)["ok"])
        self.assertEqual(drive.get_motor_trim(), 0)
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        self.assertFalse(self.config.exists())

    def test_settings_stop_and_inhibit_drive_until_fresh_input_after_close(self):
        self.send_drive(self.owner, self.token)
        opened = self.settings(self.owner, self.token, True)
        token_open = opened["drive_token"]
        self.assertTrue(opened["ok"])
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        stopped_at = drive._state["time"]
        for token in (self.token, token_open):
            self.send_drive(self.owner, token)
        self.assertTrue(self.save(self.owner, token_open, 15)["ok"])
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        token_closed = self.settings(self.owner, token_open, False)["drive_token"]
        for token in (self.token, token_open, None):
            self.send_drive(self.owner, token)
        self.assertFalse(self.settings(self.owner, self.token, True)["ok"])
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        self.assertEqual(drive._state["time"], stopped_at)
        self.send_drive(self.owner, token_closed, 80, 80)
        statuses = [packet["args"][0] for packet in self.owner.get_received()
                    if packet["name"] == "drive_status"]
        self.assertEqual(pwm(statuses[-1]), (80, 70))
        self.assertTrue(statuses[-1]["trim_limited"])
        self.send_stop("emergency_stop", token_closed)
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        self.assertFalse(drive.get_drive_status()["trim_limited"])

    def test_delayed_movement_cannot_restore_targets_after_stop(self):
        for event in ("stop", "emergency_stop"):
            with self.subTest(event=event):
                self.send_drive(self.owner, self.token)
                delayed_sequence = next(self.sequences)
                stop_sequence = next(self.sequences)
                delayed = threading.Event()
                resume = threading.Event()
                real_lock = self.server.controller_lock
                calling_thread = threading.current_thread()

                def enter_lock():
                    if threading.current_thread() is not calling_thread:
                        delayed.set()
                        if not resume.wait(timeout=5):
                            raise TimeoutError("test did not release delayed drive")
                    real_lock.acquire()

                with patch.object(self.server, "controller_lock") as controller_lock:
                    controller_lock.__enter__.side_effect = enter_lock
                    controller_lock.__exit__.side_effect = lambda *_: real_lock.release()
                    with ThreadPoolExecutor(max_workers=1) as workers:
                        worker = workers.submit(
                            self.send_drive, self.owner, self.token, sequence=delayed_sequence,
                        )
                        try:
                            self.assertTrue(delayed.wait(timeout=2))
                            self.send_stop(event, self.token, stop_sequence)
                            stopped = drive.get_drive_status()
                            self.assertEqual(pwm(stopped), (0, 0))
                        finally:
                            resume.set()
                        worker.result(timeout=5)

                self.send_drive(self.owner, self.token, sequence=stop_sequence)
                status = drive.get_drive_status()
                self.assertEqual(pwm(status), (0, 0))
                self.assertEqual(status["revision"], stopped["revision"])
                self.send_drive(self.owner, self.token, 120, -120)
                self.send_stop(event, self.token, stop_sequence)
                self.assertEqual(pwm(drive.get_drive_status()), (120, -120))

    def test_valid_sequence_is_required_and_older_commands_are_ignored(self):
        self.send_drive(self.owner, self.token, 150, 90, sequence=2)
        accepted = drive.get_drive_status()
        for sequence in (1, 2, 0, -1, True, 3.5, "3", 1 << 53, None):
            with self.subTest(sequence=sequence):
                self.owner.emit("drive", {
                    "drive_token": self.token, "left": 120, "right": 120,
                    "sequence": sequence,
                })
                self.assertEqual(drive.get_drive_status()["revision"], accepted["revision"])
        self.send_drive(self.owner, self.token, 120, 120, sequence=3)
        self.assertEqual(pwm(drive.get_drive_status()), (120, 120))

    def test_joystick_reversal_holds_one_track_at_zero_before_calibration(self):
        opened = self.settings(self.owner, self.token, True)["drive_token"]
        self.assertTrue(self.save(self.owner, opened, 15)["ok"])
        token = self.settings(self.owner, opened, False)["drive_token"]
        now = time.monotonic()
        with patch.object(drive, "time", wraps=time) as clock:
            clock.monotonic.side_effect = lambda: now
            self.send_drive(self.owner, token, 120, 120)
            self.send_drive(self.owner, token, 150, -100, style="joystick")
            self.assertEqual(pwm(drive.get_drive_status()), (150, 0))
            now += 0.05
            self.send_drive(self.owner, token, 150, -100, style="joystick")
            self.assertEqual(pwm(drive.get_drive_status()), (150, 0))
            now += 0.06
            self.send_drive(self.owner, token, 150, -100, style="joystick")
            self.assertEqual(pwm(drive.get_drive_status()), (150, -85))
            self.send_drive(self.owner, token, 120, 120)
            self.assertEqual(pwm(drive.get_drive_status()), (120, 102))

        opened = self.settings(self.owner, token, True)["drive_token"]
        self.assertTrue(self.save(self.owner, opened, -15)["ok"])
        token = self.settings(self.owner, opened, False)["drive_token"]
        self.send_drive(self.owner, token, 110, 0, style="joystick")
        self.assertEqual(pwm(drive.get_drive_status()), (94, 0))

    def test_saved_trim_is_read_on_application_restart(self):
        token = self.settings(self.owner, self.token, True)["drive_token"]
        self.assertTrue(self.save(self.owner, token, -12)["ok"])
        # A fresh process uses the normal repo-local path without touching the live checkout.
        deployment = self.config.parent
        shutil.copy2(REPO_ROOT / "app.py", deployment)
        shutil.copytree(REPO_ROOT / "rover", deployment / "rover", ignore=shutil.ignore_patterns("__pycache__"))
        env = dict(os.environ)
        env["PYTHONPATH"] = os.pathsep.join(
            entry for entry in (str(Path(__file__).resolve().parent), env.get("PYTHONPATH")) if entry
        )
        result = subprocess.run(
            [sys.executable, "-c",
             "from test_motor_calibration import load_test_app, grant; "
             "server = load_test_app(); "
             "print(grant(server.socketio.test_client(server.app))['trim_percent'])"],
            capture_output=True, text=True, check=True, cwd=deployment, env=env, timeout=15,
        )
        self.assertEqual(result.stdout.strip(), "-12")

    def test_takeover_disconnect_and_reconnect_revoke_previous_input(self):
        successor = self.new_client()
        open_token = self.settings(self.owner, self.token, True)["drive_token"]
        token = grant(successor, "control_steal")["drive_token"]
        self.assertFalse(self.save(self.owner, open_token, 10)["ok"])
        self.send_drive(self.owner, token)
        self.send_drive(successor, open_token)
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        self.send_drive(successor, token)
        self.owner.disconnect()
        self.assertEqual(pwm(drive.get_drive_status()), (180, 180))
        successor.disconnect()
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        reconnected = self.new_client()
        next_token = grant(reconnected)["drive_token"]
        self.send_drive(reconnected, token)
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
        self.send_drive(reconnected, next_token)
        self.assertEqual(pwm(drive.get_drive_status()), (180, 180))

    def test_slow_save_keeps_controller_and_watchdog_responsive(self):
        token = self.settings(self.owner, self.token, True)["drive_token"]
        successor = self.new_client()
        pending = threading.Event()
        finish = threading.Event()
        original_save = drive.save_motor_trim

        def slow_save(trim):
            pending.set()
            if not finish.wait(timeout=5):
                raise TimeoutError("test did not release calibration persistence")
            original_save(trim)

        result = []
        with patch.object(self.server, "save_motor_trim", side_effect=slow_save):
            worker = threading.Thread(target=lambda: result.append(self.save(self.owner, token, 15)))
            worker.start()
            try:
                self.assertTrue(pending.wait(timeout=2))
                self.assertFalse(self.save(self.owner, token, 10)["ok"])
                successor_token = grant(successor, "control_steal")["drive_token"]
                self.assertEqual(drive.WATCHDOG_TIMEOUT_SECONDS, 0.5)
                self.send_drive(successor, successor_token, 80, 80)
                self.assertEqual(pwm(drive.get_drive_status()), (80, 70))
                self.assertTrue(drive.get_drive_status()["trim_limited"])
                deadline = time.monotonic() + 2
                while pwm(drive.get_drive_status()) != (0, 0) and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(pwm(drive.get_drive_status()), (0, 0))
                self.assertFalse(drive.get_drive_status()["trim_limited"])
                self.assertTrue(worker.is_alive())
            finally:
                finish.set()
                worker.join(timeout=5)
        self.assertEqual(result, [{"ok": True, "trim_percent": 15}])
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), {"trim_percent": 15})

    def test_persistence_failure_reports_running_trim_and_allows_retry(self):
        token = self.settings(self.owner, self.token, True)["drive_token"]
        self.assertTrue(self.save(self.owner, token, 5)["ok"])
        with patch.object(self.server, "save_motor_trim", side_effect=OSError("disk unavailable")):
            with self.assertLogs(self.server.app.logger, level="ERROR"):
                result = self.save(self.owner, token, -5)
        self.assertFalse(result["ok"])
        self.assertEqual(result["trim_percent"], -5)
        self.assertEqual(drive.get_motor_trim(), -5)
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), {"trim_percent": 5})
        self.assertTrue(self.save(self.owner, token, -5)["ok"])
        self.assertEqual(json.loads(self.config.read_text(encoding="utf-8")), {"trim_percent": -5})
