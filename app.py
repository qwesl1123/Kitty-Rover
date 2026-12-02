from flask import Flask, Response, render_template, request, jsonify
from flask_socketio import SocketIO, emit, join_room, leave_room

import os
import threading
from uuid import uuid4

from rover.camera import camera, back_camera
from rover.audio import mic_stream, play_audio_file
from rover.webrtc_audio import close_audio_peer_sync, get_audio_status, handle_audio_offer_sync
from rover.webrtc_face_video import (
    close_face_video_publisher_sync,
    close_face_video_viewer_sync,
    get_face_video_status,
    handle_face_video_publish_offer_sync,
    handle_face_video_view_offer_sync,
    set_publisher_offline_callback,
)
from rover.drive import (
    MAX_TRIM_PERCENT,
    MIN_PWM,
    drive,
    get_drive_status,
    get_motor_trim,
    save_motor_trim,
    set_motor_trim_if_stopped,
    set_status_callback,
    start_watchdog,
    stop,
)
from rover import serial_link
from rover.system_control import (
    face_screen_start,
    face_screen_stop,
    get_system_status,
    screen_off,
    screen_on,
)

app = Flask(__name__)
app.config["SECRET_KEY"] = "rover-dev-secret"
MAX_AUDIO_UPLOAD_BYTES = 5 * 1024 * 1024

socketio = SocketIO(
    app,
    cors_allowed_origins="*",
    async_mode="threading",
    ping_interval=10,
    ping_timeout=5,
)


@app.context_processor
def inject_static_version():
    """Expose static_version(path) to templates.

    Returns the static file's integer mtime so the ?v= cache-bust token
    changes automatically whenever the file is edited -- no manual version
    bumping, and cached copies invalidate exactly when the file changes.
    Falls back to "dev" if the file is missing (e.g. path typo) so a bad
    lookup can't 500 the page.
    """
    def static_version(filename):
        try:
            file_path = os.path.join(app.static_folder, filename)
            return int(os.path.getmtime(file_path))
        except OSError:
            return "dev"

    return {"static_version": static_version}

FACE_SCREEN_ROOM = "face_screen"
face_screen_connected = False
face_screen_sid = None


# --------------------------------------------------------------------------
# Single-controller slot
#
# Only one client at a time is allowed to drive the rover. Identity is the
# Socket.IO sid. control.js emits "control_claim" on every (re)connect and
# offers a "Take Control" button that emits "control_steal" to boot whoever
# currently holds the slot. face_screen.html does NOT emit either event, so
# the kiosk never participates in the lock.
#
# Keep controller ownership and motor target changes under the same lock.
# Emit status and control notifications after releasing it.
# --------------------------------------------------------------------------
controller_lock = threading.Lock()
calibration_save_lock = threading.Lock()
active_controller_sid = None
controller_drive_token = None
controller_settings_open = False
controller_command_sequence = 0
MAX_DRIVE_SEQUENCE = (1 << 53) - 1


def _rotate_drive_token_locked():
    global controller_drive_token, controller_command_sequence
    controller_drive_token = uuid4().hex if active_controller_sid is not None else None
    controller_command_sequence = 0


def _set_controller_locked(sid):
    global active_controller_sid, controller_settings_open
    active_controller_sid = sid
    controller_settings_open = False
    _rotate_drive_token_locked()


def _command_sequence_locked(data):
    if (
        active_controller_sid != request.sid
        or not isinstance(data, dict)
        or data.get("drive_token") != controller_drive_token
    ):
        return None
    sequence = data.get("sequence")
    if type(sequence) is int and controller_command_sequence < sequence <= MAX_DRIVE_SEQUENCE:
        return sequence
    return None


def _controller_state_locked():
    return {
        "drive_token": controller_drive_token,
        "open": controller_settings_open,
        "trim_percent": get_motor_trim(),
    }


def _claim_controller(sid):
    """Try to claim the control slot and return the grant state if successful."""
    with controller_lock:
        if active_controller_sid is None:
            _set_controller_locked(sid)
        if active_controller_sid == sid:
            return _controller_state_locked()
        return None


def _steal_controller(sid):
    """Force-take the control slot and return the booted SID and grant state."""
    with controller_lock:
        previous = active_controller_sid
        if previous == sid:
            return None, _controller_state_locked()
        if previous is not None:
            stop(notify=False)
        _set_controller_locked(sid)
        return previous, _controller_state_locked()


def _release_controller_if_held(sid):
    """Free the slot if this sid currently holds it. Returns True if released."""
    with controller_lock:
        if active_controller_sid == sid:
            stop(notify=False)
            _set_controller_locked(None)
            return True
    return False


def emit_face_screen_status(message=None):
    payload = {"connected": face_screen_connected}
    if message:
        payload["message"] = message
    socketio.emit("face_screen_status", payload)


def emit_drive_status(status=None):
    socketio.emit("drive_status", status or get_drive_status())


def emit_face_video_publisher_offline():
    """Fired by webrtc_face_video whenever the publisher is fully torn down.

    Tells every face-screen kiosk to drop its relay viewer immediately,
    so the last video frame doesn't linger while we wait for ICE
    consent-freshness to time out (which can take 10-30 seconds).
    """
    socketio.emit("face_video_publisher_offline", room=FACE_SCREEN_ROOM)


set_status_callback(emit_drive_status)
set_publisher_offline_callback(emit_face_video_publisher_offline)
start_watchdog(socketio.start_background_task, socketio.sleep)

# Stream drive state to the ESP32 motor controller over USB serial.
serial_link.start()


@app.route("/")
def home():
    return render_template(
        "index.html",
        system_status=get_system_status(),
        min_pwm=MIN_PWM,
        max_trim_percent=MAX_TRIM_PERCENT,
    )


@app.route("/face-screen")
def face_screen():
    return render_template("face_screen.html")


@app.route("/video_feed")
def video_feed():
    return Response(
        camera.stream(),
        mimetype="multipart/x-mixed-replace; boundary=frame",
    )


@app.route("/back_video_feed")
def back_video_feed():
    return Response(
        back_camera.stream(),
        mimetype="multipart/x-mixed-replace; boundary=frame",
    )


@app.route("/camera/front/start", methods=["POST"])
def camera_front_start():
    camera.start()
    return jsonify({"ok": True, "active": camera.is_active})


@app.route("/camera/front/stop", methods=["POST"])
def camera_front_stop():
    camera.stop()
    return jsonify({"ok": True, "active": False})


@app.route("/camera/back/start", methods=["POST"])
def camera_back_start():
    back_camera.start()
    return jsonify({"ok": True, "active": back_camera.is_active})


@app.route("/camera/back/stop", methods=["POST"])
def camera_back_stop():
    back_camera.stop()
    return jsonify({"ok": True, "active": False})


@app.route("/camera/status")
def camera_status():
    return jsonify({
        "ok": True,
        "front": {"active": camera.is_active},
        "back": {"active": back_camera.is_active},
    })


@app.route("/mic_feed")
def mic_feed():
    return Response(
        mic_stream(),
        mimetype="audio/mpeg",
    )


@app.route("/webrtc/audio/offer", methods=["POST"])
def webrtc_audio_offer():
    offer_json = request.get_json(silent=True)
    if not offer_json:
        return jsonify({"ok": False, "error": "missing JSON SDP offer"}), 400

    try:
        answer = handle_audio_offer_sync(offer_json)
    except Exception as err:
        app.logger.exception("[webrtc-audio] failed to handle SDP offer")
        return jsonify({"ok": False, "error": str(err)}), 500

    return jsonify(answer)


@app.route("/control/release", methods=["POST"])
def control_release():
    """Release the control slot on tab close/navigation (fetch keepalive from pagehide)."""
    data = request.get_json(silent=True) or {}
    sid = data.get("sid")

    released = _release_controller_if_held(sid) if sid else False
    if released:
        emit_drive_status()
        socketio.emit("control_available", skip_sid=sid)

    return jsonify({"ok": True, "released": released})


@app.route("/webrtc/audio/close", methods=["POST"])
def webrtc_audio_close():
    data = request.get_json(silent=True) or {}
    peer_id = data.get("peer_id")
    if not peer_id:
        return jsonify({"ok": False, "error": "missing peer_id"}), 400

    try:
        result = close_audio_peer_sync(peer_id)
    except Exception as err:
        app.logger.exception("[webrtc-audio] failed to close peer")
        return jsonify({"ok": False, "error": str(err)}), 500

    return jsonify(result)


@app.route("/webrtc/audio/status")
def webrtc_audio_status():
    return jsonify(get_audio_status())


@app.route("/webrtc/face_video/publish_offer", methods=["POST"])
def webrtc_face_video_publish_offer():
    offer_json = request.get_json(silent=True)
    if not offer_json:
        return jsonify({"ok": False, "error": "missing JSON SDP offer"}), 400

    try:
        result = handle_face_video_publish_offer_sync(offer_json)
    except ValueError as err:
        return jsonify({"ok": False, "error": str(err)}), 400
    except Exception as err:
        app.logger.exception("[face-video] failed to handle publisher SDP offer")
        return jsonify({"ok": False, "error": str(err)}), 500

    if not result.get("ok") and result.get("code") == "publisher_exists":
        return jsonify(result), 409

    return jsonify(result), 200


@app.route("/webrtc/face_video/publish_close", methods=["POST"])
def webrtc_face_video_publish_close():
    data = request.get_json(silent=True) or {}
    publisher_id = data.get("publisher_id")

    try:
        result = close_face_video_publisher_sync(publisher_id)
    except Exception as err:
        app.logger.exception("[face-video] failed to close publisher")
        return jsonify({"ok": False, "error": str(err)}), 500

    return jsonify(result)


@app.route("/webrtc/face_video/view_offer", methods=["POST"])
def webrtc_face_video_view_offer():
    offer_json = request.get_json(silent=True)
    if not offer_json:
        return jsonify({"ok": False, "error": "missing JSON SDP offer"}), 400

    try:
        result = handle_face_video_view_offer_sync(offer_json)
    except ValueError as err:
        return jsonify({"ok": False, "error": str(err)}), 400
    except Exception as err:
        app.logger.exception("[face-video] failed to handle viewer SDP offer")
        return jsonify({"ok": False, "error": str(err)}), 500

    if not result.get("ok") and result.get("code") == "no_publisher":
        return jsonify(result), 409

    return jsonify(result), 200


@app.route("/webrtc/face_video/view_close", methods=["POST"])
def webrtc_face_video_view_close():
    data = request.get_json(silent=True) or {}
    viewer_id = data.get("viewer_id")
    if not viewer_id:
        return jsonify({"ok": False, "error": "missing viewer_id"}), 400

    try:
        result = close_face_video_viewer_sync(viewer_id)
    except Exception as err:
        app.logger.exception("[face-video] failed to close viewer")
        return jsonify({"ok": False, "error": str(err)}), 500

    return jsonify(result)


@app.route("/webrtc/face_video/status")
def webrtc_face_video_status():
    return jsonify(get_face_video_status())


@app.route("/status")
def status():
    return jsonify({"ok": True, "drive": get_drive_status()})


@app.route("/system/status")
def system_status():
    return jsonify(get_system_status())


@app.route("/face_screen/status")
def face_screen_status():
    return jsonify(
        {
            "ok": True,
            "connected": face_screen_connected,
        }
    )


@app.route("/system/face_screen_start", methods=["POST"])
def system_face_screen_start():
    result = face_screen_start()
    return jsonify(result), 200 if result.get("ok") else 500


@app.route("/system/face_screen_stop", methods=["POST"])
def system_face_screen_stop():
    result = face_screen_stop()
    return jsonify(result), 200 if result.get("ok") else 500


@app.route("/system/screen_off", methods=["POST"])
def system_screen_off():
    result = screen_off()
    return jsonify(result), 200 if result.get("ok") else 500


@app.route("/system/screen_on", methods=["POST"])
def system_screen_on():
    result = screen_on()
    return jsonify(result), 200 if result.get("ok") else 500


@app.route("/play_audio", methods=["POST"])
def play_audio():
    if request.content_length and request.content_length > MAX_AUDIO_UPLOAD_BYTES:
        return jsonify({"ok": False, "error": "audio upload too large"}), 413

    audio = request.get_data()

    if not audio:
        return jsonify({"ok": False, "error": "no audio received"}), 400

    if len(audio) > MAX_AUDIO_UPLOAD_BYTES:
        return jsonify({"ok": False, "error": "audio upload too large"}), 413

    try:
        play_audio_file(audio)
    except Exception as err:
        app.logger.exception("[audio] playback failed to start")
        return jsonify({"ok": False, "error": str(err)}), 500

    return jsonify({"ok": True})


@socketio.on("drive")
def handle_drive(data=None):
    global controller_command_sequence
    with controller_lock:
        sequence = _command_sequence_locked(data)
        if sequence is None or controller_settings_open:
            return
        try:
            left = int(data.get("left", 0))
            right = int(data.get("right", 0))
        except (TypeError, ValueError, OverflowError):
            return
        controller_command_sequence = sequence
        drive(left, right, notify=False, hold_reversal=data.get("control_style") == "joystick")
    emit_drive_status()


@socketio.on("drive_settings")
def handle_drive_settings(data=None):
    global controller_settings_open
    with controller_lock:
        if active_controller_sid != request.sid:
            return {"ok": False, "error": "Only the active controller can open Settings."}
        if not isinstance(data, dict) or type(data.get("open")) is not bool:
            return {"ok": False, "error": "Invalid Settings request."}
        if data.get("drive_token") != controller_drive_token:
            return {
                "ok": False,
                "error": "Settings state changed. Try again.",
                **_controller_state_locked(),
            }

        controller_settings_open = data["open"]
        # Revoke pending input and requests from before this acknowledgement.
        _rotate_drive_token_locked()
        if controller_settings_open:
            stop(notify=False)
        state = _controller_state_locked()

    if state["open"]:
        emit_drive_status()
    return {"ok": True, **state}


@socketio.on("save_motor_calibration")
def handle_save_motor_calibration(data=None):
    if not calibration_save_lock.acquire(blocking=False):
        return {"ok": False, "error": "Calibration is already being saved. Try again."}

    try:
        with controller_lock:
            if active_controller_sid != request.sid:
                return {"ok": False, "error": "Only the active controller can save calibration."}
            if (
                not controller_settings_open
                or not isinstance(data, dict)
                or data.get("drive_token") != controller_drive_token
            ):
                return {"ok": False, "error": "Open Settings before saving calibration."}
            try:
                if not set_motor_trim_if_stopped(data.get("trim_percent")):
                    return {"ok": False, "error": "Stop both motors before saving calibration."}
            except ValueError as error:
                return {"ok": False, "error": str(error)}
            trim_percent = get_motor_trim()

        # The change was accepted while the owner held Settings with stopped
        # targets. Persist it without holding either drivetrain lock.
        try:
            save_motor_trim(trim_percent)
        except OSError:
            app.logger.exception("Failed to persist motor calibration")
            return {
                "ok": False,
                "error": "Trim is active until restart. Saving to disk failed. Try again.",
                "trim_percent": trim_percent,
            }
        return {"ok": True, "trim_percent": trim_percent}
    finally:
        calibration_save_lock.release()


@socketio.on("stop")
@socketio.on("emergency_stop")
def handle_stop(data=None):
    global controller_command_sequence
    with controller_lock:
        sequence = _command_sequence_locked(data)
        if sequence is None:
            return
        # Socket.IO's worker threads can handle commands in a different order
        # from the browser. Record the stop before releasing the ownership lock.
        controller_command_sequence = sequence
        stop(notify=False)
    emit_drive_status()


@socketio.on("control_claim")
def handle_control_claim():
    """First-come claim. Granted if slot is free or already held by this sid."""
    grant = _claim_controller(request.sid)
    if grant is not None:
        emit("control_granted", grant)
    else:
        emit("control_denied")


@socketio.on("control_steal")
def handle_control_steal():
    """Force-take the slot from whoever holds it and notify the boot-ee."""
    booted_sid, grant = _steal_controller(request.sid)
    if booted_sid:
        emit_drive_status()
        socketio.emit("control_booted", to=booted_sid)
    emit("control_granted", grant)


@socketio.on("connect")
def handle_connect():
    emit_drive_status()


@socketio.on("face_screen_join")
def handle_face_screen_join():
    global face_screen_connected, face_screen_sid

    join_room(FACE_SCREEN_ROOM)
    face_screen_connected = True
    face_screen_sid = request.sid
    emit_face_screen_status("Face screen connected")


@socketio.on("face_screen_leave")
def handle_face_screen_leave():
    global face_screen_connected, face_screen_sid

    leave_room(FACE_SCREEN_ROOM)

    if request.sid == face_screen_sid:
        face_screen_connected = False
        face_screen_sid = None
        emit_face_screen_status("Face screen disconnected")


@socketio.on("disconnect")
def handle_disconnect():
    global face_screen_connected, face_screen_sid

    if request.sid == face_screen_sid:
        face_screen_connected = False
        face_screen_sid = None
        emit_face_screen_status("Face screen disconnected")

    released = _release_controller_if_held(request.sid)
    if released:
        emit_drive_status()
        socketio.emit("control_available", skip_sid=request.sid)


if __name__ == "__main__":
    socketio.run(
        app,
        host="0.0.0.0",
        port=5000,
        allow_unsafe_werkzeug=True,
    )
