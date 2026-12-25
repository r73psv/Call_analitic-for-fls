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

### Варианты клиентов и гибридная схема по залам

**Общее правило для всех залов:** где в зале есть ПК — используются USB-донглы / радио-RX через PowerShell-скрипт `scripts/hall-thin-client.ps1`; где ПК нет — выделенный Android-смартфон через клиент `mobile/hall_client/`.

| Условие в зале | Ветка клиента | Оборудование | Автозапуск после перезагрузки | Синхронизация часов | Отсечка тишины (VAD) | Поле `source` в метриках |
| --- | --- | --- | --- | --- | --- | --- |
| **Есть ПК (Windows)** | **Скрипт** `scripts/hall-thin-client.ps1` v2.0 | USB-микрофон / USB-донгл / приёмник радиопетлички (`pc_ffmpeg`, `radio_rx`) | Планировщик Windows (`scripts/install-hall-client-task.ps1`: триггеры `AtStartup` + `AtLogOn`, `RestartCount=999`, Mutex) — ставится как шаг деплоя | `clock_offset_ms` по `server_time_utc` из `/api/hall/ingest/verify` и ответов ingest (RTT/2 + EMA) | Локальный PCM16 VAD (`vad.threshold_db` / `vad.rms_threshold`, `vad.min_sound_duration_ms` в конфиге + опциональный `sync_from_server`) | `category: "pc_dongle"`, `platform: "windows"`, `host`, `audio_device`, `capture_backend`, `autostart_task` |
| **Нет ПК** | **Телефон** `mobile/hall_client/` (Android) | Выделенный Android-смартфон (`android`, алиас `phone_android`) | `BOOT_COMPLETED` (прямой старт FGS при наличии прав / high-priority уведомление «в одно касание» на Android 14–15) | `clock_offset_ms` по `server_time_utc` из verify/ingest (RTT/2 + EMA) | Двухступенчатый адаптивный VAD (`record: ^7.2.0`), синхронизация `vad_settings` с сервером | `category: "phone"`, `platform: "android"`, `device_model`, `android_sdk`, `audio_focus_policy`, `boot_recovery` |
| **iOS (2-й этап)** | Спецификация `docs/IOS_CLIENT_REQUIREMENTS.md` | iPhone / iPad (`ios`, алиас `phone_ios`) | Требования и ограничения ОС зафиксированы отдельно | `server_time_utc` | Опционально | `category: "phone"`, `platform: "ios"` |

#### Как поднять ветку «ПК → скрипт» (`hall-thin-client.ps1` + автозапуск при деплое)
1. В админ-панели (**Залы и источники → Источники → Подключить**) выберите зал, `source_id` и платформу **«ПК (ffmpeg / донглы)»** или **«Радио-RX (вход ПК)»**.
2. Скачайте 3 файла пакета деплоя (или возьмите из репозитория `scripts/`):
   - `hall-thin-client.ps1` (v2.0);
   - `install-hall-client-task.ps1` (установщик задания Планировщика Windows);
   - сгенерированный конфиг `hall-client.<hall_id>.<source_id>.json` (шаблон — `scripts/hall-client.config.example.json`).
3. Проверьте имя DirectShow-устройства донгла на целевом ПК:
   ```powershell
   .\hall-thin-client.ps1 -ConfigPath .\hall-client.hall1.pc_01.json -ListAudioDevices
   ```
   Укажите точное имя устройства в `sources[].audio_device` и при необходимости скорректируйте порог и минимальную длительность звука в секции `vad`:
   ```json
   "vad": {
     "enabled": true,
     "threshold_db": -42,
     "rms_threshold": 0.008,
     "min_sound_duration_ms": 1500,
     "frame_ms": 100,
     "sync_from_server": true
   }
   ```
4. Выполните шаг деплоя в PowerShell **от имени администратора** (токен передаётся только через переменную окружения и никогда не записывается в `.json`, `.ps1` или аргументы Планировщика):
   ```powershell
   $env:HALL_TOKEN_HALL1 = "{HALL_TOKEN}"
   .\install-hall-client-task.ps1 -ConfigPath .\hall-client.hall1.pc_01.json -TokenEnvVar HALL_TOKEN_HALL1 -PersistTokenScope Machine
   ```
   Установщик скопирует файлы в `C:\HallRecorder`, сохранит переменную окружения, зарегистрирует задание `HallThinClientRecorder` с триггерами **AtStartup** (+15 с после загрузки ОС) и **AtLogOn**, защитой от дублей (`MultipleInstances=IgnoreNew` + именованный Mutex), автоперезапуском при сбое и сразу запустит запись.
5. Проверка приёмки:
   - `.\install-hall-client-task.ps1 -Verify` показывает `State=Running`, `Triggers=2`;
   - после перезагрузки ПК (3 раза подряд) скрипт стартует сам, синхронизирует `clock_offset_ms` и сразу шлёт стартовый heartbeat — источник переходит в `online` в мониторинге;
   - в тишине сегменты не загружаются (в логе `VAD: пропущен тихий сегмент`, статус источника остаётся `online` за счёт `heartbeat_only: true`).

#### Как поднять ветку «Без ПК → телефон» (`mobile/hall_client/`)
1. Соберите или скачайте APK из `.github/workflows/build-hall-client-apk.yml` (подробности и матрица Android 13/14/15 — в `mobile/hall_client/README.md`).
2. Установите APK на выделенный Android-смартфон, выдайте разрешения `RECORD_AUDIO`, `POST_NOTIFICATIONS` и отключите оптимизацию батареи.
3. Введите адрес сервера, `hall_id` / `source_id` и одноразовый токен зала (хранится в Android Keystore, `allowBackup=false`), пройдите проверку `/api/hall/ingest/verify` и задайте PIN остановки.
4. Запустите запись — Foreground Service держит постоянное уведомление без кнопки стопа в шторке, синхронизирует `clock_offset_ms`, фильтрует тишину адаптивным VAD, буферизует до 500 сегментов при обрыве сети и восстанавливается после перезагрузки (`BOOT_COMPLETED`).

### Единая нормализованная схема метрик источников (`metrics`, `schema_version: "1.0"`)
Сервер (`src/services/hallSourceMetrics.ts`) нормализует метрики всех источников (ПК-донглы, радио-RX, Android, iOS) к единому объекту `metrics` при каждом ingest/heartbeat и при выдаче в мониторинге (`/api/admin/halls`, `/api/admin/hall-sources`):
- **Обязательные общие поля (одинаковые для всех типов источников):** `schema_version`, `client_version`, `state`, `clock_offset_ms`, `clock_synced`, `queue_pending`, `vad_enabled`, `vad_silence_skipped`, `last_reported_at`.
- **Платформенные различия в отдельном поле `source`:** `category` (`pc_dongle` | `phone` | `other`), `kind`, `platform`, поля ПК (`host`, `audio_device`, `capture_backend`, `autostart_task`), поля телефона (`device_model`, `android_sdk`, `audio_focus_policy`, `boot_recovery`), `extra`.
- **Отказоустойчивость мониторинга:** отсутствие или `null` в полях любого типа источника безопасно подставляется значениями по умолчанию — мониторинг и UI админ-панели работают со смешанными залами (ПК + телефон) без ошибок.

### Статусы мониторинга (`getHallSourceMonitorStatus`)
- **`online`** — последний контакт (`last_seen_at`) был не позже порога `heartbeat_timeout_minutes` зала (в том числе при паузе записи или тишине с `heartbeat_only`).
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
