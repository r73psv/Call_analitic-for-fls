# Зальный модуль записи — руководство и контракт

Модуль отвечает за приём, валидацию, серверную нормализацию и мониторинг аудиозаписей из залов салона. Полностью изолирован от телефонного модуля (отдельные коллекции в базе, отдельные префиксы S3 и отдельные HTTP-роуты).

---

## 1. Контракт путей S3 (`hall-inbox/`)

Входящие сегменты хранятся парами **аудиофайл + JSON-манифест** в префиксе `HALL_INBOX_PREFIX` (по умолчанию `hall-inbox/`):

```text
hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.wav
hall-inbox/{hall_id}/{YYYYMMDD}/{source_id}/seg_{HHMMSS}_{мс}.json
```

**Правила сегментов пути:**
- `hall_id` — идентификатор зала (`[a-z0-9][a-z0-9_-]{0,63}`, например `hall1`).
- `YYYYMMDD` — валидная календарная дата начала сегмента.
- `source_id` — идентификатор источника записи (`[a-z0-9][a-z0-9_-]{0,63}`, например `pc_reception_01`, `radio_rx_01`).
- `seg_{HHMMSS}_{мс}` — время старта сегмента (часы `00–23`, минуты `00–59`, секунды `00–59`, миллисекунды `000–999`).

**Управляемые подпапки (поллер их не сканирует как входящие):**
- `hall-inbox/processing/` — нормализованные 16 kHz mono WAV (`*.norm.wav`); оригинал сохраняется до успешного шифрования в архив.
- `hall-inbox/_unsorted/{YYYYMMDD}/{reason}/` — карантин нарушений контракта, сирот и чужеродных файлов (non-overwrite перенос).
- `hall-inbox/failed/` — ошибки обработки legacy-ветки.
- `hall-inbox/archive/` — служебный архив инбокса.
- `hall-inbox/_probe/` — служебные пробы доступности S3.

**Режим совместимости:** при `hallStrictContractEnabled = false` (по умолчанию) старые файлы формата `_mix` / `_rx1` / `_rx2` продолжают обрабатываться прежним пайплайном `hallAudioPipeline.ts`. При включении строгого режима (`true`) они переводятся в `_unsorted/` с причиной `legacy_format_deprecated`.

---

## 2. Формат `manifest.json`

Каждый контрактный аудиофайл сопровождается одноимённым `.json`-файлом:

```json
{
  "schema_version": "1.0",
  "hall_id": "hall1",
  "source_id": "pc_reception_01",
  "started_at": "2026-12-18T10:15:00.000Z",
  "duration_sec": 60,
  "sample_rate": 16000,
  "channels": 1,
  "format": "wav",
  "sha256": "a3f1...64_hex_chars...",
  "size_bytes": 1920044,
  "source_kind": "pc_ffmpeg",
  "normalized": false,
  "client_meta": {
    "host": "RECEPTION-PC",
    "audio_device": "Микрофон (USB Audio Dongle - hall1)",
    "client_version": "thin-ps-1.0"
  },
  "created_at": "2026-12-18T10:16:00.120Z"
}
```

**Обязательные проверки на сервере:**
1. Валидный JSON, `schema_version: "1.0"`.
2. `hall_id` и `source_id` в манифесте точно совпадают с S3-путём.
3. `started_at` — корректная дата ISO-8601; `duration_sec > 0`.
4. `sha256` (64 hex-символа) и `size_bytes` точно совпадают с фактически загруженным аудиофайлом.

---

## 3. Подключение нового источника

Все тонкие клиенты отправляют данные **только через `POST /api/hall/ingest`** — прямые ключи и секреты S3 на устройства не выдаются.

### Авторизация и безопасность
- Заголовок: `Authorization: Bearer {HALL_TOKEN}` (сравнение constant-time через `scrypt` + `timingSafeEqual`; токен не логируется).
- Легковесная проверка токена до старта записи: `GET/POST /api/hall/ingest/verify` (read-only, разделяет rate-limit с `/api/hall/ingest`, возвращает `hall_id`, `hall_name`, порог heartbeat и лимит сегмента).
- При multipart-загрузке пары `audio` + `manifest` сервер сверяет присланный клиентом `manifest.json` (`sha256`, `size_bytes`, `duration_sec`, `started_at`, `hall_id`, `source_id`) с фактически принятым WAV-файлом; при несовпадении сегмент помещается в карантин `_unsorted/`.
- При неверном токене действует rate-limit с экспоненциальной блокировкой и заголовком `Retry-After`.
- Plain-токен показывается администратору **один раз** при создании зала или перегенерации в **Админ-панель → Залы и источники**. В скриптах и конфигах токен передаётся только через переменную окружения (`HALL_TOKEN_<HALL_ID>` / `HALL_TOKEN`) или аргумент запуска.

### Саморегистрация источника
- Управляется флагом `auto_register_sources` на уровне зала:
  - **Включён:** новый `source_id` с валидным токеном зала автоматически создаётся в реестре `hallSources`.
  - **Выключен:** сегмент сохраняется в карантин `_unsorted/` с причиной `unknown_source` до решения администратора.

### Варианты клиентов
1. **ПК (Windows + `ffmpeg` + USB-донглы):** используйте мастер **«Как подключить»** в подвкладке **«Источники»** или готовый скрипт `scripts/hall-thin-client.ps1` и шаблон `scripts/hall-client.config.example.json`. Скрипт локально собирает пары `seg_{HHMMSS}_{мс}.wav/.json`, считает `sha256`, держит офлайн-очередь с экспоненциальным backoff и отправляет `heartbeat_only: true` в паузах записи.
2. **Радио-RX (приёмник петлички):** подключается как отдельный DirectShow-вход в `scripts/hall-thin-client.ps1` со своим уникальным `source_id` и `"source_kind": "radio_rx"`.
3. **Android (Шаг 11 — готовый Flutter-клиент `mobile/hall_client/`):** круглосуточный Foreground Service на `flutter_foreground_task` («Идёт запись зала [название]» без кнопок остановки в шторке), WAV 16 kHz mono с двухступенчатым адаптивным VAD (`record: ^7.2.0`), честный локальный расчёт `sha256`/`size_bytes`/`duration_sec`/`started_at` (с коррекцией `clock_offset_ms`), дисковая офлайн-очередь до 500 сегментов, токен в Android Keystore (`allowBackup=false`), PIN-защита от случайной остановки, восстановление после перезагрузки (`BOOT_COMPLETED`: автостарт через foreground при `SYSTEM_ALERT_WINDOW` либо high-priority уведомление «в одно касание» с учётом ограничений Android 13–15, проверка `POST_NOTIFICATIONS`/`RECORD_AUDIO`, защита от краш-лупа и пропуск после ручного стопа по PIN), политика конкурирующего аудио `pause_with_clean_cut_and_heartbeat`, `source_kind: "android"` (алиас `"phone_android"`). Сборка APK (Flutter `>= 3.44`, AGP `9.3.1`, debug-key fallback или release keystore через GitHub Secrets) и матрица Android 13/14/15 — в `.github/workflows/build-hall-client-apk.yml` и `mobile/hall_client/README.md`.
4. **iOS (2-й этап):** требования и ограничения зафиксированы в `docs/IOS_CLIENT_REQUIREMENTS.md`; сегментная запись (WAV 16 kHz mono или AAC/M4A до `hallIngestMaxSegmentMb`, по умолчанию 50 МБ), офлайн-буфер, токен в iOS Keychain, `source_kind: "ios"` (алиас `"phone_ios"`), отправка `heartbeat_only: true` в паузах.

### Статусы мониторинга (`getHallSourceMonitorStatus`)
- **`online`** — последний контакт (`last_seen_at`) был не позже порога `heartbeat_timeout_minutes` зала (в том числе при паузе записи с `heartbeat_only`).
- **`silent`** — источник молчит дольше `heartbeat_timeout_minutes` минут.
- **`never_seen`** — источник создан, но ещё ни разу не выходил на связь.
- **`disabled`** — источник или его зал отключены в админке.

---

## 4. Расшифровка причин карантина `_unsorted/`

| Причина (`reason`) | Значение | Рекомендуемое действие |
| --- | --- | --- |
| `unknown_hall` | Зал `hall_id` не найден в реестре | Создать зал или переназначить сегмент в админке |
| `hall_disabled` | Зал отключён | Включить зал или переназначить сегмент |
| `unknown_source` | Источник не зарегистрирован, а саморегистрация в зале выключена | Добавить источник или нажать «Привязать» (с автосозданием) |
| `source_disabled` | Источник отключён в админке | Включить источник или удалить сегмент |
| `orphaned_audio` | Аудиофайл `.wav` без парного `.json` дольше `hallOrphanGraceMs` | Привязать вручную или проверить клиент |
| `orphaned_manifest` | Файл `.json` без аудио `.wav` дольше `hallOrphanGraceMs` | Удалить мусор из `_unsorted/` |
| `missing_manifest` | Отсутствует обязательный `.json`-манифест | Привязать вручную или перенастроить клиент |
| `invalid_manifest_json` | Повреждённый JSON в манифесте | Привязать аудио вручную, проверить клиент |
| `invalid_manifest_fields` | Некорректные обязательные поля манифеста | Привязать аудио вручную, обновить клиент |
| `manifest_mismatch` | `hall_id` или `source_id` в манифесте не совпадают с путём | Проверить конфиг клиента, привязать в нужный зал |
| `manifest_sha256_mismatch` | Не совпала контрольная сумма SHA-256 (битая загрузка) | Проверить канал связи, при необходимости удалить |
| `manifest_size_mismatch` | Не совпал размер файла с `size_bytes` в манифесте | Проверить канал связи |
| `size_limit_exceeded` | Размер аудио превышает лимит `HALL_MAX_FILE_MB` / `hallIngestMaxSegmentMb` | Уменьшить длительность сегмента на клиенте |
| `invalid_path_depth` / `invalid_hall_id` / `invalid_date_ymd` / `invalid_source_id` / `invalid_segment_filename` / `invalid_segment_time` | Нарушение структуры пути или имени `seg_{HHMMSS}_{мс}` | Исправить конфигурацию клиента; привязать аудио при необходимости |
| `foreign_object` | Посторонний файл в `hall-inbox/` (не аудио и не манифест) | Удалить из карантина кнопкой «Удалить» |
| `legacy_format_deprecated` | Файл старого формата при включённом `hallStrictContractEnabled` | Перевести источник на новый контракт или привязать вручную |
| `duplicate_segment` / `duplicate_conflict` | Повторная отправка уже обработанного сегмента или конфликт SHA-256 по тому же ключу | Проверить часы/очередь клиента, удалить дубликат |

Разбор карантина выполняется в **Админ-панель → Залы и источники → Неразобранное** (фильтры по статусу, причине, дате, залу и источнику; действия «Привязать» с повторным запуском обработки и «Удалить»).
