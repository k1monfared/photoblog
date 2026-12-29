#!/usr/bin/env bash
# Runs inside the Android emulator job: install the APK the way a phone would,
# open it, and keep what happened (install output, a screenshot, the log).
mkdir -p reports
{
  echo "== adb install"
  adb install -r photoblog.apk 2>&1
  echo "exit code: $?"
  echo
  echo "== installed package"
  adb shell dumpsys package com.k1monfared.photoblog | grep -E "versionName|versionCode|targetSdk|firstInstallTime|installerPackageName" 2>&1
} > reports/install.txt
adb logcat -c
adb shell am start -W -n com.k1monfared.photoblog/.MainActivity > reports/launch.txt 2>&1
sleep 25
adb exec-out screencap -p > reports/launch.png
adb shell pidof com.k1monfared.photoblog > reports/running.txt 2>&1 || echo "not running" >> reports/running.txt
adb logcat -d -v time > reports/logcat-full.txt
grep -iE "photoblog|chromium|console|AndroidRuntime|FATAL|WebView" reports/logcat-full.txt | tail -400 > reports/logcat.txt
rm reports/logcat-full.txt
cat reports/install.txt reports/launch.txt reports/running.txt
