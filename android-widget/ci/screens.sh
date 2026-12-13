#!/bin/bash
# Run on GitHub's Android emulator after each build: installs the app and saves pictures
# of the widget (the app's preview of it, with the live forecast) at a few sizes.
# Usage: screens.sh <apk> <output folder>
APK=$1
OUT=$2
PKG=com.sailingharvestmoon.harvestwatch
mkdir -p "$OUT"
adb install -r "$APK" || exit 1

shot() {   # name, width dp, height dp
  adb shell am start -S -W -n "$PKG/.MainActivity" --ei w "$2" --ei h "$3"
  sleep 20                                  # the fetch, then the preview redraws
  adb exec-out screencap -p > "$OUT/$1.png"
}

shot 1-small 340 130
shot 2-medium 340 250
shot 3-large 340 470
adb shell cmd uimode night yes
sleep 3
shot 4-large-dark 340 470
adb shell cmd uimode night no
sleep 3
adb shell am start -S -W -n "$PKG/.MainActivity"
sleep 15
adb exec-out screencap -p > "$OUT/5-app.png"
adb logcat -d -s AndroidRuntime:E > "$OUT/crashes.txt"
ls -la "$OUT"
