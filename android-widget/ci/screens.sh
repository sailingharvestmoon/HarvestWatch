#!/bin/bash
# Run on GitHub's Android emulator after each build: installs the app and saves pictures
# of the widget (the app's preview of it, with the live forecast) at a few sizes.
# Usage: screens.sh <apk> <output folder>
APK=$1
OUT=$2
PKG=com.sailingharvestmoon.harvestwatch
mkdir -p "$OUT"
adb install -r "$APK" || exit 1

shot() {   # name, page, width dp, height dp
  adb shell am start -S -W -n "$PKG/.MainActivity" --ei page "$2" --ei w "$3" --ei h "$4"
  sleep 20                                  # the fetch, then the preview redraws
  adb exec-out screencap -p > "$OUT/$1.png"
}

shot 1-now 0 350 520
shot 2-days 1 350 520
shot 3-sea 2 350 520
adb shell cmd uimode night yes
sleep 3
shot 4-days-dark 1 350 520
adb shell cmd uimode night no
sleep 3
adb shell am start -S -W -n "$PKG/.MainActivity"
sleep 15
adb exec-out screencap -p > "$OUT/5-app.png"
adb logcat -d -s AndroidRuntime:E > "$OUT/crashes.txt"
ls -la "$OUT"
