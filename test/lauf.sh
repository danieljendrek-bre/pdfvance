#!/bin/bash
# Start, Öffnen und Teilen auf dem Emulator, Bilder und Protokoll nach test/aus
mkdir -p test/aus; O=test/aus
adb shell getprop ro.build.version.release > $O/info.txt
adb shell dumpsys package com.android.chrome | grep -m1 versionName >> $O/info.txt
adb shell 'echo "chrome --disable-fre --no-first-run --no-default-browser-check" > /data/local/tmp/chrome-command-line'
adb shell am set-debug-app --persistent com.android.chrome
R=$(curl -s https://commondatastorage.googleapis.com/chromium-browser-snapshots/AndroidDesktop_x64/LAST_CHANGE); echo "Chromium $R" >> $O/info.txt
curl -s -o c.zip https://commondatastorage.googleapis.com/chromium-browser-snapshots/AndroidDesktop_x64/$R/chrome-android-desktop.zip; unzip -l c.zip | grep "\.apk" >> $O/info.txt
unzip -qoj c.zip "*/ChromePublic.apk" -d . ; adb install -r ChromePublic.apk >> $O/info.txt 2>&1
adb shell dumpsys package org.chromium.chrome | grep -m1 versionName >> $O/info.txt
adb shell pm disable-user com.android.chrome >> $O/info.txt; adb shell am set-debug-app --persistent org.chromium.chrome
adb shell cmd role add-role-holder android.app.role.BROWSER org.chromium.chrome >> $O/info.txt 2>&1
adb install -r test/PDFVance.apk >> $O/info.txt 2>&1
adb push test/Vertrag.pdf /sdcard/Download/Vertrag.pdf
adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/Vertrag.pdf
adb shell content call --uri content://media --method scan_volume --arg external_primary >> $O/info.txt 2>&1
adb logcat -c
bild() { adb exec-out screencap -p > $O/$1.png; adb shell dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity" | head -2 | sed "s/^/$1 /" >> $O/info.txt; }
adb shell am start -W -n app.pdfvance/.StartActivity >> $O/info.txt 2>&1; sleep 22; bild start
ID=$(adb shell content query --uri content://media/external/file --projection _id:_display_name | grep Vertrag.pdf | sed 's/.*_id=\([0-9]*\).*/\1/' | head -1); echo "id $ID" >> $O/info.txt
adb shell am start -W -a android.intent.action.VIEW -t application/pdf -d content://media/external/file/$ID --grant-read-uri-permission -n app.pdfvance/.StartActivity >> $O/info.txt 2>&1; sleep 2; adb shell dumpsys activity permissions > $O/rechte.txt; sleep 9; bild oeffnen
adb shell am force-stop org.chromium.chrome; adb shell am force-stop app.pdfvance; sleep 2
adb shell am start -W -a android.intent.action.SEND -t application/pdf -d content://media/external/file/$ID --eu android.intent.extra.STREAM content://media/external/file/$ID --grant-read-uri-permission -n app.pdfvance/.StartActivity >> $O/info.txt 2>&1; sleep 10; bild teilen
adb logcat -d > $O/log.txt
true
