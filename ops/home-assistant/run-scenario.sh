#!/usr/bin/env bash
# End-to-end scenario against a Home Assistant with the wake package.
# Usage: run-scenario.sh BASE_URL TOKEN   (docs/home-assistant.md)
set -u
B=$1; H="Authorization: Bearer $2"
st() { curl -s -H "$H" "$B/api/states/$1" | jq -r .state; }
attr() { curl -s -H "$H" "$B/api/states/$1" | jq -c ".attributes.$2"; }
svc() { curl -s -o /dev/null -H "$H" -XPOST "$B/api/services/$1" -d "$2"; }
answer() { svc input_text/set_value "{\"entity_id\":\"input_text.wake_answer\",\"value\":\"$1\"}"; sleep 2; }
expected() { curl -s -H "$H" -XPOST "$B/api/template" -d '{"template":"{{ states(\"input_text.wake_expected\") }}"}'; }
show() { echo "[$(date +%T)] $1: phase=$(st input_select.wake_phase) checkins=$(st counter.wake_checkins) q='$(st input_text.wake_question)' status='$(st sensor.wake_status)'"; }
waitphase() { for _ in $(seq 1 ${2:-100}); do [ "$(st input_select.wake_phase)" = "$1" ] && return 0; sleep 3; done; echo "TIMEOUT waiting for $1"; return 1; }
fail=0; check() { if [ "$2" = "$3" ]; then echo "  ok   $1 ($2)"; else echo "  FAIL $1: got '$2' want '$3'"; fail=1; fi; }

for e in "wake_checkin_minutes 1" "wake_checkin_count 2" "wake_answer_minutes 1"; do set -- $e
  svc input_number/set_value "{\"entity_id\":\"input_number.$1\",\"value\":$2}"; done
svc input_boolean/turn_on '{"entity_id":"input_boolean.wake_alarm_enabled"}'
WAKE=$(date -d '+1 min' +%H:%M:00)
svc input_datetime/set_datetime "{\"entity_id\":\"input_datetime.wake_time\",\"time\":\"$WAKE\"}"
show "alarm set for $WAKE"
waitphase ringing 40 || exit 1
sleep 5; show "wake time reached"
SPK=$(attr group.wake_speakers entity_id | jq -r ".[0] // empty")
if [ -n "$SPK" ]; then
  check "speaker $SPK playing" "$(st $SPK)" playing
  check "speaker volume" "$(attr $SPK volume_level | awk '{printf "%.2f", $1}')" "$(st input_number.wake_volume | awk '{printf "%.2f", $1/100}')"
else echo "  skip speaker checks (group.wake_speakers is empty)"; fi
answer 1; check "wrong answer keeps ringing" "$(st input_select.wake_phase)" ringing
answer "$(expected)"; check "right answer stops ringing" "$(st input_select.wake_phase)" awake
check "next check-in timer runs" "$(st timer.wake_next_checkin)" active
waitphase checkin 40 || exit 1; show "check-in 1 due"
check "answer deadline runs" "$(st timer.wake_answer_deadline)" active
echo "  (not answering: should start over in 1 min)"
waitphase ringing 40 || exit 1; show "missed check-in"
check "counter reset" "$(st counter.wake_checkins)" 0
answer "$(expected)"; show "answered the alarm again"
waitphase checkin 40 || exit 1; answer "$(expected)"; show "answered check-in 1"
check "one check-in done" "$(st counter.wake_checkins)" 1
waitphase checkin 40 || exit 1; answer "$(expected)"; show "answered check-in 2"
check "alarm finished" "$(st input_select.wake_phase)" idle
check "two check-ins done" "$(st counter.wake_checkins)" 2
exit $fail
