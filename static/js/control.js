const socket = typeof io === "function" ? io() : null;

if (!socket) {
  console.warn("Socket.IO client is unavailable; drive controls are disabled, but system controls will keep working.");
}

// Camera
const video = document.getElementById("video");
const camToggle = document.getElementById("camToggle");
const cameraSection = document.querySelector(".cameraSection");
const backCamToggle = document.getElementById("backCamToggle");
const backVideo = document.getElementById("backVideo");

camToggle.addEventListener("click", async () => {
  if (video.hasAttribute("src")) {
    video.removeAttribute("src");
    camToggle.setAttribute("aria-label", "Start camera");
    fetch("/camera/front/stop", { method: "POST", keepalive: true }).catch(() => {});
  } else {
    camToggle.setAttribute("aria-label", "Stop camera");
    try { await fetch("/camera/front/start", { method: "POST" }); } catch (err) { /* best-effort */ }
    video.src = "/video_feed?t=" + Date.now();
  }
});

if (backCamToggle && backVideo) {
  backCamToggle.addEventListener("click", async () => {
    if (backVideo.hasAttribute("src")) {
      backVideo.removeAttribute("src");
      fetch("/camera/back/stop", { method: "POST", keepalive: true }).catch(() => {});
    } else {
      try { await fetch("/camera/back/start", { method: "POST" }); } catch (err) { /* best-effort */ }
      backVideo.src = "/back_video_feed?t=" + Date.now();
    }
  });
}

function stopAllCameras() {
  if (video && video.hasAttribute("src")) {
    video.removeAttribute("src");
    fetch("/camera/front/stop", { method: "POST", keepalive: true }).catch(() => {});
  }
  if (backVideo && backVideo.hasAttribute("src")) {
    backVideo.removeAttribute("src");
    fetch("/camera/back/stop", { method: "POST", keepalive: true }).catch(() => {});
  }
}

// Audio
const startMic = document.getElementById("startMic");
const stopMic = document.getElementById("stopMic");
const micAudio = document.getElementById("micAudio");
const micStatus = document.getElementById("micStatus");

let isListening = false;
let listenWasActiveBeforeTalk = false;
let micStopReason = "manual";

async function startRoverMic() {
  micStopReason = "start";
  micStatus.textContent = "Starting...";
  micAudio.src = "/mic_feed?t=" + Date.now();

  try {
    await micAudio.play();
    isListening = true;
    micStatus.textContent = "Listening";
  } catch (err) {
    isListening = false;
    micAudio.pause();
    micAudio.removeAttribute("src");
    micAudio.load();
    micStatus.textContent = "Mic playback error: " + err.message;
  }
}

function stopRoverMic(reason = "manual") {
  micStopReason = reason;
  micAudio.pause();
  micAudio.removeAttribute("src");
  micAudio.load();
  isListening = false;
  micStatus.textContent = reason === "talk" ? "Paused while talking" : "Stopped";
}

async function resumeRoverMicIfNeeded() {
  if (!listenWasActiveBeforeTalk) {
    return;
  }

  listenWasActiveBeforeTalk = false;
  micStatus.textContent = "Resuming listen...";
  await startRoverMic();
}

startMic.addEventListener("click", startRoverMic);

stopMic.addEventListener("click", () => {
  listenWasActiveBeforeTalk = false;
  stopRoverMic("manual");
});

micAudio.onerror = () => {
  if (micStopReason === "talk" || micStopReason === "manual") {
    return;
  }
  isListening = false;
  micStatus.textContent = "Rover mic stream error";
};

micAudio.onplaying = () => {
  isListening = true;
  micStatus.textContent = "Listening";
};

const talkBtn = document.getElementById("talkBtn");
const talkStatus = document.getElementById("talkStatus");

let recorder = null;
let recordStream = null;
let recordChunks = [];
let recordTimer = null;
let shouldUploadRecording = false;
let isRecording = false;
let currentMimeType = "";

function setTalkButtonEnabled(enabled) {
  talkBtn.disabled = !enabled;
}

function selectVoiceClipMimeType() {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/ogg",
  ];

  if (!window.MediaRecorder) {
    return "";
  }

  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

function stopPhoneMicTracks() {
  if (recordStream) {
    recordStream.getTracks().forEach((track) => track.stop());
  }
}

function resetVoiceClipState() {
  recorder = null;
  recordStream = null;
  recordChunks = [];
  shouldUploadRecording = false;
  isRecording = false;
  currentMimeType = "";
  setTalkButtonEnabled(true);
}

async function cleanupVoiceClip({ resumeListen = false } = {}) {
  if (recordTimer !== null) {
    clearTimeout(recordTimer);
    recordTimer = null;
  }

  stopPhoneMicTracks();
  resetVoiceClipState();

  if (resumeListen) {
    await resumeRoverMicIfNeeded();
  } else {
    listenWasActiveBeforeTalk = false;
  }
}

async function startVoiceClip() {
  if (isRecording) {
    console.log("Recording already in progress");
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    talkStatus.textContent = "Mic error: browser recording is not supported";
    return;
  }

  try {
    isRecording = true;
    shouldUploadRecording = true;
    recordChunks = [];
    listenWasActiveBeforeTalk = isListening;
    setTalkButtonEnabled(false);

    if (isListening) {
      stopRoverMic("talk");
    }

    talkStatus.textContent = "Recording...";

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!isRecording || !shouldUploadRecording) {
      stream.getTracks().forEach((track) => track.stop());
      await cleanupVoiceClip({ resumeListen: true });
      return;
    }

    recordStream = stream;
    currentMimeType = selectVoiceClipMimeType();
    const options = currentMimeType ? { mimeType: currentMimeType } : undefined;
    recorder = new MediaRecorder(recordStream, options);

    const activeRecorder = recorder;
    const uploadMimeType = currentMimeType || activeRecorder.mimeType || "application/octet-stream";

    activeRecorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        recordChunks.push(event.data);
      }
    };

    activeRecorder.onerror = (event) => {
      const message = event.error?.message || "unknown recorder error";
      talkStatus.textContent = "Mic error: " + message;
      cancelVoiceClip("recorder error");
    };

    activeRecorder.onstop = async () => {
      console.log("recorder stopped");
      const uploadAllowed = shouldUploadRecording;
      const chunksToUpload = recordChunks.slice();

      if (!uploadAllowed) {
        console.log("upload skipped because canceled");
        talkStatus.textContent = "Recording canceled";
        await cleanupVoiceClip({ resumeListen: true });
        return;
      }

      try {
        if (chunksToUpload.length === 0) {
          throw new Error("no recorded audio data");
        }

        const blob = new Blob(chunksToUpload, { type: uploadMimeType });
        const buffer = await blob.arrayBuffer();

        talkStatus.textContent = "Sending...";
        console.log("upload starting");

        const res = await fetch("/play_audio", {
          method: "POST",
          headers: { "Content-Type": uploadMimeType },
          body: buffer,
        });

        console.log("upload complete");
        if (res.ok) {
          talkStatus.textContent = "Played on rover speaker";
        } else {
          let errorMessage = "Failed to play audio";
          try {
            const data = await res.json();
            if (data.error) {
              errorMessage += ": " + data.error;
            }
          } catch (err) {
            console.log("failed to parse play_audio error response", err);
          }
          talkStatus.textContent = errorMessage;
        }
      } catch (err) {
        talkStatus.textContent = "Failed to play audio: " + err.message;
      } finally {
        await cleanupVoiceClip({ resumeListen: true });
      }
    };

    activeRecorder.start(250);
    console.log("recording started");

    recordTimer = setTimeout(() => {
      console.log("timer finished");
      finishVoiceClip();
    }, 3000);
  } catch (err) {
    talkStatus.textContent = "Mic error: " + err.message;
    await cleanupVoiceClip({ resumeListen: true });
  }
}

function finishVoiceClip() {
  if (!recorder || recorder.state !== "recording") {
    return;
  }

  try {
    if (typeof recorder.requestData === "function") {
      recorder.requestData();
    }
    recorder.stop();
  } catch (err) {
    talkStatus.textContent = "Failed to stop recording: " + err.message;
    cleanupVoiceClip({ resumeListen: true });
  }
}

function cancelVoiceClip(reason) {
  if (!isRecording && !recorder) {
    return;
  }

  console.log("recording canceled", reason);
  talkStatus.textContent = "Recording canceled";
  shouldUploadRecording = false;

  if (recorder && recorder.state === "recording") {
    try {
      recorder.stop();
    } catch (err) {
      console.log("recorder stop failed during cancel", err);
      cleanupVoiceClip({ resumeListen: true });
    }
  } else {
    cleanupVoiceClip({ resumeListen: true });
  }
}

talkBtn.addEventListener("click", startVoiceClip);

window.addEventListener("pagehide", () => cancelVoiceClip("pagehide"));
window.addEventListener("beforeunload", () => cancelVoiceClip("beforeunload"));


// Realtime WebRTC audio
const webrtcToggle = document.getElementById("webrtcToggle");
const webrtcListenToggle = document.getElementById("webrtcListenToggle");
const webrtcTalkToggle = document.getElementById("webrtcTalkToggle");
const webrtcStatus = document.getElementById("webrtcStatus");
const webrtcRemoteAudio = document.getElementById("webrtcRemoteAudio");

let webrtcPc = null;
let webrtcLocalStream = null;
let webrtcRemoteStream = null;
let webrtcPeerId = null;
let webrtcTalkEnabled = false;
let webrtcListenEnabled = false;
let webrtcConnecting = false;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function setWebrtcStatus(message, isError = false) {
  webrtcStatus.textContent = message;
  webrtcStatus.classList.toggle("error", isError);
}

function updateWebrtcButtons() {
  const connected = Boolean(webrtcPc) && !webrtcConnecting;
  const hasLocalAudioTrack = Boolean(webrtcLocalStream?.getAudioTracks()?.length);
  webrtcListenToggle.disabled = !connected;
  webrtcTalkToggle.disabled = !connected || (!hasLocalAudioTrack && !isIOS);

  if (cameraSection) {
    let audioState = "disconnected";
    if (webrtcConnecting) {
      audioState = "connecting";
    } else if (connected) {
      audioState = "connected";
    }
    cameraSection.dataset.audioState = audioState;
    cameraSection.dataset.audioListen = webrtcListenEnabled ? "on" : "off";
    cameraSection.dataset.audioTalk = webrtcTalkEnabled ? "on" : "off";
  }
}

function stopWebrtcLocalTracks() {
  if (webrtcLocalStream) {
    webrtcLocalStream.getTracks().forEach((track) => track.stop());
  }
  webrtcLocalStream = null;
}

function waitForIceGatheringComplete(pc) {
  if (pc.iceGatheringState === "complete") {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      pc.removeEventListener("icegatheringstatechange", onStateChange);
      resolve();
    }, 3000);

    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") {
        clearTimeout(timeout);
        pc.removeEventListener("icegatheringstatechange", onStateChange);
        resolve();
      }
    };
    pc.addEventListener("icegatheringstatechange", onStateChange);
  });
}

async function closeWebrtcAudio({ notifyServer = true, statusMessage = "Disconnected" } = {}) {
  const peerIdToClose = webrtcPeerId;
  const pcToClose = webrtcPc;

  webrtcPc = null;
  webrtcPeerId = null;
  webrtcConnecting = false;
  webrtcTalkEnabled = false;
  webrtcListenEnabled = false;

  stopWebrtcLocalTracks();

  if (pcToClose) {
    pcToClose.ontrack = null;
    pcToClose.onconnectionstatechange = null;
    pcToClose.oniceconnectionstatechange = null;
    pcToClose.close();
  }

  if (webrtcRemoteAudio) {
    webrtcRemoteAudio.pause();
    webrtcRemoteAudio.srcObject = null;
    webrtcRemoteAudio.muted = false;
  }
  webrtcRemoteStream = null;

  updateWebrtcButtons();
  setWebrtcStatus(statusMessage);

  if (notifyServer && peerIdToClose) {
    try {
      await fetch("/webrtc/audio/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peer_id: peerIdToClose }),
        keepalive: true,
      });
    } catch (err) {
      console.log("WebRTC server close notification failed", err);
    }
  }
}

async function sendWebrtcOffer(pc) {
  const response = await fetch("/webrtc/audio/offer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(pc.localDescription),
  });

  let answer = null;
  try {
    answer = await response.json();
  } catch (err) {
    throw new Error("invalid JSON answer from rover");
  }

  if (!response.ok || answer.ok === false) {
    throw new Error(answer.error || "rover rejected WebRTC offer");
  }

  webrtcPeerId = answer.peer_id || webrtcPeerId || null;
  await pc.setRemoteDescription(answer);
}

async function createWebrtcPeer({ includeMic = false, micStream = null, iosListenOnly = false } = {}) {
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });

  webrtcPc = pc;
  webrtcRemoteStream = new MediaStream();
  webrtcRemoteAudio.srcObject = webrtcRemoteStream;
  webrtcRemoteAudio.muted = false;

  pc.ontrack = (event) => {
    event.streams[0]?.getAudioTracks().forEach((track) => webrtcRemoteStream.addTrack(track));
    if (!event.streams[0]) {
      webrtcRemoteStream.addTrack(event.track);
    }
    if (webrtcListenEnabled) {
      webrtcRemoteAudio.play().catch((err) => {
        setWebrtcStatus("WebRTC error: " + err.message, true);
      });
    }
  };

  pc.onconnectionstatechange = () => {
    console.log("WebRTC connection state", pc.connectionState);
    if (pc.connectionState === "connected") {
      setWebrtcStatus("Connected");
    } else if (["failed", "closed", "disconnected"].includes(pc.connectionState)) {
      closeWebrtcAudio({ notifyServer: false, statusMessage: "Disconnected" });
    }
  };

  pc.oniceconnectionstatechange = () => {
    console.log("WebRTC ICE state", pc.iceConnectionState);
  };

  if (iosListenOnly) {
    pc.addTransceiver("audio", { direction: "recvonly" });
    webrtcTalkEnabled = false;
  }

  if (includeMic) {
    const stream = micStream || await navigator.mediaDevices.getUserMedia({ audio: true });
    const micTrack = stream.getAudioTracks()[0];
    if (!micTrack) {
      throw new Error("microphone did not provide an audio track");
    }
    webrtcLocalStream = stream;
    if (!isIOS) {
      micTrack.enabled = false;
    }
    pc.addTrack(micTrack, stream);
  }

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGatheringComplete(pc);
  await sendWebrtcOffer(pc);

  return pc;
}

async function enableWebrtcTalkIOS() {
  setWebrtcStatus("Requesting iPhone microphone...");
  const micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const micTrack = micStream.getAudioTracks()[0];
  if (!micTrack) {
    throw new Error("iPhone microphone did not provide an audio track");
  }

  await closeWebrtcAudio({ notifyServer: true, statusMessage: "Reconnecting with iPhone microphone..." });

  webrtcConnecting = true;
  updateWebrtcButtons();
  webrtcListenEnabled = true;
  await createWebrtcPeer({ includeMic: true, micStream });
  webrtcConnecting = false;
  webrtcTalkEnabled = true;
  updateWebrtcButtons();
  await setWebrtcListen(true);
  setWebrtcStatus("iPhone microphone active");
}

async function disableWebrtcTalkIOS() {
  await closeWebrtcAudio({ notifyServer: true, statusMessage: "iPhone microphone stopped" });

  webrtcConnecting = true;
  updateWebrtcButtons();
  setWebrtcStatus("Reconnecting listen-only...");
  await createWebrtcPeer({ iosListenOnly: true });
  webrtcConnecting = false;
  webrtcListenEnabled = true;
  webrtcTalkEnabled = false;
  updateWebrtcButtons();
  await setWebrtcListen(true);
  setWebrtcStatus("iPhone microphone stopped");
}

async function setWebrtcTalk(enabled) {
  if (!webrtcPc) {
    return;
  }

  if (isIOS) {
    try {
      if (enabled) {
        await enableWebrtcTalkIOS();
      } else {
        await disableWebrtcTalkIOS();
      }
    } catch (err) {
      webrtcTalkEnabled = false;
      updateWebrtcButtons();
      setWebrtcStatus("iPhone microphone error: " + err.message, true);
    }
    return;
  }

  webrtcTalkEnabled = enabled;
  if (webrtcLocalStream) {
    webrtcLocalStream.getAudioTracks().forEach((track) => {
      track.enabled = enabled;
    });
  }
  updateWebrtcButtons();
  setWebrtcStatus(enabled ? "Talk ON" : "Talk OFF");
}

async function setWebrtcListen(enabled) {
  webrtcListenEnabled = enabled;
  if (webrtcRemoteAudio) {
    webrtcRemoteAudio.muted = !enabled;
    if (enabled) {
      try {
        await webrtcRemoteAudio.play();
      } catch (err) {
        setWebrtcStatus("WebRTC error: " + err.message, true);
        webrtcListenEnabled = false;
      }
    } else {
      webrtcRemoteAudio.pause();
    }
  }
  updateWebrtcButtons();
  if (!webrtcStatus.classList.contains("error")) {
    setWebrtcStatus(enabled ? "Listen ON" : "Listen OFF");
  }
}

async function connectWebrtcAudio() {
  if (webrtcPc || webrtcConnecting) {
    return;
  }

  if (!window.RTCPeerConnection || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setWebrtcStatus("WebRTC error: browser realtime audio is not supported", true);
    return;
  }

  webrtcConnecting = true;
  setWebrtcStatus("Connecting...");
  updateWebrtcButtons();

  try {
    if (isIOS) {
      await createWebrtcPeer({ iosListenOnly: true });
      webrtcTalkEnabled = false;
    } else {
      await createWebrtcPeer({ includeMic: true });
      webrtcTalkEnabled = false;
    }

    webrtcConnecting = false;
    webrtcListenEnabled = true;
    updateWebrtcButtons();
    setWebrtcStatus(isIOS ? "Connected (iOS mode: tap Talk ON to start microphone)" : "Connected");
    await setWebrtcListen(true);
    if (!isIOS) {
      await setWebrtcTalk(false);
    }
  } catch (err) {
    await closeWebrtcAudio({ notifyServer: Boolean(webrtcPeerId), statusMessage: "WebRTC error: " + err.message });
    webrtcStatus.classList.add("error");
  }
}

webrtcToggle.addEventListener("click", () => {
  if (webrtcPc || webrtcConnecting) {
    closeWebrtcAudio({ statusMessage: "Disconnected" });
  } else {
    connectWebrtcAudio();
  }
});
webrtcTalkToggle.addEventListener("click", async () => setWebrtcTalk(!webrtcTalkEnabled));
webrtcListenToggle.addEventListener("click", () => setWebrtcListen(!webrtcListenEnabled));

window.addEventListener("pagehide", () => {
  closeWebrtcAudio({ statusMessage: "Disconnected" });
  stopAllCameras();
});
window.addEventListener("beforeunload", () => {
  closeWebrtcAudio({ statusMessage: "Disconnected" });
  stopAllCameras();
});

updateWebrtcButtons();

// Drive controls
const driveLeft = document.getElementById("driveLeft");
const driveRight = document.getElementById("driveRight");
const driveTrimLimited = document.getElementById("driveTrimLimited");
const emergencyStop = document.getElementById("emergencyStop");
const drivePad = document.getElementById("drivePad");
const joystickDrive = document.getElementById("joystickDrive");
const joystickBase = document.getElementById("joystickBase");
const joystickKnob = document.getElementById("joystickKnob");
const joystickGearToggle = document.getElementById("joystickGearToggle");
const DRIVE_STYLE_KEY = "kitty-rover.drive-style";
const DRIVE_REPEAT_MS = 200;
const JOYSTICK_REPEAT_MS = 40;
const MIN_PWM = Number(drivePad.dataset.minPwm);
const joystickSteering = window.KittyRoverJoystick?.createSteering(MIN_PWM);

let driveRepeatTimer = null;
let activeDrivePointer = null;
let driveSequence = 0;
let lastDriveRevision = -1;
let driveStyle = "dpad";
let joystickGear = "low";

function updateDriveStatus(status) {
  if (!status) return;
  if (Number.isSafeInteger(status.revision)) {
    if (status.revision < lastDriveRevision) return;
    lastDriveRevision = status.revision;
  }

  driveLeft.textContent = status.left;
  driveRight.textContent = status.right;
  driveTrimLimited.hidden = !status.trim_limited;
}

if (socket) {
  socket.on("drive_status", updateDriveStatus);
}

// --------------------------------------------------------------------------
// Single-controller slot
//
// On every (re)connect the page claims the controller slot. If another
// device already holds it we surface a blocking "Rover In Use" overlay with
// a Take Control button that emits control_steal -- the other device gets
// control_booted and sees its own overlay. The server enforces this on the
// drive/stop sockets too, so a broken client cannot bypass the lock.
// --------------------------------------------------------------------------
const controlLockOverlay = document.getElementById("controlLockOverlay");
const controlLockTakeBtn = document.getElementById("controlLockTake");
const settingsToggle = document.getElementById("settingsToggle");
const settingsSheet = document.getElementById("settingsSheet");
const settingsClose = document.getElementById("settingsClose");
const driveStyleChoices = document.getElementById("driveStyleChoices");
const driveStyleOptions = [...driveStyleChoices.querySelectorAll("input")];
const motorTrim = document.getElementById("motorTrim");
const motorTrimValue = document.getElementById("motorTrimValue");
const motorTrimLeft = document.getElementById("motorTrimLeft");
const motorTrimRight = document.getElementById("motorTrimRight");
const motorTrimSave = document.getElementById("motorTrimSave");
const motorTrimReset = document.getElementById("motorTrimReset");
const motorTrimStatus = document.getElementById("motorTrimStatus");
let hasDriveControl = false;
let driveToken = null;
let settingsReady = false;
let settingsPending = false;
let settingsSaving = false;
let controlReleaseRequest = null;

function holdsDriveControl() {
  return socket?.connected && hasDriveControl && !controlReleaseRequest;
}

function canDrive() {
  return holdsDriveControl() && !settingsSheet.open;
}

function showDriveStyle(style) {
  driveStyle = style === "joystick" && joystickSteering ? "joystick" : "dpad";
  drivePad.hidden = driveStyle !== "dpad";
  joystickDrive.hidden = driveStyle !== "joystick";
  for (const option of driveStyleOptions) option.checked = option.value === driveStyle;
}

function updateSettingsControls() {
  settingsToggle.disabled = !holdsDriveControl();
  settingsToggle.setAttribute("aria-expanded", String(settingsSheet.open));
  settingsClose.disabled = settingsPending || settingsSaving;
  const editable = settingsReady && !settingsPending && !settingsSaving;
  driveStyleChoices.disabled = !editable;
  motorTrim.disabled = !editable;
  motorTrimSave.disabled = !editable;
  motorTrimReset.disabled = !editable;
}

function renderMotorTrim(trim) {
  const label = `${trim > 0 ? "+" : ""}${trim}%`;
  motorTrim.value = trim;
  motorTrim.setAttribute("aria-valuetext", label);
  motorTrimValue.value = label;
  motorTrimLeft.textContent = `${100 + Math.min(0, trim)}%`;
  motorTrimRight.textContent = `${100 - Math.max(0, trim)}%`;
}

function setMotorTrimStatus(message, error = false) {
  motorTrimStatus.textContent = message;
  motorTrimStatus.classList.toggle("error", error);
}

function resetDriveControl() {
  hasDriveControl = false;
  driveToken = null;
  settingsReady = false;
  settingsPending = false;
  settingsSaving = false;
  clearDriveInput();
  if (settingsSheet.open) settingsSheet.close();
  setMotorTrimStatus("");
  updateSettingsControls();
}

function showControlLock() {
  resetDriveControl();
  if (!controlLockOverlay) return;
  controlLockOverlay.hidden = false;
  controlLockOverlay.setAttribute("aria-hidden", "false");
}

function hideControlLock() {
  if (!controlLockOverlay) return;
  controlLockOverlay.hidden = true;
  controlLockOverlay.setAttribute("aria-hidden", "true");
}

// Suppress reclaims while a departing page gives up the slot. If the browser
// restores the page, wait for that release before trying to claim it again.
function releaseControlLock() {
  if (!socket?.id || controlReleaseRequest) return;
  controlReleaseRequest = fetch("/control/release", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sid: socket.id }),
    keepalive: true,
  }).catch(() => {});
}

if (socket) {
  // (Re)claim the slot on every connect. Socket.IO fires "connect" once
  // initially and again on each automatic reconnect, so we don't need
  // separate reconnect handling.
  socket.on("connect", () => {
    lastDriveRevision = -1;
    resetDriveControl();
    if (!controlReleaseRequest) socket.emit("control_claim");
  });
  socket.on("disconnect", () => {
    lastDriveRevision = -1;
    resetDriveControl();
  });
  socket.on("control_granted", (state) => {
    if (controlReleaseRequest || hasDriveControl || !state?.drive_token) return;
    hasDriveControl = true;
    driveToken = state.drive_token;
    hideControlLock();
    if (state.open) {
      showDriveStyle(driveStyle);
      settingsSheet.showModal();
      settingsReady = true;
    }
    renderMotorTrim(state.trim_percent);
    updateSettingsControls();
  });
  socket.on("control_denied", showControlLock);
  socket.on("control_booted", showControlLock);
  // Another client released the slot (clean close or timeout) -- retry.
  socket.on("control_available", () => {
    if (controlReleaseRequest) return;
    socket.emit("control_claim");
  });
}

function stopAndReleaseControl() {
  stopDriveInput();
  releaseControlLock();
}

window.addEventListener("pagehide", stopAndReleaseControl);
window.addEventListener("beforeunload", stopAndReleaseControl);
window.addEventListener("pageshow", async (event) => {
  if (!event.persisted) return;
  resetDriveControl();
  const release = controlReleaseRequest;
  await release;
  if (controlReleaseRequest !== release) return;
  controlReleaseRequest = null;
  if (socket?.connected) socket.emit("control_claim");
});

if (controlLockTakeBtn) {
  controlLockTakeBtn.addEventListener("click", () => {
    if (socket?.connected) {
      socket.emit("control_steal");
    }
  });
}

async function changeDriveSettings(open) {
  if (!holdsDriveControl() || settingsPending || settingsSaving) return;
  stopDriveInput();
  if (open) {
    showDriveStyle(driveStyle);
    settingsSheet.showModal();
  }
  settingsReady = false;
  settingsPending = true;
  setMotorTrimStatus(open ? "Stopping drive…" : "Closing Settings…");
  updateSettingsControls();

  let token = driveToken;
  try {
    let result = await socket.timeout(3000).emitWithAck("drive_settings", { open, drive_token: token });
    if (driveToken !== token) return;
    if (!result?.ok && result?.drive_token) {
      // A prior transition may have succeeded after its acknowledgement timed out.
      token = result.drive_token;
      driveToken = token;
      result = await socket.timeout(3000).emitWithAck("drive_settings", { open, drive_token: token });
      if (driveToken !== token) return;
    }
    if (result?.drive_token) {
      token = result.drive_token;
      driveToken = token;
    }
    if (!result?.ok || !result.drive_token || result.open !== open) {
      setMotorTrimStatus(result?.error || "Settings could not be confirmed. Try closing Settings again.", true);
      return;
    }
    if (open) {
      renderMotorTrim(result.trim_percent);
      settingsReady = true;
      setMotorTrimStatus("");
    } else {
      showDriveStyle(driveStyleOptions.find((option) => option.checked)?.value);
      try { localStorage.setItem(DRIVE_STYLE_KEY, driveStyle); } catch { /* storage is optional */ }
      settingsSheet.close();
    }
  } catch {
    if (driveToken === token) {
      setMotorTrimStatus("Settings could not be confirmed. Close Settings to restore driving.", true);
    }
  } finally {
    if (driveToken === token) {
      settingsPending = false;
      updateSettingsControls();
      if (!settingsSheet.open) settingsToggle.focus();
      else if (!settingsSheet.contains(document.activeElement)) settingsClose.focus();
    }
  }
}

async function saveMotorTrim(trim, successMessage) {
  if (!holdsDriveControl() || !settingsReady || settingsPending || settingsSaving) return;
  settingsSaving = true;
  setMotorTrimStatus("Saving…");
  updateSettingsControls();
  const token = driveToken;
  try {
    const result = await socket.timeout(5000).emitWithAck("save_motor_calibration", {
      trim_percent: trim,
      drive_token: token,
    });
    if (driveToken !== token) return;
    if (Number.isInteger(result?.trim_percent)) renderMotorTrim(result.trim_percent);
    setMotorTrimStatus(result?.ok ? successMessage : result?.error || "Calibration could not be saved.", !result?.ok);
  } catch {
    if (driveToken === token) setMotorTrimStatus("Save could not be confirmed. Try again.", true);
  } finally {
    if (driveToken === token) {
      settingsSaving = false;
      updateSettingsControls();
    }
  }
}

settingsToggle.addEventListener("click", () => changeDriveSettings(true));
settingsClose.addEventListener("click", () => changeDriveSettings(false));
settingsSheet.addEventListener("cancel", (event) => {
  event.preventDefault();
  changeDriveSettings(false);
});
settingsSheet.addEventListener("click", (event) => {
  if (event.target !== settingsSheet) return;
  const bounds = settingsSheet.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top) {
    changeDriveSettings(false);
  }
});
motorTrim.addEventListener("input", () => {
  renderMotorTrim(Number(motorTrim.value));
  setMotorTrimStatus("Unsaved changes");
});
motorTrimSave.addEventListener("click", () => saveMotorTrim(Number(motorTrim.value), "Calibration saved."));
motorTrimReset.addEventListener("click", () => saveMotorTrim(0, "Calibration reset to default."));

// --- gear: scales the d-pad's authored magnitudes (forward 180 == HIGH) ---
const GEAR_HIGH = 180;
const GEAR_LOW = 80;
const gearToggle = document.getElementById("gearToggle");
let currentGear = "low";
let gearScale = GEAR_LOW / GEAR_HIGH;

function applyGear(gear) {
  currentGear = gear;
  gearScale = gear === "high" ? 1 : GEAR_LOW / GEAR_HIGH;
  if (gearToggle) {
    gearToggle.textContent = gear === "high" ? "HI" : "LO";
    gearToggle.dataset.gear = gear;
  }
}

function withFloor(v) {
  if (v === 0) return 0;
  return Math.sign(v) * Math.min(255, Math.max(MIN_PWM, Math.abs(v)));
}

function nextDriveCommand() {
  return { drive_token: driveToken, sequence: ++driveSequence };
}

function sendDrive(left, right) {
  if (!canDrive()) return;
  socket.volatile.emit("drive", { left, right, control_style: driveStyle, ...nextDriveCommand() });
}

if (gearToggle) {
  gearToggle.addEventListener("click", () =>
    applyGear(currentGear === "high" ? "low" : "high"));
}
applyGear("low");   // default to LOW for first hardware test

function sendStop(event = "stop") {
  if (holdsDriveControl()) socket.emit(event, nextDriveCommand());
}

function clearDriveInput() {
  if (driveRepeatTimer !== null) {
    clearInterval(driveRepeatTimer);
    driveRepeatTimer = null;
  }
  if (activeDrivePointer === null) return;
  const { element, pointerId } = activeDrivePointer;
  activeDrivePointer = null;
  if (element === joystickBase) {
    joystickBase.classList.remove("is-held");
    setKnobPosition(0, 0);
    joystickSteering.reset();
  } else {
    element.classList.remove("active");
  }
  gearToggle.disabled = false;
  joystickGearToggle.disabled = false;
  if (element.hasPointerCapture(pointerId)) {
    try { element.releasePointerCapture(pointerId); } catch { /* pointer already ended */ }
  }
}

function stopDriveInput(event) {
  clearDriveInput();
  sendStop(event);
}

function captureDrivePointer(event) {
  if (!canDrive() || document.hidden || activeDrivePointer || event.button !== 0) return false;
  const element = event.currentTarget;
  try { element.setPointerCapture(event.pointerId); } catch { return false; }
  activeDrivePointer = { element, pointerId: event.pointerId };
  gearToggle.disabled = true;
  joystickGearToggle.disabled = true;
  return true;
}

function startDriveRepeat(sendLatest, interval) {
  sendLatest();
  driveRepeatTimer = setInterval(sendLatest, interval);
}

function isActiveDrivePointer(event) {
  return activeDrivePointer?.element === event.currentTarget && activeDrivePointer.pointerId === event.pointerId;
}

function stopDrivePointer(event) {
  if (isActiveDrivePointer(event)) stopDriveInput();
}

document.querySelectorAll(".driveBtn").forEach((btn) => {
  const left = parseInt(btn.dataset.left, 10);
  const right = parseInt(btn.dataset.right, 10);

  btn.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    if (driveStyle !== "dpad" || !captureDrivePointer(event)) return;
    startDriveRepeat(() => {
      sendDrive(withFloor(Math.round(left * gearScale)), withFloor(Math.round(right * gearScale)));
    }, DRIVE_REPEAT_MS);
    btn.classList.add("active");
  });

  btn.addEventListener("pointerup", stopDrivePointer);
  btn.addEventListener("pointercancel", stopDrivePointer);
  btn.addEventListener("pointerleave", stopDrivePointer);
  btn.addEventListener("lostpointercapture", stopDrivePointer);
});

joystickGearToggle.addEventListener("click", () => {
  if (activeDrivePointer) return;
  joystickGear = joystickGear === "low" ? "high" : "low";
  joystickGearToggle.dataset.gear = joystickGear;
  joystickGearToggle.textContent = joystickGear === "high" ? "HI" : "LO";
  joystickGearToggle.setAttribute("aria-label", `Joystick gear: ${joystickGear === "high" ? "High" : "Low"}`);
});

function setKnobPosition(x, y) {
  joystickKnob.style.setProperty("--knob-x", `${x}px`);
  joystickKnob.style.setProperty("--knob-y", `${y}px`);
}

function updateJoystickSample(event) {
  const base = joystickBase.getBoundingClientRect();
  const knob = joystickKnob.getBoundingClientRect();
  const travel = Math.min(base.width - knob.width, base.height - knob.height) / 2;
  if (travel <= 0) {
    stopDriveInput();
    return;
  }

  const dx = event.clientX - (base.left + base.width / 2);
  const dy = event.clientY - (base.top + base.height / 2);
  const distance = Math.hypot(dx, dy);
  const scale = distance > travel ? travel / distance : 1;
  setKnobPosition(dx * scale, dy * scale);

  const pointer = activeDrivePointer;
  if (distance / travel <= window.KittyRoverJoystick.DEADZONE_RADIUS + Number.EPSILON) {
    if (pointer.sample !== null) {
      pointer.sample = null;
      joystickSteering.reset();
      sendStop();
    }
    return;
  }
  pointer.sample = { x: dx * scale / travel, y: -dy * scale / travel };
}

function sendJoystickSample() {
  const sample = activeDrivePointer?.sample;
  if (!sample) return;
  const { left, right } = joystickSteering.sample(sample.x, sample.y, joystickGear);
  sendDrive(left, right);
}

joystickBase.addEventListener("pointerdown", (event) => {
  if (driveStyle !== "joystick" || !captureDrivePointer(event)) return;
  event.preventDefault();
  joystickBase.classList.add("is-held");
  updateJoystickSample(event);
  if (activeDrivePointer) startDriveRepeat(sendJoystickSample, JOYSTICK_REPEAT_MS);
});

joystickBase.addEventListener("pointermove", (event) => {
  if (!isActiveDrivePointer(event)) return;
  // Chorded mouse buttons can delay pointerup until the last button is released.
  if (event.pointerType === "mouse" && !(event.buttons & 1)) {
    stopDriveInput();
    return;
  }
  updateJoystickSample(event);
});
joystickBase.addEventListener("pointerup", stopDrivePointer);
joystickBase.addEventListener("pointercancel", stopDrivePointer);
joystickBase.addEventListener("lostpointercapture", stopDrivePointer);

let savedDriveStyle;
try { savedDriveStyle = localStorage.getItem(DRIVE_STYLE_KEY); } catch { /* storage is optional */ }
showDriveStyle(savedDriveStyle);

emergencyStop.addEventListener("pointerdown", (event) => {
  if (event.button === 0) stopDriveInput("emergency_stop");
});
emergencyStop.addEventListener("click", (event) => {
  if (event.detail === 0) stopDriveInput("emergency_stop");
});

window.addEventListener("blur", () => stopDriveInput());
window.addEventListener("resize", () => {
  if (activeDrivePointer?.element === joystickBase) stopDriveInput();
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    cancelVoiceClip("visibility hidden");
    stopDriveInput();
    stopAllCameras();
  }
});

// System appliance controls
const batteryPercent = document.getElementById("batteryPercent");
const batteryStatus = document.getElementById("batteryStatus");
const cpuTemp = document.getElementById("cpuTemp");
const cpuUsage = document.getElementById("cpuUsage");
const ramUsage = document.getElementById("ramUsage");
const diskUsage = document.getElementById("diskUsage");
const uptime = document.getElementById("uptime");
const hostnameValue = document.getElementById("hostnameValue");
const lanIpValue = document.getElementById("lanIpValue");
const tailscaleIpValue = document.getElementById("tailscaleIpValue");
const interfacesValue = document.getElementById("interfacesValue");
const systemStatusMessage = document.getElementById("systemStatusMessage");
const refreshSystemStatus = document.getElementById("refreshSystemStatus");
const screenOff = document.getElementById("screenOff");
const screenOn = document.getElementById("screenOn");
const faceScreenToggle = document.getElementById("faceScreenToggle");
const faceScreenStatus = document.getElementById("faceScreenStatus");
const faceScreenClientStatus = document.getElementById("faceScreenClientStatus");
const faceVideoStatus = document.getElementById("faceVideoStatus");
const faceVideoPreview = document.getElementById("faceVideoPreview");
const faceVideoContainer = document.getElementById("faceVideoContainer");
const SYSTEM_REFRESH_MS = 10000;

let faceScreenRunning = false;
let faceScreenClientConnected = false;
let faceVideoPublishPc = null;
let faceVideoLocalStream = null;
let faceVideoActive = false;
let faceVideoPublishing = false;
let faceVideoPublisherId = null;
let faceSessionStarting = false;
let faceSessionStopping = false;
let faceSessionActive = false;
let faceScreenClientWaiters = [];
const faceVideoRtcConfig = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

// Make the face video PiP draggable (FaceTime-style). Once user drags, the
// container becomes left/top-anchored; before then it sits at the CSS default
// (top + right). Position is clamped to viewport, and re-clamped on resize.
if (faceVideoContainer) {
  let dragStartX = 0;
  let dragStartY = 0;
  let elemStartLeft = 0;
  let elemStartTop = 0;
  let isDragging = false;
  let userPositioned = false;

  faceVideoContainer.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    isDragging = true;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    const rect = faceVideoContainer.getBoundingClientRect();
    elemStartLeft = rect.left;
    elemStartTop = rect.top;
    // Swap from right-anchored (CSS default) to left/top-anchored on first drag.
    faceVideoContainer.style.right = "auto";
    faceVideoContainer.style.bottom = "auto";
    faceVideoContainer.style.left = elemStartLeft + "px";
    faceVideoContainer.style.top = elemStartTop + "px";
    faceVideoContainer.setPointerCapture(event.pointerId);
    faceVideoContainer.classList.add("dragging");
    userPositioned = true;
  });

  faceVideoContainer.addEventListener("pointermove", (event) => {
    if (!isDragging) return;
    const dx = event.clientX - dragStartX;
    const dy = event.clientY - dragStartY;
    const rect = faceVideoContainer.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - rect.width);
    const maxTop = Math.max(0, window.innerHeight - rect.height);
    const newLeft = Math.max(0, Math.min(maxLeft, elemStartLeft + dx));
    const newTop = Math.max(0, Math.min(maxTop, elemStartTop + dy));
    faceVideoContainer.style.left = newLeft + "px";
    faceVideoContainer.style.top = newTop + "px";
  });

  const endDrag = (event) => {
    if (!isDragging) return;
    isDragging = false;
    if (faceVideoContainer.hasPointerCapture(event.pointerId)) {
      faceVideoContainer.releasePointerCapture(event.pointerId);
    }
    faceVideoContainer.classList.remove("dragging");
  };

  faceVideoContainer.addEventListener("pointerup", endDrag);
  faceVideoContainer.addEventListener("pointercancel", endDrag);

  // Re-clamp on viewport resize / orientation change so the PiP can't end up
  // stranded offscreen if the user rotates their phone.
  window.addEventListener("resize", () => {
    if (!userPositioned || !faceVideoContainer.classList.contains("visible")) return;
    const rect = faceVideoContainer.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - rect.width);
    const maxTop = Math.max(0, window.innerHeight - rect.height);
    const clampedLeft = Math.max(0, Math.min(maxLeft, rect.left));
    const clampedTop = Math.max(0, Math.min(maxTop, rect.top));
    if (clampedLeft !== rect.left) {
      faceVideoContainer.style.left = clampedLeft + "px";
    }
    if (clampedTop !== rect.top) {
      faceVideoContainer.style.top = clampedTop + "px";
    }
  });
}

function setSystemMessage(message, isError = false) {
  systemStatusMessage.textContent = message;
  systemStatusMessage.classList.toggle("error", isError);
}

function formatBattery(battery) {
  if (!battery || battery.capacity_percent === null || battery.capacity_percent === undefined) {
    batteryPercent.textContent = "Unknown";
  } else {
    batteryPercent.textContent = battery.capacity_percent + "%";
  }

  batteryStatus.textContent = battery && battery.status ? "(" + battery.status + ")" : "(unknown)";
}

function formatCpuTemp(temp) {
  if (!temp || temp.celsius === null || temp.celsius === undefined) {
    cpuTemp.textContent = "Unknown";
    return;
  }

  cpuTemp.textContent = temp.celsius.toFixed(1) + " °C";
}

function formatPercentValue(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return "Unknown";
  }

  return Number(value).toFixed(1) + "%";
}

function formatResources(resources) {
  if (!resources) {
    cpuUsage.textContent = "Unknown";
    ramUsage.textContent = "Unknown";
    diskUsage.textContent = "Unknown";
    uptime.textContent = "Unknown";
    return;
  }

  cpuUsage.textContent = formatPercentValue(resources.cpu_percent);
  ramUsage.textContent = formatPercentValue(resources.ram_percent);
  diskUsage.textContent = formatPercentValue(resources.disk_percent);
  uptime.textContent = resources.uptime_human || "Unknown";
}

function formatNetwork(network) {
  if (!network) {
    hostnameValue.textContent = "Unknown";
    lanIpValue.textContent = "Unknown";
    tailscaleIpValue.textContent = "Unknown";
    interfacesValue.textContent = "Unknown";
    return;
  }

  hostnameValue.textContent = network.hostname || "Unknown";
  lanIpValue.textContent = Array.isArray(network.lan_ipv4) && network.lan_ipv4.length > 0
    ? network.lan_ipv4.join(", ")
    : "Unknown";
  tailscaleIpValue.textContent = network.tailscale_available && network.tailscale_ipv4
    ? network.tailscale_ipv4
    : "Unavailable";

  const compactInterfaces = Array.isArray(network.interfaces)
    ? network.interfaces
      .filter((iface) => iface && iface.is_up)
      .map((iface) => {
        const name = iface.name || "unknown";
        const ipv4 = Array.isArray(iface.ipv4) && iface.ipv4.length > 0 ? iface.ipv4.join(", ") : "no IPv4";
        return `${name}: ${ipv4}`;
      })
    : [];

  interfacesValue.textContent = compactInterfaces.length > 0 ? compactInterfaces.join("; ") : "Unknown";
}

function resolveFaceScreenClientWaiters(connected) {
  if (!faceScreenClientWaiters.length) return;

  const waiters = [...faceScreenClientWaiters];
  faceScreenClientWaiters = [];

  waiters.forEach(({ resolve, reject, timerId }) => {
    clearTimeout(timerId);
    if (connected) {
      resolve();
    } else {
      reject(new Error("Face Screen client disconnected"));
    }
  });
}

function updateFaceScreenToggleButton() {
  if (!faceScreenToggle) return;

  let state = "idle";
  if (faceSessionStarting) state = "starting";
  else if (faceSessionStopping) state = "stopping";
  else if (faceSessionActive) state = "active";

  document.body.dataset.faceState = state;
  faceScreenToggle.disabled = (state === "starting" || state === "stopping");
  faceScreenToggle.setAttribute(
    "aria-label",
    state === "active" || state === "starting" ? "Hide face screen" : "Show face screen"
  );
}

function waitForFaceScreenClient(timeoutMs = 10000) {
  if (faceScreenClientConnected) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timerId = setTimeout(() => {
      faceScreenClientWaiters = faceScreenClientWaiters.filter((entry) => entry.reject !== reject);
      reject(new Error(`Face Screen client did not connect within ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);

    faceScreenClientWaiters.push({ resolve, reject, timerId });
  });
}

function formatFaceScreen(faceScreen) {
  if (!faceScreenStatus || !faceScreenToggle) {
    return;
  }

  const isRunning = Boolean(faceScreen && faceScreen.running);
  const state = faceScreen && typeof faceScreen.state === "string" ? faceScreen.state : "unknown";

  if (isRunning) {
    faceScreenStatus.textContent = "Face Screen: Running";
  } else if (state === "inactive") {
    faceScreenStatus.textContent = "Face Screen: Stopped";
  } else {
    faceScreenStatus.textContent = "Face Screen: Unknown";
  }

  faceScreenRunning = isRunning;
  faceSessionActive = faceScreenRunning && faceVideoActive;
  updateFaceScreenToggleButton();
}

// Phase 4: derive warning flags + battery pill state from raw status data.
// Sets data attributes on <body> and individual stat rows so CSS can react;
// also updates the battery icon fill width and the pill percent readout.
function applySystemWarnings(data) {
  const battery = data && data.battery;
  const cpuTempData = data && data.cpu_temp;
  const resources = data && data.resources;

  // --- Battery: level bucket + pill text + fill width ---
  let batteryLevel = "unknown";
  let batteryPct = null;
  if (battery && typeof battery.capacity_percent === "number") {
    batteryPct = battery.capacity_percent;
    if (batteryPct < 20) batteryLevel = "low";
    else if (batteryPct < 50) batteryLevel = "med";
    else batteryLevel = "ok";
  }
  document.body.dataset.batteryLevel = batteryLevel;

  const isCharging = battery && typeof battery.status === "string"
    && battery.status.toLowerCase() === "charging";
  document.body.dataset.batteryCharging = isCharging ? "yes" : "no";

  const pillPercent = document.getElementById("batteryPercentPill");
  if (pillPercent) {
    pillPercent.textContent = batteryPct !== null ? batteryPct + "%" : "--";
  }
  const pillFill = document.querySelector(".batteryIcon__fill");
  if (pillFill) {
    const clamped = batteryPct !== null ? Math.max(0, Math.min(100, batteryPct)) : 0;
    pillFill.style.width = clamped + "%";
  }

  // --- Per-row warnings ---
  const rowWarnings = {
    battery: batteryLevel === "low",
    cpuTemp: cpuTempData && typeof cpuTempData.celsius === "number" && cpuTempData.celsius > 80,
    ramUsage: resources && typeof resources.ram_percent === "number" && resources.ram_percent > 90,
    diskUsage: resources && typeof resources.disk_percent === "number" && resources.disk_percent > 90,
  };

  let anyWarning = false;
  for (const [stat, warn] of Object.entries(rowWarnings)) {
    const row = document.querySelector(`[data-stat="${stat}"]`);
    if (row) {
      if (warn) {
        row.setAttribute("data-warn", "");
      } else {
        row.removeAttribute("data-warn");
      }
    }
    if (warn) anyWarning = true;
  }

  document.body.dataset.systemWarnings = anyWarning ? "1" : "0";
}


function updateFaceScreenClientStatus(connected, message = "") {
  faceScreenClientConnected = connected;
  if (!faceScreenClientStatus) {
    return;
  }

  faceScreenClientStatus.textContent = `Face Screen Client: ${connected ? "Connected" : "Not Connected"}`;

  if (message && faceScreenStatus) {
    faceScreenStatus.textContent = `Face Screen: ${message}`;
  }

  if (connected) {
    resolveFaceScreenClientWaiters(true);
  } else {
    faceSessionActive = false;
    updateFaceScreenToggleButton();
  }
}

function setFaceVideoStatus(message, isError = false) {
  if (!faceVideoStatus) return;
  faceVideoStatus.textContent = message;
  faceVideoStatus.classList.toggle("error", isError);
}

function clearFaceVideoPreview() {
  if (!faceVideoPreview) return;
  faceVideoPreview.pause();
  faceVideoPreview.srcObject = null;
  if (faceVideoContainer) {
    faceVideoContainer.classList.remove("visible");
  }
}

function stopFaceVideoLocalTracks() {
  if (faceVideoLocalStream) {
    faceVideoLocalStream.getTracks().forEach((track) => track.stop());
  }
  faceVideoLocalStream = null;
  clearFaceVideoPreview();
}

function closeFaceVideoPublishPeer() {
  if (faceVideoPublishPc) {
    faceVideoPublishPc.onconnectionstatechange = null;
    faceVideoPublishPc.oniceconnectionstatechange = null;
    faceVideoPublishPc.close();
  }
  faceVideoPublishPc = null;
}

function stopFaceVideoLocally(statusMessage = "Face Video stopped") {
  closeFaceVideoPublishPeer();
  stopFaceVideoLocalTracks();
  faceVideoActive = false;
  faceVideoPublishing = false;
  faceSessionActive = false;
  updateFaceScreenToggleButton();
  setFaceVideoStatus(statusMessage);
}

async function stopFaceVideo({ notify = true, statusMessage = "Face Video stopped" } = {}) {
  const publisherIdToClose = faceVideoPublisherId;
  stopFaceVideoLocally(statusMessage);
  faceVideoPublisherId = null;

  if (notify && publisherIdToClose) {
    try {
      await fetch("/webrtc/face_video/publish_close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publisher_id: publisherIdToClose }),
        keepalive: true,
      });
    } catch (err) {
      console.log("Face Video publish_close failed", err);
    }
  }
}

async function startFaceVideo() {
  if (!faceScreenClientConnected) {
    setFaceVideoStatus("Face Screen not connected. Click Show Face first.", true);
    return;
  }
  if (faceVideoPublishing) {
    setFaceVideoStatus("Face Video already publishing");
    return;
  }

  if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
    setFaceVideoStatus("Face Video error: browser video WebRTC is not supported", true);
    return;
  }

  await stopFaceVideo({ notify: true, statusMessage: "Face Video connecting..." });
  faceVideoPublishing = true;

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 15, max: 30 },
      },
      audio: false,
    });

    faceVideoLocalStream = stream;
    console.log("Face Video: camera acquired");
    setFaceVideoStatus("Face Video camera acquired");
    if (faceVideoPreview) {
      faceVideoPreview.srcObject = stream;
      if (faceVideoContainer) {
        faceVideoContainer.classList.add("visible");
      }
      faceVideoPreview.play().catch(() => {});
    }

    faceVideoPublishPc = new RTCPeerConnection(faceVideoRtcConfig);
    stream.getVideoTracks().forEach((track) => faceVideoPublishPc.addTrack(track, stream));

    faceVideoPublishPc.onconnectionstatechange = () => {
      if (!faceVideoPublishPc) return;
      const state = faceVideoPublishPc.connectionState;
      console.log("Face Video connectionState:", state);
      setFaceVideoStatus("Face Video connectionState: " + state, ["failed", "disconnected", "closed"].includes(state));
      if (state === "connected") {
        faceVideoActive = true;
        faceVideoPublishing = false;
        faceSessionActive = true;
        updateFaceScreenToggleButton();
        setFaceVideoStatus("Face Video active");
      } else if (["failed", "disconnected", "closed"].includes(state)) {
        stopFaceVideo({ notify: true, statusMessage: "Face Video stopped" });
      }
    };

    faceVideoPublishPc.oniceconnectionstatechange = () => {
      if (!faceVideoPublishPc) return;
      const state = faceVideoPublishPc.iceConnectionState;
      console.log("Face Video iceConnectionState:", state);
      setFaceVideoStatus("Face Video iceConnectionState: " + state, state === "failed");
    };

    const offer = await faceVideoPublishPc.createOffer();
    console.log("Face Video: offer created");
    setFaceVideoStatus("Face Video offer created");
    await faceVideoPublishPc.setLocalDescription(offer);
    await waitForIceGatheringComplete(faceVideoPublishPc);

    const response = await fetch("/webrtc/face_video/publish_offer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(faceVideoPublishPc.localDescription),
    });
    const payload = await response.json();
    if (response.status === 409) {
      throw new Error(payload?.error || "Face Video publisher already active");
    }
    if (!response.ok || payload?.ok === false) {
      throw new Error(payload?.error || `Face Video publish failed with HTTP ${response.status}`);
    }
    if (!payload?.sdp || !payload?.type || !payload?.publisher_id) {
      throw new Error("Face Video publish response missing sdp/type/publisher_id");
    }

    faceVideoPublisherId = payload.publisher_id;
    await faceVideoPublishPc.setRemoteDescription(new RTCSessionDescription({
      sdp: payload.sdp,
      type: payload.type,
    }));
    faceVideoActive = true;
    faceVideoPublishing = false;
    faceSessionActive = true;
    updateFaceScreenToggleButton();
    setFaceVideoStatus("Face Video publishing");
  } catch (err) {
    faceVideoPublishing = false;
    await stopFaceVideo({ notify: false, statusMessage: "Face Video error: " + err.message });
    if (faceVideoStatus) {
      faceVideoStatus.classList.add("error");
    }
  }
}

if (socket) {
  socket.on("face_screen_status", (payload) => {
    const connected = Boolean(payload && payload.connected);
    const message = payload && payload.message ? String(payload.message) : "";
    updateFaceScreenClientStatus(connected, message);
    if (!connected && (faceVideoActive || faceVideoPublishing)) {
      stopFaceVideo({ notify: true, statusMessage: "Face screen disconnected" });
    }
  });
}

async function refreshFaceScreenClientStatus() {
  try {
    const data = await fetchJsonOrThrow("/face_screen/status");
    updateFaceScreenClientStatus(Boolean(data.connected));
  } catch (err) {
    updateFaceScreenClientStatus(false);
  }
}


async function fetchJsonOrThrow(url, options = {}) {
  const response = await fetch(url, options);
  let data = null;

  try {
    data = await response.json();
  } catch (err) {
    throw new Error("Invalid JSON response from " + url);
  }

  if (!response.ok || data.ok === false) {
    throw new Error(data.error || "Request failed with HTTP " + response.status);
  }

  return data;
}

async function refreshSystemStatusNow() {
  try {
    setSystemMessage("Refreshing system status...");
    const data = await fetchJsonOrThrow("/system/status");
    formatBattery(data.battery);
    formatCpuTemp(data.cpu_temp);
    formatResources(data.resources);
    formatNetwork(data.network);
    formatFaceScreen(data.face_screen);
    applySystemWarnings(data);
    await refreshFaceScreenClientStatus();
    setSystemMessage("System status updated " + new Date().toLocaleTimeString());
  } catch (err) {
    setSystemMessage("System status error: " + err.message, true);
  }
}

async function postScreenControl(url, actionName) {
  try {
    setSystemMessage(actionName + "...");
    await fetchJsonOrThrow(url, { method: "POST" });
    setSystemMessage(actionName + " succeeded");
    await refreshSystemStatusNow();
  } catch (err) {
    setSystemMessage(actionName + " failed: " + err.message, true);
  }
}


async function startFaceSession() {
  if (faceSessionStarting || faceSessionStopping || faceSessionActive) {
    return;
  }

  faceSessionStarting = true;
  updateFaceScreenToggleButton();

  try {
    setSystemMessage("Show Face...");
    setFaceVideoStatus("Starting...", false);
    await fetchJsonOrThrow("/system/face_screen_start", { method: "POST" });
    await refreshSystemStatusNow();
    setSystemMessage("Waiting for Face Screen client...");
    await waitForFaceScreenClient(10000);

    await startFaceVideo();
    if (!faceVideoActive) {
      throw new Error("Face Video did not become active");
    }

    faceSessionActive = true;
    setSystemMessage("Show Face succeeded");
  } catch (err) {
    await stopFaceVideo({ notify: true, statusMessage: "Face Video stopped" });
    faceSessionActive = false;
    setFaceVideoStatus("Face Video error: " + err.message, true);
    setSystemMessage("Show Face failed: " + err.message, true);
  } finally {
    faceSessionStarting = false;
    updateFaceScreenToggleButton();
  }
}

async function stopFaceSession() {
  if (faceSessionStopping || faceSessionStarting) {
    return;
  }

  faceSessionStopping = true;
  updateFaceScreenToggleButton();

  try {
    setSystemMessage("Hide Face...");
    await stopFaceVideo({ notify: true, statusMessage: "Face Video stopped" });
    await fetchJsonOrThrow("/system/face_screen_stop", { method: "POST" });
    faceSessionActive = false;
    setSystemMessage("Hide Face succeeded");
    await refreshSystemStatusNow();
  } catch (err) {
    setSystemMessage("Hide Face failed: " + err.message, true);
  } finally {
    faceSessionStopping = false;
    updateFaceScreenToggleButton();
  }
}

async function postFaceScreenToggle() {
  if (faceSessionStarting || faceSessionStopping) return;
  if (faceSessionActive || faceScreenRunning || faceVideoActive || faceVideoPublishing) {
    await stopFaceSession();
  } else {
    await startFaceSession();
  }
}

refreshSystemStatus.addEventListener("click", refreshSystemStatusNow);
screenOff.addEventListener("click", () => postScreenControl("/system/screen_off", "Screen off"));
screenOn.addEventListener("click", () => postScreenControl("/system/screen_on", "Screen on"));
if (faceScreenToggle) {
  faceScreenToggle.addEventListener("click", postFaceScreenToggle);
}

window.addEventListener("pagehide", () => {
  stopFaceVideo({ notify: true, statusMessage: "Face Video stopped" });
});
window.addEventListener("beforeunload", () => {
  stopFaceVideo({ notify: true, statusMessage: "Face Video stopped" });
});

refreshSystemStatusNow();
setInterval(refreshSystemStatusNow, SYSTEM_REFRESH_MS);
