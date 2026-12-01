// Kitty Rover — ESP32 drivetrain firmware (tank drive)
// Protocol over USB serial @115200:  "M <left> <right>\n"  values -255..255
//                                     "stop" or "s"  -> halt

#include <ctype.h>
#include <stdlib.h>
#include <string.h>

// ---- pin map ----
const int L_RPWM = 25, L_LPWM = 26;   // LEFT  IBT-2
const int R_RPWM = 32, R_LPWM = 33;   // RIGHT IBT-2
const int EN     = 27;                // shared: R_EN + L_EN on BOTH boards

// ---- direction convention (positive = forward for both tracks) ----
const bool L_INVERT = false;
const bool R_INVERT = true;           // right motor is mounted mirrored

// ---- safety ----
const unsigned long DEADMAN_MS = 500; // no command for this long -> stop
unsigned long lastCmd = 0;
bool watchdogExpired = false;
char commandLine[32];
size_t lineLength = 0;
bool discardLine = false;

void setMotor(int rpwm, int lpwm, int speed, bool invert) {
  if (invert) speed = -speed;
  speed = constrain(speed, -255, 255);
  if (speed >= 0) { analogWrite(lpwm, 0); analogWrite(rpwm, speed); }
  else            { analogWrite(rpwm, 0); analogWrite(lpwm, -speed); }
}

void stopAll() {
  analogWrite(L_RPWM, 0); analogWrite(L_LPWM, 0);
  analogWrite(R_RPWM, 0); analogWrite(R_LPWM, 0);
}

void drive(int left, int right) {
  setMotor(L_RPWM, L_LPWM, left,  L_INVERT);
  setMotor(R_RPWM, R_LPWM, right, R_INVERT);
}

void setup() {
  pinMode(EN, OUTPUT);
  digitalWrite(EN, HIGH);             // enable both H-bridges
  stopAll();
  Serial.begin(115200);
  Serial.println("Rover ready. Send: M <left> <right>   e.g.  M 150 150");
  lastCmd = millis();
}

bool parseSpeed(char *&cursor, int &speed) {
  if (!isspace(static_cast<unsigned char>(*cursor))) return false;
  char *end;
  const long value = strtol(cursor, &end, 10);
  if (end == cursor || value < -255 || value > 255) return false;
  speed = static_cast<int>(value);
  cursor = end;
  return true;
}

void applyCommand(char *line) {
  while (isspace(static_cast<unsigned char>(*line))) ++line;
  char *end = line + strlen(line);
  while (end > line && isspace(static_cast<unsigned char>(end[-1]))) --end;
  *end = '\0';

  if (strcmp(line, "stop") == 0 || strcmp(line, "s") == 0) {
    stopAll();
  } else if (*line == 'M' || *line == 'm') {
    int left, right;
    ++line;
    if (!parseSpeed(line, left) || !parseSpeed(line, right) || *line != '\0') return;
    drive(left, right);
  } else {
    return;
  }
  lastCmd = millis();
  watchdogExpired = false;
}

void loop() {
  // Check the deadline even when bytes are arriving and cap work per loop.
  for (size_t i = 0; i < sizeof(commandLine); ++i) {
    if (!watchdogExpired && millis() - lastCmd >= DEADMAN_MS) {
      stopAll();
      watchdogExpired = true;
      discardLine = discardLine || lineLength != 0;
      lineLength = 0;
    }

    const int byte = Serial.read();
    if (byte < 0) return;
    if (byte == '\n') {
      if (!discardLine) {
        commandLine[lineLength] = '\0';
        applyCommand(commandLine);
      }
      lineLength = 0;
      discardLine = false;
    } else if (!discardLine) {
      if (lineLength == sizeof(commandLine) - 1 || byte == '\0') {
        discardLine = true;
      } else {
        commandLine[lineLength++] = static_cast<char>(byte);
      }
    }
  }
}
