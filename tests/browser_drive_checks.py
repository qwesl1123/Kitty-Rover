"""Exercise the WebUI with real Socket.IO and stubbed rover peripherals.

Run with python tests/browser_drive_checks.py. Set KITTY_ROVER_BROWSER to a
Playwright Chromium channel and KITTY_ROVER_SOCKET_IO_JS to a local copy of
the WebUI's Socket.IO client when testing offline.
"""

import logging
import math
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_motor_calibration import load_test_app, pwm
from rover import drive


SOCKET_IO_CDN = "https://cdn.socket.io/4.7.5/socket.io.min.js"


class BrowserDriveChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from werkzeug.serving import make_server

        server = load_test_app()
        server.get_system_status.return_value = {
            "battery": {"capacity_percent": None},
            "cpu_temp": {"celsius": None},
        }
        for camera in (server.camera, server.back_camera):
            camera.stream.side_effect = lambda: iter(())
            camera.is_active = False
        server.mic_stream.side_effect = lambda: iter(())
        server.get_audio_status.return_value = {}
        server.get_face_video_status.return_value = {}
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        trim_path = patch.object(drive, "MOTOR_CALIBRATION_PATH", Path(temp.name) / "trim.json")
        trim_path.start()
        cls.addClassCleanup(trim_path.stop)
        werkzeug_logging = patch.object(logging.getLogger("werkzeug"), "level", logging.ERROR)
        werkzeug_logging.start()
        cls.addClassCleanup(werkzeug_logging.stop)
        http = make_server("127.0.0.1", 0, server.app, threaded=True)
        cls.addClassCleanup(http.server_close)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(http.shutdown)

        cls.url = f"http://127.0.0.1:{http.server_port}"
        cls.playwright = sync_playwright().start()
        cls.addClassCleanup(cls.playwright.stop)
        cls.browser = cls.playwright.chromium.launch(channel=os.getenv("KITTY_ROVER_BROWSER"))
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        drive.stop(notify=False)
        self.assertTrue(drive.set_motor_trim_if_stopped(0))

    def open_page(self, *, mobile=False, owner=True):
        context = self.browser.new_context(
            viewport={"width": 320 if mobile else 1100, "height": 780 if mobile else 900},
            is_mobile=mobile,
            has_touch=mobile,
            device_scale_factor=2 if mobile else 1,
        )
        self.addCleanup(context.close)
        context.route("https://fonts.**/*", lambda route: route.abort())
        local_socket = os.getenv("KITTY_ROVER_SOCKET_IO_JS")
        if local_socket:
            context.route(SOCKET_IO_CDN, lambda route: route.fulfill(
                path=local_socket, content_type="application/javascript",
            ))
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        self.addCleanup(lambda: self.assertEqual(errors, []))
        page.goto(self.url, wait_until="domcontentloaded")
        if owner:
            expect(page.locator("#settingsToggle")).to_be_enabled()
        else:
            expect(page.locator("#controlLockTake")).to_be_visible()
        return page

    def assert_pwm(self, page, left, right):
        page.wait_for_function(
            "([l, r]) => driveLeft.textContent === String(l) && driveRight.textContent === String(r)",
            arg=[left, right],
        )
        self.assertEqual(pwm(drive.get_drive_status()), (left, right))

    def select_style(self, page, style):
        active_style = page.locator("#drivePad").evaluate("pad => pad.hidden ? 'joystick' : 'dpad'")
        page.locator("#settingsToggle").evaluate("button => button.click()")
        expect(page.locator("#motorTrimSave")).to_be_enabled()
        expect(page.get_by_role("heading", name="Motor Calibration")).to_be_visible()
        page.locator(f'label:has(input[name=driveStyle][value={style}])').click()
        self.assertEqual(
            page.locator("#drivePad").evaluate("pad => pad.hidden ? 'joystick' : 'dpad'"), active_style,
        )
        page.locator("#settingsClose").click()
        expect(page.locator("#settingsSheet")).to_be_hidden()
        expect(page.locator("#joystickDrive" if style == "joystick" else "#drivePad")).to_be_visible()

    def joystick_point(self, page, angle, radius=1):
        base = page.locator("#joystickBase")
        base.scroll_into_view_if_needed()
        box = base.bounding_box()
        knob = page.locator("#joystickKnob").bounding_box()
        travel = (box["width"] - knob["width"]) / 2 * radius
        radians = math.radians(angle)
        return (
            round(box["x"] + box["width"] / 2 + travel * math.sin(radians)),
            round(box["y"] + box["height"] / 2 - travel * math.cos(radians)),
        )

    def hold(self, page, angle, radius=1):
        page.mouse.move(*self.joystick_point(page, angle, radius))
        page.mouse.down()

    def scroll_to_drive_status(self, page):
        page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)")
        stop = page.locator("#emergencyStop").bounding_box()
        joystick = page.locator("#joystickDrive").bounding_box()
        self.assertGreaterEqual(stop["y"], 0)
        self.assertLess(stop["y"] + stop["height"], joystick["y"])
        return stop

    def test_desktop_dpad_and_style_persistence(self):
        page = self.open_page()
        expect(page.locator("#drivePad")).to_be_visible()
        expect(page.locator("#joystickDrive")).to_be_hidden()
        forward = page.locator(".driveBtn.forward")
        forward.hover()
        page.mouse.down()
        self.assert_pwm(page, 80, 80)
        page.mouse.up()
        self.assert_pwm(page, 0, 0)

        page.locator("#gearToggle").click()
        page.locator(".driveBtn.left").hover()
        page.mouse.down()
        self.assert_pwm(page, -120, 120)
        self.select_style(page, "joystick")
        self.assert_pwm(page, 0, 0)
        expect(page.locator("#drivePad")).to_be_hidden()
        expect(page.locator("#joystickGearToggle")).to_have_text("LO")
        page.mouse.up()

        page.reload(wait_until="domcontentloaded")
        expect(page.locator("#settingsToggle")).to_be_enabled()
        expect(page.locator("#joystickDrive")).to_be_visible()
        expect(page.locator("#drivePad")).to_be_hidden()
        self.select_style(page, "dpad")
        page.reload(wait_until="domcontentloaded")
        expect(page.locator("#settingsToggle")).to_be_enabled()
        expect(page.locator("#drivePad")).to_be_visible()
        expect(page.locator("#joystickDrive")).to_be_hidden()

    def test_desktop_keepalive_reversal_and_safety_cancellation(self):
        page = self.open_page()
        self.select_style(page, "joystick")
        base = page.locator("#joystickBase")
        knob = page.locator("#joystickKnob")
        self.assertAlmostEqual(base.bounding_box()["width"], 260, delta=1)
        self.assertAlmostEqual(knob.bounding_box()["width"], 72, delta=1)
        self.scroll_to_drive_status(page)
        self.hold(page, 0)
        self.assert_pwm(page, 120, 120)
        page.wait_for_timeout(850)  # Longer than the backend watchdog.
        self.assert_pwm(page, 120, 120)
        self.assertLess(drive.get_drive_status()["last_command_age"], 0.45)
        page.evaluate("window.rightTargets = []; socket.on('drive_status', s => rightTargets.push(s.right))")
        page.mouse.move(*self.joystick_point(page, 90))
        self.assert_pwm(page, 100, -100)
        page.evaluate("() => { if (!rightTargets.includes(0)) throw Error('Reversal skipped zero'); }")
        page.mouse.move(*self.joystick_point(page, 0, 0))
        self.assert_pwm(page, 0, 0)
        page.mouse.move(*self.joystick_point(page, 180))
        self.assert_pwm(page, -110, -110)
        page.locator("#emergencyStop").evaluate("button => button.click()")
        self.assert_pwm(page, 0, 0)
        page.mouse.move(*self.joystick_point(page, 0))
        self.assert_pwm(page, 0, 0)
        page.mouse.up()

        page.locator("#joystickGearToggle").click()
        self.hold(page, 0)
        self.assert_pwm(page, 180, 180)
        page.evaluate("window.dispatchEvent(new Event('blur'))")
        self.assert_pwm(page, 0, 0)
        page.mouse.up()
        self.hold(page, 180)
        self.assert_pwm(page, -160, -160)
        page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, value: true})")
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        self.assert_pwm(page, 0, 0)
        page.evaluate("delete document.hidden")
        page.mouse.up()

    def test_desktop_pointer_capture_and_gear_lock(self):
        page = self.open_page()
        self.select_style(page, "joystick")
        base = page.locator("#joystickBase")
        page.mouse.move(*self.joystick_point(page, 0))
        page.mouse.down(button="right")
        self.assert_pwm(page, 0, 0)
        page.mouse.up(button="right")

        base.evaluate("base => base.addEventListener('pointerdown', e => base.lastPointerId = e.pointerId)")
        self.hold(page, 0)
        self.assert_pwm(page, 120, 120)
        gear = page.locator("#joystickGearToggle")
        gear.evaluate("button => button.click()")
        expect(gear).to_have_text("LO")
        self.assert_pwm(page, 120, 120)
        page.mouse.move(*self.joystick_point(page, 0, 1.6))
        self.assert_pwm(page, 120, 120)
        base.evaluate("base => base.releasePointerCapture(base.lastPointerId)")
        page.mouse.move(*self.joystick_point(page, 180))
        self.assert_pwm(page, 0, 0)
        page.wait_for_timeout(250)
        self.assert_pwm(page, 0, 0)
        page.mouse.up()

    def test_mobile_multiple_touches_cancel_and_responsive_joystick(self):
        page = self.open_page(mobile=True)
        self.select_style(page, "joystick")
        cdp = page.context.new_cdp_session(page)
        base = page.locator("#joystickBase")
        self.assertLessEqual(base.bounding_box()["width"], 260)
        self.assertTrue(page.evaluate("document.documentElement.scrollWidth <= innerWidth"))

        def point(angle, finger):
            x, y = self.joystick_point(page, angle)
            return {"x": x, "y": y, "id": finger}

        def touch(kind, *points):
            cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": list(points)})

        primary = point(0, 1)
        secondary = point(90, 2)
        touch("touchStart", primary)
        self.assert_pwm(page, 120, 120)
        touch("touchStart", primary, secondary)
        touch("touchMove", primary, point(180, 2))
        self.assert_pwm(page, 120, 120)
        touch("touchCancel")
        self.assert_pwm(page, 0, 0)

        stop_box = self.scroll_to_drive_status(page)
        stop = {"x": stop_box["x"] + stop_box["width"] / 2,
                "y": stop_box["y"] + stop_box["height"] / 2, "id": 5}
        touch("touchStart", primary)
        self.assert_pwm(page, 120, 120)
        touch("touchStart", primary, stop)
        self.assert_pwm(page, 0, 0)
        touch("touchMove", point(90, 1), stop)
        page.wait_for_timeout(250)
        self.assert_pwm(page, 0, 0)
        touch("touchEnd")

        page.set_viewport_size({"width": 270, "height": 780})
        self.assertLess(base.bounding_box()["width"], 260)
        touch("touchStart", point(270, 3))
        self.assert_pwm(page, -100, 100)
        touch("touchEnd")
        self.assert_pwm(page, 0, 0)

    def test_calibrated_status_and_fresh_input_after_takeover_and_reconnect(self):
        page = self.open_page()
        self.select_style(page, "joystick")
        for trim, expected in [(5, (120, 114)), (-5, (114, 120))]:
            page.locator("#settingsToggle").click()
            expect(page.locator("#motorTrimSave")).to_be_enabled()
            page.locator("#motorTrim").evaluate(
                "(slider, trim) => { slider.value = trim; slider.dispatchEvent(new Event('input')); }", trim,
            )
            page.locator("#motorTrimSave").click()
            expect(page.locator("#motorTrimStatus")).to_have_text("Calibration saved.")
            page.locator("#settingsClose").click()
            expect(page.locator("#settingsSheet")).to_be_hidden()
            self.hold(page, 0)
            self.assert_pwm(page, *expected)
            page.mouse.up()
            self.assert_pwm(page, 0, 0)

        guest = self.open_page(owner=False)
        self.hold(page, 0)
        self.assert_pwm(page, 114, 120)
        guest.locator("#controlLockTake").click()
        expect(page.locator("#controlLockTake")).to_be_visible()
        self.assert_pwm(guest, 0, 0)
        page.locator("#controlLockTake").click()
        expect(page.locator("#settingsToggle")).to_be_enabled()
        page.mouse.move(*self.joystick_point(page, 180))
        self.assert_pwm(page, 0, 0)
        page.mouse.up()
        guest.close()

        self.hold(page, 0)
        self.assert_pwm(page, 114, 120)
        old_sid = page.evaluate("socket.id")
        page.evaluate("socket.io.engine.close()")
        page.wait_for_function("old => socket.connected && socket.id !== old", arg=old_sid)
        expect(page.locator("#settingsToggle")).to_be_enabled()
        self.assert_pwm(page, 0, 0)
        page.mouse.move(*self.joystick_point(page, 180))
        self.assert_pwm(page, 0, 0)
        page.mouse.up()

        self.hold(page, 0)
        self.assert_pwm(page, 114, 120)
        old_token = page.evaluate("driveToken")
        page.evaluate("""() => {
            window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        }""")
        page.wait_for_function("old => driveToken && driveToken !== old", arg=old_token)
        self.assert_pwm(page, 0, 0)
        page.mouse.move(*self.joystick_point(page, 180))
        self.assert_pwm(page, 0, 0)
        page.mouse.up()

        self.hold(page, 0)
        self.assert_pwm(page, 114, 120)
        page.close()
        deadline = time.monotonic() + 2
        while pwm(drive.get_drive_status()) != (0, 0) and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(pwm(drive.get_drive_status()), (0, 0))


if __name__ == "__main__":
    unittest.main(verbosity=2)
