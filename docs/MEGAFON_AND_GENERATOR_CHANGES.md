# Правки по опросу АТС МегаФон (Задача 1) и контролю ролей цитат / Repair в Generator (Задача 2)

Документ фиксирует все внесённые изменения, инженерные обоснования спорных моментов, затронутые файлы и результаты проверки.

---

## 0. Какой вариант запроса к АТС МегаФон реально сработал

Сработал **первый (основной) вариант — `get.mgf_calls` с явным параметром `fields`**, без перехода на фолбэк.

- Причиной предыдущих ошибок `-32603 Internal error` было наличие в запросе 18 неподдерживаемых аналитических/коучинговых столбцов (`coaches`, `is_coach_handled_call`, `tags`, `call_processed_mark_duration` и т. д.), которые не входят в схему данного отчёта МегаФон Data API 2.0.
- После сокращения списка `fields` до подтверждённого набора из 13 столбцов `get.mgf_calls` стабильно возвращает историю звонков с первого запроса.
- Фолбэки «`get.mgf_calls` без `fields`» и «`get.calls_report`» не срабатывали и больше не используются — они полностью удалены из кодовой базы.

---

## 1. Задача 1 — Опрос АТС МегаФон (Data API 2.0, JSON-RPC 2.0)

### 1.1. Адрес и исключение устаревшего API
- Единственный адрес по умолчанию: **`https://data-api.cp.megafon.ru/v2.0`** (JSON-RPC 2.0).
- Устаревший адрес **`simple-api.cp.megafon.ru`** полностью исключён и явно заблокирован на уровне валидации (`isForbiddenLegacyMegafonUrl`), сохранения конфига (`/api/admin/credentials`, `/api/config`), запуска запроса (`fetchMegafon`) и миграции при старте (`hydrateStoreFromServerEnv` автоматически переводит сохранённый `simple-api.cp.megafon.ru` на `https://data-api.cp.megafon.ru/v2.0`).

### 1.2. Подтверждённые параметры `get.mgf_calls` и пред-валидация
Перед отправкой сетевого запроса выполняется строгая валидация (`validateMegafonCallsRequestParams`):
- `url` — непустой HTTPS URL, не `simple-api.cp.megafon.ru`.
- `token` — непустой действующий токен (`MEGAFON_TOKEN`), не шаблонное значение.
- `report_id` — положительное целое число (значение по умолчанию в конфиге — **`133186`**).
- `date_from`, `date_till` — строго формат **`YYYY-MM-DD HH:mm:ss`** (параметр `date_to` не используется); проверка `date_from <= date_till` и ограничения окна **не более 366 дней**.
- `fields` — обязательный непустой массив из 13 подтверждённых столбцов:
  1. `communication_id`
  2. `call_start_date`
  3. `call_start_time`
  4. `contact_phone_number`
  5. `call_direction`
  6. `call_status`
  7. `call_type`
  8. `virtual_phone_number`
  9. `employees`
  10. `call_total_duration`
  11. `call_talk_duration`
  12. `call_records`
  13. `call_finish_date_time`

### 1.3. Удаление мёртвых фолбэков
- Удалён фолбэк **`get.mgf_calls` без `fields`** (гарантированно возвращает JSON-RPC `-32603`).
- Удалён метод **`get.calls_report`** из всех мест (`getRealMegafonCalls`, `findRealRecordingLinkFromApi`, `getMegafonReportId`) — в официальной документации МегаФон Data API 2.0 для ВАТС не подтверждён.

### 1.4. Миграция единого конфига по схеме `preserve`
- Проверена стартовая гидратация (`src/services/serverEnv.ts`, `src/store/store.ts`, `Dockerfile`, `.env.example`):
  - В `Dockerfile` добавлены пустые заглушки `ENV MEGAFON_API_URL=` и `ENV MEGAFON_REPORT_ID=` (аналогично `MEGAFON_TOKEN=`), чтобы контейнерные дефолты **никогда** не перетирали сохранённые настройки при рестарте.
  - В `hydrateStoreFromServerEnv` реализована логика **preserve**: если `apiUrl`, `token` или `reportId` уже сохранены в хранилище/runtime `.env`, они сохраняются без перезаписи после рестарта сервера.
  - Только пустой или устаревший `simple-api.cp.megafon.ru` переводится на `https://data-api.cp.megafon.ru/v2.0`, а пустой `reportId` инициализируется значением по умолчанию `133186`.
- В админ-панели («Токены и ключи → МегаФон ВАТС → JSON-RPC 2.0») добавлены редактируемые поля для **Адреса Data API 2.0 (`MEGAFON_API_URL`)** и **ID отчёта (`report_id`)**, а также отображение последней метки `lastCommunicationId` и блока с последней ошибкой опроса.

### 1.5. Классы ошибок, реакции и логирование без токена
Введена единая классификация ошибок `MegafonApiError` (`classifyMegafonJsonRpcError`):

| Класс ошибки (`errorClass`) | Когда возникает | HTTP-код ответа API | Автоповтор в `fetchMegafon` | Отображение в админке |
|---|---|---|---|---|
| `validation_error` | Нарушена пред-валидация (нет токена, пустой `fields`, формат дат, окно > 366 дн., `simple-api`) | `400` | Нет | Ошибка конфигурации / параметров |
| `auth_error` | JSON-RPC `-32001` / `access_token_invalid` или HTTP `401`/`403` | `401` | Нет | Ошибка авторизации (токен) |
| `params_error` | JSON-RPC `-32602` / `invalid_params` / `invalid_field` | `400` | Нет | Некорректные параметры запроса |
| `method_or_endpoint_error` | JSON-RPC `-32601`, HTTP `404` или не-JSON ответ | `502` | Нет | Неверный метод или URL API |
| `rate_limit` | HTTP `429` или JSON-RPC `-32003` / rate limit | `429` | Да (1 повтор + бэкофф фонового опроса) | Превышен лимит запросов (429) |
| `server_error` | HTTP `5xx` или JSON-RPC `-32603` (`internal_error`) | `502` | Только для HTTP `5xx` (не для `-32603`) | Внутренняя ошибка сервера АТС |
| `network_timeout` | `TimeoutError`, `AbortError`, `ETIMEDOUT`, сетевой обрыв | `504` | Да (1 повтор + бэкофф фонового опроса) | Сетевая ошибка / таймаут |

- В журнале приложения всегда фиксируются **полный URL** и **имя метода** (`get.mgf_calls`), а значения токена вычищаются через `sanitizeMegafonLogText` — токен никогда не попадает в логи и в сообщения об ошибках.
- В фоновом опросе запись ошибки в БД троттлится по сигнатуре ошибки (`errClass:message`), чтобы при сбое АТС не создавать шторм записей в S3.

### 1.6. Инженерные уточнения и обоснования (по запросу «если с чем-то не согласен — напиши и обоснуй»)

1. **Инкрементальный опрос от `max(communication_id)`:**
   - **Что реализовано:** максимальный `communication_id` последнего успешного опроса вычисляется (`computeMaxCommunicationId`) и сохраняется в `db.config.megafon.lastCommunicationId` (отображается в админке и возвращается в API).
   - **Почему не стоит делать жёсткую отсечку `communication_id <= lastCommunicationId`:**
     1. Метод `get.mgf_calls` в МегаФон Data API 2.0 фильтрует записи только по `date_from` / `date_till` и не принимает параметр вроде `from_communication_id`.
     2. `communication_id` выдаётся АТС в момент **начала** звонка, а сама запись со ссылкой `call_records` появляется в отчёте только после **завершения** звонка. Если длинный звонок `ID = 1001` начался в 12:00 (длится 10 минут), а короткий `ID = 1002` начался в 12:01 и закончился в 12:02, то опрос в 12:03 зафиксирует `lastCommunicationId = 1002`. При жёсткой фильтрации `id > 1002` звонок `1001` был бы **безвозвратно потерян**.
   - **Выбранное решение:** опрос ведётся от `lastPollingTime` с безопасным перекрытием (1 час) до текущего момента + дедупликация по `call_id` (`megafon-real-${communication_id}`) в БД + фиксация `lastCommunicationId` как диагностической/контрольной метки. Это гарантирует отсутствие дублей и нулевую потерю параллельных длинных звонков.

2. **`report_id = 133186` как значение по умолчанию:**
   - Возвращено в конфиг именно как **редактируемое значение по умолчанию** (`DEFAULT_MEGAFON_REPORT_ID = 133186`), а не жёсткая константа в коде. При деплое того же Docker-образа для другого салона администратор может переопределить его в интерфейсе или через переменную окружения `MEGAFON_REPORT_ID`, и оно сохранится после рестарта.

### 1.7. Границы изменений по Задаче 1
- Конвейер обработки звонков после маппинга (`importCallRecord`, ASR, GigaChat, согласия, VK) и заловый модуль (`hall*`) **не изменялись**.

---

## 2. Задача 2 — Generator (привязка цитат по ролям) и GigaChat Repair

### 2.1. Выявленные причины проблем
1. В `SUMMARY_FIELD_SPEAKER_META` (`src/services/quoteRoleGuard.ts`) поле `offered_date_time` / `date_time` было жёстко привязано к `expectedRole: 'manager'`. Когда клиент сам называл или подтверждал итоговое время («Давайте завтра в 18:30»), срабатывал ложный `[Generator WARNING]` и поле перезаписывалось на `«требует проверки»`.
2. Для критерия 2 телефонного аудита **«Выявление потребности гостя» (`needs_identification`)** проверка роли цитаты отсутствовала.
3. В `hasClientRefusalPhrase` (`src/services/evaluationUtils.ts`):
   - при проверке использовался фолбэк на `fullText` (мог зацепить фразы менеджера вроде «мест нет» / «окошек нет»);
   - самостоятельное «нет» срабатывало на бытовые уточняющие вопросы менеджера («Вы у нас раньше были? — Нет.», «Есть предпочтения по мастеру? — Нет, без разницы.»);
   - согласование другого слота («Нет, в 16 не подходит, давайте в 18:30») могло восприниматься как отказ.
4. В `validateResult` (GigaChat Repair, `src/services/gigachat.ts`) отсутствовала защита от ошибочного статуса `«отказ»`, когда в репликах клиента нет явных маркеров отказа (например, после единичного предупреждения по роли цитаты или при незаполненных полях).

### 2.2. Новые правила привязки цитат по типам полей и критериев

| Поле / критерий | Правило источника цитаты | Поведение при реальном несоответствии |
|---|---|---|
| `requested_service` / `service` («желаемая услуга») | **Только реплики клиента** (`strict`) | `[Generator WARNING]`, поле → `требует проверки`, флаг в `verification_flags` |
| `offered_date_time` / `date_time` («дата и время») | **Согласование, финальное значение — слова клиента** (`negotiation_client_final`) | Реплики клиента валидны без предупреждений; реплика менеджера в согласовании допустима, если не противоречит другому явно названному клиентом времени; предупреждение — только при реальном конфликте |
| Критерий 2 `needs_identification` («Выявление потребности гостя») | **Только реплики клиента** (`verifyPhoneCriteriaQuoteRoles`) | `[Generator WARNING]`, очистка ошибочной `evidence_quote`, флаг `criteria.needs_identification` (критерий не отключается и звонок не переводится в отказ) |
| `call_purpose`, `unbooked_reason` | Только реплики клиента (`strict`) | Без изменений |
| `offered_master`, `offered_price` | Только реплики менеджера (`strict`) | Без изменений |

- `[Generator WARNING]` пишется в лог **только при реальном несоответствии роли**, никогда безусловно.
- Системный промпт GigaChat (`src/services/gigachat.ts`) синхронизирован с обновлёнными правилами.

### 2.3. Изменения в контроле отказов (`hasClientRefusalPhrase` и GigaChat Repair)
- При наличии меток ролей в стенограмме `hasClientRefusalPhrase` анализирует **исключительно реплики клиента** (без фолбэка на речь менеджера).
- Отрицательные ответы клиента на бытовые уточняющие вопросы менеджера («были у нас раньше?», «есть предпочтения по мастеру?», «нужен дизайн / снятие?», «аллергия?», «напомнить адрес?», «вопросы есть?») **не считаются отказом**.
- Отклонение одного предложенного слота с переходом к другому времени («не подходит, давайте в 18:30» / «а завтра утром?») **не считается отказом**.
- В GigaChat Repair (`validateResult`) добавлена защита:
  - Авто-ремонт «интерес → отказ» срабатывает **только** при явных маркерах отказа в репликах клиента (`hasClientRefusalPhrase`) и отсутствии подтверждённой записи.
  - Единичное предупреждение по роли цитаты или отсутствие подтверждённых полей **никогда** не переводит звонок в «отказ».
  - Если модель ошибочно вернула `booking_status: 'отказ'` при отсутствии явных маркеров отказа клиента (и отсутствии отказа по недоступной услуге), Repair восстанавливает статус в `'согласие'` (при подтверждённой записи) или `'консультация'`.

---

## 3. Перечень затронутых файлов

| Файл | Суть изменений |
|---|---|
| `src/services/megafonJsonRpc.ts` *(новый)* | Константы Data API 2.0 (`DEFAULT_MEGAFON_API_URL`, `DEFAULT_MEGAFON_REPORT_ID = 133186`, `MEGAFON_MGF_CALLS_FIELDS`, `MAX_MEGAFON_WINDOW_DAYS = 366`), пред-валидация параметров, классификация 7 классов ошибок `MegafonApiError`, очистка токенов из логов, расчёт `max(communication_id)`. |
| `src/types.ts` | Добавлены поля `megafonApiUrl`, `megafonReportId` в `SystemCredentials` и `apiUrl`, `reportId`, `lastCommunicationId`, `lastPollingError`, `lastPollingErrorClass`, `lastPollingErrorAt`, `lastPollingMethod`, `lastPollingUrl` в `MegafonConfig`. |
| `src/services/serverEnv.ts` | Регистрация `MEGAFON_API_URL` и `MEGAFON_REPORT_ID`, preserve-миграция при старте (сохранение текущих настроек при рестарте, авто-миграция устаревшего `simple-api.cp.megafon.ru`). |
| `src/store/store.ts` | Проброс `megafonApiUrl` и `megafonReportId` в `getDefaultConfig()`. |
| `src/routes/admin.ts` | Чтение и сохранение `megafonApiUrl`, `megafonReportId`, статуса/класса последней ошибки и `megafonLastCommunicationId` через `/api/admin/credentials` с блокировкой `simple-api.cp.megafon.ru`. |
| `server.ts` | Перевод `fetchMegafon`, `getMegafonReportId`, `getRealMegafonCalls`, `findRealRecordingLinkFromApi`, фонового опроса, `/api/calls/fetch-period`, `/api/calls/poll-now`, `/api/megafon-ats/calls` и `/api/config` на валидированный `get.mgf_calls`, удаление фолбэков без `fields` и `get.calls_report`, сохранение `lastCommunicationId` и классифицированных ошибок. |
| `src/components/admin/CredentialsSettings.tsx` | Поля редактирования `MEGAFON_API_URL` и `report_id`, отображение `lastCommunicationId`, цветной блок с классом и текстом последней ошибки опроса. |
| `Dockerfile`, `.env.example` | Синхронизация пустых заглушек `ENV MEGAFON_API_URL=` / `ENV MEGAFON_REPORT_ID=` в `Dockerfile` и примеров по умолчанию в `.env.example`. |
| `src/services/quoteRoleGuard.ts` | Режим `negotiation_client_final` для «дата и время», проверка критерия «Выявление потребности гостя» (`verifyPhoneCriteriaQuoteRoles`). |
| `src/services/evaluationUtils.ts` | Контекстная фильтрация в `hasClientRefusalPhrase` (только клиентские реплики, исключение бытовых уточнений и согласования другого слота). |
| `src/services/gigachat.ts` | Обновление системного промпта, вызов `verifyPhoneCriteriaQuoteRoles`, объединение `verification_flags`, защита Repair от необоснованного статуса «отказ». |
| `src/services/__tests__/megafonJsonRpc.test.ts` *(новый)* | 6 автотестов по Задаче 1 (валидация, блокировка `simple-api`, 7 классов ошибок, очистка токенов, watermark `communication_id`, preserve-миграция). |
| `src/services/__tests__/reliabilityAndAudit.test.ts` | 3 приёмочных автотеста по Задаче 2 (согласование времени с 0 ложных предупреждений, несоответствие ролей без перевода в отказ, фиксация отказа только по явным маркерам клиента). |
| `package.json` | Подключение `megafonJsonRpc.test.ts` в скрипт `npm test`. |

---

## 4. Результаты проверки

- **`npm test`**: **241 / 241 тестов пройдено** (0 падений).
- **`npm run lint` (`tsc --noEmit`)**: **0 ошибок**.
- **`npm run build` (`vite build` + `esbuild` → `dist/server.cjs`)**: сборка успешна.
- **`GET /api/health`**: HTTP `200 OK`, сервер стабильно работает на `0.0.0.0:3000`.
