#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/scoop/apps/android-clt/current}}"
BUILD_TOOLS="$SDK/build-tools/35.0.0"
PLATFORM="$SDK/platforms/android-35/android.jar"
KEYSTORE="${ANDROID_KEYSTORE:-$PROJECT_DIR/.android/wol-panel.jks}"
PASSFILE="${ANDROID_KEYSTORE_PASS_FILE:-$PROJECT_DIR/.android/keystore.pass}"
KEYPASSFILE="${ANDROID_KEY_PASS_FILE:-$PROJECT_DIR/.android/key.pass}"
KEY_ALIAS="${ANDROID_KEY_ALIAS:-wolpanel}"
BUILD="$PROJECT_DIR/build"
OUTPUT="$PROJECT_DIR/wol-panel.apk"

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    AAPT2="$BUILD_TOOLS/aapt2.exe"
    D8="$BUILD_TOOLS/d8.bat"
    ZIPALIGN="$BUILD_TOOLS/zipalign.exe"
    APKSIGNER="$BUILD_TOOLS/apksigner.bat"
    to_win() { cygpath -w "$1"; }
    ;;
  *)
    AAPT2="$BUILD_TOOLS/aapt2"
    D8="$BUILD_TOOLS/d8"
    ZIPALIGN="$BUILD_TOOLS/zipalign"
    APKSIGNER="$BUILD_TOOLS/apksigner"
    to_win() { printf '%s' "$1"; }
    ;;
esac

for required in "$AAPT2" "$D8" "$ZIPALIGN" "$APKSIGNER" "$PLATFORM" "$KEYSTORE" "$PASSFILE" "$KEYPASSFILE"; do
  if [[ ! -e "$required" ]]; then
    echo "缺少构建依赖: $required" >&2
    exit 1
  fi
done

rm -rf "$BUILD"
mkdir -p "$BUILD/compiled" "$BUILD/gen" "$BUILD/classes" "$BUILD/dex"

echo "[1/7] 编译资源"
"$AAPT2" compile --dir "$(to_win "$PROJECT_DIR/res")" -o "$(to_win "$BUILD/compiled")"

echo "[2/7] 链接 AndroidManifest 与资源"
FLAT_FILES=()
while IFS= read -r -d '' file; do
  FLAT_FILES+=("$(to_win "$file")")
done < <(find "$BUILD/compiled" -name '*.flat' -print0)

"$AAPT2" link \
  -o "$(to_win "$BUILD/base.apk")" \
  -I "$(to_win "$PLATFORM")" \
  --manifest "$(to_win "$PROJECT_DIR/AndroidManifest.xml")" \
  --java "$(to_win "$BUILD/gen")" \
  --min-sdk-version 26 \
  --target-sdk-version 35 \
  --version-code 5 \
  --version-name 1.4 \
  --auto-add-overlay \
  "${FLAT_FILES[@]}"

echo "[3/7] 编译 Java"
SOURCE_FILES=()
while IFS= read -r -d '' file; do
  SOURCE_FILES+=("$(to_win "$file")")
done < <(find "$PROJECT_DIR/src" "$BUILD/gen" -name '*.java' -print0)

javac -encoding UTF-8 -source 11 -target 11 \
  -classpath "$(to_win "$PLATFORM")" \
  -d "$(to_win "$BUILD/classes")" \
  "${SOURCE_FILES[@]}"

echo "[4/7] 转换为 DEX"
CLASS_FILES=()
while IFS= read -r -d '' file; do
  CLASS_FILES+=("$(to_win "$file")")
done < <(find "$BUILD/classes" -name '*.class' -print0)

"$D8" \
  --lib "$(to_win "$PLATFORM")" \
  --min-api 26 \
  --output "$(to_win "$BUILD/dex")" \
  "${CLASS_FILES[@]}"

echo "[5/7] 打包 classes.dex"
jar uf "$(to_win "$BUILD/base.apk")" -C "$(to_win "$BUILD/dex")" classes.dex

echo "[6/7] 对齐"
"$ZIPALIGN" -f 4 "$(to_win "$BUILD/base.apk")" "$(to_win "$BUILD/aligned.apk")"

echo "[7/7] 签名"
"$APKSIGNER" sign \
  --ks "$(to_win "$KEYSTORE")" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass "file:$(to_win "$PASSFILE")" \
  --key-pass "file:$(to_win "$KEYPASSFILE")" \
  --out "$(to_win "$OUTPUT")" \
  "$(to_win "$BUILD/aligned.apk")"

"$APKSIGNER" verify --verbose "$(to_win "$OUTPUT")"
echo "APK: $OUTPUT"
