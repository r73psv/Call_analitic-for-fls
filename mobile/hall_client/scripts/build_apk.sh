#!/usr/bin/env bash
set -euo pipefail

# Сборка Android APK мобильного клиента-источника зала (Шаг 11).
# Токены и адреса прод-сервера НЕ коммитятся в репозиторий — при необходимости
# передайте DEFAULT_SERVER_URL через переменную окружения.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${PROJECT_DIR}"

if ! command -v flutter >/dev/null 2>&1; then
  echo "Ошибка: Flutter SDK не установлен в PATH. Установите Flutter >= 3.22 (Dart >= 3.4)." >&2
  exit 1
fi

echo "==> flutter pub get"
flutter pub get

echo "==> flutter analyze"
flutter analyze

echo "==> flutter test"
flutter test

DART_DEFINES=()
if [[ -n "${DEFAULT_SERVER_URL:-}" ]]; then
  DART_DEFINES+=("--dart-define=DEFAULT_SERVER_URL=${DEFAULT_SERVER_URL}")
fi

echo "==> flutter build apk --release"
flutter build apk --release "${DART_DEFINES[@]}"

APK_PATH="${PROJECT_DIR}/build/app/outputs/flutter-apk/app-release.apk"
if [[ -f "${APK_PATH}" ]]; then
  echo "APK собран успешно: ${APK_PATH}"
  ls -lh "${APK_PATH}"
fi
